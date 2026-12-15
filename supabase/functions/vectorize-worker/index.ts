import { createClient } from '@supabase/supabase-js'
import OpenAI from 'openai'
import { RecursiveCharacterTextSplitter } from '@langchain/text-splitter'
import { assistantClient, releaseOpenAIResources } from 'openai_assistant'

// Deno types
declare global {
  const Deno: {
    env: {
      get(key: string): string | undefined;
    };
    serve(handler: (req: Request) => Promise<Response>): void;
  };
}

// Constants
const BATCH_SIZE = 5;
const MAX_RETRIES = 3;
const CHUNK_SIZE = 4000; // ~4k tokens for text-embedding-ada-002
const CHUNK_OVERLAP = 200; // Overlap between chunks for context
// Each chunk costs an embedding call, a vector row and an assistant file upload
const MAX_EMBEDDING_CHUNKS = 32;
// A claim older than this is treated as abandoned (well beyond the edge function wall-clock limit)
const CLAIM_LEASE_MS = 15 * 60 * 1000;
// Same as MAX_FILE_SIZE in extract-text and the extracted_text CHECK constraints
const MAX_EXTRACTED_TEXT_BYTES = 10 * 1024 * 1024;

// processing_logs is writable only by the service role, so these events are the
// trusted record of which OpenAI files each document owns
const OPENAI_FILES_UPLOADED_EVENT = 'OpenAI chunk files uploaded';
const OPENAI_FILES_DELETED_EVENT = 'OpenAI chunk files deleted';

class OversizedTextError extends Error {}

// Initialize clients
const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const openaiApiKey = Deno.env.get('OPENAI_API_KEY') ?? '';

const supabase = createClient(supabaseUrl, supabaseServiceKey);
const openai = new OpenAI({ apiKey: openaiApiKey });

interface QueueItem {
  id: string;
  document_id: string;
  document_type: 'application' | 'section';
  status: string;
  attempts: number;
  error?: string;
}

interface Document {
  id: string;
  extracted_text: string;
  grant_application_id?: string;
  grant_application_section_id?: string;
}

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}

/**
 * The functions gateway admits any token signed with the project JWT secret,
 * including the public anon key and user sessions. This worker reads the queue
 * with the service role, so only the database trigger, which sends the service
 * role key, may invoke it.
 */
async function isServiceRoleRequest(req: Request): Promise<boolean> {
  if (!supabaseServiceKey) return false;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get('Authorization') ?? '');
  if (!match) return false;
  const [given, expected] = await Promise.all([sha256(match[1]), sha256(supabaseServiceKey)]);
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= given[i] ^ expected[i];
  return diff === 0;
}

function documentTableFor(documentType: QueueItem['document_type']): string {
  return documentType === 'application'
    ? 'grant_application_documents'
    : 'grant_application_section_documents';
}

/**
 * Atomically marks the document as being vectorized by this invocation and
 * returns the claimed row. Returns null when another invocation holds the
 * claim, the document is already vectorized, or it does not exist. Callers
 * must embed only the row returned here.
 */
async function claimDocument(queueItem: QueueItem): Promise<Document | null> {
  const table = documentTableFor(queueItem.document_type);
  const columns = queueItem.document_type === 'application'
    ? 'id, extracted_text, grant_application_id'
    : 'id, extracted_text, grant_application_section_id';
  const leaseExpiredBefore = new Date(Date.now() - CLAIM_LEASE_MS).toISOString();

  const { data, error } = await supabase
    .from(table)
    .update({
      vectorization_status: 'vectorizing',
      vectorization_error: null,
      last_vectorized_at: new Date().toISOString()
    })
    .eq('id', queueItem.document_id)
    .or(
      'vectorization_status.is.null,' +
      'vectorization_status.in.(pending,extracted),' +
      `and(vectorization_status.eq.vectorizing,last_vectorized_at.lt."${leaseExpiredBefore}")`
    )
    .select(columns);

  if (error) throw error;
  return (data?.[0] as Document | undefined) ?? null;
}

/**
 * Settles queue rows whose document could not be claimed so they do not keep
 * occupying batch slots. Rows held by another invocation are left alone.
 */
async function settleUnclaimed(queueItem: QueueItem): Promise<void> {
  const { data: doc, error } = await supabase
    .from(documentTableFor(queueItem.document_type))
    .select('id, vectorization_status')
    .eq('id', queueItem.document_id)
    .maybeSingle();

  if (error) throw error;

  let update: Record<string, unknown> | null = null;
  if (!doc) {
    update = { status: 'failed', error: 'Document not found' };
  } else if (doc.vectorization_status === 'completed') {
    update = { status: 'completed', error: null };
  }
  if (!update) return;

  await supabase
    .from('document_processing_queue')
    .update({ ...update, updated_at: new Date().toISOString() })
    .eq('id', queueItem.id)
    .eq('status', 'vectorizing');
}

async function generateEmbedding(text: string): Promise<Array<{text: string, vector: number[]}>> {
  // Initialize text splitter
  const splitter = new RecursiveCharacterTextSplitter({
    chunkSize: CHUNK_SIZE,
    chunkOverlap: CHUNK_OVERLAP,
    separators: ["\n\n", "\n", " ", ""], // From most to least preferred split points
    lengthFunction: (text: string) => Math.ceil(text.length * 0.75) // Approximate token count
  });

  // Split text into chunks
  const allChunks = await splitter.splitText(text);
  const chunks = allChunks.slice(0, MAX_EMBEDDING_CHUNKS);
  console.log(`Split text into ${allChunks.length} chunks, embedding ${chunks.length}`);

  // Generate embeddings for each chunk
  const embeddings = [];
  
  for (const chunk of chunks) {
    const response = await openai.embeddings.create({
      model: 'text-embedding-ada-002',
      input: chunk,
      encoding_format: 'float'
    });

    embeddings.push({
      text: chunk,
      vector: response.data[0].embedding
    });
  }

  return embeddings;
}

async function logOpenAIFiles(documentId: string, event: string, fileIds: string[]): Promise<void> {
  const { error } = await supabase.rpc('log_processing_event', {
    p_document_id: documentId,
    p_document_type: 'application',
    p_event: event,
    p_details: { openai_file_ids: fileIds }
  });
  if (error) throw error;
}

async function loggedOpenAIFiles(documentId: string, event: string): Promise<string[]> {
  const { data, error } = await supabase
    .from('processing_logs')
    .select('details')
    .eq('document_id', documentId)
    .eq('document_type', 'application')
    .eq('event', event);
  if (error) throw error;
  return (data ?? []).flatMap((row: { details: { openai_file_ids?: unknown } | null }) => {
    const ids = row.details?.openai_file_ids;
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
  });
}

function isNotFound(error: unknown): boolean {
  return (error as { status?: number } | null)?.status === 404;
}

/**
 * Deletes the OpenAI files earlier passes uploaded for this document. Throws if
 * any of them could not be deleted, so the caller uploads nothing new.
 */
async function deleteDocumentOpenAIFiles(documentId: string): Promise<void> {
  const [uploaded, deleted] = await Promise.all([
    loggedOpenAIFiles(documentId, OPENAI_FILES_UPLOADED_EVENT),
    loggedOpenAIFiles(documentId, OPENAI_FILES_DELETED_EVENT)
  ]);
  const alreadyDeleted = new Set(deleted);
  const retained = [...new Set(uploaded)].filter((id) => !alreadyDeleted.has(id));
  if (!retained.length) return;

  const results = await Promise.allSettled(retained.map((id) => assistantClient.files.delete(id)));
  const removed = retained.filter((_, i) => {
    const result = results[i];
    return result.status === 'fulfilled' || isNotFound(result.reason);
  });
  if (removed.length) {
    await logOpenAIFiles(documentId, OPENAI_FILES_DELETED_EVENT, removed);
  }
  if (removed.length < retained.length) {
    throw new Error(`Could not delete ${retained.length - removed.length} previous OpenAI files for document ${documentId}`);
  }
  console.log(`Deleted ${removed.length} previous OpenAI files for document ${documentId}`);
}

async function deleteOpenAIFiles(fileIds: string[]): Promise<void> {
  await Promise.allSettled(fileIds.map((id) => assistantClient.files.delete(id)));
}

async function addChunksToOpenAIVectorStore(
  chunks: Array<{text: string}>, 
  grantApplicationId: string, 
  documentId: string
): Promise<string> {
  console.log(`Adding ${chunks.length} chunks to OpenAI vector store for application ${grantApplicationId}`);

  await deleteDocumentOpenAIFiles(documentId);
  
  // Check if vector store exists for this application
  const { data: application, error: appError } = await supabase
    .from('grant_applications')
    .select('vector_store_id, vector_store_expires_at')
    .eq('id', grantApplicationId)
    .single();
  
  if (appError) {
    console.error(`Error fetching application data: ${appError.message}`);
    throw appError;
  }
  
  const previousVectorStoreId = application.vector_store_id;
  let vectorStoreId = previousVectorStoreId;
  
  // Create new vector store if none exists or if expired
  if (!vectorStoreId || (application.vector_store_expires_at && new Date(application.vector_store_expires_at) <= new Date())) {
    console.log('Creating new vector store...');
    const vectorStore = await assistantClient.vectorStores.create({
      name: `grant-${grantApplicationId}-vectors`,
      expires_after: {
        anchor: "last_active_at",
        days: 7
      }
    });
    
    // Calculate expiration date (7 days from now)
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);
    
    // Replace the store only if the application still holds the one read above
    let claim = supabase
      .from('grant_applications')
      .update({
        vector_store_id: vectorStore.id,
        vector_store_expires_at: expiresAt.toISOString()
      })
      .eq('id', grantApplicationId);
    claim = previousVectorStoreId
      ? claim.eq('vector_store_id', previousVectorStoreId)
      : claim.is('vector_store_id', null);
    const { data: claimed, error: updateError } = await claim.select('id');
    
    if (updateError) {
      console.error(`Error updating vector store info: ${updateError.message}`);
      await releaseOpenAIResources({ vectorStores: [vectorStore.id] });
      throw updateError;
    }
    
    if (claimed && claimed.length > 0) {
      vectorStoreId = vectorStore.id;
      if (previousVectorStoreId) {
        await releaseOpenAIResources({ vectorStores: [previousVectorStoreId] });
      }
    } else {
      // Another request replaced the store first; use its store and drop ours
      await releaseOpenAIResources({ vectorStores: [vectorStore.id] });
      const { data: current, error: currentError } = await supabase
        .from('grant_applications')
        .select('vector_store_id')
        .eq('id', grantApplicationId)
        .single();
      if (currentError || !current?.vector_store_id) {
        throw currentError ?? new Error('Vector store for application could not be resolved');
      }
      vectorStoreId = current.vector_store_id;
    }
  }
  
  // Create OpenAI files from chunks
  console.log('Creating OpenAI files from chunks...');
  const uploads = await Promise.allSettled(chunks.map(async (chunk, index) => {
    const file = await assistantClient.files.create({
      file: new File(
        [chunk.text],
        `chunk-${documentId}-${index}.txt`,
        { type: 'text/plain' }
      ),
      purpose: 'assistants'
    });
    return file.id;
  }));
  const fileIds = uploads.flatMap((upload) => upload.status === 'fulfilled' ? [upload.value] : []);
  const failedUpload = uploads.find((upload): upload is PromiseRejectedResult => upload.status === 'rejected');
  if (failedUpload) {
    await deleteOpenAIFiles(fileIds);
    throw failedUpload.reason;
  }

  // Record the files before attaching them so a later pass can always delete them
  try {
    await logOpenAIFiles(documentId, OPENAI_FILES_UPLOADED_EVENT, fileIds);
  } catch (logError) {
    await deleteOpenAIFiles(fileIds);
    throw logError;
  }
  console.log(`Created ${fileIds.length} OpenAI files`);
  
  // Add files to vector store in batches
  console.log('Adding files to vector store...');
  const FILE_BATCH_SIZE = 500;
  for (let i = 0; i < fileIds.length; i += FILE_BATCH_SIZE) {
    const batch = fileIds.slice(i, i + FILE_BATCH_SIZE);
    await assistantClient.vectorStores.fileBatches.createAndPoll(
      vectorStoreId,
      { file_ids: batch }
    );
  }
  
  return vectorStoreId;
}

async function processDocument(queueItem: QueueItem): Promise<boolean> {
  const { document_id, document_type } = queueItem;
  const table = documentTableFor(document_type);

  let doc: Document | null;
  try {
    doc = await claimDocument(queueItem);
    if (!doc) {
      console.log(`Document ${document_id} is not claimable, skipping`);
      await settleUnclaimed(queueItem);
      return false;
    }
  } catch (claimError) {
    console.error(`Error claiming document ${document_id}:`, claimError);
    return false;
  }

  try {
    if (!doc.extracted_text) {
      throw new Error('No extracted text found for document');
    }

    if (new TextEncoder().encode(doc.extracted_text).length > MAX_EXTRACTED_TEXT_BYTES) {
      throw new OversizedTextError(
        `Extracted text exceeds limit of ${MAX_EXTRACTED_TEXT_BYTES} bytes`
      );
    }

    console.log(`Generating embeddings for document ${document_id}`);

    // Generate embeddings for each chunk
    const embeddings = await generateEmbedding(doc.extracted_text);
    console.log(`Generated ${embeddings.length} chunk embeddings`);

    // Store vectors in database
    const vectorTable = document_type === 'application'
      ? 'grant_application_document_vectors'
      : 'grant_application_section_document_vectors';

    // Replace, rather than add to, the vectors of earlier passes
    const { error: clearError } = await supabase
      .from(vectorTable)
      .delete()
      .eq('document_id', doc.id);
    if (clearError) throw clearError;

    // Store each chunk's vector
    for (const { text, vector } of embeddings) {
      const { error: vectorError } = await supabase
        .from(vectorTable)
        .insert({
          document_id: doc.id,
          chunk_text: text,
          vector: vector,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        });

      if (vectorError) {
        console.error(`Error storing vector for document ${document_id}:`, vectorError);
        throw vectorError;
      }
    }

    console.log(`Stored ${embeddings.length} vectors for document ${document_id}`);

    // Add chunks to OpenAI vector store if application document
    let vectorStoreId = null;
    if (document_type === 'application') {
      // Type assertion to handle different document types
      const applicationDoc = doc as { id: string; extracted_text: string; grant_application_id: string };
      if (applicationDoc.grant_application_id) {
        try {
          vectorStoreId = await addChunksToOpenAIVectorStore(
            embeddings, 
            applicationDoc.grant_application_id, 
            document_id
          );
          console.log(`Added chunks to OpenAI vector store ${vectorStoreId}`);
        } catch (vectorStoreError) {
          console.error('Error adding chunks to OpenAI vector store:', vectorStoreError);
          // Continue with processing even if vector store addition fails
        }
      }
    }

    // Update document status
    const { error: updateError } = await supabase
      .from(table)
      .update({
        vectorization_status: 'completed',
        vectorization_error: null,
        last_vectorized_at: new Date().toISOString()
      })
      .eq('id', document_id)
      .eq('vectorization_status', 'vectorizing');

    if (updateError) throw updateError;

    // Update queue status
    await supabase
      .from('document_processing_queue')
      .update({
        status: 'completed',
        error: null,
        updated_at: new Date().toISOString()
      })
      .eq('id', queueItem.id)
      .eq('status', 'vectorizing');

    // Log success
    await supabase.rpc('log_processing_event', {
      p_document_id: document_id,
      p_document_type: document_type,
      p_event: 'Vector generation completed',
      p_details: { 
        vectors_stored: embeddings.length,
        openai_vector_store_id: vectorStoreId
      }
    });

  } catch (error) {
    console.error(`Error processing document ${document_id}:`, error);

    // Increment attempts and update status
    const newStatus = error instanceof OversizedTextError || queueItem.attempts + 1 >= MAX_RETRIES
      ? 'failed'
      : 'pending';
    
    await supabase
      .from('document_processing_queue')
      .update({
        status: newStatus,
        attempts: queueItem.attempts + 1,
        error: error instanceof Error ? error.message : 'Unknown error',
        updated_at: new Date().toISOString()
      })
      .eq('id', queueItem.id)
      .eq('status', 'vectorizing');

    // Update document status if max retries reached
    if (newStatus === 'failed') {
      await supabase
        .from(table)
        .update({
          vectorization_status: 'failed',
          vectorization_error: error instanceof Error ? error.message : 'Unknown error'
        })
        .eq('id', document_id)
        .eq('vectorization_status', 'vectorizing');
    }

    // Log error
    await supabase.rpc('log_processing_event', {
      p_document_id: document_id,
      p_document_type: document_type,
      p_event: 'Vector generation failed',
      p_details: { 
        error: error instanceof Error ? error.message : 'Unknown error',
        attempts: queueItem.attempts + 1
      }
    });
  }
  return true;
}

// Edge Function handler
Deno.serve(async (req: Request) => {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  };

  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  if (!(await isServiceRoleRequest(req))) {
    return new Response(
      JSON.stringify({ error: 'Unauthorized' }),
      { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  try {
    // Documents become ready when extract-text moves them to 'extracted'
    const { data: candidates, error: queueError } = await supabase
      .from('document_processing_queue')
      .select('id')
      .eq('status', 'extracted')
      .lt('attempts', MAX_RETRIES)
      .order('created_at')
      .limit(BATCH_SIZE);

    if (queueError) throw queueError;

    // Claim each row by moving it from 'extracted' to 'vectorizing' and work
    // only on the row the claim returned; a row already taken is skipped.
    const queueItems: QueueItem[] = [];
    for (const { id } of candidates ?? []) {
      const { data: claimed, error: claimError } = await supabase
        .from('document_processing_queue')
        .update({ status: 'vectorizing', updated_at: new Date().toISOString() })
        .eq('id', id)
        .eq('status', 'extracted')
        .lt('attempts', MAX_RETRIES)
        .select('*')
        .maybeSingle();

      if (claimError) {
        console.error(`Error claiming queue item ${id}:`, claimError);
        continue;
      }
      if (claimed) queueItems.push(claimed as QueueItem);
    }

    if (!queueItems.length) {
      return new Response(
        JSON.stringify({ message: 'No documents ready for vectorization' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    console.log(`Processing ${queueItems.length} documents for vectorization`);

    // Process each document in the batch
    const claimed = await Promise.all(queueItems.map(processDocument));

    return new Response(
      JSON.stringify({ 
        message: 'Vector generation completed',
        processed: claimed.filter(Boolean).length
      }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );

  } catch (error) {
    console.error('Error in vectorization worker:', error);
    
    return new Response(
      JSON.stringify({ 
        error: error instanceof Error ? error.message : 'Unknown error'
      }),
      { 
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      }
    );
  }
}); 