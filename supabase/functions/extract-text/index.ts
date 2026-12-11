import { createClient } from '@supabase/supabase-js'
import { isPathInApplication } from '../shared/storage.ts'

// Constants
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
const MAX_UNCOMPRESSED_SIZE = 50 * 1024 * 1024; // total inflated size of all zip entries
const MAX_ZIP_ENTRIES = 1000;
const MAX_SPREADSHEET_CELLS = 200_000;
const MAX_STORED_TEXT_CHARS = 500_000;
const INFLATE_SLICE_SIZE = 4096;
const MAX_RETRIES = 3;
const BATCH_SIZE = 5;

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
const CFB_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const ZIP_LOCAL_HEADER = 0x04034b50;
const ZIP_CENTRAL_HEADER = 0x02014b50;
const ZIP_END_OF_CENTRAL_DIRECTORY = 0x06054b50;

// Thrown for files that exceed a limit or use an unsupported format. Retrying
// cannot change the outcome, so these fail the queue item immediately.
class DocumentRejectedError extends Error {}

// Initialize Supabase client with auth header from request
function getSupabaseClient(req: Request) {
  const authHeader = req.headers.get('Authorization');
  if (!authHeader) {
    throw new Error('Missing Authorization header');
  }
  
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  if (!supabaseUrl) {
    throw new Error('Missing SUPABASE_URL environment variable');
  }

  return createClient(
    supabaseUrl,
    authHeader.replace('Bearer ', ''),
    {
      auth: {
        persistSession: false,
        autoRefreshToken: false
      }
    }
  );
}

interface QueueItem {
  id: string;
  document_id: string;
  document_type: 'application' | 'section';
  status: string;
  attempts: number;
}

interface Document {
  id: string;
  file_name: string;
  file_type: string;
  file_path: string;
  grant_application_id?: string;
  grant_application_section_id?: string;
}

async function getDocumentApplicationId(
  doc: Document,
  documentType: QueueItem['document_type'],
  supabase: any
): Promise<string | null> {
  if (documentType === 'application') {
    return doc.grant_application_id ?? null;
  }

  const { data: section, error } = await supabase
    .from('grant_application_section')
    .select('grant_application_id')
    .eq('id', doc.grant_application_section_id)
    .single();

  if (error || !section) {
    throw new Error(`Document section not found: ${error?.message}`);
  }
  return section.grant_application_id;
}

function startsWith(bytes: Uint8Array, magic: number[]): boolean {
  return magic.every((value, index) => bytes[index] === value);
}

function findEndOfCentralDirectory(bytes: Uint8Array, view: DataView): number {
  // xlsx and JSZip both use the last signature in the file, so match that
  for (let i = bytes.length - 4; i >= 0; i--) {
    if (bytes[i] === 0x50 && view.getUint32(i, true) === ZIP_END_OF_CENTRAL_DIRECTORY) {
      return i;
    }
  }
  return -1;
}

async function inflatedSize(data: Uint8Array, limit: number): Promise<number> {
  const stream = new DecompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  // Small slices keep the output of a single write bounded, so a high ratio
  // entry is abandoned close to the limit instead of being fully inflated.
  const feeding = (async () => {
    for (let offset = 0; offset < data.length; offset += INFLATE_SLICE_SIZE) {
      await writer.write(data.slice(offset, offset + INFLATE_SLICE_SIZE));
    }
    await writer.close();
  })();
  feeding.catch(() => {});

  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) return size;
    }
    await feeding;
    return size;
  } catch {
    throw new DocumentRejectedError('Archive contains a corrupt compressed entry');
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/**
 * Walks the zip central directory and inflates every entry, refusing the
 * archive before a parser sees it if the real uncompressed total is over the
 * limit. Declared sizes are not trusted: xlsx pre-allocates the local header's
 * size and both xlsx and JSZip inflate whatever the stream actually holds.
 * Returns the entry names.
 */
async function assertZipWithinLimits(bytes: Uint8Array): Promise<string[]> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const invalid = () => new DocumentRejectedError('Unsupported or malformed archive');

  const eocd = findEndOfCentralDirectory(bytes, view);
  if (eocd < 0 || eocd + 22 > bytes.length) throw invalid();

  const diskNumber = view.getUint16(eocd + 4, true);
  const centralDirectoryDisk = view.getUint16(eocd + 6, true);
  const entriesOnDisk = view.getUint16(eocd + 8, true);
  const totalEntries = view.getUint16(eocd + 10, true);
  const centralDirectorySize = view.getUint32(eocd + 12, true);
  const centralDirectoryOffset = view.getUint32(eocd + 16, true);

  if (diskNumber !== 0 || centralDirectoryDisk !== 0 || entriesOnDisk !== totalEntries) throw invalid();
  if (centralDirectoryOffset + centralDirectorySize !== eocd) throw invalid();
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new DocumentRejectedError(`Archive has more than ${MAX_ZIP_ENTRIES} entries`);
  }

  const names: string[] = [];
  const decoder = new TextDecoder();
  let declaredTotal = 0;
  let position = centralDirectoryOffset;

  for (let entry = 0; entry < totalEntries; entry++) {
    if (position + 46 > eocd || view.getUint32(position, true) !== ZIP_CENTRAL_HEADER) throw invalid();
    const flags = view.getUint16(position + 8, true);
    const method = view.getUint16(position + 10, true);
    const compressedSize = view.getUint32(position + 20, true);
    const uncompressedSize = view.getUint32(position + 24, true);
    const nameLength = view.getUint16(position + 28, true);
    const extraLength = view.getUint16(position + 30, true);
    const commentLength = view.getUint16(position + 32, true);
    const localOffset = view.getUint32(position + 42, true);
    const nameEnd = position + 46 + nameLength;
    if (nameEnd > eocd) throw invalid();
    names.push(decoder.decode(bytes.subarray(position + 46, nameEnd)));
    position = nameEnd + extraLength + commentLength;
    if (position > eocd) throw invalid();

    if (flags & 0x1) throw new DocumentRejectedError('Encrypted archives are not supported');
    if (method !== 0 && method !== 8) throw invalid();

    if (localOffset + 30 > centralDirectoryOffset || view.getUint32(localOffset, true) !== ZIP_LOCAL_HEADER) {
      throw invalid();
    }
    const localFlags = view.getUint16(localOffset + 6, true);
    const localMethod = view.getUint16(localOffset + 8, true);
    const localCompressedSize = view.getUint32(localOffset + 18, true);
    const localUncompressedSize = view.getUint32(localOffset + 22, true);
    const dataStart = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > centralDirectoryOffset || localMethod !== method) throw invalid();

    // With a data descriptor (bit 3) the local sizes may be zero
    const deferredSizes = (localFlags & 0x8) !== 0;
    const sizesMatch = localCompressedSize === compressedSize && localUncompressedSize === uncompressedSize;
    const sizesDeferred = deferredSizes && localCompressedSize === 0 && localUncompressedSize === 0;
    if (!sizesMatch && !sizesDeferred) throw invalid();

    declaredTotal += uncompressedSize;
    if (declaredTotal > MAX_UNCOMPRESSED_SIZE) {
      throw new DocumentRejectedError(`Archive expands beyond ${MAX_UNCOMPRESSED_SIZE} bytes`);
    }

    // The declared total is capped above, so stopping each entry just past
    // its declared size bounds the real output by the same limit
    const actualSize = method === 0
      ? compressedSize
      : await inflatedSize(bytes.subarray(dataStart, dataEnd), uncompressedSize);
    if (actualSize !== uncompressedSize) throw invalid();
  }

  if (position !== eocd) throw invalid();
  return names;
}

function textLimitError(): DocumentRejectedError {
  return new DocumentRejectedError(`Extracted text exceeds limit of ${MAX_STORED_TEXT_CHARS} characters`);
}

// Simplified text extraction functions with dynamic imports
async function extractTextFromPDF(arrayBuffer: ArrayBuffer): Promise<string> {
  const { PDFParse } = await import('npm:pdf-parse@2.4.5');
  const parser = new PDFParse({ data: new Uint8Array(arrayBuffer) });
  try {
    const result = await parser.getText({ pageJoiner: '' });
    return result.text;
  } finally {
    await parser.destroy();
  }
}

async function extractTextFromDOCX(arrayBuffer: ArrayBuffer): Promise<string> {
  const bytes = new Uint8Array(arrayBuffer);
  if (!startsWith(bytes, ZIP_MAGIC)) {
    throw new DocumentRejectedError('Unsupported Word format');
  }
  await assertZipWithinLimits(bytes);

  const { default: mammoth } = await import('npm:mammoth@1.13.1');
  const result = await mammoth.extractRawText({ arrayBuffer });
  return result.value;
}

function csvField(XLSX: any, cell: any): string {
  if (!cell) return '';
  let text: string;
  if (cell.v != null) text = String(XLSX.utils.format_cell(cell));
  else if (cell.f != null && !cell.F) text = `=${cell.f}`;
  else return '';
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// xlsx picks its parser from the file contents, not the extension. Its ODS
// and Numbers readers expand repeated cells during parsing, so only OOXML
// workbooks and legacy BIFF (.xls) files are handed to it.
async function assertSupportedSpreadsheet(bytes: Uint8Array): Promise<void> {
  if (startsWith(bytes, ZIP_MAGIC)) {
    const names = (await assertZipWithinLimits(bytes))
      .map(name => name.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase());
    const basenames = names.map(name => name.slice(name.lastIndexOf('/') + 1));
    const foreignPackage = basenames.some(name =>
      name === 'manifest.xml' || name === 'objectdata.xml' || name.endsWith('.iwa')
    );
    if (foreignPackage || !names.includes('[content_types].xml')) {
      throw new DocumentRejectedError('Unsupported spreadsheet format');
    }
    return;
  }
  const isBiff = startsWith(bytes, CFB_MAGIC) || (bytes[0] === 0x09 && bytes[1] <= 0x08);
  if (!isBiff) {
    throw new DocumentRejectedError('Unsupported spreadsheet format');
  }
}

// The edge runtime serves every request from one reused isolate, so a parser
// write to a built-in prototype would leak into later documents. Parsing is
// synchronous, so restoring these right after it returns means no other job
// can observe a change.
const GUARDED_PROTOTYPES: object[] = [Object.prototype, Array.prototype, Function.prototype];

type PrototypeSnapshot = Record<PropertyKey, PropertyDescriptor>;

function snapshotPrototypes(): PrototypeSnapshot[] {
  return GUARDED_PROTOTYPES.map(proto => {
    const saved: PrototypeSnapshot = Object.create(null);
    for (const key of Reflect.ownKeys(proto)) {
      // Null-prototype descriptors cannot inherit a polluted `get` or `value`
      saved[key] = Object.setPrototypeOf(Object.getOwnPropertyDescriptor(proto, key)!, null);
    }
    return saved;
  });
}

function sameDescriptor(a: PropertyDescriptor, b: PropertyDescriptor): boolean {
  return a.value === b.value && a.get === b.get && a.set === b.set &&
    a.writable === b.writable && a.enumerable === b.enumerable && a.configurable === b.configurable;
}

// Returns true if any prototype had been changed
function restorePrototypes(snapshots: PrototypeSnapshot[]): boolean {
  let changed = false;
  for (let i = 0; i < GUARDED_PROTOTYPES.length; i++) {
    const proto = GUARDED_PROTOTYPES[i];
    const saved = snapshots[i];
    // Delete additions before redefining anything, since an added key such as
    // `get` would otherwise be inherited by the descriptors passed below
    for (const key of Reflect.ownKeys(proto)) {
      if (!Object.hasOwn(saved, key)) {
        Reflect.deleteProperty(proto, key);
        changed = true;
      }
    }
    for (const key of Reflect.ownKeys(saved)) {
      const current = Object.getOwnPropertyDescriptor(proto, key);
      if (!current || !sameDescriptor(current, saved[key])) {
        Object.defineProperty(proto, key, saved[key]);
        changed = true;
      }
    }
  }
  return changed;
}

async function extractTextFromSpreadsheet(arrayBuffer: ArrayBuffer): Promise<string> {
  const bytes = new Uint8Array(arrayBuffer);
  await assertSupportedSpreadsheet(bytes);

  // SheetJS publishes releases after 0.18.5 only on its own CDN, not npm.
  // 0.19.3 fixes prototype pollution and 0.20.2 fixes a ReDoS during read.
  const [{ default: XLSX }, cptable] = await Promise.all([
    import('https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs'),
    import('https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/cpexcel.full.mjs'),
  ]);
  XLSX.set_cptable(cptable);

  const prototypes = snapshotPrototypes();
  let workbook;
  try {
    workbook = XLSX.read(bytes);
  } finally {
    if (restorePrototypes(prototypes)) {
      // deno-lint-ignore no-unsafe-finally
      throw new DocumentRejectedError('Spreadsheet modified shared prototypes while parsing');
    }
  }

  // The CSV walks every cell in each sheet's declared range, which a tiny
  // file can set to the whole grid, so size it before generating anything
  const sheets = workbook.SheetNames.map((name: string) => {
    const sheet = workbook.Sheets[name];
    const ref = sheet?.['!ref'];
    const range = ref ? XLSX.utils.decode_range(ref) : null;
    return { name, sheet, range };
  });
  let cellCount = 0;
  for (const { range } of sheets) {
    if (!range) continue;
    const rows = range.e.r - range.s.r + 1;
    const cols = range.e.c - range.s.c + 1;
    if (!Number.isSafeInteger(rows) || !Number.isSafeInteger(cols)) {
      throw new DocumentRejectedError('Spreadsheet has an invalid range');
    }
    cellCount += Math.max(0, rows) * Math.max(0, cols);
  }
  if (cellCount > MAX_SPREADSHEET_CELLS) {
    throw new DocumentRejectedError(`Spreadsheet exceeds limit of ${MAX_SPREADSHEET_CELLS} cells`);
  }

  // Many cells can reference one large shared string, so the length is
  // checked per cell rather than after the text is assembled
  const parts: string[] = [];
  let length = 0;
  const append = (part: string) => {
    length += part.length;
    if (length > MAX_STORED_TEXT_CHARS) throw textLimitError();
    parts.push(part);
  };

  sheets.forEach(({ name, sheet, range }: { name: string; sheet: any; range: any }, index: number) => {
    append(`${index > 0 ? '\n\n' : ''}Sheet ${name}:\n`);
    if (!range) return;
    const dense = Array.isArray(sheet);
    for (let r = range.s.r; r <= range.e.r; r++) {
      const fields: string[] = [];
      for (let c = range.s.c; c <= range.e.c; c++) {
        const cell = dense ? sheet[r]?.[c] : sheet[XLSX.utils.encode_cell({ r, c })];
        const field = csvField(XLSX, cell);
        length += field.length + 1;
        if (length > MAX_STORED_TEXT_CHARS) throw textLimitError();
        fields.push(field);
      }
      parts.push(`${r > range.s.r ? '\n' : ''}${fields.join(',')}`);
    }
  });

  return parts.join('');
}

async function processDocument(queueItem: QueueItem, supabase: any): Promise<void> {
  const { document_id, document_type } = queueItem;
  
  try {
    // Update queue status to extracting
    await supabase
      .from('document_processing_queue')
      .update({ 
        status: 'extracting',
        updated_at: new Date().toISOString()
      })
      .eq('id', queueItem.id);

    // Get document details
    const table = document_type === 'application' 
      ? 'grant_application_documents' 
      : 'grant_application_section_documents';
    
    const { data: doc, error: docError } = await supabase
      .from(table)
      .select('*')
      .eq('id', document_id)
      .single();

    if (docError || !doc) {
      throw new Error(`Document not found: ${docError?.message}`);
    }

    const applicationId = await getDocumentApplicationId(doc, document_type, supabase);

    // This function is invoked with the service role key, which bypasses storage
    // policies, so only read objects in the folder of the document's own application
    if (!isPathInApplication(doc.file_path, applicationId)) {
      throw new Error('Document path is outside its application');
    }

    // Download file from storage
    const { data: fileData, error: downloadError } = await supabase.storage
      .from('grant-attachments')
      .download(doc.file_path);

    if (downloadError) throw downloadError;
    if (fileData.size > MAX_FILE_SIZE) {
      throw new Error(`File size exceeds limit of ${MAX_FILE_SIZE} bytes`);
    }

    // Extract text based on file type
    const arrayBuffer = await fileData.arrayBuffer();
    let text: string;
    
    const fileType = doc.file_type.toLowerCase();
    switch (fileType) {
      case 'pdf':
        text = await extractTextFromPDF(arrayBuffer);
        break;
      case 'docx':
      case 'doc':
        text = await extractTextFromDOCX(arrayBuffer);
        break;
      case 'xlsx':
      case 'xls':
        text = await extractTextFromSpreadsheet(arrayBuffer);
        break;
      case 'txt':
      case 'md':
      case 'json':
      case 'csv':
        text = await fileData.text();
        break;
      default:
        throw new Error(`Unsupported file type: ${fileType}`);
    }

    if (text.length > MAX_STORED_TEXT_CHARS) {
      throw textLimitError();
    }

    // Compressed formats can expand past the file size; extracted_text is
    // held to the same limit by a CHECK constraint. Reject it immediately,
    // the same way the other extraction limits do.
    if (new TextEncoder().encode(text).length > MAX_FILE_SIZE) {
      throw new DocumentRejectedError(`Extracted text exceeds limit of ${MAX_FILE_SIZE} bytes`);
    }

    // Update document with extracted text
    const { error: updateError } = await supabase
      .from(table)
      .update({
        extracted_text: text,
        vectorization_status: 'extracted',
        vectorization_error: null,
        last_vectorized_at: new Date().toISOString()
      })
      .eq('id', document_id);

    if (updateError) throw updateError;

    // Update queue status to extracted
    await supabase
      .from('document_processing_queue')
      .update({
        status: 'extracted',
        error: null,
        updated_at: new Date().toISOString()
      })
      .eq('id', queueItem.id);

    // Log success
    await supabase.rpc('log_processing_event', {
      p_document_id: document_id,
      p_document_type: document_type,
      p_event: 'Text extraction completed',
      p_details: { file_type: fileType }
    });

  } catch (error) {
    console.error(`Error processing document ${document_id}:`, error);

    // Increment attempts and update status
    const newStatus = error instanceof DocumentRejectedError || queueItem.attempts + 1 >= MAX_RETRIES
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
      .eq('id', queueItem.id);

    // Update document status
    const table = document_type === 'application' 
      ? 'grant_application_documents' 
      : 'grant_application_section_documents';

    await supabase
      .from(table)
      .update({
        vectorization_status: 'failed',
        vectorization_error: error instanceof Error ? error.message : 'Unknown error'
      })
      .eq('id', document_id);

    // Log error
    await supabase.rpc('log_processing_event', {
      p_document_id: document_id,
      p_document_type: document_type,
      p_event: 'Text extraction failed',
      p_details: { 
        error: error instanceof Error ? error.message : 'Unknown error',
        attempts: queueItem.attempts + 1
      }
    });
  }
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

  try {
    const body = await req.json();
    console.log('Received request body:', body);
    
    // Validate request payload
    if (!body.id || !body.document_id || !body.document_type || !body.status) {
      throw new Error('Missing required fields: id, document_id, document_type, status');
    }

    // Only process documents in 'pending' status
    if (body.status !== 'pending') {
      return new Response(
        JSON.stringify({ 
          message: `Skipping document ${body.document_id} with status ${body.status}`,
          document_id: body.document_id,
          success: true
        }),
        { 
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          status: 200
        }
      );
    }

    const supabase = getSupabaseClient(req);
    console.log('Supabase client initialized');

    const queueItem: QueueItem = {
      id: body.id,
      document_id: body.document_id,
      document_type: body.document_type,
      status: body.status,
      attempts: body.attempts || 0
    };

    // Process the document
    await processDocument(queueItem, supabase);

    return new Response(
      JSON.stringify({ 
        message: 'Text extraction completed',
        document_id: body.document_id,
        success: true
      }),
      { 
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 200
      }
    );
  } catch (error) {
    console.error('Error in edge function:', error);
    
    return new Response(
      JSON.stringify({
        error: error instanceof Error ? error.message : 'Unknown error occurred',
        success: false
      }),
      { 
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 500
      }
    );
  }
}); 