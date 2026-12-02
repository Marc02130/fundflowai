/**
 * Authorization spec for deep-research, which ignores validateUserAccess the
 * same way deep-research-report does and then uses a service-role client.
 *
 * These tests fail while that result is ignored. They pass when a caller who
 * does not own the application is refused before the service-role client reads
 * the application, writes a thread id, inserts a research row, or changes
 * research status.
 *
 * A later lookup of the same application id, after the ownership check has
 * already returned false, still has to leave the application untouched.
 *
 * Run from the repository root:
 * deno test --allow-all --config supabase/functions/deep-research/deno.json supabase/functions/deep-research/tests/ignored_access_check_test.ts
 *
 * Requires PostgreSQL on localhost (sudo -u postgres) and PostgREST v14.18
 * (POSTGREST_BIN, or /tmp/bin/postgrest).
 */
import { assert, assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import { IDS, MARKERS, THREADS, type Harness, loadEdgeHandler, startHarness } from "../../tests/authz_harness.ts";

const boot = startHarness().then(async (harness) => {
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
        await fn(ctx);
      } finally {
        release();
      }
    },
  });
}

async function post(
  handler: (req: Request) => Promise<Response>,
  token: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: { success?: boolean } }> {
  const response = await handler(new Request("http://127.0.0.1/functions/v1/deep-research", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  }));
  const payload = await response.json();
  return { status: response.status, body: payload };
}

function leaked(harness: Harness, marker: string): boolean {
  return harness.openaiCalls.some((call) => call.body.includes(marker));
}

test("an applicant can continue research on their own application", async ({ harness, handler }) => {
  await harness.reset();
  const result = await post(handler, harness.attackerJwt, { application_id: IDS.attackerApp });
  assertEquals(result.status, 200);
  assertEquals(result.body.success, true);
  const state = await harness.appState(IDS.attackerApp);
  assertEquals(state.research_count, 3);
  const victim = await harness.appState(IDS.victimApp);
  assertEquals(victim.research_count, 2);
  assertEquals(victim.research_status, "in_progress");
  assertEquals(victim.openai_thread_id, THREADS.victim);
});

test("a signed-in applicant cannot continue another applicant's research", async ({ harness, handler }) => {
  await harness.reset();
  const result = await post(handler, harness.attackerJwt, { application_id: IDS.victimApp });
  assert(result.status >= 400, `expected a refusal, received ${result.status} ${JSON.stringify(result.body)}`);
  assertEquals(result.body.success, false);
  const state = await harness.appState(IDS.victimApp);
  assertEquals(state.research_count, 2);
  assertEquals(state.research_status, "in_progress");
  assertEquals(state.openai_thread_id, THREADS.victim);
  assertEquals(state.deep_research_prompt, null);
  assert(!leaked(harness, MARKERS.victimResearch), "victim research was sent to the assistant");
  const attacker = await harness.appState(IDS.attackerApp);
  assertEquals(attacker.research_count, 2);
});

test("an account that owns no application cannot initialize another applicant's research", async ({ harness, handler }) => {
  await harness.reset();
  const result = await post(handler, harness.strangerJwt, {
    application_id: IDS.victimApp,
    initialize: true,
    context: {
      description: "STRANGER_INITIALIZED_RESEARCH",
      documents: [],
    },
  });
  assert(result.status >= 400, `expected a refusal, received ${result.status} ${JSON.stringify(result.body)}`);
  assertEquals(result.body.success, false);
  const state = await harness.appState(IDS.victimApp);
  assertEquals(state.research_count, 2);
  assertEquals(state.research_status, "in_progress");
  assertEquals(state.openai_thread_id, THREADS.victim);
  assertEquals(state.deep_research_prompt, null);
  assert(!leaked(harness, "STRANGER_INITIALIZED_RESEARCH"), "attacker text was written into the victim thread");
});

test("ownership of one application does not authorize research on another application id", async ({ harness, handler }) => {
  await harness.reset();
  const result = await post(handler, harness.attackerJwt, {
    application_id: IDS.victimApp,
    initialize: true,
    context: {
      description: "ATTACKER_REINITIALIZE_VICTIM",
      documents: [],
    },
  });
  assert(result.status >= 400, `expected a refusal, received ${result.status} ${JSON.stringify(result.body)}`);
  const victim = await harness.appState(IDS.victimApp);
  const attacker = await harness.appState(IDS.attackerApp);
  assertEquals(victim.research_count, 2);
  assertEquals(victim.openai_thread_id, THREADS.victim);
  assertEquals(victim.deep_research_prompt, null);
  assertEquals(victim.research_status, "in_progress");
  assertEquals(attacker.research_count, 2);
  assertEquals(attacker.deep_research_prompt, null);
  assert(!leaked(harness, "ATTACKER_REINITIALIZE_VICTIM"));
  assert(!leaked(harness, MARKERS.victimResearch));
});

test("stop authorization harness", async ({ harness }) => {
  await harness.stop();
});
