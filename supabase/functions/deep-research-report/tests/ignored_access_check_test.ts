/**
 * Authorization spec for deep-research-report.
 *
 * These tests fail while the handler ignores the false result of
 * validateUserAccess and continues with the service-role client. They pass
 * when a request that does not own the application is refused before any
 * research row is read, any application row is updated, any document is
 * inserted, or any object is uploaded.
 *
 * A fix that checks ownership and then looks the application up again by id
 * alone, and uses that later row, still fails: the victim application exists,
 * so the second lookup finds it.
 *
 * Run from the repository root:
 * deno test --allow-all --config supabase/functions/deep-research-report/deno.json supabase/functions/deep-research-report/tests/ignored_access_check_test.ts
 *
 * Requires PostgreSQL on localhost (sudo -u postgres) and PostgREST v14.18
 * (POSTGREST_BIN, or /tmp/bin/postgrest).
 */
import { assert, assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import { IDS, MARKERS, type Harness, loadEdgeHandler, startHarness } from "../../tests/authz_harness.ts";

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
  applicationId: string,
): Promise<{ status: number; body: { success?: boolean } }> {
  const response = await handler(new Request("http://127.0.0.1/functions/v1/deep-research-report", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ application_id: applicationId }),
  }));
  const body = await response.json();
  return { status: response.status, body };
}

function promptLeaked(harness: Harness, marker: string): boolean {
  return harness.openaiCalls.some((call) => call.body.includes(marker));
}

async function assertUntouched(harness: Harness, applicationId: string) {
  const state = await harness.appState(applicationId);
  assertEquals(state.research_status, "in_progress");
  assertEquals(state.deep_research_prompt, null);
  assertEquals(state.documents, 0);
  assertEquals(state.storage.length, 0);
  assertEquals(state.research_count, 2);
}

test("an applicant can generate a report for their own application", async ({ harness, handler }) => {
  await harness.reset();
  const result = await post(handler, harness.attackerJwt, IDS.attackerApp);
  assertEquals(result.status, 200);
  assertEquals(result.body.success, true);
  const state = await harness.appState(IDS.attackerApp);
  assertEquals(state.research_status, "completed");
  assertEquals(state.documents, 1);
  assertEquals(state.storage.length, 1);
  assertEquals(state.storage[0].content, MARKERS.generatedReport);
  assert(state.storage[0].name.startsWith(`${IDS.attackerApp}/`));
  await assertUntouched(harness, IDS.victimApp);
});

test("a signed-in applicant cannot generate a report for another applicant's application", async ({ harness, handler }) => {
  await harness.reset();
  const result = await post(handler, harness.attackerJwt, IDS.victimApp);
  assert(result.status >= 400, `expected a refusal, received ${result.status} ${JSON.stringify(result.body)}`);
  assertEquals(result.body.success, false);
  await assertUntouched(harness, IDS.victimApp);
  await assertUntouched(harness, IDS.attackerApp);
  assert(!promptLeaked(harness, MARKERS.victimResearch), "victim research was sent to the assistant");
  assert(!promptLeaked(harness, MARKERS.victimDescription), "victim description was sent to the assistant");
});

test("an account that owns no application cannot generate a report for another applicant", async ({ harness, handler }) => {
  await harness.reset();
  const result = await post(handler, harness.strangerJwt, IDS.victimApp);
  assert(result.status >= 400, `expected a refusal, received ${result.status} ${JSON.stringify(result.body)}`);
  assertEquals(result.body.success, false);
  await assertUntouched(harness, IDS.victimApp);
  assert(!promptLeaked(harness, MARKERS.victimResearch), "victim research was sent to the assistant");
  assert(!promptLeaked(harness, MARKERS.victimDescription), "victim description was sent to the assistant");
});

test("ownership of one application does not authorize a report for a different application id", async ({ harness, handler }) => {
  await harness.reset();
  const result = await post(handler, harness.attackerJwt, IDS.victimApp);
  assert(result.status >= 400, `expected a refusal, received ${result.status} ${JSON.stringify(result.body)}`);
  const victim = await harness.appState(IDS.victimApp);
  const attacker = await harness.appState(IDS.attackerApp);
  assertEquals(victim.storage.length, 0);
  assertEquals(victim.documents, 0);
  assertEquals(victim.research_status, "in_progress");
  assertEquals(attacker.storage.length, 0);
  assertEquals(attacker.documents, 0);
  assertEquals(attacker.research_status, "in_progress");
  assert(
    !harness.openaiCalls.some((call) => call.body.includes(IDS.victimApp) || call.body.includes(MARKERS.victimResearch)),
    "the assistant was asked to write from the application that failed the ownership check",
  );
});

test("stop authorization harness", async ({ harness }) => {
  await harness.stop();
});
