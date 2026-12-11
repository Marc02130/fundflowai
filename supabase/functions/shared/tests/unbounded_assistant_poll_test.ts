/**
 * Spec for the unbounded assistant-run poll.
 *
 * These tests fail while grant generation, section drafting, review, and
 * research leave an OpenAI run in progress after the request ends, and while a
 * second call from the same applicant starts another run. They pass when:
 *
 * - runAssistant(threadId, assistantId, pollInterval = 1000, options?) honors
 *   options.deadlineMs and options.signal
 * - a non-terminal run (queued or in_progress) is cancelled and the promise
 *   rejects when the deadline elapses or the signal aborts
 * - every handler passes the incoming Request signal into that helper
 * - an applicant with a non-terminal run cannot start another run on any
 *   application they own
 * - a different applicant is not blocked by that run, and aborting their own
 *   request cancels only the run their request started
 *
 * The OpenAI stand-in follows openai@4.89.0 Runs.create / retrieve / cancel:
 * create returns a run and leaves it in_progress, retrieve returns that same
 * run, and only POST .../runs/{id}/cancel moves it to cancelled.
 *
 * Run from the repository root:
 * deno test --allow-all --config supabase/functions/generate-grant/deno.json supabase/functions/shared/tests/unbounded_assistant_poll_test.ts
 */
import { assert, assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const APP_A1 = "33333333-3333-4333-8333-333333333333";
const APP_A2 = "44444444-4444-4444-8444-444444444444";
const APP_B = "55555555-5555-4555-8555-555555555555";
const OPP = "66666666-6666-4666-8666-666666666666";
const GRANT = "77777777-7777-4777-8777-777777777777";
const ORG = "88888888-8888-4888-8888-888888888888";
const GSECTION = "99999999-9999-4999-8999-999999999999";
const SEC_A1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const SEC_A2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
const SEC_B = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
const FIELD_A1 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
const FIELD_A2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
const FIELD_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3";

const TOKEN_A = "applicant-a";
const TOKEN_B = "applicant-b";

interface Row {
  id: string;
  [key: string]: unknown;
}

interface RunRecord {
  id: string;
  object: "thread.run";
  status: string;
  thread_id: string;
  assistant_id: string;
  last_error: { message: string } | null;
  required_action: null;
}

interface OpenAiCall {
  kind: "create" | "retrieve" | "cancel" | "message" | "other";
  method: string;
  url: string;
  threadId?: string;
  runId?: string;
}

const tokens: Record<string, string> = {
  [TOKEN_A]: USER_A,
  [TOKEN_B]: USER_B,
};

const tables = new Map<string, Row[]>();
const runs = new Map<string, RunRecord>();
const calls: OpenAiCall[] = [];
const httpLog: string[] = [];
let runSeq = 0;
// While set, late polls from a test that already finished return a completed run
// and are not recorded, so a handler's retry cannot leak into the next test.
let quiesce = false;

function remember(line: string) {
  httpLog.push(line);
  if (httpLog.length > 80) httpLog.shift();
}

function appRow(id: string, userId: string, threadId: string): Row {
  return {
    id,
    user_id: userId,
    grant_opportunity_id: OPP,
    description: "Applicant owned description",
    title: "Application",
    writing_assistant_id: `asst_writing_${id.slice(0, 8)}`,
    review_assistant_id: `asst_review_${id.slice(0, 8)}`,
    research_assistant_id: `asst_research_${id.slice(0, 8)}`,
    vector_store_id: `vs_${id.slice(0, 8)}`,
    openai_thread_id: threadId,
    research_status: "in_progress",
    deep_research_prompt: null,
  };
}

function seed() {
  httpLog.length = 0;
  tables.clear();
  tables.set("grant_applications", [
    appRow(APP_A1, USER_A, "thread_a1"),
    appRow(APP_A2, USER_A, "thread_a2"),
    appRow(APP_B, USER_B, "thread_b"),
  ]);
  tables.set("grant_opportunities", [{
    id: OPP,
    grant_id: GRANT,
    title: "Opportunity",
    announcement_number: "ANN-1",
    grant: { id: GRANT, organization_id: ORG, name: "Example Grant" },
  }]);
  tables.set("grants", [{ id: GRANT, organization_id: ORG, name: "Example Grant" }]);
  tables.set("grant_sections", [{
    id: GSECTION,
    name: "Narrative",
    ai_generator_prompt: "Write the narrative section.",
    description: "Narrative",
  }]);
  tables.set("grant_application_section", [
    { id: SEC_A1, grant_application_id: APP_A1, grant_section_id: GSECTION, is_completed: false },
    { id: SEC_A2, grant_application_id: APP_A2, grant_section_id: GSECTION, is_completed: false },
    { id: SEC_B, grant_application_id: APP_B, grant_section_id: GSECTION, is_completed: false },
  ]);
  tables.set("grant_application_section_fields", [
    fieldRow(FIELD_A1, SEC_A1),
    fieldRow(FIELD_A2, SEC_A2),
    fieldRow(FIELD_B, SEC_B),
  ]);
  tables.set("grant_requirements", []);
  tables.set("organization_grant_requirements", []);
  tables.set("grant_application_section_documents", []);
  tables.set("grant_application_deep_research", [
    researchRow(APP_A1),
    researchRow(APP_A2),
    researchRow(APP_B),
  ]);
  tables.set("grant_application_documents", []);
  runs.clear();
  calls.length = 0;
  runSeq = 0;
}

function fieldRow(id: string, sectionId: string): Row {
  return {
    id,
    grant_application_section_id: sectionId,
    ai_output: "Draft text that the applicant asked to generate.",
    ai_model: "gpt-4",
    user_instructions: "Be specific",
    user_comments_on_ai_output: null,
    created_at: "2026-01-01T00:00:00.000Z",
  };
}

function researchRow(applicationId: string): Row {
  return {
    id: crypto.randomUUID(),
    grant_application_id: applicationId,
    interaction_type: "user_response",
    content: "Applicant research note",
    created_at: "2026-01-01T00:00:00.000Z",
    has_generated_report: false,
  };
}

function matches(row: Row, params: URLSearchParams): boolean {
  for (const [key, value] of params) {
    if (key === "select" || key === "order" || key === "limit" || key === "offset" || key === "columns" || key === "on_conflict") {
      continue;
    }
    if (value.startsWith("eq.")) {
      if (String(row[key]) !== value.slice(3)) return false;
    } else if (value.startsWith("in.(") && value.endsWith(")")) {
      const items = value.slice(4, -1).split(",").filter((item) => item.length > 0);
      if (!items.includes(String(row[key]))) return false;
    } else if (value === "is.null") {
      if (row[key] !== null && row[key] !== undefined) return false;
    } else if (value === "not.is.null") {
      if (row[key] === null || row[key] === undefined) return false;
    }
  }
  return true;
}

function queryRows(table: string, params: URLSearchParams): Row[] {
  let rows = (tables.get(table) ?? []).filter((row) => matches(row, params));
  const order = params.get("order");
  if (order) {
    const [column, direction] = order.split(".");
    rows = [...rows].sort((left, right) => {
      const cmp = String(left[column] ?? "").localeCompare(String(right[column] ?? ""));
      return direction === "desc" ? -cmp : cmp;
    });
  }
  const limit = params.get("limit");
  if (limit) rows = rows.slice(0, Number(limit));
  return rows;
}

function json(body: unknown, status = 200): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function restResponse(req: Request, table: string, params: URLSearchParams): Promise<Response> {
  const accept = req.headers.get("accept") ?? "application/json";
  const wantsObject = accept.includes("application/vnd.pgrst.object+json");
  const prefer = req.headers.get("prefer") ?? "";

  if (req.method === "GET" || req.method === "HEAD") {
    const rows = queryRows(table, params);
    if (req.method === "HEAD") return new Response(null, { status: 200 });
    if (wantsObject) {
      if (rows.length !== 1) {
        return json({
          code: "PGRST116",
          details: "Results contain 0 rows, application/vnd.pgrst.object+json requires 1 row",
          hint: null,
          message: "JSON object requested, multiple (or no) rows returned",
        }, 406);
      }
      return json(rows[0]);
    }
    return json(rows);
  }

  if (req.method === "POST" || req.method === "PATCH") {
    const payload = (await req.json()) as Row;
    const existing = tables.get(table) ?? [];
    if (req.method === "POST") {
      const row: Row = { ...payload, id: typeof payload.id === "string" ? payload.id : crypto.randomUUID() };
      existing.push(row);
      tables.set(table, existing);
      if (!prefer.includes("return=representation")) return new Response(null, { status: 201 });
      return json(wantsObject ? row : [row], 201);
    }
    const matched = existing.filter((row) => matches(row, params));
    for (const row of matched) Object.assign(row, payload);
    if (!prefer.includes("return=representation")) return new Response(null, { status: 204 });
    if (wantsObject) {
      if (matched.length !== 1) {
        return json({
          code: "PGRST116",
          details: "Results contain 0 rows, application/vnd.pgrst.object+json requires 1 row",
          hint: null,
          message: "JSON object requested, multiple (or no) rows returned",
        }, 406);
      }
      return json(matched[0]);
    }
    return json(matched);
  }

  return json({ message: `unsupported ${req.method} ${table}` }, 400);
}

function userIdFrom(req: Request): string | null {
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  return tokens[token] ?? null;
}

async function supabaseResponse(req: Request): Promise<Response> {
  const url = new URL(req.url);
  remember(`${req.method} ${url.pathname}${url.search}`);
  if (url.pathname === "/auth/v1/user" && req.method === "GET") {
    const userId = userIdFrom(req);
    if (!userId) return json({ message: "invalid token" }, 401);
    return json({ id: userId, aud: "authenticated", role: "authenticated" });
  }
  if (url.pathname.startsWith("/rest/v1/rpc/")) {
    return json(null);
  }
  if (url.pathname.startsWith("/storage/v1/")) {
    return json({ Key: url.pathname });
  }
  const table = url.pathname.startsWith("/rest/v1/") ? url.pathname.slice("/rest/v1/".length) : "";
  if (!table || table.includes("/")) return json({ message: `not found ${url.pathname}` }, 404);
  return await restResponse(req, table, url.searchParams);
}

function completedRun(threadId: string, runId: string): RunRecord {
  return {
    id: runId,
    object: "thread.run",
    status: "completed",
    thread_id: threadId,
    assistant_id: "asst_quiesced",
    last_error: null,
    required_action: null,
  };
}

function openAiResponse(method: string, url: string, bodyText: string): Response {
  const path = new URL(url).pathname;
  if (quiesce) {
    const thread = path.match(/^\/v1\/threads\/([^/]+)/);
    const run = path.match(/^\/v1\/threads\/([^/]+)\/runs\/([^/]+)/);
    if (path.endsWith("/messages") && method === "GET") {
      return json({
        object: "list",
        data: [{
          id: "msg_assistant",
          role: "assistant",
          content: [{ type: "text", text: { value: "generated section" } }],
        }],
      });
    }
    if (path.endsWith("/messages")) return json({ id: "msg_user", object: "thread.message", role: "user", content: [] });
    return json(completedRun(thread?.[1] ?? "thread_quiesced", run?.[2] ?? "run_quiesced"));
  }
  const pathOnly = path;
  const create = pathOnly.match(/^\/v1\/threads\/([^/]+)\/runs$/);
  const cancel = path.match(/^\/v1\/threads\/([^/]+)\/runs\/([^/]+)\/cancel$/);
  const retrieve = path.match(/^\/v1\/threads\/([^/]+)\/runs\/([^/]+)$/);
  const message = path.match(/^\/v1\/threads\/([^/]+)\/messages$/);

  if (method === "POST" && cancel) {
    const run = runs.get(cancel[2]);
    calls.push({ kind: "cancel", method, url, threadId: cancel[1], runId: cancel[2] });
    if (!run) return json({ error: { message: "run not found" } }, 404);
    run.status = "cancelled";
    return json(run);
  }
  if (method === "POST" && create) {
    const assistantId = JSON.parse(bodyText || "{}").assistant_id ?? "asst_unknown";
    const run: RunRecord = {
      id: `run_${++runSeq}`,
      object: "thread.run",
      status: "in_progress",
      thread_id: create[1],
      assistant_id: assistantId,
      last_error: null,
      required_action: null,
    };
    runs.set(run.id, run);
    calls.push({ kind: "create", method, url, threadId: create[1], runId: run.id });
    return json(run);
  }
  if (method === "GET" && retrieve) {
    calls.push({ kind: "retrieve", method, url, threadId: retrieve[1], runId: retrieve[2] });
    const run = runs.get(retrieve[2]);
    if (!run) return json({ error: { message: "run not found" } }, 404);
    return json(run);
  }
  if (message) {
    calls.push({ kind: "message", method, url, threadId: message[1] });
    if (method === "POST") {
      return json({ id: "msg_user", object: "thread.message", role: "user", content: [] });
    }
    return json({
      object: "list",
      data: [{
        id: "msg_assistant",
        role: "assistant",
        content: [{ type: "text", text: { value: "generated section" } }],
      }],
    });
  }
  calls.push({ kind: "other", method, url });
  return json({ error: { message: `unhandled ${method} ${path}` } }, 404);
}

const originalFetch = globalThis.fetch;
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  if (url.includes("api.openai.com")) {
    const body = typeof init?.body === "string"
      ? init.body
      : input instanceof Request ? await input.clone().text() : "";
    return openAiResponse(method, url, body);
  }
  if (url.startsWith("http://127.0.0.1:") || url.startsWith("http://localhost:")) {
    return await supabaseResponse(input instanceof Request ? input : new Request(url, init));
  }
  return await originalFetch(input, init);
};

function evidence(message: string): Error {
  const notable = calls.filter((call) => call.kind === "create" || call.kind === "cancel");
  return new Error(`${message}\nrecent supabase:\n${httpLog.slice(-30).join("\n")}\nopenai creates/cancels:${JSON.stringify(notable)}`);
}

function runCreates(): OpenAiCall[] {
  return calls.filter((call) => call.kind === "create");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loadHandler(moduleUrl: string): Promise<(req: Request) => Promise<Response>> {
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

const boot = (async () => {
  const gateway = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, (req) => supabaseResponse(req));
  const port = (gateway.addr as Deno.NetAddr).port;
  Deno.env.set("SUPABASE_URL", `http://127.0.0.1:${port}`);
  Deno.env.set("SUPABASE_ANON_KEY", "placeholder-anon-key");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "placeholder-service-role-key");
  Deno.env.set("OPENAI_API_KEY", "placeholder-openai-key");
  Deno.env.set("OPENAI_MODEL", "gpt-4o");
  const functionsRoot = new URL("../../", import.meta.url);
  const generateGrant = await loadHandler(new URL("generate-grant/index.ts", functionsRoot).href);
  const promptAi = await loadHandler(new URL("prompt-ai/index.ts", functionsRoot).href);
  const reviewEdits = await loadHandler(new URL("review-edits/index.ts", functionsRoot).href);
  const deepResearch = await loadHandler(new URL("deep-research/index.ts", functionsRoot).href);
  const deepResearchReport = await loadHandler(new URL("deep-research-report/index.ts", functionsRoot).href);
  const assistant = await import(new URL("../openai_assistant.ts", import.meta.url).href);
  return {
    gateway,
    generateGrant,
    promptAi,
    reviewEdits,
    deepResearch,
    deepResearchReport,
    runAssistant: assistant.runAssistant as (
      threadId: string,
      assistantId: string,
      pollInterval?: number,
      options?: { deadlineMs?: number; signal?: AbortSignal },
    ) => Promise<unknown>,
  };
})();

function request(path: string, token: string, body: Record<string, unknown>, signal?: AbortSignal): Request {
  return new Request(`http://127.0.0.1/functions/v1/${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal,
  });
}

async function settle<T>(pending: Promise<T>, ms: number): Promise<T | "pending"> {
  return await Promise.race([
    pending.then((value) => value, () => "rejected" as unknown as T),
    delay(ms).then(() => "pending" as const),
  ]);
}

let queue = Promise.resolve();
function test(name: string, fn: (ctx: Awaited<typeof boot>) => Promise<void>) {
  const ready = queue;
  let release: () => void = () => {};
  queue = new Promise((resolve) => {
    release = resolve;
  });
  Deno.test({
    name,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const ctx = await boot;
      await ready;
      seed();
      try {
        await fn(ctx);
      } finally {
        quiesce = true;
        await delay(1500);
        quiesce = false;
        release();
      }
    },
  });
}

test("runAssistant cancels an in-progress run when its deadline elapses", async ({ runAssistant }) => {
  let rejected = false;
  const pending = runAssistant("thread_deadline", "asst_deadline", 10, { deadlineMs: 80 }).then(
    () => {},
    () => {
      rejected = true;
    },
  );
  const outcome = await settle(pending, 1000);
  const run = [...runs.values()].find((item) => item.thread_id === "thread_deadline");
  assert(run, evidence("runAssistant never created a run").message);
  assert(outcome !== "pending", evidence(`runAssistant was still polling after 1000ms (${calls.filter((c) => c.kind === "retrieve").length} retrieves)`).message);
  assert(rejected, evidence("runAssistant resolved successfully for a run that never completed").message);
  assert(calls.some((call) => call.kind === "cancel" && call.runId === run.id), evidence("deadline elapsed without cancelling the run").message);
  assertEquals(run.status, "cancelled");
});

test("runAssistant cancels an in-progress run when the caller aborts", async ({ runAssistant }) => {
  const controller = new AbortController();
  let rejected = false;
  const pending = runAssistant("thread_abort", "asst_abort", 10, {
    deadlineMs: 60_000,
    signal: controller.signal,
  }).then(() => {}, () => {
    rejected = true;
  });
  let started = false;
  for (let i = 0; i < 50 && !started; i++) {
    started = runCreates().length > 0;
    if (!started) await delay(20);
  }
  assert(started, evidence("runAssistant never created a run").message);
  controller.abort();
  const outcome = await settle(pending, 1000);
  const run = [...runs.values()].find((item) => item.thread_id === "thread_abort");
  assert(run, evidence("run was missing after abort").message);
  assert(outcome !== "pending", evidence("aborting the caller left runAssistant polling").message);
  assert(rejected, evidence("aborting the caller did not reject runAssistant").message);
  assert(calls.some((call) => call.kind === "cancel" && call.runId === run.id), evidence("aborting the caller did not cancel the run").message);
  assertEquals(run.status, "cancelled");
});

async function assertRequestEndCancelsAndSecondCallDoesNotStart(
  name: string,
  handler: (req: Request) => Promise<Response>,
  first: Record<string, unknown>,
  second: Record<string, unknown>,
) {
  const firstAbort = new AbortController();
  const started = handler(request(name, TOKEN_A, first, firstAbort.signal));
  const created = await settle(delay(20).then(async () => {
    for (let i = 0; i < 50; i++) {
      if (runCreates().length > 0) return true;
      await delay(20);
    }
    return false;
  }), 2000);
  assert(created === true, evidence(`${name} never created an assistant run for an owner request`).message);
  const createsAfterFirst = runCreates().length;
  const secondAbort = new AbortController();
  const overlapped = handler(request(name, TOKEN_A, second, secondAbort.signal));
  const secondOutcome = await settle(overlapped, 1000);
  assertEquals(runCreates().length, createsAfterFirst, evidence(`${name} started another run while this applicant already had one in progress`).message);
  assert(secondOutcome !== "pending", evidence(`${name} left the overlapping request polling`).message);
  if (typeof secondOutcome === "object" && secondOutcome && "status" in secondOutcome) {
    assert(secondOutcome.status !== 200, evidence(`${name} reported success for the overlapping request`).message);
  }
  firstAbort.abort();
  const firstOutcome = await settle(started, 1000);
  assert(firstOutcome !== "pending", evidence(`${name} kept polling after the request was aborted`).message);
  assert(calls.some((call) => call.kind === "cancel"), evidence(`${name} did not cancel the run when the request ended`).message);
  if (typeof firstOutcome === "object" && firstOutcome && "status" in firstOutcome) {
    assert(firstOutcome.status !== 200, evidence(`${name} reported success after the request was aborted`).message);
  }
}

test("generate-grant cancels the run when the request ends and does not stack another", async ({ generateGrant }) => {
  await assertRequestEndCancelsAndSecondCallDoesNotStart(
    "generate-grant",
    generateGrant,
    { application_id: APP_A1 },
    { application_id: APP_A2 },
  );
});

test("prompt-ai cancels the run when the request ends and does not stack another", async ({ promptAi }) => {
  await assertRequestEndCancelsAndSecondCallDoesNotStart(
    "prompt-ai",
    promptAi,
    { section_id: SEC_A1, field_id: FIELD_A1 },
    { section_id: SEC_A2, field_id: FIELD_A2 },
  );
});

test("review-edits cancels the run when the request ends and does not stack another", async ({ reviewEdits }) => {
  await assertRequestEndCancelsAndSecondCallDoesNotStart(
    "review-edits",
    reviewEdits,
    { section_id: SEC_A1, field_id: FIELD_A1 },
    { section_id: SEC_A2, field_id: FIELD_A2 },
  );
});

test("deep-research cancels the run when the request ends and does not stack another", async ({ deepResearch }) => {
  const body = (applicationId: string) => ({
    application_id: applicationId,
    initialize: true,
    context: { description: "Research this grant", documents: [] },
  });
  await assertRequestEndCancelsAndSecondCallDoesNotStart(
    "deep-research",
    deepResearch,
    body(APP_A1),
    body(APP_A2),
  );
});

test("deep-research-report cancels the run when the request ends and does not stack another", async ({ deepResearchReport }) => {
  await assertRequestEndCancelsAndSecondCallDoesNotStart(
    "deep-research-report",
    deepResearchReport,
    { application_id: APP_A1 },
    { application_id: APP_A2 },
  );
});

test("one applicant's active run does not block another applicant, and each abort cancels its own run", async ({ deepResearch }) => {
  const body = (applicationId: string) => ({
    application_id: applicationId,
    initialize: true,
    context: { description: "Research this grant", documents: [] },
  });
  const abortA = new AbortController();
  const abortB = new AbortController();
  const pendingA = deepResearch(request("deep-research", TOKEN_A, body(APP_A1), abortA.signal));
  const startedA = await settle(delay(20).then(async () => {
    for (let i = 0; i < 50; i++) {
      if (runCreates().some((call) => call.threadId === "thread_a1")) return true;
      await delay(20);
    }
    return false;
  }), 2000);
  assert(startedA === true, evidence("applicant A never started a run").message);
  const pendingB = deepResearch(request("deep-research", TOKEN_B, body(APP_B), abortB.signal));
  const startedB = await settle(delay(20).then(async () => {
    for (let i = 0; i < 50; i++) {
      if (runCreates().some((call) => call.threadId === "thread_b")) return true;
      await delay(20);
    }
    return false;
  }), 2000);
  assert(startedB === true, evidence("applicant B was blocked by applicant A's active run").message);
  abortA.abort();
  abortB.abort();
  const doneA = await settle(pendingA, 1000);
  const doneB = await settle(pendingB, 1000);
  assert(doneA !== "pending", evidence("aborting applicant A left their run polling").message);
  assert(doneB !== "pending", evidence("aborting applicant B left their run polling").message);
  const cancelledThreads = calls.filter((call) => call.kind === "cancel").map((call) => call.threadId);
  assert(cancelledThreads.includes("thread_a1"), evidence("aborting applicant A did not cancel their run").message);
  assert(cancelledThreads.includes("thread_b"), evidence("aborting applicant B did not cancel their run").message);
});
