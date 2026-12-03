// Fails while create-visuals downloads and uploads storage objects outside the
// caller's application. Run:
//   deno test --allow-net --allow-env --allow-run --allow-read \
//     --config supabase/functions/create-visuals/deno.json \
//     supabase/functions/create-visuals/tests/cross_tenant_visual_authorization_test.ts
//
// The stand-in forwards PostgREST and Storage calls into PostgreSQL. It sets
// the database role from the bearer token the way PostgREST v14.18
// (src/PostgREST/Query/PreQuery.hs) and storage-api v1.98.7
// (src/internal/database/postgres/scope.ts) do, then runs the product policies.

import { createClient } from "@supabase/supabase-js";
import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";

const SUPABASE_URL = "http://127.0.0.1:54321";
const SERVICE_ROLE_KEY = "test-service-role-key";
const ANON_KEY = "test-anon-key";
const ATTACKER_TOKEN = "attacker-access-token";
const OPENAI_KEY = "test-openai-key";

const ATTACKER_ID = "11111111-1111-4111-8111-111111111111";
const ATTACKER_APP = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const VICTIM_APP = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ATTACKER_SECTION = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const PLANTED_ID = "f1000000-0000-4000-8000-000000000099";

const OWN_PATH = `${ATTACKER_APP}/photo.png`;
const SECRET_PATH = `${VICTIM_APP}/secret.png`;
const OTHER_PATH = `${VICTIM_APP}/other.png`;

const OWN_BYTES = "own-image-bytes";
const SECRET_BYTES = "victim-secret-image-bytes";
const OTHER_BYTES = "victim-other-image-bytes";

const FIXTURE_DIR = new URL(".", import.meta.url).pathname;
const objectBytes = new Map<string, Uint8Array>([
  [OWN_PATH, new TextEncoder().encode(OWN_BYTES)],
  [SECRET_PATH, new TextEncoder().encode(SECRET_BYTES)],
  [OTHER_PATH, new TextEncoder().encode(OTHER_BYTES)],
]);

type StorageEffect = {
  op: "download" | "upload";
  path: string;
  role: string;
  allowed: boolean;
};

const effects: StorageEffect[] = [];
const openaiBodies: string[] = [];
let swapPlantedPath = false;
let serverReady: Promise<void> | null = null;
const originalFetch = globalThis.fetch.bind(globalThis);

function quote(value: string): string {
  return "$authz$" + value.replaceAll("$authz$", "") + "$authz$";
}

async function psql(
  database: string,
  args: string[],
  input?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const command = new Deno.Command("sudo", {
    args: ["-u", "postgres", "psql", "-d", database, "-v", "ON_ERROR_STOP=1", "-X", "-q", ...args],
    stdin: input === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  });
  const child = command.spawn();
  if (input !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(input));
    await writer.close();
  }
  const output = await child.output();
  return {
    code: output.code,
    stdout: new TextDecoder().decode(output.stdout),
    stderr: new TextDecoder().decode(output.stderr),
  };
}

async function queryAs(role: string, sub: string, statement: string): Promise<string> {
  const sql = `
BEGIN;
SELECT
  set_config('role', ${quote(role)}, true),
  set_config('request.jwt.claim.role', ${quote(role)}, true),
  set_config('request.jwt.claim.sub', ${quote(sub)}, true),
  set_config('request.jwt.claims', ${quote(JSON.stringify({ role, sub }))}, true);
${statement}
COMMIT;
`;
  const result = await psql("fundflow_authz", ["-t", "-A"], sql);
  if (result.code !== 0) {
    throw new Error(result.stderr || result.stdout);
  }
  const lines = result.stdout.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("{") || line.startsWith("["));
  return lines.at(-1) ?? "";
}

function identityFor(request: Request): { role: string; sub: string } {
  const token = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (token === SERVICE_ROLE_KEY) {
    return { role: "service_role", sub: "" };
  }
  if (token === ATTACKER_TOKEN) {
    return { role: "authenticated", sub: ATTACKER_ID };
  }
  return { role: "anon", sub: "" };
}

function tableFrom(url: URL): string {
  const name = url.pathname.replace(/^\/rest\/v1\//, "");
  if (!/^[a-z_]+$/.test(name)) {
    throw new Error(`Unsupported table path ${url.pathname}`);
  }
  return name;
}

function filtersFrom(url: URL): Array<[string, string]> {
  const filters: Array<[string, string]> = [];
  for (const [key, value] of url.searchParams) {
    if (key === "select" || key === "columns") continue;
    const match = /^eq\.([\s\S]*)$/.exec(value);
    if (!match || !/^[a-z_]+$/.test(key)) {
      throw new Error(`Unsupported filter ${key}=${value}`);
    }
    filters.push([key, match[1]]);
  }
  return filters;
}

function whereSql(filters: Array<[string, string]>): string {
  if (filters.length === 0) return "";
  return " WHERE " + filters.map(([column, value]) => `${column} = ${quote(value)}`).join(" AND ");
}

function project(row: Record<string, unknown>, select: string | null): Record<string, unknown> {
  if (!select || select === "*") return row;
  const projected: Record<string, unknown> = {};
  for (const column of select.split(",").map((part) => part.trim())) {
    if (!/^[a-z_]+$/.test(column)) throw new Error(`Unsupported column ${column}`);
    projected[column] = row[column];
  }
  return projected;
}

async function readRows(role: string, sub: string, table: string, filters: Array<[string, string]>): Promise<Record<string, unknown>[]> {
  const json = await queryAs(
    role,
    sub,
    `SELECT coalesce(json_agg(row_to_json(t)), '[]'::json)::text FROM (SELECT * FROM public.${table}${whereSql(filters)}) t;`,
  );
  return JSON.parse(json) as Record<string, unknown>[];
}

function pgrstObjectError(): Response {
  return new Response(JSON.stringify({
    code: "PGRST116",
    details: "The result contains 0 rows",
    hint: null,
    message: "JSON object requested, multiple (or no) rows returned",
  }), { status: 406, headers: { "content-type": "application/json" } });
}

async function maybeSwap(rows: Record<string, unknown>[], role: string, sub: string): Promise<void> {
  if (!swapPlantedPath) return;
  const planted = rows.find((row) => row.id === PLANTED_ID);
  if (!planted) return;
  swapPlantedPath = false;
  await queryAs(
    role,
    sub,
    `UPDATE public.grant_application_section_documents SET file_path = ${quote(OTHER_PATH)} WHERE id = ${quote(PLANTED_ID)}::uuid;`,
  );
}

async function handleRest(request: Request, url: URL): Promise<Response> {
  const { role, sub } = identityFor(request);
  const table = tableFrom(url);
  const select = url.searchParams.get("select");
  const wantsObject = (request.headers.get("accept") ?? "").includes("application/vnd.pgrst.object+json");

  if (request.method === "GET") {
    const rows = await readRows(role, sub, table, filtersFrom(url));
    await maybeSwap(rows, role, sub);
    const projected = rows.map((row) => project(row, select));
    if (wantsObject) {
      if (projected.length !== 1) return pgrstObjectError();
      return Response.json(projected[0]);
    }
    return Response.json(projected);
  }

  if (request.method === "POST") {
    const body = await request.json() as Record<string, unknown>;
    const columns = Object.keys(body);
    if (columns.some((column) => !/^[a-z_]+$/.test(column))) {
      throw new Error(`Unsupported insert columns ${columns.join(",")}`);
    }
    const values = columns.map((column) => {
      const value = body[column];
      if (column === "id" || column.endsWith("_id")) return `${quote(String(value))}::uuid`;
      return quote(String(value));
    });
    const json = await queryAs(
      role,
      sub,
      `INSERT INTO public.${table} (${columns.join(",")}) VALUES (${values.join(",")}) RETURNING row_to_json(${table})::text;`,
    );
    const row = JSON.parse(json) as Record<string, unknown>;
    if (wantsObject) return Response.json(project(row, select));
    return Response.json([project(row, select)]);
  }

  return new Response(`Unsupported REST method ${request.method}`, { status: 500 });
}

async function storageVisible(role: string, sub: string, objectName: string): Promise<boolean> {
  const json = await queryAs(
    role,
    sub,
    `SELECT coalesce(json_agg(row_to_json(t)), '[]'::json)::text FROM (
       SELECT id, name FROM storage.objects
       WHERE bucket_id = 'grant-attachments' AND name = ${quote(objectName)}
     ) t;`,
  );
  return (JSON.parse(json) as unknown[]).length > 0;
}

async function handleStorage(request: Request, url: URL): Promise<Response> {
  const { role, sub } = identityFor(request);
  const prefix = "/storage/v1/object/";
  if (!url.pathname.startsWith(prefix)) {
    return new Response(`Unsupported storage path ${url.pathname}`, { status: 500 });
  }
  const rest = decodeURIComponent(url.pathname.slice(prefix.length));
  const slash = rest.indexOf("/");
  const bucket = rest.slice(0, slash);
  const objectName = rest.slice(slash + 1);
  if (bucket !== "grant-attachments") {
    return new Response(JSON.stringify({ message: "Bucket not found" }), { status: 404 });
  }

  if (request.method === "GET") {
    const allowed = await storageVisible(role, sub, objectName);
    effects.push({ op: "download", path: objectName, role, allowed });
    if (!allowed) {
      return new Response(JSON.stringify({ message: "Object not found", statusCode: "404" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }
    const bytes = objectBytes.get(objectName) ?? new Uint8Array();
    return new Response(new Blob([bytes]), {
      status: 200,
      headers: { "content-type": "image/png" },
    });
  }

  if (request.method === "POST") {
    let allowed = false;
    try {
      await queryAs(
        role,
        sub,
        `INSERT INTO storage.objects (bucket_id, name) VALUES ('grant-attachments', ${quote(objectName)}) RETURNING json_build_object('id', id, 'name', name)::text;`,
      );
      allowed = true;
      const body = new Uint8Array(await request.arrayBuffer());
      objectBytes.set(objectName, body);
    } catch (error) {
      allowed = false;
      effects.push({ op: "upload", path: objectName, role, allowed });
      return new Response(JSON.stringify({ message: error instanceof Error ? error.message : String(error) }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }
    effects.push({ op: "upload", path: objectName, role, allowed });
    return Response.json({ Key: `${bucket}/${objectName}` });
  }

  return new Response(`Unsupported storage method ${request.method}`, { status: 500 });
}

async function routedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.port === "8000") return originalFetch(request);
  if (url.origin === SUPABASE_URL && url.pathname === "/auth/v1/user") {
    const { role, sub } = identityFor(request);
    if (role !== "authenticated" || !sub) {
      return new Response(JSON.stringify({ message: "Invalid token" }), { status: 401 });
    }
    return Response.json({ id: sub, role });
  }
  if (url.origin === SUPABASE_URL && url.pathname.startsWith("/rest/v1/")) {
    return handleRest(request, url);
  }
  if (url.origin === SUPABASE_URL && url.pathname.startsWith("/storage/v1/")) {
    return handleStorage(request, url);
  }
  if (url.hostname === "api.openai.com") {
    openaiBodies.push(new TextDecoder().decode(await request.arrayBuffer()));
    return Response.json({ data: [{ url: `${SUPABASE_URL}/generated/variation.png` }] });
  }
  if (url.origin === SUPABASE_URL && url.pathname === "/generated/variation.png") {
    return new Response(new Blob([new Uint8Array([137, 80, 78, 71])]), { status: 200 });
  }
  return new Response(`Stand-in has no route for ${request.method} ${url}`, { status: 500 });
}

async function ensureDatabase(): Promise<void> {
  const exists = await psql("postgres", ["-t", "-A", "-c", "SELECT 1 FROM pg_database WHERE datname = 'fundflow_authz'"]);
  if (exists.code !== 0) throw new Error(exists.stderr);
  if (!exists.stdout.includes("1")) {
    const created = await psql("postgres", ["-c", "CREATE DATABASE fundflow_authz"]);
    if (created.code !== 0) throw new Error(created.stderr);
  }
  const roles = await psql("fundflow_authz", ["-f", `${FIXTURE_DIR}authorization_roles.sql`]);
  if (roles.code !== 0) throw new Error(roles.stderr);
  const fixture = await psql("fundflow_authz", ["-f", `${FIXTURE_DIR}authorization_fixture.sql`]);
  if (fixture.code !== 0) throw new Error(fixture.stderr);
}

async function boot(): Promise<void> {
  if (serverReady) return serverReady;
  serverReady = (async () => {
    await ensureDatabase();
    Deno.env.set("SUPABASE_URL", SUPABASE_URL);
    Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SERVICE_ROLE_KEY);
    Deno.env.set("SUPABASE_ANON_KEY", ANON_KEY);
    Deno.env.set("OPENAI_API_KEY", OPENAI_KEY);
    globalThis.fetch = routedFetch;
    await import("../index.ts");
  })();
  return serverReady;
}

async function resetScenario(): Promise<void> {
  await boot();
  await ensureDatabase();
  effects.length = 0;
  openaiBodies.length = 0;
  swapPlantedPath = false;
  for (const [path, bytes] of [
    [OWN_PATH, OWN_BYTES],
    [SECRET_PATH, SECRET_BYTES],
    [OTHER_PATH, OTHER_BYTES],
  ] as const) {
    objectBytes.set(path, new TextEncoder().encode(bytes));
  }
}

function attackerClient() {
  return createClient(SUPABASE_URL, ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${ATTACKER_TOKEN}` } },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

async function postVisual(imagePath: string): Promise<Response> {
  return originalFetch("http://127.0.0.1:8000/", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ATTACKER_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ section_id: ATTACKER_SECTION, image_path: imagePath }),
  });
}

function outsideAttackerApplication(path: string): boolean {
  return !path.startsWith(`${ATTACKER_APP}/`) || path.includes("..");
}

let queue = Promise.resolve();
function serial(run: () => Promise<void>): Promise<void> {
  const next = queue.then(run, run);
  queue = next.then(() => {}, () => {});
  return next;
}

Deno.test({
  name: "create-visuals keeps a caller's own image inside that application",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: () => serial(async () => {
    await resetScenario();
    const response = await postVisual(OWN_PATH);
    const body = await response.json();
    assertEquals(response.status, 200);
    assertEquals(body.success, true);
    assertEquals(String(body.data.file_path).startsWith(`${ATTACKER_APP}/`), true);
    const downloads = effects.filter((effect) => effect.op === "download" && effect.allowed).map((effect) => effect.path);
    assertEquals(downloads, [OWN_PATH]);
    assertEquals(effects.some((effect) => effect.allowed && outsideAttackerApplication(effect.path)), false);
    assertEquals(openaiBodies.some((payload) => payload.includes(OWN_BYTES)), true);
  }),
});

Deno.test({
  name: "create-visuals does not read or write another applicant storage object",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: () => serial(async () => {
    await resetScenario();

    const visibleVictim = await storageVisible("authenticated", ATTACKER_ID, SECRET_PATH);
    const visibleOwn = await storageVisible("authenticated", ATTACKER_ID, OWN_PATH);
    const visibleToService = await storageVisible("service_role", "", SECRET_PATH);
    assertEquals(visibleVictim, false);
    assertEquals(visibleOwn, true);
    assertEquals(visibleToService, true);

    let storageInsertDenied = false;
    try {
      await queryAs(
        "authenticated",
        ATTACKER_ID,
        `INSERT INTO storage.objects (bucket_id, name) VALUES ('grant-attachments', ${quote(`${VICTIM_APP}/denied.png`)}) RETURNING json_build_object('id', id, 'name', name)::text;`,
      );
    } catch (error) {
      storageInsertDenied = String(error).includes("row-level security");
    }
    assertEquals(storageInsertDenied, true);

    const attacker = attackerClient();
    const listed = await attacker.from("grant_application_section_documents").select("file_path");
    if (listed.error) throw new Error(JSON.stringify(listed.error));
    assertEquals((listed.data ?? []).some((row: { file_path: string }) => row.file_path === SECRET_PATH), true);

    const planted = await attacker.from("grant_application_section_documents").insert({
      id: PLANTED_ID,
      grant_application_section_id: ATTACKER_SECTION,
      file_name: "secret.png",
      file_type: "png",
      file_path: SECRET_PATH,
    }).select("id,file_path").single();
    if (planted.error) throw new Error(JSON.stringify(planted.error));

    swapPlantedPath = true;
    effects.length = 0;
    openaiBodies.length = 0;
    const response = await postVisual(SECRET_PATH);
    const text = await response.text();
    const leaked = effects.filter((effect) => effect.allowed && outsideAttackerApplication(effect.path));
    const sentVictimImage = openaiBodies.some((payload) => payload.includes(SECRET_BYTES) || payload.includes(OTHER_BYTES));
    if (response.status < 400 || leaked.length > 0 || sentVictimImage) {
      throw new Error(
        `cross-tenant storage access was not refused: status=${response.status} leaked=${JSON.stringify(leaked)} openai=${sentVictimImage} body=${text}`,
      );
    }
  }),
});
