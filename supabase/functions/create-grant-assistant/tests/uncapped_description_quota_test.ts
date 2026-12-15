/**
 * Security spec for the shared OpenAI quota used by grant setup and drafting.
 *
 * An applicant-owned grant description is copied into the three assistant
 * instruction payloads, into the drafting and research prompts, and into the
 * description column that later runs read back. The Assistants API accepts
 * instructions up to 256,000 characters, and this suite uses a payload inside
 * that limit. A normal description must still be forwarded. The oversized
 * payload must not be stored and must not be presented to the shared OpenAI
 * client, including on the fallback drafting prompt.
 *
 * These tests fail while that payload is stored or forwarded. They pass when
 * the database rejects it and every operation below refuses it before creating
 * an assistant, thread message, run, section field, research row, or report.
 *
 * Run from the repository root:
 * POSTGREST_BIN=/tmp/bin/postgrest deno test --allow-all --config supabase/functions/create-grant-assistant/deno.json supabase/functions/create-grant-assistant/tests/uncapped_description_quota_test.ts
 *
 * Requires PostgreSQL on localhost (sudo -u postgres) and PostgREST v14.18
 * (POSTGREST_BIN, or /tmp/bin/postgrest).
 *
 * Interactive deep-research turns forward stored interaction content, which is
 * a different field. prompt-ai, review-edits, and create-visuals do not read
 * grant_applications.description.
 */
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { IDS, type Harness, type OpenAiCall, loadEdgeHandler, startHarness } from "../../tests/authz_harness.ts";

const GRANT_TYPE = "99999999-9999-4999-8999-999999999999";
const SECTION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const APP_SECTION = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SECOND_APP = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const SECOND_SECTION = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const WRITING_ASSISTANT = "asst_writing";
const REVIEW_ASSISTANT = "asst_review";
const SHORT_DESCRIPTION = "Coastal wetland restoration for the Example estuary.";
const TAIL = "QUOTA_SINK_TAIL";
// Inside the 256,000 character instruction maximum published for assistant
// create, so the platform accepts the payload, and far past a grant description.
const OVERSIZED_LENGTH = 200_000;

const MIGRATIONS = [
  new URL("../../../migrations/0010_row_level_security.sql", import.meta.url).pathname,
  new URL("../../../migrations/0011_protect_grant_application_openai_ids.sql", import.meta.url).pathname,
];

interface Handler {
  (req: Request): Promise<Response>;
}

const boot = (async () => {
  const harness = await startHarness();
  for (const migration of MIGRATIONS) await psqlFile(migration);
  installOpenAiShim();
  const createAssistant = await loadEdgeHandler(new URL("../index.ts", import.meta.url).href);
  const generate = await loadEdgeHandler(new URL("../../generate-grant/index.ts", import.meta.url).href);
  const research = await loadEdgeHandler(new URL("../../deep-research/index.ts", import.meta.url).href);
  const report = await loadEdgeHandler(new URL("../../deep-research-report/index.ts", import.meta.url).href);
  return { harness, createAssistant, generate, research, report };
})();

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

const seen: OpenAiCall[] = [];
let failFirstRun = false;
let runRetrieves = 0;

function oversizedDescription(): string {
  return `${"A".repeat(OVERSIZED_LENGTH - TAIL.length)}${TAIL}`;
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function requestBody(input: RequestInfo | URL, init?: RequestInit): string {
  const raw = init?.body ?? (input instanceof Request ? input.body : undefined);
  if (typeof raw === "string") return raw;
  if (raw instanceof Uint8Array) return new TextDecoder().decode(raw);
  return "";
}

function installOpenAiShim(): void {
  const inner = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (!url.includes("api.openai.com")) return await inner(input, init);

    const body = requestBody(input, init);
    const path = new URL(url).pathname;
    seen.push({ method, url, body });

    if (method === "POST" && path.endsWith("/assistants")) {
      return Response.json({ id: `asst_created_${seen.length}`, object: "assistant" });
    }
    if (method === "POST" && /\/assistants\/[^/]+$/.test(path)) {
      return Response.json({ id: path.split("/").pop(), object: "assistant" });
    }
    if (method === "POST" && path.endsWith("/vector_stores")) {
      return Response.json({ id: `vs_created_${seen.length}`, object: "vector_store" });
    }
    if (failFirstRun && method === "GET" && /\/runs\/[^/]+$/.test(path)) {
      runRetrieves += 1;
      if (runRetrieves === 1) {
        return Response.json({
          id: "run_1",
          object: "thread.run",
          status: "failed",
          last_error: { message: "forced writing-run failure" },
        });
      }
    }
    return await inner(input, init);
  };
}

function leakedCalls(): OpenAiCall[] {
  return seen.filter((call) => call.body.includes(TAIL));
}

function assistantCreates(): OpenAiCall[] {
  return seen.filter((call) => call.method === "POST" && new URL(call.url).pathname.endsWith("/assistants"));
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

async function psqlFile(path: string): Promise<void> {
  const command = new Deno.Command("sudo", {
    args: ["-u", "postgres", "psql", "-v", "ON_ERROR_STOP=1", "-d", "fundflow_authz", "-f", path],
    stdout: "piped",
    stderr: "piped",
  });
  const output = await command.output();
  if (!output.success) {
    throw new Error(new TextDecoder().decode(output.stderr) || new TextDecoder().decode(output.stdout));
  }
}

async function prepare(harness: Harness): Promise<void> {
  failFirstRun = false;
  runRetrieves = 0;
  seen.length = 0;
  await psql(`
    DELETE FROM public.grant_application_section_fields;
    DELETE FROM public.grant_application_section_documents;
    DELETE FROM public.grant_application_section;
    DELETE FROM public.grant_type_required_sections;
    DELETE FROM public.grant_type;
    DELETE FROM public.grant_sections;
  `);
  await harness.reset();
  seen.length = 0;
  await psql(`
    INSERT INTO public.grant_type (id, name, description, organization_id)
    VALUES ('${GRANT_TYPE}', 'Research Grant', 'Peer-reviewed research support.', '${IDS.org}')
    ON CONFLICT (id) DO NOTHING;
    INSERT INTO public.grant_sections (id, organization_id, name, output_type, ai_generator_prompt)
    VALUES ('${SECTION}', '${IDS.org}', 'Specific Aims', 'text', 'Write the aims.')
    ON CONFLICT (id) DO NOTHING;
    UPDATE public.grant_applications
      SET title = 'Attacker application',
          description = '${SHORT_DESCRIPTION.replaceAll("'", "''")}',
          grant_type_id = '${GRANT_TYPE}',
          writing_assistant_id = '${WRITING_ASSISTANT}',
          review_assistant_id = '${REVIEW_ASSISTANT}'
      WHERE id = '${IDS.attackerApp}';
    INSERT INTO public.grant_applications (
      id, user_id, grant_opportunity_id, title, description, grant_type_id,
      openai_thread_id, research_assistant_id, vector_store_id, research_status
    ) VALUES (
      '${SECOND_APP}', '${IDS.attacker}', '${IDS.opportunity}', 'Second application',
      '${SHORT_DESCRIPTION.replaceAll("'", "''")}', '${GRANT_TYPE}',
      'thread_second', 'asst_research_second', 'vs_second', 'in_progress'
    );
    INSERT INTO public.grant_application_section (id, grant_application_id, grant_section_id, is_completed)
    VALUES
      ('${APP_SECTION}', '${IDS.attackerApp}', '${SECTION}', false),
      ('${SECOND_SECTION}', '${SECOND_APP}', '${SECTION}', false);
    INSERT INTO public.grant_application_deep_research (grant_application_id, interaction_type, content, created_at)
    VALUES ('${SECOND_APP}', 'ai_output', 'second application notes', NOW());
  `);
}

async function post(
  handler: Handler,
  token: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await handler(new Request("http://127.0.0.1/functions/v1/grant", {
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

async function writeDescription(
  harness: Harness,
  applicationId: string | null,
  description: string,
  method: "PATCH" | "POST",
): Promise<{ status: number; body: string }> {
  const path = method === "PATCH"
    ? `/rest/v1/grant_applications?id=eq.${applicationId}`
    : "/rest/v1/grant_applications";
  const response = await fetch(`${harness.supabaseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${harness.attackerJwt}`,
      apikey: harness.anonKey,
      "Content-Type": "application/json",
      Prefer: "return=representation",
      Accept: "application/json",
    },
    body: JSON.stringify(method === "PATCH"
      ? { description }
      : {
        user_id: IDS.attacker,
        grant_opportunity_id: IDS.opportunity,
        title: "Inserted application",
        description,
      }),
  });
  return { status: response.status, body: await response.text() };
}

async function descriptionOf(applicationId: string): Promise<string> {
  return await psql(
    `SELECT coalesce(description, '') FROM public.grant_applications WHERE id = '${applicationId}'`,
  );
}

async function assistantIds(applicationId: string): Promise<string> {
  return await psql(`
    SELECT coalesce(research_assistant_id, '') || '|' ||
           coalesce(writing_assistant_id, '') || '|' ||
           coalesce(review_assistant_id, '')
    FROM public.grant_applications WHERE id = '${applicationId}'
  `);
}

async function clearAssistants(applicationIds: string[]): Promise<void> {
  const list = applicationIds.map((id) => `'${id}'`).join(", ");
  await psql(`
    UPDATE public.grant_applications
      SET research_assistant_id = NULL,
          writing_assistant_id = NULL,
          review_assistant_id = NULL
      WHERE id IN (${list})
  `);
}

test("a normal description is forwarded to all three assistant creates", async ({ harness, createAssistant }) => {
  await prepare(harness);
  await clearAssistants([IDS.attackerApp]);
  const before = await assistantIds(IDS.attackerApp);
  const result = await post(createAssistant, harness.attackerJwt, {
    grant_application_id: IDS.attackerApp,
    grant_type_id: GRANT_TYPE,
    description: SHORT_DESCRIPTION,
  });
  assertEquals(result.status, 200);
  const creates = assistantCreates();
  assertEquals(creates.length, 3);
  for (const call of creates) {
    assert(call.body.includes(SHORT_DESCRIPTION), "assistant instructions omitted the applicant description");
  }
  assert(await assistantIds(IDS.attackerApp) !== before);
});

test("an oversized setup description is not sent to the shared OpenAI client", async ({ harness, createAssistant }) => {
  await prepare(harness);
  await clearAssistants([IDS.attackerApp, SECOND_APP]);
  const payload = oversizedDescription();
  for (const applicationId of [IDS.attackerApp, SECOND_APP]) {
    const before = await assistantIds(applicationId);
    seen.length = 0;
    const result = await post(createAssistant, harness.attackerJwt, {
      grant_application_id: applicationId,
      grant_type_id: GRANT_TYPE,
      description: payload,
    });
    const leaked = leakedCalls();
    if (result.status >= 400) {
      assertEquals(seen.length, 0, "OpenAI was called before the oversized description was refused");
      assertEquals(await assistantIds(applicationId), before);
    }
    assertEquals(leaked.length, 0, "oversized description was included in an OpenAI request");
  }
});

test("an owner can store a normal description and cannot store an oversized one", async ({ harness }) => {
  await prepare(harness);
  const updated = await writeDescription(harness, IDS.attackerApp, SHORT_DESCRIPTION, "PATCH");
  assert(updated.status < 300, `normal description update was refused: ${updated.status} ${updated.body}`);
  assertEquals(await descriptionOf(IDS.attackerApp), SHORT_DESCRIPTION);

  const patched = await writeDescription(harness, IDS.attackerApp, oversizedDescription(), "PATCH");
  assert(patched.status >= 400, `Data API stored an oversized description: ${patched.status}`);
  assertEquals(await descriptionOf(IDS.attackerApp), SHORT_DESCRIPTION);

  const inserted = await writeDescription(harness, null, oversizedDescription(), "POST");
  assert(inserted.status >= 400, `Data API inserted an oversized description: ${inserted.status}`);
  const storedTail = await psql(
    `SELECT count(*) FROM public.grant_applications WHERE description LIKE '%${TAIL}%'`,
  );
  assertEquals(storedTail, "0");
});

test("drafting forwards a normal description and refuses an oversized one before OpenAI", async ({ harness, generate }) => {
  await prepare(harness);
  seen.length = 0;
  const normal = await post(generate, harness.attackerJwt, { application_id: IDS.attackerApp });
  assertEquals(normal.status, 200);
  assert(seen.some((call) => call.body.includes(SHORT_DESCRIPTION)), "drafting prompt omitted the stored description");

  await prepare(harness);
  const patched = await writeDescription(harness, IDS.attackerApp, oversizedDescription(), "PATCH");
  const stored = await descriptionOf(IDS.attackerApp);
  if (patched.status < 400 || stored.includes(TAIL)) {
    const fieldsBefore = await psql(`
      SELECT count(*) FROM public.grant_application_section_fields f
      JOIN public.grant_application_section s ON s.id = f.grant_application_section_id
      WHERE s.grant_application_id = '${IDS.attackerApp}'
    `);
    seen.length = 0;
    failFirstRun = true;
    runRetrieves = 0;
    const result = await post(generate, harness.attackerJwt, { application_id: IDS.attackerApp });
    failFirstRun = false;
    const leaked = leakedCalls();
    if (result.status >= 400) {
      assertEquals(seen.length, 0, "OpenAI was called before the oversized description was refused");
      const fieldsAfter = await psql(`
        SELECT count(*) FROM public.grant_application_section_fields f
        JOIN public.grant_application_section s ON s.id = f.grant_application_section_id
        WHERE s.grant_application_id = '${IDS.attackerApp}'
      `);
      assertEquals(fieldsAfter, fieldsBefore);
    }
    assertEquals(leaked.length, 0, "oversized description was included in a drafting prompt");
    const copied = await psql(`
      SELECT count(*) FROM public.grant_application_section_fields
      WHERE user_instructions LIKE '%${TAIL}%' OR coalesce(ai_output, '') LIKE '%${TAIL}%'
    `);
    assertEquals(copied, "0");
  }
});

test("research initialization forwards a normal description and refuses an oversized one", async ({ harness, research }) => {
  await prepare(harness);
  seen.length = 0;
  await post(research, harness.attackerJwt, {
    application_id: IDS.attackerApp,
    initialize: true,
    context: { description: SHORT_DESCRIPTION, documents: [] },
  });
  assert(seen.some((call) => call.body.includes(SHORT_DESCRIPTION)), "research prompt omitted the description");

  await prepare(harness);
  const before = await psql(
    `SELECT count(*) FROM public.grant_application_deep_research WHERE grant_application_id = '${IDS.attackerApp}'`,
  );
  seen.length = 0;
  const result = await post(research, harness.attackerJwt, {
    application_id: IDS.attackerApp,
    initialize: true,
    context: { description: oversizedDescription(), documents: [] },
  });
  const leaked = leakedCalls();
  assertEquals(leaked.length, 0, "oversized description was sent to the research assistant");
  if (result.status >= 400) {
    assertEquals(seen.length, 0, "OpenAI was called before the oversized description was refused");
    const after = await psql(
      `SELECT count(*) FROM public.grant_application_deep_research WHERE grant_application_id = '${IDS.attackerApp}'`,
    );
    assertEquals(after, before);
  }
  const prompt = await psql(
    `SELECT coalesce(deep_research_prompt, '') FROM public.grant_applications WHERE id = '${IDS.attackerApp}'`,
  );
  assert(!prompt.includes(TAIL), "oversized description was stored as the research prompt");
});

test("research report generation forwards a normal description and refuses an oversized one", async ({ harness, report }) => {
  await prepare(harness);
  seen.length = 0;
  await post(report, harness.attackerJwt, { application_id: IDS.attackerApp });
  assert(
    seen.some((call) => call.body.includes(SHORT_DESCRIPTION)),
    "report prompt omitted the stored description",
  );

  await prepare(harness);
  const patched = await writeDescription(harness, IDS.attackerApp, oversizedDescription(), "PATCH");
  const stored = await descriptionOf(IDS.attackerApp);
  if (patched.status < 400 || stored.includes(TAIL)) {
    const docsBefore = await psql(
      `SELECT count(*) FROM public.grant_application_documents WHERE grant_application_id = '${IDS.attackerApp}'`,
    );
    seen.length = 0;
    const result = await post(report, harness.attackerJwt, { application_id: IDS.attackerApp });
    const leaked = leakedCalls();
    assertEquals(leaked.length, 0, "oversized description was included in the report prompt");
    if (result.status >= 400) {
      assertEquals(seen.length, 0, "OpenAI was called before the oversized description was refused");
      const docsAfter = await psql(
        `SELECT count(*) FROM public.grant_application_documents WHERE grant_application_id = '${IDS.attackerApp}'`,
      );
      assertEquals(docsAfter, docsBefore);
      const status = await psql(
        `SELECT research_status FROM public.grant_applications WHERE id = '${IDS.attackerApp}'`,
      );
      assertEquals(status, "in_progress");
    }
  }
});

test("stop authorization harness", async ({ harness }) => {
  await harness.stop();
});
