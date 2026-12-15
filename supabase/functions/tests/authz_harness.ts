/**
 * Runs the edge functions against PostgREST v14.18 and PostgreSQL, with the
 * storage upload check executed as the JWT role the way storage-api v1.98.7
 * does (set_config role, then INSERT into storage.objects).
 *
 * The database roles and grants follow supabase/postgres v17.12.0.006
 * migrations/db/init-scripts/00000000000000-initial-schema.sql: service_role
 * is NOINHERIT BYPASSRLS, and anon/authenticated/service_role receive grants
 * on public tables. auth.uid() follows GoTrue v2.199.0
 * migrations/20220224000811_update_auth_functions.up.sql.
 */
import { assert } from "jsr:@std/assert@1.0.19";

export const JWT_SECRET = "placeholder-jwt-secret-for-tests-only";
export const DB_PASSWORD = "placeholder-db-password";
export const OPENAI_PLACEHOLDER = "placeholder-openai-key";

export const IDS = {
  attacker: "11111111-1111-4111-8111-111111111111",
  victim: "22222222-2222-4222-8222-222222222222",
  stranger: "55555555-5555-4555-8555-555555555555",
  attackerApp: "33333333-3333-4333-8333-333333333333",
  victimApp: "44444444-4444-4444-8444-444444444444",
  org: "66666666-6666-4666-8666-666666666666",
  grant: "77777777-7777-4777-8777-777777777777",
  opportunity: "88888888-8888-4888-8888-888888888888",
} as const;

export const MARKERS = {
  victimResearch: "VICTIM_PRIVATE_RESEARCH_MARKER",
  victimDescription: "VICTIM_PRIVATE_DESCRIPTION_MARKER",
  attackerResearch: "ATTACKER_OWN_RESEARCH_MARKER",
  attackerDescription: "ATTACKER_OWN_DESCRIPTION_MARKER",
  generatedReport: "GENERATED_REPORT_BODY",
} as const;

export const THREADS = {
  victim: "thread_victim",
  attacker: "thread_attacker",
  assistant: "asst_research",
  vectorStore: "vs_research",
} as const;

export interface AppState {
  research_status: string;
  deep_research_prompt: string | null;
  openai_thread_id: string | null;
  documents: number;
  storage: Array<{ name: string; content: string | null }>;
  research_count: number;
}

export interface OpenAiCall {
  method: string;
  url: string;
  body: string;
}

export interface Harness {
  supabaseUrl: string;
  anonKey: string;
  serviceKey: string;
  attackerJwt: string;
  victimJwt: string;
  strangerJwt: string;
  openaiCalls: OpenAiCall[];
  reset(): Promise<void>;
  appState(applicationId: string): Promise<AppState>;
  stop(): Promise<void>;
}

const ROOT = new URL("../../../", import.meta.url);
const POSTGREST_PORT = 55921;
const GATEWAY_PORT = 55922;

let fetchWrapped = false;

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
}

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((value.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function signJwt(payload: Record<string, unknown>): Promise<string> {
  const header = bytesToBase64Url(new TextEncoder().encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(JWT_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${header}.${body}`));
  return `${header}.${body}.${bytesToBase64Url(new Uint8Array(signature))}`;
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
  const ok = await crypto.subtle.verify(
    "HMAC",
    key,
    base64UrlToBytes(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!ok) throw new Error("invalid jwt signature");
  return JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[1])));
}

async function psql(database: string, sql: string, user?: { name: string; password: string }): Promise<string> {
  const args = ["-v", "ON_ERROR_STOP=1", "-d", database, "-t", "-A", "-c", sql];
  const command = user
    ? new Deno.Command("psql", {
      args: ["-h", "127.0.0.1", "-U", user.name, ...args],
      env: { ...Deno.env.toObject(), PGPASSWORD: user.password },
      stdout: "piped",
      stderr: "piped",
    })
    : new Deno.Command("sudo", {
      args: ["-u", "postgres", "psql", ...args],
      stdout: "piped",
      stderr: "piped",
    });
  const output = await command.output();
  const stdout = new TextDecoder().decode(output.stdout);
  const stderr = new TextDecoder().decode(output.stderr);
  if (!output.success) {
    throw new Error(stderr || stdout || `psql exited ${output.code}`);
  }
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
  const candidates = ["/tmp/bin/postgrest", "/usr/local/bin/postgrest", "/usr/bin/postgrest"];
  for (const candidate of candidates) {
    try {
      Deno.statSync(candidate);
      return candidate;
    } catch {
      // try the next location
    }
  }
  throw new Error("PostgREST v14.18 binary not found. Set POSTGREST_BIN.");
}

async function storageWrite(options: {
  role: string;
  sub: string;
  name: string;
  content: string;
  upsert: boolean;
}): Promise<{ ok: boolean; error: string }> {
  const claims = JSON.stringify({ role: options.role, sub: options.sub });
  const sql = `
BEGIN;
SELECT set_config('role', '${options.role}', true);
SELECT set_config('request.jwt.claim.role', '${options.role}', true);
SELECT set_config('request.jwt.claim.sub', '${options.sub}', true);
SELECT set_config('request.jwt.claims', '${claims.replaceAll("'", "''")}', true);
INSERT INTO storage.objects (bucket_id, name, content)
VALUES ('grant-attachments', '${options.name.replaceAll("'", "''")}', '${options.content.replaceAll("'", "''")}')
ON CONFLICT (bucket_id, name) DO UPDATE SET content = EXCLUDED.content
WHERE ${options.upsert ? "TRUE" : "FALSE"};
COMMIT;
`;
  try {
    await psql("fundflow_authz", sql, { name: "authenticator", password: DB_PASSWORD });
    return { ok: true, error: "" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function startHarness(): Promise<Harness> {
  const postgrestBin = findPostgrest();
  const exp = Math.floor(Date.now() / 1000) + 60 * 60;
  const anonKey = await signJwt({ role: "anon", exp });
  const serviceKey = await signJwt({ role: "service_role", exp });
  const attackerJwt = await signJwt({ sub: IDS.attacker, role: "authenticated", aud: "authenticated", exp });
  const victimJwt = await signJwt({ sub: IDS.victim, role: "authenticated", aud: "authenticated", exp });
  const strangerJwt = await signJwt({ sub: IDS.stranger, role: "authenticated", aud: "authenticated", exp });

  await psql("postgres", `
    SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'fundflow_authz' AND pid <> pg_backend_pid();
  `);
  await psql("postgres", "DROP DATABASE IF EXISTS fundflow_authz;");
  await psql("postgres", `
    DO $$ BEGIN CREATE ROLE anon NOLOGIN NOINHERIT; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN CREATE ROLE authenticated NOLOGIN NOINHERIT; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN CREATE ROLE authenticator NOINHERIT LOGIN PASSWORD '${DB_PASSWORD}'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    ALTER ROLE service_role NOINHERIT BYPASSRLS;
    ALTER ROLE anon NOINHERIT NOBYPASSRLS;
    ALTER ROLE authenticated NOINHERIT NOBYPASSRLS;
    ALTER ROLE authenticator NOINHERIT LOGIN PASSWORD '${DB_PASSWORD}';
    GRANT anon, authenticated, service_role TO authenticator;
  `);
  await psql("postgres", "CREATE DATABASE fundflow_authz;");
  await psql("fundflow_authz", `
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE TABLE IF NOT EXISTS auth.users (
      id uuid PRIMARY KEY,
      aud varchar(255),
      role varchar(255),
      email varchar(255)
    );
    CREATE OR REPLACE FUNCTION auth.uid()
    RETURNS uuid
    LANGUAGE sql STABLE
    AS $$
      SELECT coalesce(
        nullif(current_setting('request.jwt.claim.sub', true), ''),
        (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
      )::uuid
    $$;
    CREATE OR REPLACE FUNCTION auth.role()
    RETURNS text
    LANGUAGE sql STABLE
    AS $$
      SELECT coalesce(
        nullif(current_setting('request.jwt.claim.role', true), ''),
        (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role')
      )::text
    $$;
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

    CREATE OR REPLACE FUNCTION public.update_updated_at_column()
    RETURNS TRIGGER AS $$
    BEGIN
      NEW.updated_at = NOW();
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
  `);

  const migrations = [
    "supabase/migrations/0001_initial_schema.sql",
    "supabase/migrations/0003_grant_type_required_sections.sql",
    "supabase/migrations/0007_add_deep_research.sql",
    "supabase/migrations/0008_add_research_fields.sql",
    "supabase/migrations/0009_add_vector_store_id.sql",
    "supabase/migrations/0014_limit_research_content.sql",
    "supabase/migrations/0015_limit_grant_application_description.sql",
    "supabase/migrations/0016_assistant_run_lease.sql",
  ];
  for (const migration of migrations) {
    await psqlFile("fundflow_authz", new URL(migration, ROOT).pathname);
  }
  await psql("fundflow_authz", `
    ALTER TABLE public.grant_application_documents
      ADD COLUMN vectorization_status VARCHAR(50) DEFAULT 'pending',
      ADD COLUMN vectorization_error TEXT,
      ADD COLUMN last_vectorized_at TIMESTAMPTZ;
    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
    GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
    GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO anon, authenticated, service_role;
  `);

  const configDir = await Deno.makeTempDir({ prefix: "postgrest-authz-" });
  const configPath = `${configDir}/postgrest.conf`;
  await Deno.writeTextFile(configPath, `
db-uri = "postgres://authenticator:${DB_PASSWORD}@127.0.0.1:5432/fundflow_authz"
db-schemas = "public"
db-anon-role = "anon"
db-extra-search-path = "public"
jwt-secret = "${JWT_SECRET}"
server-host = "127.0.0.1"
server-port = ${POSTGREST_PORT}
`);
  const postgrestLog = await Deno.makeTempFile({ prefix: "postgrest-", suffix: ".log" });
  const postgrest = new Deno.Command(postgrestBin, {
    args: [configPath],
    stdout: "null",
    stderr: "piped",
  }).spawn();
  const postgrestErrors = postgrest.stderr.pipeTo(
    Deno.openSync(postgrestLog, { write: true, create: true }).writable,
  );
  const exited = postgrest.status.then(async (status) => {
    await postgrestErrors.catch(() => {});
    const log = await Deno.readTextFile(postgrestLog).catch(() => "");
    throw new Error(`postgrest exited ${status.code}\n${log}`);
  });
  await Promise.race([waitForPort(POSTGREST_PORT), exited]);

  const openaiCalls: OpenAiCall[] = [];
  if (!fetchWrapped) {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.openai.com")) {
        const method = init?.method ?? (input instanceof Request ? input.method : "GET");
        const body = typeof init?.body === "string" ? init.body : "";
        openaiCalls.push({ method, url, body });
        return openAiResponse(method, url);
      }
      return await originalFetch(input, init);
    };
    fetchWrapped = true;
  }

  const gateway = Deno.serve({ port: GATEWAY_PORT, hostname: "127.0.0.1", onListen() {} }, async (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/auth/v1/user" && req.method === "GET") {
      return await authUser(req);
    }
    if (url.pathname.startsWith("/rest/v1/")) {
      return await proxyRest(req, url);
    }
    if (url.pathname.startsWith("/storage/v1/object/") && (req.method === "POST" || req.method === "PUT")) {
      return await storageUpload(req, url);
    }
    return new Response(JSON.stringify({ message: "not found", path: url.pathname }), { status: 404 });
  });

  const harness: Harness = {
    supabaseUrl: `http://127.0.0.1:${GATEWAY_PORT}`,
    anonKey,
    serviceKey,
    attackerJwt,
    victimJwt,
    strangerJwt,
    openaiCalls,
    reset: async () => {
      openaiCalls.length = 0;
      await seed();
    },
    appState,
    async stop() {
      await gateway.shutdown();
      postgrest.kill("SIGTERM");
      await postgrest.status;
    },
  };

  await seed();
  await assertStorageMatchesMigration();
  Deno.env.set("SUPABASE_URL", harness.supabaseUrl);
  Deno.env.set("SUPABASE_ANON_KEY", harness.anonKey);
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", harness.serviceKey);
  Deno.env.set("OPENAI_API_KEY", OPENAI_PLACEHOLDER);
  Deno.env.set("OPENAI_MODEL", "gpt-4o");
  return harness;
}

async function authUser(req: Request): Promise<Response> {
  try {
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const claims = await verifyJwt(token);
    const sub = String(claims.sub ?? "");
    if (!sub) {
      return new Response(JSON.stringify({ message: "invalid claim: missing sub" }), { status: 403 });
    }
    const row = await psql("fundflow_authz", `SELECT id::text FROM auth.users WHERE id = '${sub}'`);
    if (!row) {
      return new Response(JSON.stringify({ message: "User from sub claim in JWT does not exist" }), { status: 403 });
    }
    return Response.json({ id: row, aud: "authenticated", role: "authenticated" });
  } catch (error) {
    return new Response(JSON.stringify({ message: error instanceof Error ? error.message : "invalid JWT" }), { status: 403 });
  }
}

async function proxyRest(req: Request, url: URL): Promise<Response> {
  const target = `http://127.0.0.1:${POSTGREST_PORT}${url.pathname.slice("/rest/v1".length)}${url.search}`;
  const headers = new Headers(req.headers);
  headers.delete("host");
  headers.delete("content-length");
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const response = await fetch(target, {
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

async function storageUpload(req: Request, url: URL): Promise<Response> {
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
  if (role !== "anon" && role !== "authenticated" && role !== "service_role") {
    return Response.json({ message: "invalid role" }, { status: 403 });
  }
  const content = await req.text();
  const upsert = req.headers.get("x-upsert") === "true";
  const result = await storageWrite({
    role,
    sub: String(claims.sub ?? ""),
    name,
    content,
    upsert,
  });
  if (!result.ok) {
    return Response.json({ message: "Access denied", statusCode: "403", details: result.error }, { status: 403 });
  }
  return Response.json({ Key: objectPath });
}

async function seed(): Promise<void> {
  await psql("fundflow_authz", `
    DELETE FROM storage.objects;
    DELETE FROM public.grant_application_deep_research;
    DELETE FROM public.grant_application_documents;
    DELETE FROM public.grant_applications;
    DELETE FROM public.grant_opportunities;
    DELETE FROM public.grants;
    DELETE FROM public.organizations;
    DELETE FROM auth.users;
    INSERT INTO auth.users (id, aud, role, email) VALUES
      ('${IDS.attacker}', 'authenticated', 'authenticated', 'attacker@example.test'),
      ('${IDS.victim}', 'authenticated', 'authenticated', 'victim@example.test'),
      ('${IDS.stranger}', 'authenticated', 'authenticated', 'stranger@example.test');
    INSERT INTO public.organizations (id, name) VALUES ('${IDS.org}', 'Example Funder');
    INSERT INTO public.grants (id, organization_id, name) VALUES ('${IDS.grant}', '${IDS.org}', 'Example Grant');
    INSERT INTO public.grant_opportunities (id, announcement_number, title, release_date, open_date, expiration_date, grant_id)
      VALUES ('${IDS.opportunity}', 'ANN-1', 'Example Opportunity', DATE '2026-01-01', DATE '2026-01-01', DATE '2026-12-31', '${IDS.grant}');
    INSERT INTO public.grant_applications (
      id, user_id, grant_opportunity_id, description, openai_thread_id, research_assistant_id, research_status, vector_store_id
    ) VALUES
      ('${IDS.victimApp}', '${IDS.victim}', '${IDS.opportunity}', '${MARKERS.victimDescription}', '${THREADS.victim}', '${THREADS.assistant}', 'in_progress', '${THREADS.vectorStore}'),
      ('${IDS.attackerApp}', '${IDS.attacker}', '${IDS.opportunity}', '${MARKERS.attackerDescription}', '${THREADS.attacker}', '${THREADS.assistant}', 'in_progress', '${THREADS.vectorStore}');
    INSERT INTO public.grant_application_deep_research (grant_application_id, interaction_type, content, created_at) VALUES
      ('${IDS.victimApp}', 'ai_output', '${MARKERS.victimResearch}', NOW() - INTERVAL '2 minutes'),
      ('${IDS.victimApp}', 'user_response', '${MARKERS.victimResearch} user reply', NOW() - INTERVAL '1 minute'),
      ('${IDS.attackerApp}', 'ai_output', '${MARKERS.attackerResearch}', NOW() - INTERVAL '2 minutes'),
      ('${IDS.attackerApp}', 'user_response', '${MARKERS.attackerResearch} user reply', NOW() - INTERVAL '1 minute');
  `);
}

async function appState(applicationId: string): Promise<AppState> {
  const raw = await psql("fundflow_authz", `
    SELECT json_build_object(
      'research_status', a.research_status,
      'deep_research_prompt', a.deep_research_prompt,
      'openai_thread_id', a.openai_thread_id,
      'documents', (SELECT count(*) FROM public.grant_application_documents d WHERE d.grant_application_id = a.id),
      'storage', (
        SELECT coalesce(json_agg(json_build_object('name', o.name, 'content', o.content)), '[]'::json)
        FROM storage.objects o
        WHERE split_part(o.name, '/', 1) = a.id::text
      ),
      'research_count', (SELECT count(*) FROM public.grant_application_deep_research r WHERE r.grant_application_id = a.id)
    )::text
    FROM public.grant_applications a
    WHERE a.id = '${applicationId}';
  `);
  return JSON.parse(raw) as AppState;
}

async function assertStorageMatchesMigration(): Promise<void> {
  const denied = await storageWrite({
    role: "authenticated",
    sub: IDS.attacker,
    name: `${IDS.victimApp}/policy-probe.md`,
    content: "denied",
    upsert: true,
  });
  assert(!denied.ok, `authenticated upload into another applicant's folder was allowed: ${denied.error}`);
  const allowed = await storageWrite({
    role: "authenticated",
    sub: IDS.victim,
    name: `${IDS.victimApp}/policy-own.md`,
    content: "allowed",
    upsert: true,
  });
  assert(allowed.ok, `owner upload was rejected: ${allowed.error}`);
  const bypass = await storageWrite({
    role: "service_role",
    sub: "",
    name: `${IDS.victimApp}/policy-service.md`,
    content: "bypass",
    upsert: true,
  });
  assert(bypass.ok, `service_role upload did not bypass storage RLS: ${bypass.error}`);
  await psql("fundflow_authz", "DELETE FROM storage.objects;");
}

function openAiResponse(method: string, url: string): Response {
  if (method === "POST" && /\/threads\/[^/]+\/messages$/.test(url)) {
    return Response.json({ id: "msg_user", object: "thread.message", role: "user", content: [] });
  }
  if (method === "POST" && /\/threads\/[^/]+\/runs$/.test(url)) {
    return Response.json({ id: "run_1", object: "thread.run", status: "queued" });
  }
  if (method === "GET" && /\/threads\/[^/]+\/runs\/[^/]+$/.test(url)) {
    return Response.json({ id: "run_1", object: "thread.run", status: "completed" });
  }
  if (method === "GET" && /\/threads\/[^/]+\/messages/.test(url)) {
    return Response.json({
      object: "list",
      data: [{
        id: "msg_assistant",
        role: "assistant",
        content: [{ type: "text", text: { value: MARKERS.generatedReport, annotations: [] } }],
      }],
    });
  }
  if (method === "POST" && /\/threads$/.test(url)) {
    return Response.json({ id: "thread_created", object: "thread" });
  }
  return Response.json({ error: { message: `unhandled openai request ${method} ${url}` } }, { status: 404 });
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

export async function loadEdgeHandler(moduleUrl: string): Promise<(req: Request) => Promise<Response>> {
  const originalServe = Deno.serve;
  let captured: ((req: Request) => Promise<Response>) | undefined;
  Deno.serve = ((...args: unknown[]) => {
    const handler = args.find((argument) => typeof argument === "function") as
      | ((req: Request) => Promise<Response>)
      | undefined;
    if (!handler) throw new Error("Deno.serve handler was not a function");
    captured = handler;
    return {
      finished: Promise.resolve(),
      shutdown() {},
      ref() {},
      unref() {},
      addr: { hostname: "127.0.0.1", port: 0, transport: "tcp" as const },
    };
  }) as typeof Deno.serve;
  try {
    await import(moduleUrl);
  } finally {
    Deno.serve = originalServe;
  }
  if (!captured) throw new Error(`module ${moduleUrl} did not register a server`);
  return captured;
}
