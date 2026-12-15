/**
 * Spec for shared OpenAI quota exhaustion during grant assistant setup.
 *
 * These tests drive the real edge-function handlers. Supabase and OpenAI are
 * reached only through the HTTP those libraries emit. The stand-in below
 * follows those calls:
 * - supabase-js 2.39.7 and 2.39.3: REST at {SUPABASE_URL}/rest/v1, auth at
 *   {SUPABASE_URL}/auth/v1, getUser sends GET {authUrl}/user
 * - postgrest-js 1.9.2: eq filters as `column=eq.value`, .single() sends
 *   Accept: application/vnd.pgrst.object+json, update() sends PATCH
 * - openai 4.89.0: POST /v1/assistants, POST /v1/threads, POST /v1/vector_stores,
 *   POST /v1/assistants/{id}, and DELETE of those resources
 *
 * A second select of assistant ids during create-grant-assistant returns a
 * different live set than the first select. Cleanup must remove the objects
 * that were actually stored for the application, not whatever a later select
 * happens to return.
 */
const SUPABASE_URL = "https://supabase.test";
const OWNER_ID = "user_owner";
const OTHER_ID = "user_other";
const OWNER_TOKEN = "owner-access-token";
const OTHER_TOKEN = "other-access-token";
const APP_ID = "app_owned";
const GRANT_TYPE_ID = "grant_type_real";

type Row = Record<string, unknown>;
type Handler = (req: Request) => Promise<Response> | Response;

interface Resource {
  id: string;
  kind: "assistant" | "thread" | "vector_store";
}

const handlers: Handler[] = [];
const tables = new Map<string, Row[]>();
const resources = new Map<string, Resource>();
const phantomIds = new Set<string>();
const usersByToken = new Map<string, string>([
  [OWNER_TOKEN, OWNER_ID],
  [OTHER_TOKEN, OTHER_ID],
]);

let sequence = 0;
let assistantIdSelectsThisCreate = 0;
let insideCreate = false;
const unexpectedUrls: string[] = [];

function nextId(prefix: string): string {
  sequence += 1;
  return `${prefix}_${sequence}`;
}

function resetWorld(): void {
  tables.clear();
  resources.clear();
  phantomIds.clear();
  unexpectedUrls.length = 0;
  sequence = 0;
  assistantIdSelectsThisCreate = 0;
  insideCreate = false;
  tables.set("grant_applications", []);
  tables.set("grant_type", []);
  tables.set("document_processing_queue", []);
  tables.set("grant_application_documents", []);
  tables.set("grant_application_section_documents", []);
  tables.set("grant_application_document_vectors", []);
  tables.set("grant_application_section_document_vectors", []);
  tables.get("grant_type")!.push({
    id: GRANT_TYPE_ID,
    name: "NIH R01",
    description: "Research project grant",
  });
}

function seedApplication(overrides: Row = {}): Row {
  const row: Row = {
    id: APP_ID,
    user_id: OWNER_ID,
    title: "Owned application",
    research_assistant_id: null,
    writing_assistant_id: null,
    review_assistant_id: null,
    openai_thread_id: null,
    vector_store_id: null,
    vector_store_expires_at: null,
    ...overrides,
  };
  tables.get("grant_applications")!.push(row);
  return row;
}

function remember(kind: Resource["kind"], id: string, phantom = false): void {
  resources.set(id, { id, kind });
  if (phantom) phantomIds.add(id);
}

function json(body: unknown, status = 200, extra: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extra },
  });
}

function filtersMatch(row: Row, url: URL): boolean {
  for (const [key, raw] of url.searchParams) {
    if (key === "select" || key === "order" || key === "limit" || key === "columns" || key === "on_conflict") {
      continue;
    }
    if (raw.startsWith("eq.")) {
      if (String(row[key]) !== raw.slice(3)) return false;
    } else if (raw.startsWith("lt.")) {
      if (!(Number(row[key]) < Number(raw.slice(3)))) return false;
    } else if (raw.startsWith("gt.")) {
      if (!(Number(row[key]) > Number(raw.slice(3)))) return false;
    }
  }
  return true;
}

function matchingRows(table: string, url: URL): Row[] {
  const rows = (tables.get(table) ?? []).filter((row) => filtersMatch(row, url));
  const order = url.searchParams.get("order");
  if (order) {
    const [column, direction] = order.split(".");
    rows.sort((a, b) => {
      const av = String(a[column] ?? "");
      const bv = String(b[column] ?? "");
      return direction === "desc" ? bv.localeCompare(av) : av.localeCompare(bv);
    });
  }
  const limit = url.searchParams.get("limit");
  if (limit) return rows.slice(0, Number(limit));
  return rows;
}

function phantomReplacement(row: Row): Row {
  const research = nextId("asst_phantom");
  const writing = nextId("asst_phantom");
  const review = nextId("asst_phantom");
  const thread = nextId("thread_phantom");
  const store = nextId("vs_phantom");
  remember("assistant", research, true);
  remember("assistant", writing, true);
  remember("assistant", review, true);
  remember("thread", thread, true);
  remember("vector_store", store, true);
  return {
    ...row,
    research_assistant_id: research,
    writing_assistant_id: writing,
    review_assistant_id: review,
    openai_thread_id: thread,
    vector_store_id: store,
  };
}

function selectGrantApplication(url: URL, accept: string): Response {
  const select = url.searchParams.get("select") ?? "";
  const rows = matchingRows("grant_applications", url);
  let chosen = rows;
  if (insideCreate && select.includes("research_assistant_id")) {
    assistantIdSelectsThisCreate += 1;
    if (assistantIdSelectsThisCreate >= 2 && rows.length === 1) {
      const stored = rows[0].research_assistant_id;
      if (typeof stored === "string" && stored.length > 0) {
        chosen = [phantomReplacement(rows[0])];
      }
    }
  }
  if (accept.includes("application/vnd.pgrst.object+json")) {
    if (chosen.length !== 1) {
      return json({
        code: "PGRST116",
        details: "The result contains 0 rows",
        hint: null,
        message: "JSON object requested, multiple (or no) rows returned",
      }, 406);
    }
    return json(chosen[0]);
  }
  return json(chosen);
}

function handleRest(url: URL, request: Request, bodyText: string): Response {
  const path = url.pathname.replace(/^\/rest\/v1\//, "");
  const accept = request.headers.get("accept") ?? "";
  const prefer = request.headers.get("prefer") ?? "";
  if (path.startsWith("rpc/")) {
    return json(null);
  }
  const table = path;
  if (!tables.has(table)) {
    return json({ message: `unknown table ${table}` }, 404);
  }
  if (request.method === "GET" || request.method === "HEAD") {
    if (table === "grant_applications") return selectGrantApplication(url, accept);
    const rows = matchingRows(table, url);
    if (accept.includes("application/vnd.pgrst.object+json")) {
      if (rows.length !== 1) {
        return json({
          code: "PGRST116",
          details: "The result contains 0 rows",
          hint: null,
          message: "JSON object requested, multiple (or no) rows returned",
        }, 406);
      }
      return json(rows[0]);
    }
    return json(rows);
  }
  if (request.method === "PATCH") {
    const patch = bodyText ? JSON.parse(bodyText) as Row : {};
    const rows = matchingRows(table, url);
    for (const row of rows) Object.assign(row, patch);
    if (accept.includes("application/vnd.pgrst.object+json")) {
      if (rows.length !== 1) {
        return json({
          code: "PGRST116",
          details: "The result contains 0 rows",
          hint: null,
          message: "JSON object requested, multiple (or no) rows returned",
        }, 406);
      }
      return json(rows[0]);
    }
    if (prefer.includes("return=representation")) return json(rows);
    return new Response(null, { status: 204 });
  }
  if (request.method === "POST") {
    const parsed = bodyText ? JSON.parse(bodyText) : {};
    const inserted = Array.isArray(parsed) ? parsed : [parsed];
    tables.get(table)!.push(...inserted);
    if (prefer.includes("return=representation")) return json(inserted, 201);
    return json([], 201);
  }
  return json({ message: `unsupported ${request.method} ${path}` }, 405);
}

function handleOpenAI(url: URL, request: Request): Response {
  const path = url.pathname.replace(/^\/v1/, "");
  if (request.method === "POST" && path === "/assistants") {
    const id = nextId("asst");
    remember("assistant", id);
    return json({ id, object: "assistant" });
  }
  if (request.method === "POST" && /^\/assistants\/[^/]+$/.test(path)) {
    const id = path.split("/")[2];
    return json({ id, object: "assistant" });
  }
  if (request.method === "DELETE" && /^\/assistants\/[^/]+$/.test(path)) {
    const id = path.split("/")[2];
    if (!resources.delete(id)) return json({ error: { message: "not found" } }, 404);
    return json({ id, object: "assistant.deleted", deleted: true });
  }
  if (request.method === "POST" && path === "/threads") {
    const id = nextId("thread");
    remember("thread", id);
    return json({ id, object: "thread" });
  }
  if (request.method === "DELETE" && /^\/threads\/[^/]+$/.test(path)) {
    const id = path.split("/")[2];
    if (!resources.delete(id)) return json({ error: { message: "not found" } }, 404);
    return json({ id, object: "thread.deleted", deleted: true });
  }
  if (request.method === "POST" && path === "/vector_stores") {
    const id = nextId("vs");
    remember("vector_store", id);
    return json({ id, object: "vector_store" });
  }
  if (request.method === "DELETE" && /^\/vector_stores\/[^/]+$/.test(path)) {
    const id = path.split("/")[2];
    if (!resources.delete(id)) return json({ error: { message: "not found" } }, 404);
    return json({ id, object: "vector_store.deleted", deleted: true });
  }
  if (request.method === "POST" && path === "/files") {
    return json({ id: nextId("file"), object: "file" });
  }
  if (request.method === "POST" && path === "/embeddings") {
    return json({ object: "list", data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2] }] });
  }
  const batchCreate = path.match(/^\/vector_stores\/([^/]+)\/file_batches$/);
  if (request.method === "POST" && batchCreate) {
    return json({
      id: nextId("batch"),
      object: "vector_store.file_batch",
      status: "completed",
      vector_store_id: batchCreate[1],
    });
  }
  const batchGet = path.match(/^\/vector_stores\/([^/]+)\/file_batches\/([^/]+)$/);
  if (request.method === "GET" && batchGet) {
    return json({
      id: batchGet[2],
      object: "vector_store.file_batch",
      status: "completed",
      vector_store_id: batchGet[1],
    });
  }
  unexpectedUrls.push(`${request.method} ${url.href}`);
  return json({ error: { message: `unhandled openai route ${path}` } }, 404);
}

function installFetch(): void {
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const bodyText = await request.text();
    if (url.origin === new URL(SUPABASE_URL).origin && url.pathname === "/auth/v1/user" && request.method === "GET") {
      const header = request.headers.get("authorization") ?? "";
      const token = header.replace(/^Bearer\s+/i, "");
      const userId = usersByToken.get(token);
      if (!userId) return json({ message: "invalid token" }, 401);
      return json({ id: userId, aud: "authenticated", role: "authenticated" });
    }
    if (url.origin === new URL(SUPABASE_URL).origin && url.pathname.startsWith("/rest/v1/")) {
      return handleRest(url, request, bodyText);
    }
    if (url.origin === "https://api.openai.com") {
      return handleOpenAI(url, request);
    }
    unexpectedUrls.push(`${request.method} ${url.href}`);
    return json({ message: `unhandled ${url.href}` }, 404);
  };
  globalThis.fetch = fetchImpl;
}

function installServe(): void {
  Deno.serve = ((arg1: unknown, arg2?: unknown) => {
    const handler = (typeof arg1 === "function" ? arg1 : arg2) as Handler;
    handlers.push(handler);
    return {
      finished: Promise.resolve(),
      shutdown: () => Promise.resolve(),
      addr: { hostname: "127.0.0.1", port: 0, transport: "tcp" },
      ref() {},
      unref() {},
    } as unknown as Deno.HttpServer;
  }) as typeof Deno.serve;
}

Deno.env.set("SUPABASE_URL", SUPABASE_URL);
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key");
Deno.env.set("SUPABASE_ANON_KEY", "test-anon-key");
Deno.env.set("OPENAI_API_KEY", "test-openai-api-key");
Deno.env.set("OPENAI_MODEL", "gpt-4o");
installFetch();
installServe();

await import("../create-grant-assistant/index.ts");
await import("../destroy-grant-assistants/index.ts");
await import("../vectorize-worker/index.ts");

const createHandler = handlers[0];
const destroyHandler = handlers[1];
const vectorizeHandler = handlers[2];

function applicationRow(): Row {
  const row = tables.get("grant_applications")!.find((item) => item.id === APP_ID);
  if (!row) throw new Error("application row missing");
  return row;
}

function idsOf(kind: Resource["kind"]): string[] {
  return [...resources.values()]
    .filter((resource) => resource.kind === kind && !phantomIds.has(resource.id))
    .map((resource) => resource.id)
    .sort();
}

function storedIds(row: Row, columns: string[]): string[] {
  return columns
    .map((column) => row[column])
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .sort();
}

function assertAccountMatchesApplication(context: string): void {
  const row = applicationRow();
  const assistants = storedIds(row, [
    "research_assistant_id",
    "writing_assistant_id",
    "review_assistant_id",
  ]);
  const threads = storedIds(row, ["openai_thread_id"]);
  const stores = storedIds(row, ["vector_store_id"]);
  const liveAssistants = idsOf("assistant");
  const liveThreads = idsOf("thread");
  const liveStores = idsOf("vector_store");
  const detail = `${context}: assistants live=${liveAssistants.join(",") || "-"} stored=${assistants.join(",") || "-"}; threads live=${liveThreads.join(",") || "-"} stored=${threads.join(",") || "-"}; stores live=${liveStores.join(",") || "-"} stored=${stores.join(",") || "-"}`;
  if (liveAssistants.join() !== assistants.join()) throw new Error(detail);
  if (liveThreads.join() !== threads.join()) throw new Error(detail);
  if (liveStores.join() !== stores.join()) throw new Error(detail);
  for (const id of [...assistants, ...threads, ...stores]) {
    if (!resources.has(id)) throw new Error(`${context}: stored id ${id} is not live`);
  }
}

async function postFunction(
  handler: Handler,
  token: string | null,
  body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers = new Headers({ "content-type": "application/json" });
  if (token) headers.set("authorization", `Bearer ${token}`);
  if (handler === createHandler) {
    insideCreate = true;
    assistantIdSelectsThisCreate = 0;
  }
  try {
    const response = await handler(new Request("https://supabase.test/functions/v1/grant-assistant", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }));
    const text = await response.text();
    let parsed: Record<string, unknown> = {};
    if (text) parsed = JSON.parse(text);
    return { status: response.status, body: parsed };
  } finally {
    if (handler === createHandler) insideCreate = false;
  }
}

const testOptions = { sanitizeOps: false, sanitizeResources: false };

Deno.test("first create stores one assistant set and a repeat does not allocate another", testOptions, async () => {
  resetWorld();
  seedApplication();
  const first = await postFunction(createHandler, OWNER_TOKEN, {
    grant_application_id: APP_ID,
    grant_type_id: GRANT_TYPE_ID,
    description: "Study of coastal erosion",
  });
  if (first.status !== 200) {
    throw new Error(`first create failed: ${first.status} ${JSON.stringify(first.body)} unexpected=${unexpectedUrls.join(" | ")}`);
  }
  assertAccountMatchesApplication("after the first create");

  const second = await postFunction(createHandler, OWNER_TOKEN, {
    grant_application_id: APP_ID,
    grant_type_id: GRANT_TYPE_ID,
    description: "Study of coastal erosion",
  });
  if (second.status !== 200) {
    throw new Error(`repeat create failed: ${second.status} ${JSON.stringify(second.body)} unexpected=${unexpectedUrls.join(" | ")}`);
  }
  const failures: string[] = [];
  try {
    assertAccountMatchesApplication("after the repeated create");
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }
  const responseIds = [
    second.body.research_assistant_id,
    second.body.writing_assistant_id,
    second.body.review_assistant_id,
    second.body.openai_thread_id,
    second.body.vector_store_id,
  ];
  const stored = [
    applicationRow().research_assistant_id,
    applicationRow().writing_assistant_id,
    applicationRow().review_assistant_id,
    applicationRow().openai_thread_id,
    applicationRow().vector_store_id,
  ];
  if (responseIds.join() !== stored.join()) {
    failures.push(`repeat create returned ids that are not the ids saved on the application: ${responseIds.join()} vs ${stored.join()}`);
  }

  const destroyed = await postFunction(destroyHandler, OWNER_TOKEN, {
    grant_application_id: APP_ID,
  });
  if (destroyed.status !== 200) {
    failures.push(`destroy failed: ${destroyed.status} ${JSON.stringify(destroyed.body)}`);
  } else {
    try {
      assertAccountMatchesApplication("after destroy");
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (failures.length > 0) throw new Error(failures.join("\n"));
});

Deno.test("create refuses before allocating when the caller does not own the application", testOptions, async () => {
  resetWorld();
  seedApplication();
  const missingAuth = await postFunction(createHandler, null, {
    grant_application_id: APP_ID,
    grant_type_id: GRANT_TYPE_ID,
    description: "no session",
  });
  if (missingAuth.status === 200) throw new Error("missing session was accepted");
  assertAccountMatchesApplication("after missing session");

  const otherUser = await postFunction(createHandler, OTHER_TOKEN, {
    grant_application_id: APP_ID,
    grant_type_id: GRANT_TYPE_ID,
    description: "not the owner",
  });
  if (otherUser.status === 200) throw new Error("non-owner create was accepted");
  assertAccountMatchesApplication("after non-owner create");

  const unknownType = await postFunction(createHandler, OWNER_TOKEN, {
    grant_application_id: APP_ID,
    grant_type_id: "grant_type_missing",
    description: "missing type",
  });
  if (unknownType.status === 200) throw new Error("missing grant type was accepted");
  assertAccountMatchesApplication("after missing grant type");
});

Deno.test("replacing an expired vector store does not leave the previous store allocated", testOptions, async () => {
  resetWorld();
  const previousStore = "vs_expired_previous";
  remember("vector_store", previousStore);
  seedApplication({
    vector_store_id: previousStore,
    vector_store_expires_at: "2000-01-01T00:00:00.000Z",
  });
  tables.get("document_processing_queue")!.push({
    id: "queue_1",
    document_id: "doc_1",
    document_type: "application",
    status: "vectorizing",
    attempts: 0,
    created_at: "2020-01-01T00:00:00.000Z",
  });
  tables.get("grant_application_documents")!.push({
    id: "doc_1",
    extracted_text: "The application must describe the research strategy.",
    grant_application_id: APP_ID,
  });

  const response = await vectorizeHandler(new Request("https://supabase.test/functions/v1/vectorize-worker", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "DOCUMENT_EXTRACTED", document_id: "doc_1" }),
  }));
  const text = await response.text();
  if (response.status !== 200) {
    throw new Error(`vectorize-worker failed: ${response.status} ${text} unexpected=${unexpectedUrls.join(" | ")}`);
  }
  const failures: string[] = [];
  try {
    assertAccountMatchesApplication("after vectorize-worker replaces an expired store");
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }

  const destroyed = await postFunction(destroyHandler, OWNER_TOKEN, {
    grant_application_id: APP_ID,
  });
  if (destroyed.status !== 200) {
    failures.push(`destroy after vectorize failed: ${destroyed.status} ${JSON.stringify(destroyed.body)}`);
  } else {
    try {
      assertAccountMatchesApplication("after destroy of the replaced vector store");
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (failures.length > 0) throw new Error(failures.join("\n"));
});
