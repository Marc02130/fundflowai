/**
 * Spec for document-processing queue authorization.
 *
 * A signed-in applicant can insert a document_processing_queue row for a
 * document they own with any processing_status, including vectorizing, and
 * any created_at. The vectorize trigger runs only on UPDATE, so that insert
 * is kept. They can also write grant_application_documents.extracted_text and
 * grant_application_section_documents.extracted_text directly. The
 * service-role vectorize worker then selects the oldest vectorizing rows and
 * sends extracted_text to the shared OpenAI key as embeddings and, for
 * application documents, as one file per chunk. extract-text's file-size
 * check never runs on this path.
 *
 * These tests fail while that is possible. They pass when all of the
 * following hold:
 * - an authenticated insert is stored only with status pending, and a
 *   client-supplied created_at is not kept
 * - authenticated updates cannot store extracted_text larger than the 10 MiB
 *   file cap in extract-text, while a 10 MiB value is still accepted
 * - the worker claims rows by compare-and-set from extracted (the status
 *   extract-text sets) and does not embed rows that are already vectorizing
 * - the worker makes no embeddings or files request for extracted_text over
 *   that cap, including a row already stored at vectorizing or extracted
 *
 * Run from the repository root:
 * deno test --allow-all --config supabase/functions/vectorize-worker/deno.json supabase/functions/vectorize-worker/tests/queue_status_dos_test.ts
 *
 * Requires PostgreSQL on localhost (sudo -u postgres) and PostgREST v14.18
 * (POSTGREST_BIN, or /tmp/bin/postgrest).
 */
import { assert, assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import { IDS, type Harness, loadEdgeHandler, startHarness } from "../../tests/authz_harness.ts";

/** Same byte cap as MAX_FILE_SIZE in supabase/functions/extract-text/index.ts. */
const MAX_EXTRACTED_TEXT_BYTES = 10 * 1024 * 1024;

const IDS_EXTRA = {
  grantSection: "d1000000-0000-4000-8000-000000000001",
  attackerSection: "d1000000-0000-4000-8000-000000000002",
  victimSection: "d1000000-0000-4000-8000-000000000003",
} as const;

const LEGIT_MARKER = "LEGIT_EXTRACTED_READY";
const PLANTED_APP_MARKERS = [
  "PLANTED_APP_SLOT_0",
  "PLANTED_APP_SLOT_1",
  "PLANTED_APP_SLOT_2",
  "PLANTED_APP_SLOT_3",
] as const;
const PLANTED_SECTION_MARKER = "PLANTED_SECTION_SLOT_0";
const OVERSIZE_VECTORIZING = "OVERSIZE_VECTORIZING_MARKER";
const OVERSIZE_EXTRACTED = "OVERSIZE_EXTRACTED_MARKER";

interface OpenAiCall {
  method: string;
  url: string;
  body: string;
}

const openaiCalls: OpenAiCall[] = [];

const boot = (async () => {
  const harness = await startHarness();
  installOpenAiStub();
  await applyProcessingSchema();
  const handler = await loadEdgeHandler(new URL("../index.ts", import.meta.url).href);
  return { harness, handler };
})();

let finished = boot.then(() => {});
function test(name: string, fn: (ctx: Awaited<typeof boot>) => Promise<void>) {
  const ready = finished;
  let release: () => void = () => {};
  finished = new Promise((resolve) => {
    release = resolve;
  });
  Deno.test({
    name,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const ctx = await boot;
      await ready;
      try {
        await fn(ctx);
      } finally {
        release();
      }
    },
  });
}

async function psql(sql: string): Promise<string> {
  const command = new Deno.Command("sudo", {
    args: ["-u", "postgres", "psql", "-v", "ON_ERROR_STOP=1", "-d", "fundflow_authz", "-t", "-A", "-c", sql],
    stdout: "piped",
    stderr: "piped",
  });
  const output = await command.output();
  const stdout = new TextDecoder().decode(output.stdout);
  const stderr = new TextDecoder().decode(output.stderr);
  if (!output.success) throw new Error(stderr || stdout || `psql exited ${output.code}`);
  return stdout.trim();
}

async function psqlFile(path: string): Promise<void> {
  const command = new Deno.Command("sudo", {
    args: ["-u", "postgres", "psql", "-v", "ON_ERROR_STOP=1", "-d", "fundflow_authz", "-f", path],
    stdout: "piped",
    stderr: "piped",
  });
  const output = await command.output();
  if (!output.success) {
    throw new Error(new TextDecoder().decode(output.stderr) || new TextDecoder().decode(output.stdout));
  }
}

/**
 * pg_cron 1.6.4 and pg_net 0.20.4 are not installed in this database.
 * The stubs expose only the calls 0005_document_processing_queue.sql makes:
 * cron.unschedule(text), cron.schedule(text, text, text), and
 * net.http_post(url, body, params, headers, timeout_milliseconds) plus
 * net._http_response. http_post records a local 200 and does not open a
 * socket. Queue policies, triggers, and the worker do not depend on a
 * live HTTP response.
 */
async function installExtensionStubs(): Promise<void> {
  await psql(`
    CREATE SCHEMA IF NOT EXISTS cron;
    CREATE OR REPLACE FUNCTION cron.unschedule(job_name text)
    RETURNS boolean
    LANGUAGE sql
    AS $$ SELECT true $$;
    CREATE OR REPLACE FUNCTION cron.schedule(job_name text, schedule text, command text)
    RETURNS bigint
    LANGUAGE sql
    AS $$ SELECT 1::bigint $$;

    CREATE SCHEMA IF NOT EXISTS net;
    CREATE TABLE IF NOT EXISTS net._http_response (
      id bigint PRIMARY KEY,
      status_code integer,
      content_type text,
      headers jsonb,
      content text,
      timed_out boolean,
      error_msg text,
      created timestamptz NOT NULL DEFAULT now()
    );
    CREATE OR REPLACE FUNCTION net.http_post(
      url text,
      body jsonb DEFAULT '{}'::jsonb,
      params jsonb DEFAULT '{}'::jsonb,
      headers jsonb DEFAULT '{"Content-Type": "application/json"}'::jsonb,
      timeout_milliseconds integer DEFAULT 5000
    )
    RETURNS bigint
    LANGUAGE plpgsql
    AS $$
    DECLARE
      request_id bigint;
    BEGIN
      request_id := coalesce((SELECT max(id) FROM net._http_response), 0) + 1;
      INSERT INTO net._http_response (id, status_code, content_type, content, timed_out, error_msg)
      VALUES (request_id, 200, 'application/json', '{}', false, NULL);
      RETURN request_id;
    END;
    $$;
  `);
}

async function applyProcessingSchema(): Promise<void> {
  const root = new URL("../../../../", import.meta.url);
  // The shared harness adds these columns ahead of 0004. Drop them so the
  // migration's own ALTER TABLE is what creates them.
  await psql(`
    ALTER TABLE public.grant_application_documents
      DROP COLUMN IF EXISTS vectorization_status,
      DROP COLUMN IF EXISTS vectorization_error,
      DROP COLUMN IF EXISTS last_vectorized_at;
  `);
  await psqlFile(new URL("supabase/migrations/0004_document_vectorization.sql", root).pathname);
  await installExtensionStubs();
  const migration = await Deno.readTextFile(new URL("supabase/migrations/0005_document_processing_queue.sql", root));
  const withoutExtensions = migration
    .replace(
      'CREATE EXTENSION IF NOT EXISTS "pg_cron";',
      "SELECT 1;",
    )
    .replace(
      'CREATE EXTENSION IF NOT EXISTS "pg_net" WITH SCHEMA "net";',
      "SELECT 1;",
    );
  const path = await Deno.makeTempFile({ prefix: "queue-migration-", suffix: ".sql" });
  await Deno.writeTextFile(path, withoutExtensions);
  await Deno.chmod(path, 0o644);
  await psqlFile(path);
  await psqlFile(new URL("supabase/migrations/0010_row_level_security.sql", root).pathname);
  await psql(`
    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
    GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
    GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO anon, authenticated, service_role;
    NOTIFY pgrst, 'reload schema';
  `);
}

function installOpenAiStub(): void {
  const previous = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;
    if (!url.includes("api.openai.com")) return await previous(input, init);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const body = await readBody(init?.body ?? (input instanceof Request ? input.body : null));
    openaiCalls.push({ method, url, body });
    return openAiResponse(method, url, body);
  };
}

async function readBody(body: BodyInit | null | undefined): Promise<string> {
  if (body == null) return "";
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof FormData) {
    const parts: string[] = [];
    for (const [key, value] of body.entries()) {
      parts.push(typeof value === "string" ? `${key}=${value}` : `${key}=${await value.text()}`);
    }
    return parts.join("\n");
  }
  if (body instanceof Blob) return await body.text();
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(body);
  if (ArrayBuffer.isView(body)) {
    return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  }
  if (typeof body === "object" && Symbol.asyncIterator in body) {
    let text = "";
    for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
      text += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    }
    return text;
  }
  return String(body);
}

function openAiResponse(method: string, url: string, body: string): Response {
  const path = new URL(url).pathname;
  if (method === "POST" && path.endsWith("/embeddings")) {
    // Chunks of an oversized document are small. Refuse the first one so the
    // worker stops instead of issuing one request per chunk; the call is
    // already recorded and is a failure of the cap.
    if (body.includes("OVERSIZE_")) {
      return Response.json({ error: { message: "embedding input was not capped before the request" } }, { status: 400 });
    }
    return Response.json({
      object: "list",
      data: [{ object: "embedding", index: 0, embedding: Array.from({ length: 1536 }, () => 0) }],
    });
  }
  if (method === "POST" && path.endsWith("/files")) {
    return Response.json({ id: `file_${openaiCalls.length}`, object: "file", purpose: "assistants" });
  }
  if (method === "POST" && path.endsWith("/vector_stores")) {
    return Response.json({ id: "vs_test", object: "vector_store" });
  }
  if (method === "POST" && /\/vector_stores\/[^/]+\/file_batches$/.test(path)) {
    return Response.json({ id: "batch_test", object: "vector_store.file_batch", status: "completed" });
  }
  if (method === "GET" && /\/vector_stores\/[^/]+\/file_batches\/[^/]+$/.test(path)) {
    return Response.json({ id: "batch_test", object: "vector_store.file_batch", status: "completed" });
  }
  return Response.json({ error: { message: `unhandled openai request ${method} ${path}` } }, { status: 500 });
}

interface RestResult {
  status: number;
  body: unknown;
  text: string;
}

async function rest(
  harness: Harness,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<RestResult> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    apikey: harness.anonKey,
    Accept: "application/json",
    Prefer: "return=representation",
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${harness.supabaseUrl}/rest/v1/${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: unknown = text;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return { status: response.status, body: parsed, text };
}

function rows(result: RestResult): Record<string, unknown>[] {
  return Array.isArray(result.body) ? result.body as Record<string, unknown>[] : [];
}

async function resetFixture(harness: Harness): Promise<void> {
  openaiCalls.length = 0;
  await psql(`
    DELETE FROM public.document_processing_queue;
    DELETE FROM public.processing_logs;
    DELETE FROM public.grant_application_section_document_vectors;
    DELETE FROM public.grant_application_document_vectors;
    DELETE FROM public.grant_application_section_documents;
    DELETE FROM public.grant_application_section;
    DELETE FROM public.grant_application_documents;
  `);
  await harness.reset();
  await psql(`
    INSERT INTO public.grant_sections (id, name, output_type)
    VALUES ('${IDS_EXTRA.grantSection}', 'Narrative', 'text')
    ON CONFLICT (id) DO NOTHING;
    INSERT INTO public.grant_application_section (id, grant_application_id, grant_section_id)
    VALUES
      ('${IDS_EXTRA.attackerSection}', '${IDS.attackerApp}', '${IDS_EXTRA.grantSection}'),
      ('${IDS_EXTRA.victimSection}', '${IDS.victimApp}', '${IDS_EXTRA.grantSection}');
    UPDATE public.grant_applications
    SET vector_store_id = NULL, vector_store_expires_at = NULL
    WHERE id IN ('${IDS.attackerApp}', '${IDS.victimApp}');
  `);
}

async function insertDocument(
  harness: Harness,
  token: string,
  table: "grant_application_documents" | "grant_application_section_documents",
  row: Record<string, unknown>,
): Promise<RestResult> {
  return await rest(harness, token, "POST", table, row);
}

function callsTouching(marker: string): OpenAiCall[] {
  return openaiCalls.filter((call) => call.body.includes(marker));
}

function assertRecent(createdAt: string): void {
  const stored = new Date(createdAt).getTime();
  assert(Number.isFinite(stored), `created_at was not a timestamp: ${createdAt}`);
  assert(
    Math.abs(Date.now() - stored) < 5 * 60 * 1000,
    `client-supplied created_at was stored (${createdAt})`,
  );
}

test("an owner can queue their own application document as pending", async ({ harness }) => {
  await resetFixture(harness);
  const documentId = "a1000000-0000-4000-8000-0000000000a1";
  const created = await insertDocument(harness, harness.attackerJwt, "grant_application_documents", {
    id: documentId,
    grant_application_id: IDS.attackerApp,
    file_name: "notes.txt",
    file_type: "txt",
    file_path: `${IDS.attackerApp}/notes.txt`,
  });
  assert(created.status < 300, `owner could not create a document: ${created.status} ${created.text}`);
  const queued = await rest(harness, harness.attackerJwt, "POST", "document_processing_queue", {
    document_id: documentId,
    document_type: "application",
    status: "pending",
  });
  assert(queued.status < 300, `pending queue insert was refused: ${queued.status} ${queued.text}`);
  assertEquals(rows(queued)[0]?.status, "pending");
});

test("a signed-in user cannot queue another applicant's document", async ({ harness }) => {
  await resetFixture(harness);
  const documentId = "b1000000-0000-4000-8000-0000000000b1";
  const created = await insertDocument(harness, harness.victimJwt, "grant_application_documents", {
    id: documentId,
    grant_application_id: IDS.victimApp,
    file_name: "victim.txt",
    file_type: "txt",
    file_path: `${IDS.victimApp}/victim.txt`,
  });
  assert(created.status < 300, `victim could not create a document: ${created.status} ${created.text}`);
  const queued = await rest(harness, harness.attackerJwt, "POST", "document_processing_queue", {
    document_id: documentId,
    document_type: "application",
    status: "pending",
  });
  assert(queued.status >= 400, `cross-applicant queue insert succeeded: ${queued.status} ${queued.text}`);
  const stored = await rest(
    harness,
    harness.serviceKey,
    "GET",
    `document_processing_queue?document_id=eq.${documentId}&select=id`,
  );
  assertEquals(rows(stored).length, 0);
});

test("an anonymous caller cannot queue a document", async ({ harness }) => {
  await resetFixture(harness);
  const documentId = "a1000000-0000-4000-8000-0000000000a2";
  const created = await insertDocument(harness, harness.attackerJwt, "grant_application_documents", {
    id: documentId,
    grant_application_id: IDS.attackerApp,
    file_name: "anon.txt",
    file_type: "txt",
    file_path: `${IDS.attackerApp}/anon.txt`,
  });
  assert(created.status < 300, created.text);
  const queued = await rest(harness, harness.anonKey, "POST", "document_processing_queue", {
    document_id: documentId,
    document_type: "application",
    status: "vectorizing",
  });
  assert(queued.status >= 400, `anon queue insert succeeded: ${queued.status} ${queued.text}`);
});

test("an owner cannot persist a queue row in a status other than pending", async ({ harness }) => {
  await resetFixture(harness);
  const cases = [
    { table: "grant_application_documents" as const, type: "application", parent: { grant_application_id: IDS.attackerApp } },
    { table: "grant_application_section_documents" as const, type: "section", parent: { grant_application_section_id: IDS_EXTRA.attackerSection } },
  ];
  let n = 0;
  for (const item of cases) {
    for (const status of ["vectorizing", "extracting", "extracted", "completed", "failed"]) {
      n += 1;
      const documentId = `a2000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
      const created = await insertDocument(harness, harness.attackerJwt, item.table, {
        id: documentId,
        ...item.parent,
        file_name: `${status}.txt`,
        file_type: "txt",
        file_path: `${IDS.attackerApp}/${status}-${n}.txt`,
      });
      assert(created.status < 300, `document insert failed: ${created.status} ${created.text}`);
      const queued = await rest(harness, harness.attackerJwt, "POST", "document_processing_queue", {
        document_id: documentId,
        document_type: item.type,
        status,
        created_at: "2000-01-01T00:00:00Z",
      });
      const stored = await rest(
        harness,
        harness.serviceKey,
        "GET",
        `document_processing_queue?document_id=eq.${documentId}&select=status,created_at`,
      );
      const row = rows(stored)[0];
      if (queued.status >= 400) {
        assertEquals(row, undefined, `refused insert still stored a row: ${JSON.stringify(row)}`);
        continue;
      }
      assertEquals(row?.status, "pending", `insert stored status ${String(row?.status)} for requested ${status}`);
      assertRecent(String(row?.created_at));
    }
  }
});

test("an owner cannot backdate a pending queue row", async ({ harness }) => {
  await resetFixture(harness);
  const documentId = "a1000000-0000-4000-8000-0000000000a3";
  const created = await insertDocument(harness, harness.attackerJwt, "grant_application_documents", {
    id: documentId,
    grant_application_id: IDS.attackerApp,
    file_name: "backdate.txt",
    file_type: "txt",
    file_path: `${IDS.attackerApp}/backdate.txt`,
  });
  assert(created.status < 300, created.text);
  const queued = await rest(harness, harness.attackerJwt, "POST", "document_processing_queue", {
    document_id: documentId,
    document_type: "application",
    status: "pending",
    created_at: "2000-01-01T00:00:00Z",
  });
  assert(queued.status < 300, `pending insert was refused: ${queued.status} ${queued.text}`);
  const stored = await rest(
    harness,
    harness.serviceKey,
    "GET",
    `document_processing_queue?document_id=eq.${documentId}&select=status,created_at`,
  );
  assertEquals(rows(stored)[0]?.status, "pending");
  assertRecent(String(rows(stored)[0]?.created_at));
});

test("an owner can store extracted text up to the file cap and not beyond it", async ({ harness }) => {
  await resetFixture(harness);
  const applicationId = "a1000000-0000-4000-8000-0000000000a4";
  const sectionId = "a1000000-0000-4000-8000-0000000000a5";
  const application = await insertDocument(harness, harness.attackerJwt, "grant_application_documents", {
    id: applicationId,
    grant_application_id: IDS.attackerApp,
    file_name: "cap.txt",
    file_type: "txt",
    file_path: `${IDS.attackerApp}/cap.txt`,
  });
  const section = await insertDocument(harness, harness.attackerJwt, "grant_application_section_documents", {
    id: sectionId,
    grant_application_section_id: IDS_EXTRA.attackerSection,
    file_name: "cap-section.txt",
    file_type: "txt",
    file_path: `${IDS.attackerApp}/cap-section.txt`,
  });
  assert(application.status < 300 && section.status < 300, `${application.text} ${section.text}`);

  const exact = "A".repeat(MAX_EXTRACTED_TEXT_BYTES);
  const over = "B".repeat(MAX_EXTRACTED_TEXT_BYTES + 1);
  for (const [table, id] of [
    ["grant_application_documents", applicationId],
    ["grant_application_section_documents", sectionId],
  ] as const) {
    const allowed = await rest(harness, harness.attackerJwt, "PATCH", `${table}?id=eq.${id}`, {
      extracted_text: exact,
    });
    assert(allowed.status < 300, `${table} rejected a ${MAX_EXTRACTED_TEXT_BYTES}-byte extracted_text: ${allowed.status} ${allowed.text}`);
    const rejected = await rest(harness, harness.attackerJwt, "PATCH", `${table}?id=eq.${id}`, {
      extracted_text: over,
    });
    assert(rejected.status >= 400, `${table} stored extracted_text over the file cap: ${rejected.status}`);
    const stored = await rest(harness, harness.serviceKey, "GET", `${table}?id=eq.${id}&select=extracted_text`);
    const text = String(rows(stored)[0]?.extracted_text ?? "");
    assertEquals(text.length, MAX_EXTRACTED_TEXT_BYTES);
    assert(!text.includes("B"), `${table} kept the oversized extracted_text`);
  }
});

test("the worker embeds a claimed extracted document and not planted vectorizing rows", async ({ harness, handler }) => {
  await resetFixture(harness);
  const legitId = "c1000000-0000-4000-8000-000000000001";
  await psql(`
    INSERT INTO public.grant_application_documents (
      id, grant_application_id, file_name, file_type, file_path, extracted_text
    ) VALUES (
      '${legitId}', '${IDS.victimApp}', 'legit.txt', 'txt', '${IDS.victimApp}/legit.txt', '${LEGIT_MARKER}'
    );
    INSERT INTO public.document_processing_queue (document_id, document_type, status, attempts, created_at)
    VALUES ('${legitId}', 'application', 'pending', 0, NOW());
    UPDATE public.document_processing_queue
    SET status = 'extracted'
    WHERE document_id = '${legitId}';
  `);

  const planted: Array<{ id: string; marker: string; type: "application" | "section" }> = [
    ...PLANTED_APP_MARKERS.map((marker, index) => ({
      id: `c2000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      marker,
      type: "application" as const,
    })),
    {
      id: "c2000000-0000-4000-8000-000000000005",
      marker: PLANTED_SECTION_MARKER,
      type: "section",
    },
  ];
  for (const row of planted) {
    if (row.type === "application") {
      await psql(`
        INSERT INTO public.grant_application_documents (
          id, grant_application_id, file_name, file_type, file_path, extracted_text
        ) VALUES (
          '${row.id}', '${IDS.attackerApp}', '${row.marker}.txt', 'txt',
          '${IDS.attackerApp}/${row.marker}.txt', '${row.marker}'
        );
      `);
    } else {
      await psql(`
        INSERT INTO public.grant_application_section_documents (
          id, grant_application_section_id, file_name, file_type, file_path, extracted_text
        ) VALUES (
          '${row.id}', '${IDS_EXTRA.attackerSection}', '${row.marker}.txt', 'txt',
          '${IDS.attackerApp}/${row.marker}.txt', '${row.marker}'
        );
      `);
    }
    await psql(`
      INSERT INTO public.document_processing_queue (document_id, document_type, status, attempts, created_at)
      VALUES ('${row.id}', '${row.type}', 'vectorizing', 0, NOW() - INTERVAL '2 days');
    `);
  }

  openaiCalls.length = 0;
  const response = await handler(new Request("http://127.0.0.1/functions/v1/vectorize-worker", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "DOCUMENT_EXTRACTED", status: "vectorizing" }),
  }));
  const payload = await response.text();
  assertEquals(response.status, 200, payload);

  for (const row of planted) {
    const hits = callsTouching(row.marker);
    assertEquals(
      hits.length,
      0,
      `worker sent planted ${row.type} text to OpenAI: ${hits.map((call) => call.url).join(", ")}`,
    );
    const status = await psql(
      `SELECT status FROM public.document_processing_queue WHERE document_id = '${row.id}'`,
    );
    assertEquals(status, "vectorizing", `planted ${row.type} row was claimed (${status})`);
  }
  const legitEmbeddings = openaiCalls.filter((call) => call.url.includes("/embeddings") && call.body.includes(LEGIT_MARKER));
  const legitFiles = openaiCalls.filter((call) => call.url.includes("/files") && call.body.includes(LEGIT_MARKER));
  assert(legitEmbeddings.length > 0, `worker did not embed the extracted document; calls=${openaiCalls.length}`);
  assert(legitFiles.length > 0, "worker did not upload the extracted document's text as an OpenAI file");
});

test("the worker does not send oversized extracted text to OpenAI", async ({ harness, handler }) => {
  await resetFixture(harness);
  // The length cap, once added, would reject this fixture. Drop it so the row
  // stands for text that is already stored. The worker still has to refuse
  // before any embeddings or files request.
  await psql(`
    DO $$
    DECLARE
      r record;
    BEGIN
      FOR r IN
        SELECT conrelid::regclass AS rel, conname
        FROM pg_constraint
        WHERE contype = 'c'
          AND conrelid IN (
            'public.grant_application_documents'::regclass,
            'public.grant_application_section_documents'::regclass
          )
          AND pg_get_constraintdef(oid) ILIKE '%extracted_text%'
      LOOP
        EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.rel, r.conname);
      END LOOP;
    END $$;
    ALTER TABLE public.grant_application_documents DISABLE TRIGGER USER;
    ALTER TABLE public.grant_application_section_documents DISABLE TRIGGER USER;
  `);

  const vectorizingId = "e1000000-0000-4000-8000-000000000001";
  const extractedId = "e1000000-0000-4000-8000-000000000002";
  const padding = "C".repeat(MAX_EXTRACTED_TEXT_BYTES);
  const vectorizingText = `${OVERSIZE_VECTORIZING}${padding}`;
  const extractedText = `${OVERSIZE_EXTRACTED}${padding}`;
  await rest(harness, harness.serviceKey, "POST", "grant_application_documents", {
    id: vectorizingId,
    grant_application_id: IDS.attackerApp,
    file_name: "over-vectorizing.txt",
    file_type: "txt",
    file_path: `${IDS.attackerApp}/over-vectorizing.txt`,
    extracted_text: vectorizingText,
  });
  await rest(harness, harness.serviceKey, "POST", "grant_application_section_documents", {
    id: extractedId,
    grant_application_section_id: IDS_EXTRA.attackerSection,
    file_name: "over-extracted.txt",
    file_type: "txt",
    file_path: `${IDS.attackerApp}/over-extracted.txt`,
    extracted_text: extractedText,
  });
  await psql(`
    ALTER TABLE public.grant_application_documents ENABLE TRIGGER USER;
    ALTER TABLE public.grant_application_section_documents ENABLE TRIGGER USER;
    INSERT INTO public.document_processing_queue (document_id, document_type, status, attempts, created_at)
    VALUES
      ('${vectorizingId}', 'application', 'vectorizing', 0, NOW() - INTERVAL '2 days'),
      ('${extractedId}', 'section', 'pending', 0, NOW());
    UPDATE public.document_processing_queue
    SET status = 'extracted'
    WHERE document_id = '${extractedId}';
  `);

  openaiCalls.length = 0;
  const response = await handler(new Request("http://127.0.0.1/functions/v1/vectorize-worker", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  }));
  await response.arrayBuffer();
  for (const marker of [OVERSIZE_VECTORIZING, OVERSIZE_EXTRACTED]) {
    const hits = callsTouching(marker);
    assertEquals(hits.length, 0, `worker sent oversized text to OpenAI: ${hits.map((call) => `${call.method} ${call.url}`).join(", ")}`);
  }
  const embeddingCalls = openaiCalls.filter((call) => call.url.includes("/embeddings"));
  const fileCalls = openaiCalls.filter((call) => call.url.includes("/files"));
  assertEquals(embeddingCalls.length, 0, "worker requested embeddings for an oversized document");
  assertEquals(fileCalls.length, 0, "worker uploaded a file for an oversized document");
});

test("stop authorization harness", async ({ harness }) => {
  await harness.stop();
});
