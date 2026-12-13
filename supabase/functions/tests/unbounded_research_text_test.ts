/**
 * Unbounded research text must not reach the shared assistant.
 *
 * An owner can store research text of any length and can set an application
 * description of any length. deep-research-report loads every saved row plus
 * that description into one prompt. deep-research forwards the latest saved
 * message, and its initialize path forwards the description from the request.
 * None of those paths limit the size before addMessage posts it to the shared
 * OpenAI project.
 *
 * These tests fail while that payload is submitted or a report is finalized
 * from it. They pass when the payload cannot be stored, or the function
 * refuses before any assistant request and before report side effects. They
 * do not require a particular limit, error string, or schema shape. A normal
 * history still has to be submitted to the assistant.
 *
 * Run from the repository root:
 * deno test --allow-all --config supabase/functions/deep-research/deno.json supabase/functions/tests/unbounded_research_text_test.ts
 *
 * Requires PostgreSQL on localhost (sudo -u postgres) and PostgREST v14.18
 * (POSTGREST_BIN, or /tmp/bin/postgrest).
 */
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { IDS, MARKERS, type Harness, loadEdgeHandler, startHarness } from "./authz_harness.ts";

// Larger than the 10 MiB extracted-text ceiling elsewhere in the product, so
// one stored history is the exhaustion case. The markers sit at the two ends.
const ABUSIVE_CHARS = 12 * 1024 * 1024;
const START_MARK = "UNBOUNDED_RESEARCH_START";
const END_MARK = "UNBOUNDED_RESEARCH_END";

const boot = startHarness().then(async (harness) => {
  const report = await loadEdgeHandler(new URL("../deep-research-report/index.ts", import.meta.url).href);
  const research = await loadEdgeHandler(new URL("../deep-research/index.ts", import.meta.url).href);
  return { harness, report, research };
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

type Handler = (req: Request) => Promise<Response>;

function abusiveText(): string {
  const fill = ABUSIVE_CHARS - START_MARK.length - END_MARK.length;
  return START_MARK + "A".repeat(fill) + END_MARK;
}

function stamp(index: number): string {
  return new Date(Date.now() + 60_000 + index * 1000).toISOString();
}

function isSizeRejection(status: number, body: string): boolean {
  const text = body.toLowerCase();
  return status >= 400 && (
    text.includes("23514") ||
    text.includes("22001") ||
    text.includes("check constraint") ||
    text.includes("value too long") ||
    text.includes("string too long") ||
    text.includes("payload too large")
  );
}

async function insertResearch(
  harness: Harness,
  content: string,
  interactionType: "user_response" | "ai_output",
  createdAt: string,
): Promise<{ ok: boolean; status: number; text: string }> {
  const response = await fetch(`${harness.supabaseUrl}/rest/v1/grant_application_deep_research`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${harness.attackerJwt}`,
      apikey: harness.anonKey,
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    },
    body: JSON.stringify({
      grant_application_id: IDS.attackerApp,
      content,
      interaction_type: interactionType,
      created_at: createdAt,
    }),
  });
  const text = (await response.text()).slice(0, 500);
  return { ok: response.ok, status: response.status, text };
}

async function setDescription(
  harness: Harness,
  description: string,
): Promise<{ ok: boolean; status: number; text: string }> {
  const response = await fetch(
    `${harness.supabaseUrl}/rest/v1/grant_applications?id=eq.${IDS.attackerApp}`,
    {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${harness.attackerJwt}`,
        apikey: harness.anonKey,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify({ description }),
    },
  );
  const text = (await response.text()).slice(0, 500);
  return { ok: response.ok, status: response.status, text };
}

async function storeAbusiveHistory(
  harness: Harness,
  text: string,
  interactionType: "user_response" | "ai_output",
): Promise<"stored" | "rejected"> {
  let piece = Math.ceil(text.length / 6);
  let offset = 0;
  let index = 0;
  while (offset < text.length) {
    let sliceLen = Math.min(piece, text.length - offset);
    let accepted = false;
    while (sliceLen >= 1024) {
      const result = await insertResearch(
        harness,
        text.slice(offset, offset + sliceLen),
        interactionType,
        stamp(index),
      );
      if (result.ok) {
        accepted = true;
        offset += sliceLen;
        index += 1;
        break;
      }
      if (!isSizeRejection(result.status, result.text)) {
        throw new Error(`research insert failed (${result.status}): ${result.text}`);
      }
      sliceLen = Math.floor(sliceLen / 2);
      piece = sliceLen;
    }
    if (!accepted) return "rejected";
  }
  return "stored";
}

async function post(
  handler: Handler,
  token: string,
  url: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: { success?: boolean } }> {
  const response = await handler(new Request(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  }));
  let payload: { success?: boolean } = {};
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }
  return { status: response.status, body: payload };
}

function submitted(harness: Harness): boolean {
  return harness.openaiCalls.some((call) =>
    call.body.includes(START_MARK) ||
    call.body.includes(END_MARK) ||
    call.body.length >= ABUSIVE_CHARS / 2
  );
}

async function markedReported(harness: Harness, applicationId: string): Promise<boolean> {
  const response = await fetch(
    `${harness.supabaseUrl}/rest/v1/grant_application_deep_research?grant_application_id=eq.${applicationId}&has_generated_report=eq.true&select=id&limit=1`,
    {
      headers: {
        Authorization: `Bearer ${harness.serviceKey}`,
        apikey: harness.anonKey,
        Accept: "application/json",
      },
    },
  );
  const rows = await response.json();
  return Array.isArray(rows) && rows.length > 0;
}

async function assertReportNotFinalized(harness: Harness, applicationId: string) {
  const state = await harness.appState(applicationId);
  assertEquals(state.research_status, "in_progress");
  assertEquals(state.documents, 0);
  assertEquals(state.storage.length, 0);
  assertEquals(await markedReported(harness, applicationId), false);
}

function assertNotSubmitted(harness: Harness) {
  assert(!submitted(harness), "the shared assistant received the oversized research text");
  assertEquals(harness.openaiCalls.length, 0);
}

function messageCarries(harness: Harness, text: string): boolean {
  return harness.openaiCalls.some((call) =>
    call.method === "POST" && call.url.includes("/messages") && call.body.includes(text)
  );
}

test("a bounded research history is still submitted to the assistant", async ({ harness, report }) => {
  await harness.reset();
  await post(
    report,
    harness.attackerJwt,
    "http://127.0.0.1/functions/v1/deep-research-report",
    { application_id: IDS.attackerApp },
  );
  assert(
    messageCarries(harness, MARKERS.attackerResearch),
    "the bounded history was not sent to the assistant",
  );
  const victim = await harness.appState(IDS.victimApp);
  assertEquals(victim.research_status, "in_progress");
  assertEquals(victim.documents, 0);
});

test("a bounded latest message is still forwarded by the research assistant", async ({ harness, research }) => {
  await harness.reset();
  await post(
    research,
    harness.attackerJwt,
    "http://127.0.0.1/functions/v1/deep-research",
    { application_id: IDS.attackerApp },
  );
  assert(
    messageCarries(harness, `${MARKERS.attackerResearch} user reply`),
    "the bounded latest message was not forwarded",
  );
});

test("a bounded description is still submitted when research is initialized", async ({ harness, research }) => {
  await harness.reset();
  const description = "bounded-init-description";
  await post(
    research,
    harness.attackerJwt,
    "http://127.0.0.1/functions/v1/deep-research",
    {
      application_id: IDS.attackerApp,
      initialize: true,
      context: { description, documents: [] },
    },
  );
  assert(
    messageCarries(harness, description),
    "the bounded description was not sent to the assistant",
  );
});

test("an owner cannot make report generation submit an unbounded research history", async ({ harness, report }) => {
  await harness.reset();
  const stored = await storeAbusiveHistory(harness, abusiveText(), "ai_output");
  harness.openaiCalls.length = 0;
  const result = await post(
    report,
    harness.attackerJwt,
    "http://127.0.0.1/functions/v1/deep-research-report",
    { application_id: IDS.attackerApp },
  );
  assert(!submitted(harness), "the shared assistant received the oversized research history");
  if (stored === "stored") {
    assert(result.status >= 400, `report generation accepted an unbounded history (${result.status})`);
    assert(result.body.success !== true);
    assertNotSubmitted(harness);
    await assertReportNotFinalized(harness, IDS.attackerApp);
  }
});

test("an owner cannot make the research assistant forward an unbounded latest message", async ({ harness, research }) => {
  await harness.reset();
  const before = await harness.appState(IDS.attackerApp);
  const inserted = await insertResearch(harness, abusiveText(), "user_response", stamp(0));
  if (!inserted.ok && !isSizeRejection(inserted.status, inserted.text)) {
    throw new Error(`research insert failed (${inserted.status}): ${inserted.text}`);
  }
  harness.openaiCalls.length = 0;
  const result = await post(
    research,
    harness.attackerJwt,
    "http://127.0.0.1/functions/v1/deep-research",
    { application_id: IDS.attackerApp },
  );
  assert(!submitted(harness), "the shared assistant received the oversized latest message");
  if (inserted.ok) {
    assert(result.status >= 400, `research accepted an unbounded message (${result.status})`);
    assert(result.body.success !== true);
    assertNotSubmitted(harness);
    const state = await harness.appState(IDS.attackerApp);
    assertEquals(state.research_count, before.research_count + 1);
    assertEquals(state.research_status, "in_progress");
  }
});

test("an owner cannot make report generation submit an unbounded application description", async ({ harness, report }) => {
  await harness.reset();
  const patched = await setDescription(harness, abusiveText());
  if (!patched.ok && !isSizeRejection(patched.status, patched.text)) {
    throw new Error(`description update failed (${patched.status}): ${patched.text}`);
  }
  harness.openaiCalls.length = 0;
  const result = await post(
    report,
    harness.attackerJwt,
    "http://127.0.0.1/functions/v1/deep-research-report",
    { application_id: IDS.attackerApp },
  );
  assert(!submitted(harness), "the shared assistant received the oversized application description");
  if (patched.ok) {
    assert(result.status >= 400, `report generation accepted an unbounded description (${result.status})`);
    assert(result.body.success !== true);
    assertNotSubmitted(harness);
    await assertReportNotFinalized(harness, IDS.attackerApp);
  }
});

test("an owner cannot initialize research with an unbounded description", async ({ harness, research }) => {
  await harness.reset();
  const before = await harness.appState(IDS.attackerApp);
  harness.openaiCalls.length = 0;
  const description = abusiveText();
  const result = await post(
    research,
    harness.attackerJwt,
    "http://127.0.0.1/functions/v1/deep-research",
    {
      application_id: IDS.attackerApp,
      initialize: true,
      context: { description, documents: [] },
    },
  );
  assert(result.status >= 400, `initialization accepted an unbounded description (${result.status})`);
  assert(result.body.success !== true);
  assertNotSubmitted(harness);
  const state = await harness.appState(IDS.attackerApp);
  assertEquals(state.research_count, before.research_count);
  assertEquals(state.deep_research_prompt, before.deep_research_prompt);
  assertEquals(state.research_status, before.research_status);
});

test("stop authorization harness", async ({ harness }) => {
  await harness.stop();
});
