/**
 * Authorization spec for the vectorize worker.
 *
 * The functions gateway admits any bearer token whose signature matches the
 * project JWT secret, including the anon key the browser already sends. The
 * worker then ignores that caller and, with the service role, embeds every
 * queue row in status "vectorizing" and uploads application chunks.
 *
 * These tests fail while that happens. They pass when a bearer token other
 * than the service role key is refused before an embedding request, a file
 * upload, a vector insert, or a queue update, and when two overlapping
 * callers embed a claimed row only once.
 *
 * Run from the repository root:
 * deno test --allow-all --config supabase/functions/vectorize-worker/deno.json supabase/functions/vectorize-worker/tests/unauthenticated_invocation_test.ts
 *
 * Requires PostgreSQL on localhost (sudo -u postgres) and PostgREST v14.18
 * (POSTGREST_BIN, or /tmp/bin/postgrest).
 */
import { assert, assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import * as jose from "jsr:@panva/jose@6";
import { IDS, JWT_SECRET, type Harness, loadEdgeHandler, startHarness } from "../../tests/authz_harness.ts";

const APPLICATION_TEXT = "VICTIM_APPLICATION_GRANT_TEXT";
const SECTION_TEXT = "VICTIM_SECTION_GRANT_TEXT";
const DOC = "99999999-9999-4999-8999-999999999991";
const SECTION_DOC = "99999999-9999-4999-8999-999999999992";
const QUEUE = "99999999-9999-4999-8999-999999999993";
const SECTION_QUEUE = "99999999-9999-4999-8999-999999999994";
const SECTION = "99999999-9999-4999-8999-999999999995";
const GRANT_SECTION = "99999999-9999-4999-8999-999999999996";

interface RecordedCall {
  method: string;
  url: string;
  body: string;
}

const calls: RecordedCall[] = [];
let raceEmbeddings = false;
let embeddingsSeen = 0;
let releaseSecond: (() => void) | null = null;

function resetCalls(): void {
  calls.length = 0;
  raceEmbeddings = false;
  embeddingsSeen = 0;
  releaseSecond = null;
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

async function signToken(payload: Record<string, unknown>, secret = JWT_SECRET): Promise<string> {
  const header = bytesToBase64Url(new TextEncoder().encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${header}.${body}`));
  return `${header}.${body}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
}

/** Same admission check as the functions gateway: signature and exp, not role. */
async function gatewayAdmits(token: string): Promise<boolean> {
  try {
    await jose.jwtVerify(token, new TextEncoder().encode(JWT_SECRET));
    return true;
  } catch {
    return false;
  }
}

async function installSchema(supabaseUrl: string, serviceKey: string): Promise<void> {
  await psql(`
    DO $$ BEGIN
      CREATE TYPE document_type AS ENUM ('application', 'section');
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$;
    DO $$ BEGIN
      CREATE TYPE processing_status AS ENUM (
        'pending', 'extracting', 'extracted', 'vectorizing', 'completed', 'failed'
      );
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$;
    ALTER TABLE public.grant_application_documents
      ADD COLUMN IF NOT EXISTS extracted_text text;
    ALTER TABLE public.grant_application_section_documents
      ADD COLUMN IF NOT EXISTS extracted_text text,
      ADD COLUMN IF NOT EXISTS vectorization_status varchar(50) DEFAULT 'pending',
      ADD COLUMN IF NOT EXISTS vectorization_error text,
      ADD COLUMN IF NOT EXISTS last_vectorized_at timestamptz;
    CREATE TABLE IF NOT EXISTS public.grant_application_document_vectors (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      document_id uuid NOT NULL REFERENCES public.grant_application_documents(id) ON DELETE CASCADE,
      chunk_text text NOT NULL,
      vector jsonb NOT NULL,
      created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS public.grant_application_section_document_vectors (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      document_id uuid NOT NULL REFERENCES public.grant_application_section_documents(id) ON DELETE CASCADE,
      chunk_text text NOT NULL,
      vector jsonb NOT NULL,
      created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS public.document_processing_queue (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      document_id uuid NOT NULL,
      document_type document_type NOT NULL,
      status processing_status NOT NULL DEFAULT 'pending',
      attempts integer NOT NULL DEFAULT 0,
      error text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS public.processing_logs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      document_id uuid NOT NULL,
      document_type document_type NOT NULL,
      event text NOT NULL,
      details jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE OR REPLACE FUNCTION public.log_processing_event(
      p_document_id uuid,
      p_document_type document_type,
      p_event text,
      p_details jsonb DEFAULT NULL
    ) RETURNS void
    LANGUAGE plpgsql
    AS $fn$
    BEGIN
      INSERT INTO public.processing_logs (document_id, document_type, event, details)
      VALUES (p_document_id, p_document_type, p_event, p_details);
    END;
    $fn$;
    GRANT ALL ON public.grant_application_document_vectors TO anon, authenticated, service_role;
    GRANT ALL ON public.grant_application_section_document_vectors TO anon, authenticated, service_role;
    GRANT ALL ON public.document_processing_queue TO anon, authenticated, service_role;
    GRANT ALL ON public.processing_logs TO anon, authenticated, service_role;
    GRANT EXECUTE ON FUNCTION public.log_processing_event TO anon, authenticated, service_role;
    NOTIFY pgrst, 'reload schema';
  `);
  const started = Date.now();
  while (Date.now() - started < 5000) {
    const response = await fetch(
      `${supabaseUrl}/rest/v1/document_processing_queue?select=id&limit=1`,
      { headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey } },
    );
    if (response.ok) {
      await response.arrayBuffer();
      return;
    }
    await response.arrayBuffer();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("PostgREST did not reload document_processing_queue");
}

async function clearFixtures(): Promise<void> {
  await psql(`
    DELETE FROM public.document_processing_queue;
    DELETE FROM public.processing_logs;
    DELETE FROM public.grant_application_document_vectors;
    DELETE FROM public.grant_application_section_document_vectors;
    DELETE FROM public.grant_application_section_documents;
    DELETE FROM public.grant_application_section;
    DELETE FROM public.grant_sections;
  `);
}

async function seedApplication(): Promise<void> {
  await psql(`
    INSERT INTO public.grant_application_documents (
      id, grant_application_id, file_name, file_type, file_path, extracted_text, vectorization_status
    ) VALUES (
      '${DOC}', '${IDS.victimApp}', 'victim.pdf', 'pdf', '${IDS.victimApp}/victim.pdf',
      '${APPLICATION_TEXT}', 'pending'
    );
    INSERT INTO public.document_processing_queue (id, document_id, document_type, status, attempts)
    VALUES ('${QUEUE}', '${DOC}', 'application', 'vectorizing', 0);
  `);
}

async function seedSection(): Promise<void> {
  await psql(`
    INSERT INTO public.grant_sections (id, organization_id, name, output_type)
    VALUES ('${GRANT_SECTION}', '${IDS.org}', 'Narrative', 'text');
    INSERT INTO public.grant_application_section (id, grant_application_id, grant_section_id)
    VALUES ('${SECTION}', '${IDS.victimApp}', '${GRANT_SECTION}');
    INSERT INTO public.grant_application_section_documents (
      id, grant_application_section_id, file_name, file_type, file_path, extracted_text, vectorization_status
    ) VALUES (
      '${SECTION_DOC}', '${SECTION}', 'victim-section.pdf', 'pdf', '${IDS.victimApp}/victim-section.pdf',
      '${SECTION_TEXT}', 'pending'
    );
    INSERT INTO public.document_processing_queue (id, document_id, document_type, status, attempts)
    VALUES ('${SECTION_QUEUE}', '${SECTION_DOC}', 'section', 'vectorizing', 0);
  `);
}

interface QueueState {
  status: string;
  attempts: number;
  error: string | null;
  vectors: number;
  document_status: string | null;
}

async function queueState(queueId: string, vectorTable: string, documentTable: string, documentId: string): Promise<QueueState> {
  const raw = await psql(`
    SELECT json_build_object(
      'status', q.status,
      'attempts', q.attempts,
      'error', q.error,
      'vectors', (SELECT count(*) FROM public.${vectorTable} v WHERE v.document_id = '${documentId}'),
      'document_status', (SELECT d.vectorization_status FROM public.${documentTable} d WHERE d.id = '${documentId}')
    )::text
    FROM public.document_processing_queue q
    WHERE q.id = '${queueId}';
  `);
  return JSON.parse(raw) as QueueState;
}

function embeddingsFor(marker: string): RecordedCall[] {
  return calls.filter((call) => call.url.includes("/embeddings") && call.body.includes(marker));
}

function fileUploadsFor(marker: string): RecordedCall[] {
  return calls.filter((call) => call.method === "POST" && call.url.includes("/files") && call.body.includes(marker));
}

async function post(
  handler: (req: Request) => Promise<Response>,
  token: string | null,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (token !== null) headers.set("Authorization", `Bearer ${token}`);
  const response = await handler(new Request("http://127.0.0.1/functions/v1/vectorize-worker", {
    method: "POST",
    headers,
    body: JSON.stringify({}),
  }));
  const payload = await response.json();
  return { status: response.status, body: payload };
}

function assertRefused(result: { status: number; body: Record<string, unknown> }, marker: string): void {
  assert(
    result.status === 401 || result.status === 403,
    `expected a refusal before vectorization, received ${result.status} ${JSON.stringify(result.body)}`,
  );
  assertEquals(embeddingsFor(marker).length, 0, `queued grant text was sent to the embeddings API: ${JSON.stringify(calls)}`);
  assertEquals(fileUploadsFor(marker).length, 0, `queued grant text was uploaded: ${JSON.stringify(calls)}`);
}

const boot = startHarness().then(async (harness) => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("api.openai.com")) {
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      let body = "";
      if (typeof init?.body === "string") body = init.body;
      else if (init?.body instanceof FormData) {
        const parts: string[] = [];
        for (const [, value] of init.body.entries()) {
          parts.push(typeof value === "string" ? value : await value.text());
        }
        body = parts.join("\n");
      }
      calls.push({ method, url, body });
      if (url.includes("/embeddings")) {
        embeddingsSeen += 1;
        if (raceEmbeddings && embeddingsSeen === 1) {
          await new Promise<void>((resolve) => {
            releaseSecond = resolve;
            setTimeout(resolve, 1500);
          });
        } else if (raceEmbeddings && embeddingsSeen >= 2) {
          releaseSecond?.();
        }
        return Response.json({
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3] }],
          model: "text-embedding-ada-002",
          usage: { prompt_tokens: 1, total_tokens: 1 },
        });
      }
      if (url.includes("/files")) {
        return Response.json({ id: "file_test", object: "file", purpose: "assistants", status: "processed" });
      }
      return Response.json({
        id: "vs_batch",
        object: "vector_store.file_batch",
        status: "completed",
        file_counts: { in_progress: 0, completed: 1, failed: 0, cancelled: 0, total: 1 },
      });
    }
    return await previousFetch(input, init);
  };
  await installSchema(harness.supabaseUrl, harness.serviceKey);
  const handler = await loadEdgeHandler(new URL("../index.ts", import.meta.url).href);
  return { harness, handler };
});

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
        resetCalls();
        await fn(ctx);
      } finally {
        release();
      }
    },
  });
}

test("the functions gateway admits the anon key the browser sends", async () => {
  const now = Math.floor(Date.now() / 1000);
  const anonKey = await signToken({ role: "anon", iss: "supabase", iat: now, exp: now + 60 * 60 });
  const { payload } = await jose.jwtVerify(anonKey, new TextEncoder().encode(JWT_SECRET));
  assertEquals(payload.role, "anon");
  assert(await gatewayAdmits(anonKey));
});

test("the service role can vectorize one queued application document", async ({ harness, handler }) => {
  await clearFixtures();
  await harness.reset();
  await seedApplication();
  const result = await post(handler, harness.serviceKey);
  assertEquals(result.status, 200, JSON.stringify(result.body));
  assertEquals(embeddingsFor(APPLICATION_TEXT).length, 1);
  assertEquals(fileUploadsFor(APPLICATION_TEXT).length, 1);
  const state = await queueState(QUEUE, "grant_application_document_vectors", "grant_application_documents", DOC);
  assertEquals(state.status, "completed");
  assertEquals(state.attempts, 0);
  assertEquals(state.vectors, 1);
  assertEquals(state.document_status, "completed");
});

test("the anon key cannot vectorize another applicant's queued application", async ({ handler }) => {
  await clearFixtures();
  await (await boot).harness.reset();
  await seedApplication();
  const now = Math.floor(Date.now() / 1000);
  const anonKey = await signToken({ role: "anon", iss: "supabase", iat: now, exp: now + 60 * 60 });
  assert(await gatewayAdmits(anonKey), "gateway rejected the anon key, so this request would not reach the worker");
  const before = await queueState(QUEUE, "grant_application_document_vectors", "grant_application_documents", DOC);
  const result = await post(handler, anonKey);
  assertRefused(result, APPLICATION_TEXT);
  const after = await queueState(QUEUE, "grant_application_document_vectors", "grant_application_documents", DOC);
  assertEquals(after, before);
});

test("a signed-in applicant cannot vectorize another applicant's queued application", async ({ harness, handler }) => {
  await clearFixtures();
  await harness.reset();
  await seedApplication();
  assert(await gatewayAdmits(harness.attackerJwt));
  const before = await queueState(QUEUE, "grant_application_document_vectors", "grant_application_documents", DOC);
  const result = await post(handler, harness.attackerJwt);
  assertRefused(result, APPLICATION_TEXT);
  assertEquals(await queueState(QUEUE, "grant_application_document_vectors", "grant_application_documents", DOC), before);
});

test("a missing bearer token cannot vectorize a queued application", async ({ harness, handler }) => {
  await clearFixtures();
  await harness.reset();
  await seedApplication();
  const before = await queueState(QUEUE, "grant_application_document_vectors", "grant_application_documents", DOC);
  const result = await post(handler, null);
  assertRefused(result, APPLICATION_TEXT);
  assertEquals(await queueState(QUEUE, "grant_application_document_vectors", "grant_application_documents", DOC), before);
});

test("a service-role claim signed with the wrong secret cannot vectorize a queued application", async ({ harness, handler }) => {
  await clearFixtures();
  await harness.reset();
  await seedApplication();
  const now = Math.floor(Date.now() / 1000);
  const forged = await signToken(
    { role: "service_role", iss: "supabase", iat: now, exp: now + 60 * 60 },
    "placeholder-wrong-jwt-secret",
  );
  assertEquals(await gatewayAdmits(forged), false);
  const before = await queueState(QUEUE, "grant_application_document_vectors", "grant_application_documents", DOC);
  const result = await post(handler, forged);
  assertRefused(result, APPLICATION_TEXT);
  assertEquals(await queueState(QUEUE, "grant_application_document_vectors", "grant_application_documents", DOC), before);
});

test("the anon key cannot vectorize another applicant's queued section document", async ({ harness, handler }) => {
  await clearFixtures();
  await harness.reset();
  await seedSection();
  const now = Math.floor(Date.now() / 1000);
  const anonKey = await signToken({ role: "anon", iss: "supabase", iat: now, exp: now + 60 * 60 });
  assert(await gatewayAdmits(anonKey));
  const before = await queueState(
    SECTION_QUEUE,
    "grant_application_section_document_vectors",
    "grant_application_section_documents",
    SECTION_DOC,
  );
  const result = await post(handler, anonKey);
  assertRefused(result, SECTION_TEXT);
  assertEquals(
    await queueState(
      SECTION_QUEUE,
      "grant_application_section_document_vectors",
      "grant_application_section_documents",
      SECTION_DOC,
    ),
    before,
  );
});

test("the service role can vectorize one queued section document", async ({ harness, handler }) => {
  await clearFixtures();
  await harness.reset();
  await seedSection();
  const result = await post(handler, harness.serviceKey);
  assertEquals(result.status, 200, JSON.stringify(result.body));
  assertEquals(embeddingsFor(SECTION_TEXT).length, 1);
  assertEquals(fileUploadsFor(SECTION_TEXT).length, 0);
  const state = await queueState(
    SECTION_QUEUE,
    "grant_application_section_document_vectors",
    "grant_application_section_documents",
    SECTION_DOC,
  );
  assertEquals(state.status, "completed");
  assertEquals(state.vectors, 1);
  assertEquals(state.document_status, "completed");
});

test("two overlapping callers embed a vectorizing application only once", async ({ harness, handler }) => {
  await clearFixtures();
  await harness.reset();
  await seedApplication();
  raceEmbeddings = true;
  const [first, second] = await Promise.all([
    post(handler, harness.serviceKey),
    post(handler, harness.serviceKey),
  ]);
  assert(first.status === 200 || first.status === 401 || first.status === 403, JSON.stringify(first.body));
  assert(second.status === 200 || second.status === 401 || second.status === 403, JSON.stringify(second.body));
  assertEquals(embeddingsFor(APPLICATION_TEXT).length, 1, `embedding calls: ${JSON.stringify(calls)}`);
  assertEquals(fileUploadsFor(APPLICATION_TEXT).length, 1, `upload calls: ${JSON.stringify(calls)}`);
  const state = await queueState(QUEUE, "grant_application_document_vectors", "grant_application_documents", DOC);
  assertEquals(state.status, "completed");
  assertEquals(state.attempts, 0);
  assertEquals(state.error, null);
  assertEquals(state.vectors, 1);
  assertEquals(state.document_status, "completed");
});

test("stop authorization harness", async ({ harness }) => {
  await harness.stop();
});
