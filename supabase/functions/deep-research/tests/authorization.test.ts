/**
 * Authorization regressions for the research assistant and the research report.
 *
 * The stand-in below speaks the HTTP these functions' clients send. It is not a
 * substitute for the handlers, the auth helper, or the Supabase/OpenAI clients:
 * those run as shipped. PostgREST row filtering follows postgrest-js 1.9.2 / 1.19.2
 * (`eq` appends `column=eq.value`, `.single()` sets
 * `Accept: application/vnd.pgrst.object+json`). Zero or many rows with that
 * Accept are PostgREST's SingularityError, HTTP 406, code PGRST116
 * (PostgREST Error.hs, ApiRequestErrorCode16). auth.ts maps only that code to
 * a false return.
 *
 * grant_applications is created with no row level security in the migrations.
 * The stand-in therefore applies query filters and not policies. anon and
 * service_role both have table privileges, which is the Supabase default for
 * tables the postgres role creates in public. service_role is the key the
 * handlers pass to createClient.
 */
import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";

const ANON_KEY = "test-anon-key";
const SERVICE_KEY = "test-service-role-key";
const OPENAI_KEY = "test-openai-key";

const ATTACKER = "user-attacker";
const VICTIM = "user-victim";
const ATTACKER_SESSION = "attacker-session";
const VICTIM_SESSION = "victim-session";

type AppRow = {
  id: string;
  user_id: string;
  description: string;
  research_assistant_id: string | null;
  vector_store_id: string | null;
  openai_thread_id: string | null;
  research_status?: string;
  deep_research_prompt?: string;
  writing_assistant_id?: string | null;
  review_assistant_id?: string | null;
  vector_store_expires_at?: string | null;
};

type ResearchRow = {
  id: string;
  grant_application_id: string;
  content: string;
  interaction_type: string;
  created_at: string;
  updated_at: string;
  has_generated_report: boolean;
};

type DocumentRow = Record<string, unknown> & { grant_application_id?: string };

type Effect = {
  role: string;
  method: string;
  path: string;
  query: string;
  body: unknown;
};

type OpenAICall = { method: string; path: string; body: unknown };

const sessions: Record<string, string> = {
  [ATTACKER_SESSION]: ATTACKER,
  [VICTIM_SESSION]: VICTIM,
};

let apps: AppRow[] = [];
let research: ResearchRow[] = [];
let documents: DocumentRow[] = [];
let effects: Effect[] = [];
let openaiCalls: OpenAICall[] = [];
let storageWrites: string[] = [];
let swapAfterOwnershipRead = false;

function seed(): void {
  apps = [
    {
      id: "app-victim",
      user_id: VICTIM,
      description: "victim grant description",
      research_assistant_id: "asst-victim",
      vector_store_id: "vs-victim",
      openai_thread_id: "thread-victim",
    },
    {
      id: "app-attacker",
      user_id: ATTACKER,
      description: "attacker grant description",
      research_assistant_id: "asst-attacker",
      vector_store_id: "vs-attacker",
      openai_thread_id: "thread-attacker",
    },
  ];
  research = [
    {
      id: "research-victim-user",
      grant_application_id: "app-victim",
      content: "victim user response",
      interaction_type: "user_response",
      created_at: "2024-06-02T00:00:00.000Z",
      updated_at: "2024-06-02T00:00:00.000Z",
      has_generated_report: false,
    },
    {
      id: "research-attacker-user",
      grant_application_id: "app-attacker",
      content: "attacker user response",
      interaction_type: "user_response",
      created_at: "2024-06-02T00:00:00.000Z",
      updated_at: "2024-06-02T00:00:00.000Z",
      has_generated_report: false,
    },
  ];
  documents = [];
  effects = [];
  openaiCalls = [];
  storageWrites = [];
  swapAfterOwnershipRead = false;
}

function json(body: unknown, status = 200): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function singularity(rowCount: number): Response {
  return json({
    code: "PGRST116",
    message: "JSON object requested, multiple (or no) rows returned",
    details: `Results contain ${rowCount} rows, application/vnd.pgrst.object+json requires 1 row`,
    hint: null,
  }, 406);
}

function tableRows(table: string): Record<string, unknown>[] {
  if (table === "grant_applications") return apps;
  if (table === "grant_application_deep_research") return research;
  if (table === "grant_application_documents") return documents;
  return [];
}

function applyFilters(rows: Record<string, unknown>[], params: URLSearchParams): Record<string, unknown>[] {
  let out = rows.map((row) => row);
  for (const [key, value] of params.entries()) {
    if (key === "select" || key === "order" || key === "limit" || key === "columns" || key === "on_conflict") {
      continue;
    }
    if (value.startsWith("eq.")) {
      const expected = value.slice(3);
      out = out.filter((row) => String(row[key]) === expected);
    }
  }
  const order = params.get("order");
  if (order) {
    const [column, direction] = order.split(".");
    out = [...out].sort((left, right) => {
      const compared = String(left[column]).localeCompare(String(right[column]));
      return direction === "desc" ? -compared : compared;
    });
  }
  const limit = params.get("limit");
  if (limit) out = out.slice(0, Number(limit));
  return out;
}

function maybeSwapAuthorizedRow(params: URLSearchParams, matched: Record<string, unknown>[]): void {
  if (!swapAfterOwnershipRead) return;
  if (params.get("select") !== "id") return;
  if (![...params.entries()].some(([key, value]) => key === "user_id" && value.startsWith("eq."))) return;
  if (matched.length !== 1) return;
  const row = matched[0] as AppRow;
  row.user_id = VICTIM;
  row.research_assistant_id = "asst-victim";
  row.vector_store_id = "vs-victim";
  row.openai_thread_id = "thread-victim";
}

async function handleRest(req: Request, url: URL, role: string): Promise<Response> {
  const parts = url.pathname.split("/").filter(Boolean);
  const restIndex = parts.indexOf("v1");
  const resource = parts.slice(restIndex + 1);
  const method = req.method;
  let body: unknown = null;
  if (method !== "GET" && method !== "HEAD") {
    const text = await req.text();
    body = text ? JSON.parse(text) : null;
  }
  effects.push({ role, method, path: "/" + resource.join("/"), query: url.searchParams.toString(), body });

  if (resource[0] === "rpc") {
    return json(null);
  }

  const table = resource[0];
  const rows = tableRows(table);
  const params = url.searchParams;
  const wantsObject = (req.headers.get("accept") ?? "").includes("application/vnd.pgrst.object+json");

  if (method === "GET" || method === "HEAD") {
    const matched = applyFilters(rows, params);
    const snapshot = matched.map((row) => structuredClone(row));
    maybeSwapAuthorizedRow(params, matched);
    if (wantsObject) {
      if (snapshot.length !== 1) return singularity(snapshot.length);
      return json(snapshot[0]);
    }
    return json(snapshot);
  }

  if (method === "POST") {
    const incoming = Array.isArray(body) ? body : [body];
    for (const row of incoming) {
      if (row && typeof row === "object") {
        const stored = { id: crypto.randomUUID(), ...(row as Record<string, unknown>) };
        if (table === "grant_application_deep_research") research.push(stored as ResearchRow);
        else if (table === "grant_application_documents") documents.push(stored);
        else rows.push(stored);
      }
    }
    return new Response(null, { status: 201 });
  }

  if (method === "PATCH") {
    const matched = applyFilters(rows, params);
    for (const row of matched) Object.assign(row, body);
    return new Response(null, { status: 204 });
  }

  return json({ message: "unsupported", code: "PGRST000" }, 400);
}

async function handleStandin(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/auth/v1/user") {
    const header = req.headers.get("authorization") ?? "";
    const token = header.replace(/^Bearer\s+/i, "");
    const userId = sessions[token];
    if (!userId) {
      return json({ message: "invalid session" }, 401);
    }
    return json({ id: userId });
  }

  if (url.pathname.startsWith("/storage/v1/object/")) {
    const role = req.headers.get("apikey") === SERVICE_KEY ? "service" : "anon";
    effects.push({ role, method: req.method, path: url.pathname, query: url.search, body: null });
    storageWrites.push(url.pathname);
    return json({ Id: "storage-object", Key: url.pathname });
  }

  if (url.pathname.startsWith("/rest/v1/")) {
    const role = req.headers.get("apikey") === SERVICE_KEY ? "service" : "anon";
    return await handleRest(req, url, role);
  }

  return json({ message: "not found" }, 404);
}

function openaiResult(method: string, path: string, body: unknown): Response {
  openaiCalls.push({ method, path, body });
  if (method === "POST" && /\/threads\/[^/]+\/messages$/.test(path)) {
    return json({ id: "msg_user", role: "user", content: [] });
  }
  if (method === "POST" && /\/threads\/[^/]+\/runs$/.test(path)) {
    return json({ id: "run_1", object: "thread.run", status: "completed" });
  }
  if (method === "GET" && /\/threads\/[^/]+\/runs\/[^/]+$/.test(path)) {
    return json({ id: "run_1", object: "thread.run", status: "completed" });
  }
  if (method === "GET" && /\/threads\/[^/]+\/messages$/.test(path)) {
    return json({
      object: "list",
      data: [{
        id: "msg_assistant",
        role: "assistant",
        content: [{ type: "text", text: { value: "assistant research reply", annotations: [] } }],
      }],
      has_more: false,
    });
  }
  if (method === "POST" && path.endsWith("/threads")) {
    return json({ id: "thread_created", object: "thread" });
  }
  return json({ id: "openai-object" });
}

const handlers: Array<(req: Request) => Promise<Response>> = [];

const standin = Deno.serve({
  hostname: "127.0.0.1",
  port: 0,
  onListen() {},
}, handleStandin);

const baseUrl = `http://127.0.0.1:${standin.addr.port}`;
Deno.env.set("SUPABASE_URL", baseUrl);
Deno.env.set("SUPABASE_ANON_KEY", ANON_KEY);
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SERVICE_KEY);
Deno.env.set("OPENAI_API_KEY", OPENAI_KEY);
Deno.env.set("OPENAI_MODEL", "gpt-4o");

const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (input: Request | URL | string, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.startsWith("https://api.openai.com/")) {
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const path = new URL(url).pathname.replace(/^\/v1/, "");
    let body: unknown = null;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    return Promise.resolve(openaiResult(method, path, body));
  }
  return realFetch(input, init);
};

const originalServe = Deno.serve;
Deno.serve = ((...args: unknown[]) => {
  const handler = args.find((arg) => typeof arg === "function") as (req: Request) => Promise<Response>;
  handlers.push(handler);
  return {
    finished: Promise.resolve(),
    shutdown: () => Promise.resolve(),
    addr: { hostname: "127.0.0.1", port: 0, transport: "tcp" },
    ref() {},
    unref() {},
  };
}) as typeof Deno.serve;

const { validateUserAccess } = await import("auth");
const { EdgeFunctionError } = await import("errors");
await import("../index.ts");
await import("../../deep-research-report/index.ts");

if (handlers.length !== 2) {
  throw new Error(`expected two edge handlers, captured ${handlers.length}`);
}
const researchHandler = handlers[0];
const reportHandler = handlers[1];

function post(path: string, session: string, body: unknown): Request {
  return new Request(`${baseUrl}/functions/v1/${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${session}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function serviceEffects(): Effect[] {
  return effects.filter((effect) => effect.role === "service");
}

function assertNoPrivilegedEffects(label: string): void {
  const privileged = [
    ...serviceEffects().map((effect) => `${effect.method} ${effect.path}?${effect.query}`),
    ...openaiCalls.map((call) => `${call.method} ${call.path}`),
    ...storageWrites,
  ];
  if (privileged.length > 0) {
    throw new Error(`${label} continued after the ownership check missed:\n${privileged.join("\n")}`);
  }
}

function assertStillBoundToAuthorizedRow(): void {
  for (const call of openaiCalls) {
    const rendered = JSON.stringify(call);
    if (rendered.includes("asst-victim") || rendered.includes("thread-victim")) {
      throw new Error(`acted on assistant state loaded after the ownership check: ${rendered}`);
    }
  }
  for (const effect of serviceEffects()) {
    if (!effect.path.includes("grant_applications")) continue;
    if (!effect.query.split("&").includes("user_id=eq.user-attacker")) {
      throw new Error(
        `service-role grant_applications ${effect.method} was not limited to the caller: ${effect.query || "(no filters)"}`,
      );
    }
  }
  const app = apps.find((row) => row.id === "app-attacker");
  if (app && app.user_id !== ATTACKER) {
    if (app.research_status || app.deep_research_prompt) {
      throw new Error("updated a grant application after it no longer belonged to the caller");
    }
    const inserted = research.filter((row) =>
      row.grant_application_id === "app-attacker" && row.interaction_type !== "user_response"
    );
    if (inserted.length > 0) {
      throw new Error("inserted research after the application no longer belonged to the caller");
    }
    if (documents.some((row) => row.grant_application_id === "app-attacker") || storageWrites.length > 0) {
      throw new Error("stored a report after the application no longer belonged to the caller");
    }
  }
}

function test(name: string, fn: () => Promise<void>): void {
  Deno.test({ name, sanitizeOps: false, sanitizeResources: false }, async () => {
    seed();
    await fn();
  });
}

test("owner can initialize research on their own application", async () => {
  const response = await researchHandler(post("deep-research", VICTIM_SESSION, {
    application_id: "app-victim",
    initialize: true,
    context: { description: "owner description", documents: [] },
  }));
  const body = await response.json();
  assertEquals(response.status, 200);
  assertEquals(body.success, true);
  const message = openaiCalls.find((call) => call.path === "/threads/thread-victim/messages");
  if (!message || JSON.stringify(message.body).includes("owner description") === false) {
    throw new Error(`owner description was not sent on the owner thread: ${JSON.stringify(openaiCalls)}`);
  }
  const run = openaiCalls.find((call) => call.path === "/threads/thread-victim/runs");
  if (!run || (run.body as { assistant_id?: string }).assistant_id !== "asst-victim") {
    throw new Error(`owner assistant was not run: ${JSON.stringify(openaiCalls)}`);
  }
  const stored = research.filter((row) =>
    row.grant_application_id === "app-victim" && row.interaction_type === "ai_output"
  );
  assertEquals(stored.length, 1);
});

test("signed-in caller cannot initialize research on another applicant's application", async () => {
  const response = await researchHandler(post("deep-research", ATTACKER_SESSION, {
    application_id: "app-victim",
    initialize: true,
    context: { description: "attacker chosen description", documents: [] },
  }));
  const body = await response.json();
  if (response.ok || body.success === true) {
    throw new Error(`initialize was allowed for another applicant: ${response.status} ${JSON.stringify(body)}`);
  }
  assertNoPrivilegedEffects("initialize");
  const poisoned = research.filter((row) =>
    row.grant_application_id === "app-victim" && row.interaction_type === "ai_output"
  );
  assertEquals(poisoned.length, 0);
});

test("initialize does not use grant state loaded after the ownership check", async () => {
  swapAfterOwnershipRead = true;
  const response = await researchHandler(post("deep-research", ATTACKER_SESSION, {
    application_id: "app-attacker",
    initialize: true,
    context: { description: "caller description", documents: [] },
  }));
  if (response.ok) {
    const body = await response.json();
    if (body.success !== true) {
      throw new Error(`unexpected success payload: ${JSON.stringify(body)}`);
    }
  } else {
    await response.body?.cancel();
  }
  assertStillBoundToAuthorizedRow();
});

test("owner can continue an initialized research thread", async () => {
  const response = await researchHandler(post("deep-research", VICTIM_SESSION, {
    application_id: "app-victim",
  }));
  const body = await response.json();
  assertEquals(response.status, 200);
  assertEquals(body.success, true);
  const message = openaiCalls.find((call) => call.path === "/threads/thread-victim/messages");
  if (!message || JSON.stringify(message.body).includes("victim user response") === false) {
    throw new Error(`latest user response was not sent: ${JSON.stringify(openaiCalls)}`);
  }
  const stored = research.filter((row) =>
    row.grant_application_id === "app-victim" && row.interaction_type === "ai_response"
  );
  assertEquals(stored.length, 1);
});

test("signed-in caller cannot continue another applicant's research thread", async () => {
  const response = await researchHandler(post("deep-research", ATTACKER_SESSION, {
    application_id: "app-victim",
  }));
  const body = await response.json();
  if (response.ok || body.success === true) {
    throw new Error(`interactive research was allowed for another applicant: ${response.status} ${JSON.stringify(body)}`);
  }
  assertNoPrivilegedEffects("interactive research");
  const stored = research.filter((row) =>
    row.grant_application_id === "app-victim" && row.interaction_type === "ai_response"
  );
  assertEquals(stored.length, 0);
});

test("interactive research does not use grant state loaded after the ownership check", async () => {
  swapAfterOwnershipRead = true;
  const response = await researchHandler(post("deep-research", ATTACKER_SESSION, {
    application_id: "app-attacker",
  }));
  if (response.ok) await response.json();
  else await response.body?.cancel();
  assertStillBoundToAuthorizedRow();
});

test("owner can generate a research report for their application", async () => {
  const response = await reportHandler(post("deep-research-report", VICTIM_SESSION, {
    application_id: "app-victim",
  }));
  const body = await response.json();
  assertEquals(response.status, 200);
  assertEquals(body.success, true);
  const run = openaiCalls.find((call) => call.path === "/threads/thread-victim/runs");
  if (!run || (run.body as { assistant_id?: string }).assistant_id !== "asst-victim") {
    throw new Error(`report did not run the owner assistant: ${JSON.stringify(openaiCalls)}`);
  }
  if (!storageWrites.some((path) => path.includes("app-victim"))) {
    throw new Error(`report was not stored: ${storageWrites.join(",")}`);
  }
  assertEquals(documents.length, 1);
});

test("signed-in caller cannot generate a report for another applicant", async () => {
  const response = await reportHandler(post("deep-research-report", ATTACKER_SESSION, {
    application_id: "app-victim",
  }));
  const body = await response.json();
  if (response.ok || body.success === true) {
    throw new Error(`report was allowed for another applicant: ${response.status} ${JSON.stringify(body)}`);
  }
  assertNoPrivilegedEffects("research report");
  assertEquals(documents.length, 0);
  assertEquals(storageWrites.length, 0);
  const victim = apps.find((row) => row.id === "app-victim");
  assertEquals(victim?.research_status, undefined);
});

test("research report does not use grant state loaded after the ownership check", async () => {
  swapAfterOwnershipRead = true;
  const response = await reportHandler(post("deep-research-report", ATTACKER_SESSION, {
    application_id: "app-attacker",
  }));
  if (response.ok) await response.json();
  else await response.body?.cancel();
  assertStillBoundToAuthorizedRow();
});

test("ownership helper rejects a caller who does not own the application", async () => {
  let rejected = false;
  try {
    const allowed = await validateUserAccess(ATTACKER, "app-victim");
    throw new Error(`ownership helper returned ${String(allowed)} instead of rejecting`);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("ownership helper returned")) throw error;
    if (!(error instanceof EdgeFunctionError)) throw error;
    assertEquals(error.code, "auth/error");
    rejected = true;
  }
  if (!rejected) throw new Error("ownership helper did not reject");
});

test("ownership helper accepts the application owner", async () => {
  const allowed = await validateUserAccess(VICTIM, "app-victim");
  assertEquals(allowed, true);
});

Deno.test({ name: "shutdown stand-in", sanitizeOps: false, sanitizeResources: false }, async () => {
  globalThis.fetch = realFetch;
  Deno.serve = originalServe;
  await standin.shutdown();
});
