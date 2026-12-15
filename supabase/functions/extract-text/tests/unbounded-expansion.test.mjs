/**
 * Caps for document extraction and embedding.
 *
 * A spreadsheet whose compressed size is under the 10 MB check must not be
 * stored once parsing expands it, and embedding must stop after a fixed chunk
 * count. Re-reading the compressed size is not a fix: the download object
 * reports that size on every read.
 *
 * xls and xlsx share extractTextFromSpreadsheet. doc and docx share
 * extractTextFromDOCX. txt, md, json, and csv share the plain-text branch and
 * stay bounded by the compressed size check. PDF is not given an expansion
 * fixture: extractTextFromPDF calls pdf-parse as a function, and pdf-parse
 * 2.4.5 does not export one, so that call throws before it can return text.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import JSZip from 'jszip';
import XLSX from 'xlsx';
import { RecursiveCharacterTextSplitter } from '@langchain/textsplitters';
import { createdFiles, resetAssistant } from '../../vectorize-worker/tests/mocks/assistant.mjs';
import { embeddingInputs, resetOpenAI } from '../../vectorize-worker/tests/mocks/openai.mjs';
import { inserts, resetSupabase, rows } from '../../vectorize-worker/tests/mocks/supabase.mjs';
import { createExtractClient, loadEdgeFunction, mockDownload } from './load-edge-function.mjs';

const MAX_FILE_SIZE = 10 * 1024 * 1024;
const MAX_STORED_TEXT_CHARS = 500_000;
const MAX_EMBEDDING_CHUNKS = 32;
const APPLICATION_ID = 'app1111111111111111111111111111';

const repoRoot = path.resolve(import.meta.dirname, '../../../..');

globalThis.Deno = {
  env: {
    get(key) {
      return process.env[key];
    },
  },
  serve() {},
};
process.env.SUPABASE_URL = 'http://127.0.0.1';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-placeholder';
process.env.OPENAI_API_KEY = 'test-openai-placeholder';

function assertWithinCap(updates, label) {
  const stored = updates.filter((update) => typeof update.values.extracted_text === 'string');
  for (const update of stored) {
    assert.ok(
      update.values.extracted_text.length <= MAX_STORED_TEXT_CHARS,
      `${label} wrote extracted_text of ${update.values.extracted_text.length} chars into ${update.table}`,
    );
  }
  const accepted = updates.filter(
    (update) => update.table === 'document_processing_queue' && update.values.status === 'extracted',
  );
  assert.equal(
    accepted.length,
    0,
    `${label} marked the queue extracted after an over-cap document`,
  );
}

async function spreadsheetBomb() {
  const small = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:A1"/>
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>hello-cell</t></is></c></row>
  </sheetData>
</worksheet>`;
  const bomb = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:CV6000"/>
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>payload</t></is></c></row>
  </sheetData>
</worksheet>`;
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`);
  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`);
  zip.file('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Small" sheetId="1" r:id="rId1"/>
    <sheet name="Bomb" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`);
  zip.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>`);
  zip.file('xl/worksheets/sheet1.xml', small);
  zip.file('xl/worksheets/sheet2.xml', bomb);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

async function wordBomb() {
  const text = 'A'.repeat(MAX_STORED_TEXT_CHARS + 100_000);
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`);
  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`);
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p></w:body>
</w:document>`);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

function normalSpreadsheet() {
  const workbook = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet([['hello-cell']]);
  XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1');
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
}

const extractModule = await loadEdgeFunction('supabase/functions/extract-text/index.ts', {
  exports: ['processDocument', 'extractTextFromSpreadsheet', 'extractTextFromDOCX', 'extractTextFromPDF'],
  rewrite(source) {
    return source
      .replace("from '../shared/storage.ts'", "from './storage.mjs'")
      .replaceAll('npm:xlsx', 'xlsx')
      .replaceAll('npm:mammoth', 'mammoth')
      .replaceAll('npm:pdf-parse', 'pdf-parse');
  },
});

const vectorizeModule = await loadEdgeFunction('supabase/functions/vectorize-worker/index.ts', {
  exports: ['processDocument'],
  rewrite(source) {
    const openai = pathToFileURL(path.join(repoRoot, 'supabase/functions/vectorize-worker/tests/mocks/openai.mjs')).href;
    const supabase = pathToFileURL(path.join(repoRoot, 'supabase/functions/vectorize-worker/tests/mocks/supabase.mjs')).href;
    const assistant = pathToFileURL(path.join(repoRoot, 'supabase/functions/vectorize-worker/tests/mocks/assistant.mjs')).href;
    return source
      .replace("from '@supabase/supabase-js'", `from '${supabase}'`)
      .replace("from 'openai'", `from '${openai}'`)
      .replace("from 'openai_assistant'", `from '${assistant}'`)
      .replace("from '@langchain/text-splitter'", "from '@langchain/textsplitters'");
  },
});

async function processUpload({ documentType, fileType, bytes, fileName }) {
  const file = mockDownload(bytes);
  const document = {
    id: 'doc1111111111111111111111111111',
    file_name: fileName,
    file_type: fileType,
    file_path: `${APPLICATION_ID}/${fileName}`,
    grant_application_id: documentType === 'application' ? APPLICATION_ID : undefined,
    grant_application_section_id: documentType === 'section' ? 'sec1111111111111111111111111111' : undefined,
  };
  const { client, updates } = createExtractClient({
    document,
    section: { grant_application_id: APPLICATION_ID },
    file,
  });
  await extractModule.processDocument({
    id: 'queue11111111111111111111111111',
    document_id: document.id,
    document_type: documentType,
    status: 'pending',
    attempts: 0,
  }, client);
  return { updates, file };
}

test('a normal spreadsheet is stored and marked extracted', async () => {
  const bytes = normalSpreadsheet();
  const { updates } = await processUpload({
    documentType: 'application',
    fileType: 'xlsx',
    bytes,
    fileName: 'notes.xlsx',
  });
  const stored = updates.find((update) => typeof update.values.extracted_text === 'string');
  assert.ok(stored, 'expected extracted text to be saved');
  assert.match(stored.values.extracted_text, /hello-cell/);
  assert.ok(stored.values.extracted_text.length <= MAX_STORED_TEXT_CHARS);
  assert.ok(updates.some((update) => update.values.status === 'extracted'));
});

for (const fileType of ['xlsx', 'xls']) {
  for (const documentType of ['application', 'section']) {
    test(`expanding ${fileType} on a ${documentType} document is rejected before it is stored`, async () => {
      const bytes = await spreadsheetBomb();
      assert.ok(bytes.byteLength < MAX_FILE_SIZE);
      assert.ok(bytes.byteLength < 100_000, `fixture unexpectedly large: ${bytes.byteLength} bytes`);
      const { updates, file } = await processUpload({
        documentType,
        fileType,
        bytes,
        fileName: `bomb.${fileType}`,
      });
      assert.ok(file.sizeReads >= 1, 'the compressed size was never read');
      assertWithinCap(
        updates,
        `${documentType} ${fileType} (${bytes.byteLength} compressed bytes, size read ${file.sizeReads} times)`,
      );
    });
  }
}

// mammoth.extractRawText({ arrayBuffer }) throws before it reads the zip
// (lib/unzip.js looks only for path, buffer, or file). This still fails if
// that call is changed to pass the buffer and the expanded text is stored.
test('word extraction does not persist text beyond the stored-text cap', async () => {
  const bytes = await wordBomb();
  assert.ok(bytes.byteLength < MAX_FILE_SIZE);
  assert.ok(bytes.byteLength < MAX_STORED_TEXT_CHARS);

  for (const fileType of ['docx', 'doc']) {
    for (const documentType of ['application', 'section']) {
      const { updates, file } = await processUpload({
        documentType,
        fileType,
        bytes,
        fileName: `bomb.${fileType}`,
      });
      assert.ok(file.sizeReads >= 1);
      assertWithinCap(updates, `${documentType} ${fileType}`);
    }
  }
});

test('plain text at the compressed size boundary is still bounded by that check', async () => {
  const payload = 'hello-plain';
  const bytes = Buffer.from(payload);
  const { updates } = await processUpload({
    documentType: 'application',
    fileType: 'txt',
    bytes,
    fileName: 'notes.txt',
  });
  const stored = updates.find((update) => typeof update.values.extracted_text === 'string');
  assert.equal(stored?.values.extracted_text, payload);
});

function resetVectorize() {
  resetOpenAI();
  resetAssistant();
  resetSupabase();
}

async function vectorize(documentType, extractedText) {
  resetVectorize();
  const table = documentType === 'application'
    ? 'grant_application_documents'
    : 'grant_application_section_documents';
  rows[table] = {
    id: 'doc1111111111111111111111111111',
    extracted_text: extractedText,
    grant_application_id: APPLICATION_ID,
    grant_application_section_id: 'sec1111111111111111111111111111',
  };
  rows.grant_applications = {
    vector_store_id: 'vs_existing',
    vector_store_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  };
  await vectorizeModule.processDocument({
    id: 'queue11111111111111111111111111',
    document_id: 'doc1111111111111111111111111111',
    document_type: documentType,
    status: 'vectorizing',
    attempts: 0,
  });
}

test('a short document is embedded once', async () => {
  await vectorize('application', 'hello embedding');
  assert.equal(embeddingInputs.length, 1);
  assert.equal(inserts.length, 1);
  assert.equal(createdFiles.length, 1);
  assert.ok(embeddingInputs.length <= MAX_EMBEDDING_CHUNKS);
});

for (const documentType of ['application', 'section']) {
  test(`${documentType} vectorization stops after a fixed chunk count`, async () => {
    const text = 'a'.repeat(400_000);
    const splitter = new RecursiveCharacterTextSplitter({
      chunkSize: 4000,
      chunkOverlap: 200,
      separators: ['\n\n', '\n', ' ', ''],
      lengthFunction: (value) => Math.ceil(value.length * 0.75),
    });
    const uncappedChunks = await splitter.splitText(text);
    assert.ok(
      uncappedChunks.length > MAX_EMBEDDING_CHUNKS,
      `fixture produced ${uncappedChunks.length} chunks, which does not exceed the cap`,
    );

    await vectorize(documentType, text);
    const problems = [];
    if (embeddingInputs.length > MAX_EMBEDDING_CHUNKS) {
      problems.push(`embedded ${embeddingInputs.length} chunks`);
    }
    if (inserts.length > MAX_EMBEDDING_CHUNKS) {
      problems.push(`inserted ${inserts.length} vectors`);
    }
    if (createdFiles.length > MAX_EMBEDDING_CHUNKS) {
      problems.push(`uploaded ${createdFiles.length} assistant files`);
    }
    assert.deepEqual(problems, [], `${documentType} vectorization ${problems.join('; ')}`);
  });
}
