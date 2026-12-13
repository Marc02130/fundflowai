/**
 * Reprocessing a document must not keep the previous OpenAI files or vector rows.
 *
 * queue_document_for_processing lets the owning applicant set the queue back to
 * pending. extract-text and vectorize-worker then run again. While the bug is
 * present, the worker inserts another vector row and, for an application
 * document, uploads another assistants file without deleting the previous ones.
 *
 * These tests fail on that growth. They pass when a later pass leaves no more
 * OpenAI files and no more vector rows than the first completed pass, including
 * when the second queue call is refused before either store changes.
 *
 * Section documents share the vector insert. vectorize-grant-requirements is
 * not covered: its queue insert has no conflict update, so it cannot restart a
 * document that already has a queue row. A direct client insert into
 * document_processing_queue cannot either, because of unique_active_document.
 *
 * Run from the repository root:
 * deno test --allow-all --config supabase/functions/vectorize-worker/deno.json supabase/functions/vectorize-worker/tests/retained_embedding_files_test.ts
 *
 * Requires PostgreSQL with pgvector (Ubuntu postgresql-16 and
 * postgresql-16-pgvector), sudo -u postgres, and PostgREST v14.18
 * (POSTGREST_BIN, or /tmp/bin/postgrest). pg_cron and pg_net are not on this
 * host; the test installs local extension stubs so migration 0005 can create
 * the queue function. The stubs record a successful HTTP response and do not
 * call the edge functions. The test then calls extract-text and
 * vectorize-worker the way notify_edge_function and notify_vectorize_function
 * do after that response.
 */
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { DB_PASSWORD, JWT_SECRET, loadEdgeHandler, signJwt } from "../../tests/authz_harness.ts";

const IDS = {
  attacker: "11111111-1111-4111-8111-111111111111",
  victim: "22222222-2222-4222-8222-222222222222",
  attackerApp: "33333333-3333-4333-8333-333333333333",
  victimApp: "44444444-4444-4444-8444-444444444444",
  org: "66666666-6666-4666-8666-666666666666",
  grant: "77777777-7777-4777-8777-777777777777",
  opportunity: "88888888-8888-4888-8888-888888888888",
  sectionTemplate: "99999999-9999-4999-8999-999999999999",
  attackerSection: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  appDoc: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  sectionDoc: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  victimDoc: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
} as const;

const NARRATIVE = "Community garden budget narrative for the neighborhood grant.";
const POSTGREST_PORT = 55941;
const GATEWAY_PORT = 55942;
const DATABASE = "fundflow_embed_quota";
const ROOT = new URL("../../../../", import.meta.url);

interface ProjectFile {
  id: string;
  filename: string;
}

const projectFiles = new Map<string, ProjectFile>();
const vectorStoreFiles = new Map<string, Set<string>>();
let openaiSeq = 0;

function resetOpenAiProject(): void {
  projectFiles.clear();
  vectorStoreFiles.clear();
  openaiSeq = 0;
}

function retainedOpenAiFiles(): number {
  return projectFiles.size;
}

const boot = startHarness().then(async (harness) => {
  const extract = await loadEdgeHandler(new URL("../../extract-text/index.ts", import.meta.url).href);
  const vectorize = await loadEdgeHandler(new URL("../index.ts", import.meta.url).href);
  return { harness, extract, vectorize };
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
        await fn(ctx);
      } finally {
        release();
      }
    },
  });
}

async function psql(database: string, sql: string): Promise<string> {
  const command = new Deno.Command("sudo", {
    args: ["-u", "postgres", "psql", "-v", "ON_ERROR_STOP=1", "-d", database, "-t", "-A", "-c", sql],
    stdout: "piped",
    stderr: "piped",
  });
  const output = await command.output();
  const stdout = new TextDecoder().decode(output.stdout);
  const stderr = new TextDecoder().decode(output.stderr);
  if (!output.success) throw new Error(stderr || stdout || `psql exited ${output.code}`);
  return stdout.trim();
}

async function psqlFile(database: string, path: string): Promise<void> {
  const command = new Deno.Command("sudo", {
    args: ["-u", "postgres", "psql", "-v", "ON_ERROR_STOP=1", "-d", database, "-f", path],
    stdout: "piped",
    stderr: "piped",
  });
  const output = await command.output();
  if (!output.success) {
    throw new Error(new TextDecoder().decode(output.stderr) || new TextDecoder().decode(output.stdout));
  }
}

function findPostgrest(): string {
  const fromEnv = Deno.env.get("POSTGREST_BIN");
  if (fromEnv) return fromEnv;
  for (const candidate of ["/tmp/bin/postgrest", "/usr/local/bin/postgrest", "/usr/bin/postgrest"]) {
    try {
      Deno.statSync(candidate);
      return candidate;
    } catch {
      // try the next location
    }
  }
  throw new Error("PostgREST v14.18 binary not found. Set POSTGREST_BIN.");
}

async function installExtensionStubs(): Promise<void> {
  const versionNum = await psql("postgres", "SHOW server_version_num;");
  const major = versionNum.slice(0, versionNum.length - 4);
  const dir = `/usr/share/postgresql/${major}/extension`;
  const script = `
set -e
mkdir -p ${dir}
cat > ${dir}/pg_net.control <<'EOF'
comment = 'local stub of pg_net for queue migration tests'
default_version = '0.0.1'
relocatable = false
schema = net
EOF
cat > ${dir}/pg_net--0.0.1.sql <<'EOF'
CREATE TABLE net._http_response (
  id bigint PRIMARY KEY,
  status_code integer,
  content_type text,
  headers jsonb,
  content text,
  timed_out boolean,
  error_msg text,
  created timestamp with time zone DEFAULT now()
);
CREATE SEQUENCE net.http_response_id;
CREATE FUNCTION net.http_post(
  url text,
  body jsonb DEFAULT '{}'::jsonb,
  params jsonb DEFAULT '{}'::jsonb,
  headers jsonb DEFAULT '{}'::jsonb,
  timeout_milliseconds integer DEFAULT 5000
) RETURNS bigint
LANGUAGE sql AS \$\$
  INSERT INTO net._http_response (id, status_code, content_type, content, error_msg, timed_out)
  VALUES (nextval('net.http_response_id'), 200, 'application/json', '{}', NULL, false)
  RETURNING id;
\$\$;
EOF
cat > ${dir}/pg_cron.control <<'EOF'
comment = 'local stub of pg_cron for queue migration tests'
default_version = '0.0.1'
relocatable = false
schema = cron
EOF
cat > ${dir}/pg_cron--0.0.1.sql <<'EOF'
CREATE FUNCTION cron.unschedule(job_name text) RETURNS boolean
LANGUAGE sql AS \$\$ SELECT true \$\$;
CREATE FUNCTION cron.schedule(job_name text, schedule text, command text) RETURNS bigint
LANGUAGE sql AS \$\$ SELECT 1::bigint \$\$;
EOF
`;
  const command = new Deno.Command("sudo", {
    args: ["bash", "-c", script],
    stdout: "piped",
    stderr: "piped",
  });
  const output = await command.output();
  if (!output.success) {
    throw new Error(new TextDecoder().decode(output.stderr) || new TextDecoder().decode(output.stdout));
  }
}

async function applyMigration(name: string, allowExistingColumn = false): Promise<void> {
  try {
    await psqlFile(DATABASE, new URL(name, ROOT).pathname);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (allowExistingColumn && message.includes("already exists")) return;
    throw error;
  }
}

async function startHarness(): Promise<{
  attackerJwt: string;
  victimJwt: string;
  serviceKey: string;
  supabaseUrl: string;
}> {
  await installExtensionStubs();
  const exp = Math.floor(Date.now() / 1000) + 60 * 60;
  const serviceKey = await signJwt({ role: "service_role", exp });
  const attackerJwt = await signJwt({ sub: IDS.attacker, role: "authenticated", aud: "authenticated", exp });
  const victimJwt = await signJwt({ sub: IDS.victim, role: "authenticated", aud: "authenticated", exp });

  await psql("postgres", `
    SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DATABASE}' AND pid <> pg_backend_pid();
  `);
  await psql("postgres", `DROP DATABASE IF EXISTS ${DATABASE};`);
  await psql("postgres", `
    DO \$\$ BEGIN CREATE ROLE anon NOLOGIN NOINHERIT; EXCEPTION WHEN duplicate_object THEN NULL; END \$\$;
    DO \$\$ BEGIN CREATE ROLE authenticated NOLOGIN NOINHERIT; EXCEPTION WHEN duplicate_object THEN NULL; END \$\$;
    DO \$\$ BEGIN CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS; EXCEPTION WHEN duplicate_object THEN NULL; END \$\$;
    DO \$\$ BEGIN CREATE ROLE authenticator NOINHERIT LOGIN PASSWORD '${DB_PASSWORD}'; EXCEPTION WHEN duplicate_object THEN NULL; END \$\$;
    ALTER ROLE service_role NOINHERIT BYPASSRLS;
    ALTER ROLE anon NOINHERIT NOBYPASSRLS;
    ALTER ROLE authenticated NOINHERIT NOBYPASSRLS;
    ALTER ROLE authenticator NOINHERIT LOGIN PASSWORD '${DB_PASSWORD}';
    GRANT anon, authenticated, service_role TO authenticator;
  `);
  await psql("postgres", `CREATE DATABASE ${DATABASE};`);
  await psql(DATABASE, `
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE TABLE IF NOT EXISTS auth.users (
      id uuid PRIMARY KEY,
      aud varchar(255),
      role varchar(255),
      email varchar(255)
    );
    CREATE OR REPLACE FUNCTION auth.uid()
    RETURNS uuid LANGUAGE sql STABLE AS \$\$
      SELECT coalesce(
        nullif(current_setting('request.jwt.claim.sub', true), ''),
        (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
      )::uuid
    \$\$;
    CREATE OR REPLACE FUNCTION auth.role()
    RETURNS text LANGUAGE sql STABLE AS \$\$
      SELECT coalesce(
        nullif(current_setting('request.jwt.claim.role', true), ''),
        (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role')
      )::text
    \$\$;
    GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA auth TO anon, authenticated, service_role;

    CREATE SCHEMA IF NOT EXISTS storage;
    CREATE TABLE storage.objects (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      bucket_id text NOT NULL,
      name text NOT NULL,
      content text,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (bucket_id, name)
    );
    GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;
    GRANT ALL ON storage.objects TO anon, authenticated, service_role;

    CREATE SCHEMA IF NOT EXISTS net;
    CREATE SCHEMA IF NOT EXISTS cron;
    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO postgres, anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO postgres, anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO postgres, anon, authenticated, service_role;
  `);

  await applyMigration("supabase/migrations/0001_initial_schema.sql");
  await applyMigration("supabase/migrations/0003_grant_type_required_sections.sql");
  await applyMigration("supabase/migrations/0004_document_vectorization.sql");
  await applyMigration("supabase/migrations/0005_document_processing_queue.sql");
  await applyMigration("supabase/migrations/0006_add_extracted_text.sql", true);
  await applyMigration("supabase/migrations/0007_add_deep_research.sql");
  await applyMigration("supabase/migrations/0008_add_research_fields.sql");
  await applyMigration("supabase/migrations/0009_add_vector_store_id.sql");
  await applyMigration("supabase/migrations/0010_row_level_security.sql");
  await applyMigration("supabase/migrations/0011_protect_grant_application_openai_ids.sql");
  await applyMigration("supabase/migrations/0012_restrict_queue_inserts_and_extracted_text.sql");

  const executable = await psql(
    DATABASE,
    "SELECT has_function_privilege('authenticated', 'public.queue_document_for_processing(uuid, public.document_type)', 'EXECUTE');",
  );
  assertEquals(executable, "t", "authenticated cannot execute queue_document_for_processing");

  const postgrestBin = findPostgrest();
  const configDir = await Deno.makeTempDir({ prefix: "postgrest-embed-" });
  const configPath = `${configDir}/postgrest.conf`;
  await Deno.writeTextFile(configPath, `
db-uri = "postgres://authenticator:${DB_PASSWORD}@127.0.0.1:5432/${DATABASE}"
db-schemas = "public"
db-anon-role = "anon"
db-extra-search-path = "public"
jwt-secret = "${JWT_SECRET}"
server-host = "127.0.0.1"
server-port = ${POSTGREST_PORT}
`);
  const postgrest = new Deno.Command(postgrestBin, {
    args: [configPath],
    stdout: "null",
    stderr: "piped",
  }).spawn();
  const postgrestLog = await Deno.makeTempFile({ prefix: "postgrest-embed-", suffix: ".log" });
  const postgrestErrors = postgrest.stderr.pipeTo(Deno.openSync(postgrestLog, { write: true, create: true }).writable);
  const exited = postgrest.status.then(async (status) => {
    await postgrestErrors.catch(() => {});
    const log = await Deno.readTextFile(postgrestLog).catch(() => "");
    throw new Error(`postgrest exited ${status.code}\n${log}`);
  });
  await Promise.race([waitForPort(POSTGREST_PORT), exited]);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("api.openai.com")) {
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      const body = await requestBody(input, init);
      return openAiResponse(method, url, body);
    }
    return await originalFetch(input, init);
  };

  Deno.serve({ port: GATEWAY_PORT, hostname: "127.0.0.1", onListen() {} }, async (req) => {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/rest/v1/")) {
      const target = `http://127.0.0.1:${POSTGREST_PORT}${url.pathname.slice("/rest/v1".length)}${url.search}`;
      const headers = new Headers(req.headers);
      headers.delete("host");
      headers.delete("content-length");
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const response = await originalFetch(target, {
        method: req.method,
        headers,
        body: hasBody ? await req.arrayBuffer() : undefined,
      });
      const outHeaders = new Headers(response.headers);
      outHeaders.delete("content-encoding");
      outHeaders.delete("transfer-encoding");
      outHeaders.delete("content-length");
      if (response.status === 204 || response.status === 205 || response.status === 304) {
        await response.arrayBuffer().catch(() => {});
        return new Response(null, { status: response.status, headers: outHeaders });
      }
      return new Response(await response.arrayBuffer(), { status: response.status, headers: outHeaders });
    }
    if (url.pathname.startsWith("/storage/v1/object/")) {
      return await storageObject(req, url);
    }
    return new Response(JSON.stringify({ message: "not found", path: url.pathname }), { status: 404 });
  });

  const supabaseUrl = `http://127.0.0.1:${GATEWAY_PORT}`;
  Deno.env.set("SUPABASE_URL", supabaseUrl);
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", serviceKey);
  Deno.env.set("OPENAI_API_KEY", "placeholder-openai-key");
  await seed();
  return { attackerJwt, victimJwt, serviceKey, supabaseUrl };
}

async function seed(): Promise<void> {
  resetOpenAiProject();
  await psql(DATABASE, `
    DELETE FROM public.grant_application_document_vectors;
    DELETE FROM public.grant_application_section_document_vectors;
    DELETE FROM public.document_processing_queue;
    DELETE FROM public.processing_logs;
    DELETE FROM public.grant_application_section_documents;
    DELETE FROM public.grant_application_documents;
    DELETE FROM public.grant_application_section;
    DELETE FROM public.grant_application_deep_research;
    DELETE FROM public.grant_applications;
    DELETE FROM storage.objects;
    DELETE FROM public.grant_opportunities;
    DELETE FROM public.grants;
    DELETE FROM public.grant_sections;
    DELETE FROM public.organizations;
    DELETE FROM auth.users;
    INSERT INTO auth.users (id, aud, role, email) VALUES
      ('${IDS.attacker}', 'authenticated', 'authenticated', 'attacker@example.test'),
      ('${IDS.victim}', 'authenticated', 'authenticated', 'victim@example.test');
    INSERT INTO public.organizations (id, name) VALUES ('${IDS.org}', 'Example Funder');
    INSERT INTO public.grants (id, organization_id, name) VALUES ('${IDS.grant}', '${IDS.org}', 'Example Grant');
    INSERT INTO public.grant_opportunities (id, announcement_number, title, release_date, open_date, expiration_date, grant_id)
      VALUES ('${IDS.opportunity}', 'ANN-EMBED', 'Example Opportunity', DATE '2026-01-01', DATE '2026-01-01', DATE '2026-12-31', '${IDS.grant}');
    INSERT INTO public.grant_sections (id, name, output_type) VALUES ('${IDS.sectionTemplate}', 'Narrative', 'text');
    INSERT INTO public.grant_applications (id, user_id, grant_opportunity_id, description) VALUES
      ('${IDS.victimApp}', '${IDS.victim}', '${IDS.opportunity}', 'Victim application'),
      ('${IDS.attackerApp}', '${IDS.attacker}', '${IDS.opportunity}', 'Attacker application');
    INSERT INTO storage.objects (bucket_id, name, content) VALUES
      ('grant-attachments', '${IDS.victimApp}/notes.txt', '${NARRATIVE}'),
      ('grant-attachments', '${IDS.attackerApp}/notes.txt', '${NARRATIVE}');
    INSERT INTO public.grant_application_documents (id, grant_application_id, file_name, file_type, file_path, vectorization_status)
      VALUES ('${IDS.victimDoc}', '${IDS.victimApp}', 'notes.txt', 'txt', '${IDS.victimApp}/notes.txt', 'completed');
  `);
}

async function storageObject(req: Request, url: URL): Promise<Response> {
  const prefix = "/storage/v1/object/";
  const objectPath = decodeURIComponent(url.pathname.slice(prefix.length));
  const slash = objectPath.indexOf("/");
  if (slash < 0) return Response.json({ message: "invalid object path" }, { status: 400 });
  const bucket = objectPath.slice(0, slash);
  const name = objectPath.slice(slash + 1);
  if (bucket !== "grant-attachments") return Response.json({ message: "bucket not found" }, { status: 404 });
  let claims: Record<string, unknown>;
  try {
    claims = await verifyJwt((req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, ""));
  } catch (error) {
    return Response.json({ message: error instanceof Error ? error.message : "invalid JWT" }, { status: 403 });
  }
  const role = String(claims.role ?? "");
  if (role !== "authenticated" && role !== "service_role") {
    return Response.json({ message: "invalid role" }, { status: 403 });
  }
  if (req.method === "GET" || req.method === "HEAD") {
    const content = await readObject(role, String(claims.sub ?? ""), name);
    if (content === null) return Response.json({ message: "Object not found" }, { status: 404 });
    return new Response(req.method === "HEAD" ? null : content, {
      status: 200,
      headers: { "content-type": "text/plain" },
    });
  }
  if (req.method === "POST" || req.method === "PUT") {
    const content = await req.text();
    const result = await writeObject(role, String(claims.sub ?? ""), name, content);
    if (!result.ok) return Response.json({ message: "Access denied", details: result.error }, { status: 403 });
    return Response.json({ Key: objectPath });
  }
  return Response.json({ message: "method not allowed" }, { status: 405 });
}

async function readObject(role: string, sub: string, name: string): Promise<string | null> {
  const claims = JSON.stringify({ role, sub }).replaceAll("'", "''");
  const safeName = name.replaceAll("'", "''");
  try {
    const value = await psql(DATABASE, `
      BEGIN;
      SELECT set_config('role', '${role}', true);
      SELECT set_config('request.jwt.claim.role', '${role}', true);
      SELECT set_config('request.jwt.claim.sub', '${sub}', true);
      SELECT set_config('request.jwt.claims', '${claims}', true);
      SELECT coalesce(content, '') FROM storage.objects
        WHERE bucket_id = 'grant-attachments' AND name = '${safeName}';
      COMMIT;
    `);
    const lines = value.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
    return lines.at(-1) ?? "";
  } catch {
    return null;
  }
}

async function writeObject(
  role: string,
  sub: string,
  name: string,
  content: string,
): Promise<{ ok: boolean; error: string }> {
  const claims = JSON.stringify({ role, sub }).replaceAll("'", "''");
  const sql = `
BEGIN;
SELECT set_config('role', '${role}', true);
SELECT set_config('request.jwt.claim.role', '${role}', true);
SELECT set_config('request.jwt.claim.sub', '${sub}', true);
SELECT set_config('request.jwt.claims', '${claims}', true);
INSERT INTO storage.objects (bucket_id, name, content)
VALUES ('grant-attachments', '${name.replaceAll("'", "''")}', '${content.replaceAll("'", "''")}')
ON CONFLICT (bucket_id, name) DO UPDATE SET content = EXCLUDED.content;
COMMIT;
`;
  try {
    await psql(DATABASE, sql);
    return { ok: true, error: "" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function rest(
  supabaseUrl: string,
  token: string,
  method: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; text: string }> {
  const response = await fetch(`${supabaseUrl}/rest/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      Prefer: "return=representation",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, text: await response.text() };
}

async function queueOwnedDocument(
  supabaseUrl: string,
  token: string,
  documentId: string,
  documentType: "application" | "section",
): Promise<{ status: number; text: string }> {
  return await rest(supabaseUrl, token, "POST", "/rpc/queue_document_for_processing", {
    p_document_id: documentId,
    p_document_type: documentType,
  });
}

async function vectorCount(table: string, documentId: string): Promise<number> {
  const value = await psql(
    DATABASE,
    `SELECT count(*) FROM public.${table} WHERE document_id = '${documentId}';`,
  );
  return Number(value);
}

async function reprocess(
  ctx: Awaited<typeof boot>,
  token: string,
  documentId: string,
  documentType: "application" | "section",
  documentTable: string,
): Promise<void> {
  let again = await queueOwnedDocument(ctx.harness.supabaseUrl, token, documentId, documentType);
  if (again.status >= 400) {
    // A refusal based only on how recent the last pass was must still hold after
    // that pass is no longer recent. Aging the stored timestamps models that wait
    // without depending on a particular cooldown.
    await psql(DATABASE, `
      UPDATE public.${documentTable}
      SET last_vectorized_at = NOW() - INTERVAL '10 years'
      WHERE id = '${documentId}';
      UPDATE public.document_processing_queue
      SET updated_at = NOW() - INTERVAL '10 years'
      WHERE document_id = '${documentId}' AND document_type = '${documentType}';
    `);
    again = await queueOwnedDocument(ctx.harness.supabaseUrl, token, documentId, documentType);
  }
  if (again.status < 300) await runPipeline(ctx, documentId, documentType);
}

async function runPipeline(
  ctx: Awaited<typeof boot>,
  documentId: string,
  documentType: "application" | "section",
): Promise<void> {
  const row = await psql(
    DATABASE,
    `SELECT id::text || '|' || status::text FROM public.document_processing_queue WHERE document_id = '${documentId}' AND document_type = '${documentType}';`,
  );
  const [id, status] = row.split("|");
  assert(id, `queue row missing for ${documentId}`);
  assertEquals(status, "pending", `queue status after queue_document_for_processing was ${status}`);

  const extractResponse = await ctx.extract(new Request("http://127.0.0.1/functions/v1/extract-text", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ctx.harness.serviceKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      id,
      document_id: documentId,
      document_type: documentType,
      status,
    }),
  }));
  const extractBody = await extractResponse.text();
  assertEquals(extractResponse.status, 200, extractBody);

  const vectorizeResponse = await ctx.vectorize(new Request("http://127.0.0.1/functions/v1/vectorize-worker", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ctx.harness.serviceKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ document_id: documentId, document_type: documentType, status: "extracted" }),
  }));
  const vectorizeBody = await vectorizeResponse.text();
  assertEquals(vectorizeResponse.status, 200, vectorizeBody);
  const processed = JSON.parse(vectorizeBody).processed;
  assert(processed >= 1, `vectorize worker did not claim the document: ${vectorizeBody}`);
}

test("reprocessing an owned application document does not keep another OpenAI file batch or vector copy", async (ctx) => {
  await seed();
  const created = await rest(ctx.harness.supabaseUrl, ctx.harness.attackerJwt, "POST", "/grant_application_documents", {
    id: IDS.appDoc,
    grant_application_id: IDS.attackerApp,
    file_name: "notes.txt",
    file_type: "txt",
    file_path: `${IDS.attackerApp}/notes.txt`,
    vectorization_status: "pending",
  });
  assert(created.status < 300, created.text);

  const queued = await queueOwnedDocument(ctx.harness.supabaseUrl, ctx.harness.attackerJwt, IDS.appDoc, "application");
  assert(queued.status < 300, queued.text);
  await runPipeline(ctx, IDS.appDoc, "application");

  const filesAfterFirst = retainedOpenAiFiles();
  const vectorsAfterFirst = await vectorCount("grant_application_document_vectors", IDS.appDoc);
  assert(filesAfterFirst >= 1, "the first pass uploaded no OpenAI files");
  assert(vectorsAfterFirst >= 1, "the first pass stored no vectors");

  await reprocess(ctx, ctx.harness.attackerJwt, IDS.appDoc, "application", "grant_application_documents");

  const filesAfterSecond = retainedOpenAiFiles();
  const vectorsAfterSecond = await vectorCount("grant_application_document_vectors", IDS.appDoc);
  assert(
    filesAfterSecond <= filesAfterFirst,
    `OpenAI project still holds ${filesAfterSecond} files after a second pass; the first pass held ${filesAfterFirst}`,
  );
  assert(
    vectorsAfterSecond <= vectorsAfterFirst,
    `document ${IDS.appDoc} still has ${vectorsAfterSecond} vector rows after a second pass; the first pass stored ${vectorsAfterFirst}`,
  );
});

test("reprocessing an owned section document does not keep another copy of its vectors", async (ctx) => {
  await seed();
  const section = await rest(ctx.harness.supabaseUrl, ctx.harness.attackerJwt, "POST", "/grant_application_section", {
    id: IDS.attackerSection,
    grant_application_id: IDS.attackerApp,
    grant_section_id: IDS.sectionTemplate,
  });
  assert(section.status < 300, section.text);
  const upload = await fetch(`${ctx.harness.supabaseUrl}/storage/v1/object/grant-attachments/${IDS.attackerApp}/section-notes.txt`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ctx.harness.attackerJwt}`,
      "Content-Type": "text/plain",
    },
    body: NARRATIVE,
  });
  assertEquals(upload.status, 200, await upload.text());
  const created = await rest(
    ctx.harness.supabaseUrl,
    ctx.harness.attackerJwt,
    "POST",
    "/grant_application_section_documents",
    {
      id: IDS.sectionDoc,
      grant_application_section_id: IDS.attackerSection,
      file_name: "section-notes.txt",
      file_type: "txt",
      file_path: `${IDS.attackerApp}/section-notes.txt`,
      vectorization_status: "pending",
    },
  );
  assert(created.status < 300, created.text);

  const queued = await queueOwnedDocument(ctx.harness.supabaseUrl, ctx.harness.attackerJwt, IDS.sectionDoc, "section");
  assert(queued.status < 300, queued.text);
  const filesBefore = retainedOpenAiFiles();
  await runPipeline(ctx, IDS.sectionDoc, "section");

  const vectorsAfterFirst = await vectorCount("grant_application_section_document_vectors", IDS.sectionDoc);
  assert(vectorsAfterFirst >= 1, "the first pass stored no section vectors");
  assertEquals(retainedOpenAiFiles(), filesBefore, "section vectorization uploaded OpenAI files");

  await reprocess(
    ctx,
    ctx.harness.attackerJwt,
    IDS.sectionDoc,
    "section",
    "grant_application_section_documents",
  );

  const vectorsAfterSecond = await vectorCount("grant_application_section_document_vectors", IDS.sectionDoc);
  assert(
    vectorsAfterSecond <= vectorsAfterFirst,
    `section document still has ${vectorsAfterSecond} vector rows after a second pass; the first pass stored ${vectorsAfterFirst}`,
  );
  assert(
    retainedOpenAiFiles() <= filesBefore,
    `section reprocessing left ${retainedOpenAiFiles()} OpenAI files`,
  );
});

test("an applicant cannot queue another applicant's document", async (ctx) => {
  await seed();
  const before = retainedOpenAiFiles();
  const result = await queueOwnedDocument(ctx.harness.supabaseUrl, ctx.harness.attackerJwt, IDS.victimDoc, "application");
  assert(result.status >= 400, `expected a refusal, received ${result.status} ${result.text}`);
  const queued = await psql(
    DATABASE,
    `SELECT count(*) FROM public.document_processing_queue WHERE document_id = '${IDS.victimDoc}';`,
  );
  assertEquals(queued, "0");
  assertEquals(retainedOpenAiFiles(), before);
  const vectors = await vectorCount("grant_application_document_vectors", IDS.victimDoc);
  assertEquals(vectors, 0);
});

function embeddingVector(): number[] {
  const values = new Array<number>(1536).fill(0);
  values[0] = 0.125;
  return values;
}

function vectorStoreBody(id: string, name: string) {
  const attached = vectorStoreFiles.get(id)?.size ?? 0;
  return {
    id,
    object: "vector_store",
    name,
    status: "completed",
    created_at: 0,
    last_active_at: 0,
    file_counts: { in_progress: 0, completed: attached, failed: 0, cancelled: 0, total: attached },
    metadata: null,
    usage_bytes: attached,
  };
}

function fileBatchBody(id: string, vectorStoreId: string, total: number) {
  return {
    id,
    object: "vector_store.files_batch",
    created_at: 0,
    vector_store_id: vectorStoreId,
    status: "completed",
    file_counts: { in_progress: 0, completed: total, failed: 0, cancelled: 0, total },
  };
}

function page<T>(data: T[]): { object: "list"; data: T[]; has_more: boolean } {
  return { object: "list", data, has_more: false };
}

function openAiResponse(method: string, rawUrl: string, body: string): Response {
  const url = new URL(rawUrl);
  const path = url.pathname.replace(/\/+$/, "");

  if (method === "POST" && path.endsWith("/embeddings")) {
    return Response.json({
      object: "list",
      model: "text-embedding-ada-002",
      data: [{ object: "embedding", index: 0, embedding: embeddingVector() }],
      usage: { prompt_tokens: 1, total_tokens: 1 },
    });
  }

  if (method === "POST" && path.endsWith("/files")) {
    const id = `file_${++openaiSeq}`;
    projectFiles.set(id, { id, filename: `chunk-${id}.txt` });
    return Response.json({
      id,
      object: "file",
      bytes: 32,
      created_at: 0,
      filename: `chunk-${id}.txt`,
      purpose: "assistants",
      status: "uploaded",
    });
  }

  const fileMatch = path.match(/\/files\/([^/]+)$/);
  if (fileMatch && !path.includes("/vector_stores/")) {
    const id = fileMatch[1];
    if (method === "DELETE") {
      projectFiles.delete(id);
      for (const attached of vectorStoreFiles.values()) attached.delete(id);
      return Response.json({ id, object: "file", deleted: true });
    }
    if (method === "GET") {
      const file = projectFiles.get(id);
      if (!file) return Response.json({ error: { message: "not found" } }, { status: 404 });
      return Response.json({ id, object: "file", bytes: 32, created_at: 0, filename: file.filename, purpose: "assistants", status: "uploaded" });
    }
  }

  if (method === "GET" && path.endsWith("/files")) {
    return Response.json(page([...projectFiles.values()].map((file) => ({
      id: file.id,
      object: "file",
      bytes: 32,
      created_at: 0,
      filename: file.filename,
      purpose: "assistants",
      status: "uploaded",
    }))));
  }

  if (method === "POST" && path.endsWith("/vector_stores")) {
    const id = `vs_${++openaiSeq}`;
    vectorStoreFiles.set(id, new Set());
    const name = JSON.parse(body || "{}").name ?? id;
    return Response.json(vectorStoreBody(id, name));
  }

  const storeMatch = path.match(/\/vector_stores\/([^/]+)$/);
  if (storeMatch) {
    const id = storeMatch[1];
    if (method === "DELETE") {
      vectorStoreFiles.delete(id);
      return Response.json({ id, object: "vector_store.deleted", deleted: true });
    }
    if (method === "GET" || method === "POST") {
      if (!vectorStoreFiles.has(id)) return Response.json({ error: { message: "not found" } }, { status: 404 });
      return Response.json(vectorStoreBody(id, id));
    }
  }

  const batchMatch = path.match(/\/vector_stores\/([^/]+)\/file_batches$/);
  if (batchMatch && method === "POST") {
    const storeId = batchMatch[1];
    const attached = vectorStoreFiles.get(storeId) ?? new Set<string>();
    vectorStoreFiles.set(storeId, attached);
    const fileIds = JSON.parse(body || "{}").file_ids ?? [];
    for (const fileId of fileIds) attached.add(fileId);
    return Response.json(fileBatchBody(`vsfb_${++openaiSeq}`, storeId, fileIds.length));
  }

  const batchGet = path.match(/\/vector_stores\/([^/]+)\/file_batches\/([^/]+)$/);
  if (batchGet && method === "GET") {
    const storeId = batchGet[1];
    const total = vectorStoreFiles.get(storeId)?.size ?? 0;
    return Response.json(fileBatchBody(batchGet[2], storeId, total));
  }

  const storeFiles = path.match(/\/vector_stores\/([^/]+)\/files$/);
  if (storeFiles && method === "GET") {
    const ids = [...(vectorStoreFiles.get(storeFiles[1]) ?? [])];
    return Response.json(page(ids.map((id) => ({
      id,
      object: "vector_store.file",
      status: "completed",
      created_at: 0,
      last_error: null,
      usage_bytes: 32,
      vector_store_id: storeFiles[1],
    }))));
  }

  const storeFile = path.match(/\/vector_stores\/([^/]+)\/files\/([^/]+)$/);
  if (storeFile && method === "DELETE") {
    vectorStoreFiles.get(storeFile[1])?.delete(storeFile[2]);
    return Response.json({ id: storeFile[2], object: "vector_store.file.deleted", deleted: true });
  }

  if (method === "DELETE" && /\/(assistants|threads)\//.test(path)) {
    const id = path.split("/").pop() ?? "";
    return Response.json({ id, object: "deleted", deleted: true });
  }

  return Response.json({ error: { message: `unhandled openai request ${method} ${path}` } }, { status: 404 });
}

async function requestBody(input: RequestInfo | URL, init?: RequestInit): Promise<string> {
  const raw = init?.body ?? (input instanceof Request ? await input.clone().text() : undefined);
  if (typeof raw === "string") return raw;
  if (raw instanceof Uint8Array) return new TextDecoder().decode(raw);
  if (raw instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(raw));
  return "";
}

async function verifyJwt(token: string): Promise<Record<string, unknown>> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("invalid jwt");
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(JWT_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const signature = base64UrlToBytes(parts[2]);
  const ok = await crypto.subtle.verify("HMAC", key, signature, new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw new Error("invalid jwt signature");
  return JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[1])));
}

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((value.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function waitForPort(port: number): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 10000) {
    try {
      const connection = await Deno.connect({ hostname: "127.0.0.1", port });
      connection.close();
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`timed out waiting for port ${port}`);
}
