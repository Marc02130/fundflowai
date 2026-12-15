import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { validateUserSession, getOwnedApplication } from 'auth'
import { EdgeFunctionError, ERROR_CODES, handleError } from 'errors'
import { assertGrantDescriptionLength, assistantClient, createAssistant, addMessage, runAssistantForOwner, getMessages, type Message } from 'openai_assistant'
import {
  assertResearchTextWithinLimit,
  researchTextBytes,
  tooLarge,
  MAX_RESEARCH_HISTORY_ROWS,
  MAX_RESEARCH_PROMPT_BYTES
} from 'research_limits'

// Define CORS headers
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Max-Age': '86400'
}

// Create Supabase client
const supabase = createClient(
  Deno.env.get('SUPABASE_URL') ?? '',
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
);

interface RequestBody {
  application_id: string;
}

interface OwnedApplication {
  id: string;
  openai_thread_id: string | null;
  research_assistant_id: string | null;
  description: string | null;
}

interface HandlerContext {
  userId: string;
  signal: AbortSignal;
  application: OwnedApplication;
  userClient: SupabaseClient;
}

function createUserClient(authHeader: string): SupabaseClient {
  return createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_ANON_KEY') ?? '',
    {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false, autoRefreshToken: false }
    }
  );
}

// Main handler function that processes the validated request
async function handleRequest(context: HandlerContext): Promise<Response> {
  const { userId, signal, application: appData, userClient } = context;
  console.log('Processing report generation for user:', userId);

  try {
    if (!appData.openai_thread_id || !appData.research_assistant_id) {
      throw new EdgeFunctionError(ERROR_CODES.INVALID_INPUT, 'Research not initialized');
    }

    if (appData.description !== null) {
      assertResearchTextWithinLimit(appData.description, 'Application description');
    }

    // Get all interactions in chronological order
    const { data: interactions, error: intError } = await userClient
      .from('grant_application_deep_research')
      .select('interaction_type, content, created_at')
      .eq('grant_application_id', appData.id)
      .order('created_at', { ascending: true })
      .limit(MAX_RESEARCH_HISTORY_ROWS + 1);

    if (intError) {
      throw new EdgeFunctionError(ERROR_CODES.DB_ERROR, 'Failed to get interactions', intError);
    }

    if (interactions.length > MAX_RESEARCH_HISTORY_ROWS) {
      throw new EdgeFunctionError(
        ERROR_CODES.INVALID_INPUT,
        `Research history exceeds ${MAX_RESEARCH_HISTORY_ROWS} interactions`,
        { limit_rows: MAX_RESEARCH_HISTORY_ROWS },
        413
      );
    }

    let historyBytes = 0;
    for (const interaction of interactions) {
      assertResearchTextWithinLimit(interaction.content, 'Research interaction');
      historyBytes += researchTextBytes(interaction.content, MAX_RESEARCH_PROMPT_BYTES);
      if (historyBytes > MAX_RESEARCH_PROMPT_BYTES) {
        throw tooLarge('Research history', MAX_RESEARCH_PROMPT_BYTES);
      }
    }

    // Create report generation prompt
    const reportPrompt = `Based on our conversation about the grant, please generate a comprehensive report that provides ACTUAL CONTENT to fill in the gaps in the grant application. Don't give advice on how to improve - instead, provide ready-to-use text that can be directly copied into the grant application.

The report should:
1. Use information from our conversation
2. Elaborate with additional details where necessary
3. Present content organized by standard grant sections
4. Provide fully-formed, detailed paragraphs ready for inclusion in the grant

# GRANT APPLICATION CONTENT

## Methodology
[Provide detailed methodology text based on the conversation, addressing questions about methods, controls, confounding variables, etc. Include specific procedures, techniques, and approaches.]

## Preliminary Data
[Provide content describing the preliminary data, how it supports feasibility, and its relevance to the proposed work. Elaborate on existing pilot studies or preliminary results.]

## Significance and Impact
[Provide detailed text explaining the significance of the work, potential applications, and broader impacts on the field and society.]

## Technical Approach
[Provide specific technical details, including justification for chosen methods, alternative approaches considered, and contingency plans.]

## Resources and Timeline
[Provide concrete timeline details, resource allocation information, and personnel/equipment requirements.]

Note: This report should directly provide the CONTENT to fill in the application, not advice about what content to include. The goal is to generate text that can be copied directly into the grant application.

Here is the information to base your report on:

Application Description:
${appData.description}

Interaction History:
${interactions.map(int => `
[${int.interaction_type.toUpperCase()} - ${new Date(int.created_at).toISOString()}]
${int.content}
`).join('\n\n')}`;

    assertResearchTextWithinLimit(reportPrompt, 'Research report prompt', MAX_RESEARCH_PROMPT_BYTES);

    // Send report generation request to OpenAI
    await addMessage(appData.openai_thread_id, reportPrompt);
    await runAssistantForOwner({ ownerId: userId, signal }, appData.openai_thread_id, appData.research_assistant_id);

    // Get assistant's response
    const messages = await getMessages(appData.openai_thread_id, { limit: 1, order: 'desc' });
    const reportMessage = messages.find((m: Message) => m.role === 'assistant');

    if (!reportMessage || reportMessage.content[0].type !== 'text') {
      throw new EdgeFunctionError(ERROR_CODES.AI_ERROR, 'Failed to generate report');
    }

    const report = reportMessage.content[0].text.value;

    // Update application status and store report as document
    const { data: updatedApp, error: updateError } = await supabase
      .from('grant_applications')
      .update({
        research_status: 'completed'
      })
      .eq('id', appData.id)
      .eq('user_id', userId)
      .select('id')
      .maybeSingle();

    if (updateError) {
      throw new EdgeFunctionError(ERROR_CODES.DB_ERROR, 'Failed to update application', updateError);
    }
    if (!updatedApp) {
      throw new EdgeFunctionError(ERROR_CODES.NOT_FOUND, 'Application not found', undefined, 404);
    }

    // Generate UUID for the document
    const documentId = crypto.randomUUID();
    const filePath = `${appData.id}/${documentId}.md`;

    // Store report as document
    const { error: storageError } = await userClient.storage
      .from('grant-attachments')
      .upload(
        filePath,
        report,
        { contentType: 'text/markdown', upsert: false }
      );

    if (storageError) {
      throw new EdgeFunctionError(ERROR_CODES.STORAGE_ERROR, 'Failed to store report document', storageError);
    }

    // Create document record
    const { error: docError } = await supabase
      .from('grant_application_documents')
      .upsert({
        id: documentId,
        grant_application_id: appData.id,
        file_name: 'deep_research.md',
        file_type: 'md',
        file_path: filePath,
        vectorization_status: 'pending'
      });

    if (docError) {
      throw new EdgeFunctionError(ERROR_CODES.DB_ERROR, 'Failed to create document record', docError);
    }

    // Queue document for processing
    try {
      console.log(`Queuing document ${documentId} for processing...`);
      const { error: queueError } = await supabase
        .rpc('queue_document_for_processing', {
          p_document_id: documentId,
          p_document_type: 'application'
        });

      if (queueError) {
        console.error('Failed to queue document for processing:', queueError);
        console.log('Continuing without document processing...');
      } else {
        console.log('Document successfully queued for processing');
      }
    } catch (queueError) {
      console.error('Error queuing document for processing:', queueError);
      console.log('Continuing without document processing...');
    }

    // Mark all interactions as having generated report
    const { error: markError } = await supabase
      .from('grant_application_deep_research')
      .update({ has_generated_report: true })
      .eq('grant_application_id', appData.id);

    if (markError) {
      throw new EdgeFunctionError(ERROR_CODES.DB_ERROR, 'Failed to mark interactions', markError);
    }

    return new Response(
      JSON.stringify({
        success: true,
        message: 'Report generated successfully'
      }),
      {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 200
      }
    );

  } catch (error) {
    console.error('Error in deep-research-report:', error);
    return handleError(error, { headers: corsHeaders });
  }
}

// Main entry point
Deno.serve(async (req) => {
  console.log('Received request:', req.method, req.url);
  
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    // Validate request method
    if (req.method !== 'POST') {
      throw new EdgeFunctionError(ERROR_CODES.INVALID_INPUT, 'Method not allowed');
    }

    // Get auth header
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      throw new EdgeFunctionError(ERROR_CODES.AUTH_ERROR, 'No authorization header');
    }

    // Parse request body
    const body: RequestBody = await req.json();
    if (!body.application_id) {
      throw new EdgeFunctionError(ERROR_CODES.INVALID_INPUT, 'No application ID provided');
    }

    // Bind the application once, through the caller's own session, and act only
    // on that row. The report upload stays on this client so the storage policy
    // applies; the status update stays filtered by user id and must match a row.
    const userId = await validateUserSession(authHeader);
    const userClient = createUserClient(authHeader);
    const application = await getOwnedApplication<OwnedApplication>(
      userId,
      body.application_id,
      'id, openai_thread_id, research_assistant_id, description',
      userClient
    );
    assertGrantDescriptionLength(application.description);

    // Process the request with validated data
    return await handleRequest({ userId, signal: req.signal, application, userClient });

  } catch (error) {
    console.error('Error in deep-research-report:', error);
    return handleError(error, { headers: corsHeaders });
  }
}); 