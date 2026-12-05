// Fails while document extraction parses a spreadsheet before the cell cap and
// leaves an own property on Object.prototype. Run from the repository root:
//
//   deno test --node-modules-dir=none --allow-net --allow-read --allow-write \
//     --config supabase/functions/deno.json \
//     supabase/functions/extract-text/tests/spreadsheet_parser_isolation_test.ts
//
// The edge runtime snapshot does not execute the Deno CLI bootstrap that
// deletes Object.prototype.__proto__ (denoland/deno v2.1.4
// runtime/js/99_main.js). This file restores that accessor when the runner is
// the Deno CLI, then calls the real processDocument function for both
// spreadsheet file types.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";

const ATTACKER_TEXT = "tenant-b-must-not-see-this";
const OTHER_APPLICANT_TEXT = "hello-from-other-applicant";
const APPLICATION_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_APPLICATION_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const SOURCE_URL = new URL("../index.ts", import.meta.url);
const STORAGE_URL = new URL("../shared/storage.ts", SOURCE_URL);

type FileType = "xls" | "xlsx";

interface QueueItem {
  id: string;
  document_id: string;
  document_type: "application";
  status: string;
  attempts: number;
}

interface RowUpdate {
  table: string;
  values: Record<string, unknown>;
}

interface ExtractionModule {
  processDocument: (queueItem: QueueItem, supabase: unknown) => Promise<void>;
}

let modulePromise: Promise<ExtractionModule> | null = null;
const prototypeBaseline = new Set<string>();

function installStandardProtoAccessor(): void {
  if (Object.getOwnPropertyDescriptor(Object.prototype, "__proto__")) return;
  Object.defineProperty(Object.prototype, "__proto__", {
    configurable: true,
    enumerable: false,
    get(this: object) {
      return Object.getPrototypeOf(this);
    },
    set(this: object, value: unknown) {
      if (value !== null && (typeof value !== "object")) return;
      Object.setPrototypeOf(this, value);
    },
  });
}

function prototypeNames(): string[] {
  return Object.getOwnPropertyNames(Object.prototype).sort();
}

function restorePrototype(): void {
  for (const name of Object.getOwnPropertyNames(Object.prototype)) {
    if (!prototypeBaseline.has(name)) {
      delete (Object.prototype as Record<string, unknown>)[name];
    }
  }
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (~crc) >>> 0;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u16(value: number): Uint8Array {
  const bytes = new Uint8Array(2);
  new DataView(bytes.buffer).setUint16(0, value, true);
  return bytes;
}

function u32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value >>> 0, true);
  return bytes;
}

function storedZip(entries: Array<[string, string]>): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const data = new TextEncoder().encode(text);
    const nameBytes = new TextEncoder().encode(name);
    const crc = crc32(data);
    const local = concat([
      u32(0x04034b50),
      u16(20),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(crc),
      u32(data.length),
      u32(data.length),
      u16(nameBytes.length),
      u16(0),
      nameBytes,
      data,
    ]);
    locals.push(local);
    centrals.push(concat([
      u32(0x02014b50),
      u16(20),
      u16(20),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(crc),
      u32(data.length),
      u32(data.length),
      u16(nameBytes.length),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(0),
      u32(offset),
      nameBytes,
    ]));
    offset += local.length;
  }
  const centralDirectory = concat(centrals);
  const end = concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(entries.length),
    u16(entries.length),
    u32(centralDirectory.length),
    u32(offset),
    u16(0),
  ]);
  return concat([...locals, centralDirectory, end]);
}

function workbook(cellText: string, commentRef: string, commentText: string): Uint8Array {
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/comments1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml"/></Types>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1"/><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${cellText}</t></is></c></row></sheetData></worksheet>`;
  const sheetRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="../comments1.xml"/></Relationships>`;
  const comments = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><authors><author>a</author></authors><commentList><comment ref="${commentRef}" authorId="0"><text><t>${commentText}</t></text></comment></commentList></comments>`;
  return storedZip([
    ["[Content_Types].xml", contentTypes],
    ["_rels/.rels", rootRels],
    ["xl/workbook.xml", workbookXml],
    ["xl/_rels/workbook.xml.rels", workbookRels],
    ["xl/worksheets/sheet1.xml", sheet],
    ["xl/worksheets/_rels/sheet1.xml.rels", sheetRels],
    ["xl/comments1.xml", comments],
  ]);
}

const maliciousWorkbook = workbook("hello", "__proto__", ATTACKER_TEXT);
const benignWorkbook = workbook(OTHER_APPLICANT_TEXT, "A1", "ordinary note");

function queueItem(documentId: string): QueueItem {
  return {
    id: `queue-${documentId}`,
    document_id: documentId,
    document_type: "application",
    status: "pending",
    attempts: 0,
  };
}

function client(bytes: Uint8Array, fileType: FileType, applicationId: string, updates: RowUpdate[]) {
  const filePath = `${applicationId}/book.${fileType}`;
  const document = {
    id: `doc-${applicationId}-${fileType}`,
    file_name: `book.${fileType}`,
    file_type: fileType,
    file_path: filePath,
    grant_application_id: applicationId,
  };
  return {
    from(table: string) {
      const state: { op?: string; values?: Record<string, unknown> } = {};
      const api = {
        update(values: Record<string, unknown>) {
          state.op = "update";
          state.values = values;
          return api;
        },
        select() {
          return api;
        },
        eq() {
          if (state.op === "update") {
            updates.push({ table, values: state.values ?? {} });
            return Promise.resolve({ error: null });
          }
          return api;
        },
        single() {
          return Promise.resolve({ data: document, error: null });
        },
      };
      return api;
    },
    storage: {
      from() {
        return {
          download: () => Promise.resolve({ data: new Blob([bytes]), error: null }),
        };
      },
    },
    rpc: () => Promise.resolve({ error: null }),
  };
}

async function loadExtractionModule(): Promise<ExtractionModule> {
  if (modulePromise) return modulePromise;
  modulePromise = (async () => {
    let source = await Deno.readTextFile(SOURCE_URL);
    if (!source.includes("from '../shared/storage.ts'")) {
      throw new Error("extract-text no longer imports shared storage from the expected path");
    }
    if (!source.includes("Deno.serve(async (req: Request) => {")) {
      throw new Error("extract-text entrypoint no longer matches the harness");
    }
    source = source.replace(
      "from '../shared/storage.ts'",
      `from ${JSON.stringify(STORAGE_URL.href)}`,
    );
    source = source.replace(
      "Deno.serve(async (req: Request) => {",
      "export async function handleRequest(req: Request) {",
    );
    const end = source.lastIndexOf("});");
    if (end < 0) throw new Error("extract-text serve call was not found");
    source = `${source.slice(0, end)}}${source.slice(end + 3)}\nexport { processDocument };\n`;
    const directory = await Deno.makeTempDir();
    const path = `${directory}/extract_text_under_test.ts`;
    await Deno.writeTextFile(path, source);
    return await import(path) as ExtractionModule;
  })();
  return modulePromise;
}

function extractedText(updates: RowUpdate[]): string | undefined {
  const update = updates.find((entry) => typeof entry.values.extracted_text === "string");
  return update?.values.extracted_text as string | undefined;
}

async function extract(bytes: Uint8Array, fileType: FileType, applicationId: string): Promise<RowUpdate[]> {
  const updates: RowUpdate[] = [];
  const extraction = await loadExtractionModule();
  await extraction.processDocument(
    queueItem(`${applicationId}-${fileType}`),
    client(bytes, fileType, applicationId, updates),
  );
  return updates;
}

async function assertSpreadsheetDoesNotPolluteSharedIsolate(fileType: FileType): Promise<void> {
  if (maliciousWorkbook.byteLength > 10 * 1024 * 1024) {
    throw new Error("fixture exceeds the extraction size limit, so it does not exercise the parser");
  }
  const before = prototypeNames();
  const maliciousUpdates = await extract(maliciousWorkbook, fileType, APPLICATION_ID);
  const added = prototypeNames().filter((name) => !before.includes(name));
  const leaked = added.map((name) => {
    const value = (Object.prototype as Record<string, unknown>)[name];
    return `${name}=${JSON.stringify(value)}`;
  });
  try {
    assertEquals(
      added,
      [],
      `${fileType} extraction left own properties on Object.prototype: ${leaked.join("; ")}`,
    );
    const otherApplicant = await extract(benignWorkbook, fileType, OTHER_APPLICATION_ID);
    const text = extractedText(otherApplicant);
    if (text === undefined || !text.includes(OTHER_APPLICANT_TEXT)) {
      const errors = otherApplicant
        .map((entry) => entry.values.error ?? entry.values.vectorization_error)
        .filter((value) => value != null);
      throw new Error(
        `extraction of a later applicant's ${fileType} workbook did not return its cell text (${JSON.stringify(text)}); errors: ${JSON.stringify(errors)}`,
      );
    }
    if (text.includes(ATTACKER_TEXT)) {
      throw new Error(`later applicant's extracted text contains the earlier workbook's comment: ${text}`);
    }
    const maliciousText = extractedText(maliciousUpdates);
    if (maliciousText !== undefined && maliciousText.includes(ATTACKER_TEXT)) {
      throw new Error("extracted spreadsheet text includes the crafted comment");
    }
  } finally {
    restorePrototype();
  }
}

installStandardProtoAccessor();
for (const name of prototypeNames()) prototypeBaseline.add(name);

Deno.test("xlsx extraction does not pollute the shared isolate", async () => {
  await assertSpreadsheetDoesNotPolluteSharedIsolate("xlsx");
});

Deno.test("xls extraction does not pollute the shared isolate", async () => {
  await assertSpreadsheetDoesNotPolluteSharedIsolate("xls");
});
