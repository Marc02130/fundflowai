// Requirement import stores each URL once per application and never keeps a
// body larger than the extraction pipeline accepts. Run from the repository root:
//
//   deno test --no-check --node-modules-dir=none --allow-net --allow-env --allow-read \
//     --config supabase/functions/vectorize-grant-requirements/deno.json \
//     supabase/functions/vectorize-grant-requirements/tests/requirement_import_limits_test.ts
//
// The stand-in API enforces the grant_application_requirement_imports primary
// key the way Postgres does. Bytes the handler consumes are counted on the
// fetch response body, since the local server runs ahead into socket buffers.

import { assert, assertEquals } from "jsr:@std/assert@1.0.19";

// extract-text refuses a stored file above this size, and
// grant_application_documents.extracted_text is constrained to the same
// number of bytes. A requirement body larger than that cannot be embedded.
const PIPELINE_DOCUMENT_LIMIT = 10 * 1024 * 1024;
const OVERSIZED_EXTRA = 64 * 1024;

const USER_ID = "11111111-1111-4111-8111-111111111111";
const APPLICATION_ID = "33333333-3333-4333-8333-333333333333";
const OPPORTUNITY_ID = "88888888-8888-4888-8888-888888888888";
const GRANT_ID = "77777777-7777-4777-8777-777777777777";
const ORG_ID = "66666666-6666-4666-8666-666666666666";
const APPLICANT_SESSION = "applicant-session";
const ANON_KEY = "placeholder-anon-key";

const SOURCES = [
  "grant_opportunity",
  "grant",
  "org_requirement",
  "grant_requirement",
] as const;

interface StoredObject {
  path: string;
  bytes: Uint8Array;
}

interface DocumentRow {
  id: string;
  grant_application_id: string;
  file_name: string;
  file_type: string;
  file_path: string;
  vectorization_status: string;
}

interface QueueRow {
  id: string;
  document_id: string;
  document_type: string;
  status: string;
  attempts: number;
}

interface Catalog {
  opportunityUrl: string | null;
  grantUrl: string | null;
  orgRequirementUrl: string | null;
  grantRequirementUrl: string | null;
}

const documents: DocumentRow[] = [];
const queue: QueueRow[] = [];
const storage: StoredObject[] = [];
let catalog: Catalog = {
  opportunityUrl: null,
  grantUrl: null,
  orgRequirementUrl: null,
  grantRequirementUrl: null,
};
const downloadBytes = new Map<string, number>();
const downloadRequests = new Map<string, number>();
const consumedBytes = new Map<string, number>();
const imports: Array<{ grant_application_id: string; source_url: string }> = [];

let chain: Promise<void> = Promise.resolve();

function exclusive<T>(body: () => Promise<T>): Promise<T> {
  const run = chain.then(body, body);
  chain = run.then(() => {}, () => {});
  return run;
}

function resetRows(): void {
  documents.length = 0;
  queue.length = 0;
  storage.length = 0;
  downloadBytes.clear();
  downloadRequests.clear();
  consumedBytes.clear();
  imports.length = 0;
}

function storedBytes(): number {
  return storage.reduce((sum, object) => sum + object.bytes.byteLength, 0);
}

function bearerUser(req: Request): string | null {
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  return token === APPLICANT_SESSION ? USER_ID : null;
}

function filtersOf(url: URL): Map<string, string> {
  const filters = new Map<string, string>();
  for (const [key, value] of url.searchParams) {
    if (key === "select" || key === "columns") continue;
    const match = /^eq\.(.*)$/.exec(value);
    if (match) filters.set(key, match[1]);
  }
  return filters;
}

function wantsObject(req: Request): boolean {
  return (req.headers.get("accept") ?? "").includes("application/vnd.pgrst.object+json");
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function applicationResource() {
  return {
    id: APPLICATION_ID,
    grant_opportunity_id: OPPORTUNITY_ID,
    grant_opportunities: {
      id: OPPORTUNITY_ID,
      url: catalog.opportunityUrl,
      grant_id: GRANT_ID,
      grants: {
        id: GRANT_ID,
        url: catalog.grantUrl,
        organization_id: ORG_ID,
      },
    },
  };
}

function requirementRows(url: string | null, ownerColumn: string, ownerId: string): Array<{ id: string; url: string }> {
  if (!url) return [];
  return [{ id: crypto.randomUUID(), url, [ownerColumn]: ownerId } as { id: string; url: string }];
}

async function readBody(req: Request): Promise<Uint8Array> {
  return new Uint8Array(await req.arrayBuffer());
}

function serveApi(req: Request): Response | Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/auth/v1/user" && req.method === "GET") {
    const userId = bearerUser(req);
    if (!userId) return json({ message: "invalid session" }, 403);
    return json({ id: userId, aud: "authenticated", role: "authenticated" }, 200);
  }

  if (url.pathname === "/rest/v1/grant_applications" && req.method === "GET") {
    const filters = filtersOf(url);
    const owns = filters.get("id") === APPLICATION_ID && filters.get("user_id") === USER_ID;
    if (!owns || bearerUser(req) !== USER_ID) {
      return json({
        code: "PGRST116",
        details: "The result contains 0 rows",
        hint: null,
        message: "JSON object requested, multiple (or no) rows returned",
      }, 406);
    }
    return json(applicationResource(), 200);
  }

  if (url.pathname === "/rest/v1/organization_grant_requirements" && req.method === "GET") {
    const filters = filtersOf(url);
    if (bearerUser(req) !== USER_ID) return json([], 200);
    if (filters.get("organization_id") !== ORG_ID || filters.get("active") !== "true") return json([], 200);
    return json(requirementRows(catalog.orgRequirementUrl, "organization_id", ORG_ID), 200);
  }

  if (url.pathname === "/rest/v1/grant_requirements" && req.method === "GET") {
    const filters = filtersOf(url);
    if (bearerUser(req) !== USER_ID) return json([], 200);
    if (filters.get("grant_id") !== GRANT_ID || filters.get("active") !== "true") return json([], 200);
    return json(requirementRows(catalog.grantRequirementUrl, "grant_id", GRANT_ID), 200);
  }

  if (url.pathname === "/rest/v1/grant_application_requirement_imports" && req.method === "GET") {
    if (bearerUser(req) !== USER_ID) return json([], 200);
    const filters = filtersOf(url);
    return json(imports.filter((row) => row.grant_application_id === filters.get("grant_application_id")), 200);
  }

  if (url.pathname === "/rest/v1/grant_application_requirement_imports" && req.method === "POST") {
    return insertImport(req);
  }

  if (url.pathname === "/rest/v1/grant_application_documents" && req.method === "POST") {
    return insertDocument(req);
  }

  if (url.pathname === "/rest/v1/document_processing_queue" && req.method === "POST") {
    return insertQueue(req);
  }

  if (url.pathname.startsWith("/storage/v1/object/grant-attachments/") && req.method === "POST") {
    return insertObject(req, url);
  }

  return json({ message: "not found", path: url.pathname, method: req.method }, 404);
}

async function insertImport(req: Request): Promise<Response> {
  if (bearerUser(req) !== USER_ID) {
    return json({ message: "permission denied", code: "42501" }, 401);
  }
  const row = await req.json();
  if (row.grant_application_id !== APPLICATION_ID) {
    return json({ message: "permission denied", code: "42501" }, 401);
  }
  if (imports.some((entry) => entry.grant_application_id === row.grant_application_id && entry.source_url === row.source_url)) {
    return json({ code: "23505", message: "duplicate key value violates unique constraint" }, 409);
  }
  imports.push({ grant_application_id: row.grant_application_id, source_url: row.source_url });
  return new Response(null, { status: 201 });
}

async function insertDocument(req: Request): Promise<Response> {
  if (bearerUser(req) !== USER_ID) {
    return json({ message: "permission denied", code: "42501" }, 401);
  }
  const row = await req.json();
  if (row.grant_application_id !== APPLICATION_ID) {
    return json({ message: "permission denied", code: "42501" }, 401);
  }
  const saved: DocumentRow = {
    id: crypto.randomUUID(),
    grant_application_id: row.grant_application_id,
    file_name: row.file_name,
    file_type: row.file_type,
    file_path: row.file_path,
    vectorization_status: row.vectorization_status,
  };
  documents.push(saved);
  if (wantsObject(req)) return json(saved, 201);
  return json([saved], 201);
}

async function insertQueue(req: Request): Promise<Response> {
  if (bearerUser(req) !== USER_ID) {
    return json({ message: "permission denied", code: "42501" }, 401);
  }
  const row = await req.json();
  const document = documents.find((entry) => entry.id === row.document_id);
  if (!document || document.grant_application_id !== APPLICATION_ID) {
    return json({ message: "permission denied", code: "42501" }, 401);
  }
  const saved: QueueRow = {
    id: crypto.randomUUID(),
    document_id: row.document_id,
    document_type: row.document_type,
    status: "pending",
    attempts: 0,
  };
  queue.push(saved);
  if (wantsObject(req)) return json(saved, 201);
  return json([saved], 201);
}

async function insertObject(req: Request, url: URL): Promise<Response> {
  if (bearerUser(req) !== USER_ID) {
    return json({ message: "Access denied", statusCode: "403" }, 403);
  }
  const name = decodeURIComponent(url.pathname.slice("/storage/v1/object/grant-attachments/".length));
  if (!name.startsWith(`${APPLICATION_ID}/`)) {
    return json({ message: "Access denied", statusCode: "403" }, 403);
  }
  const bytes = await readBody(req);
  storage.push({ path: name, bytes });
  return json({ Id: crypto.randomUUID(), Key: `grant-attachments/${name}` }, 200);
}

function trackDownload(pathname: string, total: number, contentType: string, payload: Uint8Array): Response {
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= total) {
        controller.close();
        return;
      }
      const size = Math.min(64 * 1024, total - sent);
      const chunk = payload.subarray(sent, sent + size);
      sent += chunk.byteLength;
      downloadBytes.set(pathname, sent);
      controller.enqueue(chunk);
    },
  });
  downloadRequests.set(pathname, (downloadRequests.get(pathname) ?? 0) + 1);
  return new Response(stream, { headers: { "content-type": contentType } });
}

function serveDownload(req: Request): Response {
  const url = new URL(req.url);
  const route = downloads.get(url.pathname);
  if (!route || req.method !== "GET") {
    return new Response("missing requirement", { status: 404 });
  }
  return trackDownload(url.pathname, route.total, route.contentType, route.payload);
}

const downloads = new Map<string, { total: number; contentType: string; payload: Uint8Array }>();

function publish(pathname: string, contentType: string, payload: Uint8Array): string {
  downloads.set(pathname, { total: payload.byteLength, contentType, payload });
  return `http://127.0.0.1:${downloadPort}${pathname}`;
}

let downloadPort = 0;
let handler: ((req: Request) => Promise<Response>) | undefined;

const apiServer = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, (req) => serveApi(req));
const downloadServer = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, serveDownload);
const apiPort = (apiServer.addr as Deno.NetAddr).port;
downloadPort = (downloadServer.addr as Deno.NetAddr).port;

Deno.env.set("SUPABASE_URL", `http://127.0.0.1:${apiPort}`);
Deno.env.set("SUPABASE_ANON_KEY", ANON_KEY);

{
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const response = await originalFetch(input, init);
    const target = new URL(input instanceof Request ? input.url : String(input));
    if (target.port !== String(downloadPort) || !response.body) return response;
    const counted = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        consumedBytes.set(target.pathname, (consumedBytes.get(target.pathname) ?? 0) + chunk.byteLength);
        controller.enqueue(chunk);
      },
    }));
    return new Response(counted, { status: response.status, statusText: response.statusText, headers: response.headers });
  }) as typeof fetch;
}

{
  const originalServe = Deno.serve;
  Deno.serve = ((...args: unknown[]) => {
    const captured = args.find((argument) => typeof argument === "function") as
      | ((req: Request) => Promise<Response>)
      | undefined;
    if (!captured) throw new Error("Deno.serve handler was not a function");
    handler = captured;
    return {
      finished: Promise.resolve(),
      shutdown() {},
      ref() {},
      unref() {},
      addr: { hostname: "127.0.0.1", port: 0, transport: "tcp" as const },
    };
  }) as typeof Deno.serve;
  try {
    await import("../index.ts");
  } finally {
    Deno.serve = originalServe;
  }
}

function importRequest(): Request {
  return new Request("http://127.0.0.1/functions/v1/vectorize-grant-requirements", {
    method: "POST",
    headers: {
      "authorization": `Bearer ${APPLICANT_SESSION}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ grant_application_id: APPLICATION_ID }),
  });
}

async function runImport(): Promise<Response> {
  if (!handler) throw new Error("import handler was not loaded");
  return await handler(importRequest());
}

function seedRepeat(): number {
  resetRows();
  downloads.clear();
  const bodies = SOURCES.map((source) => new TextEncoder().encode(`requirement-body:${source}\n`));
  catalog = {
    opportunityUrl: publish("/opportunity.txt", "text/plain", bodies[0]),
    grantUrl: publish("/grant.txt", "text/plain", bodies[1]),
    orgRequirementUrl: publish("/org.txt", "text/plain", bodies[2]),
    grantRequirementUrl: publish("/grant-requirement.txt", "text/plain", bodies[3]),
  };
  return bodies.reduce((sum, body) => sum + body.byteLength, 0);
}

function seedOversized(pathname: string, contentType: string): number {
  resetRows();
  downloads.clear();
  const total = PIPELINE_DOCUMENT_LIMIT + OVERSIZED_EXTRA;
  const payload = new Uint8Array(total);
  catalog = {
    opportunityUrl: publish(pathname, contentType, payload),
    grantUrl: null,
    orgRequirementUrl: null,
    grantRequirementUrl: null,
  };
  return total;
}

async function assertOversizedIsNotConsumed(pathname: string, contentType: string): Promise<void> {
  const total = seedOversized(pathname, contentType);
  const response = await runImport();
  const body = await response.text();
  assert(
    response.status !== 401 && response.status !== 404,
    `import did not reach requirement download (${response.status}): ${body}`,
  );
  assert(
    (downloadRequests.get(pathname) ?? 0) >= 1,
    `import never requested ${pathname}, so the size limit was not exercised: ${body}`,
  );
  const read = consumedBytes.get(pathname) ?? 0;
  assert(
    read <= PIPELINE_DOCUMENT_LIMIT + 64 * 1024 && read < total,
    `${contentType} requirement body was fully read (${read} of ${total} bytes): ${body}`,
  );
  assertEquals(storage.length, 0, `${contentType} import stored an oversized requirement: ${body}`);
  assertEquals(documents.length, 0, `${contentType} import recorded an oversized document: ${body}`);
  assertEquals(queue.length, 0, `${contentType} import queued an oversized document: ${body}`);
}

Deno.test("repeating requirement import does not store or queue another copy", async () => {
  await exclusive(async () => {
    const payloadBytes = seedRepeat();
    const first = await runImport();
    const firstBody = await first.text();
    assertEquals(first.status, 200, firstBody);
    assertEquals(
      documents.length,
      SOURCES.length,
      `first import did not record one document for each requirement source: ${firstBody}`,
    );
    assertEquals(queue.length, SOURCES.length, `first import did not queue each requirement: ${firstBody}`);
    assertEquals(
      storedBytes(),
      payloadBytes,
      `first import did not keep a single copy of each requirement body: ${firstBody}`,
    );

    const before = {
      documents: documents.length,
      queue: queue.length,
      storedBytes: storedBytes(),
    };
    const second = await runImport();
    const secondBody = await second.text();
    assert(
      second.status !== 401 && second.status !== 404,
      `repeat import was rejected before the requirement URLs (${second.status}): ${secondBody}`,
    );
    assertEquals(documents.length, before.documents, `repeat import saved another document row: ${secondBody}`);
    assertEquals(
      queue.length,
      before.queue,
      `repeat import queued another extraction and embedding: ${secondBody}`,
    );
    assertEquals(
      storedBytes(),
      before.storedBytes,
      `repeat import stored another copy of the requirement files: ${secondBody}`,
    );
  });
});

Deno.test("concurrent requirement imports store and queue each URL once", async () => {
  await exclusive(async () => {
    seedRepeat();
    const responses = await Promise.all(Array.from({ length: 5 }, () => runImport()));
    for (const response of responses) await response.text();
    assertEquals(documents.length, SOURCES.length, "concurrent imports saved duplicate documents");
    assertEquals(queue.length, SOURCES.length, "concurrent imports queued duplicate extractions");
    assertEquals(storage.length, SOURCES.length, "concurrent imports stored duplicate files");
  });
});

Deno.test("requirement import refuses to run when the import ledger is unavailable", async () => {
  await exclusive(async () => {
    seedRepeat();
    const saved = imports.push;
    imports.push = () => { throw new Error("ledger down"); };
    try {
      const response = await runImport();
      await response.text();
    } finally {
      imports.push = saved;
    }
    assertEquals(storage.length, 0, "import stored files without claiming them");
    assertEquals(queue.length, 0, "import queued files without claiming them");
  });
});

const oversizedBodies: Array<{ name: string; pathname: string; contentType: string }> = [
  { name: "text/html", pathname: "/oversized.html", contentType: "text/html" },
  { name: "text/plain", pathname: "/oversized.txt", contentType: "text/plain" },
  { name: "text/markdown", pathname: "/oversized.md", contentType: "text/markdown" },
  { name: "application/json", pathname: "/oversized.json", contentType: "application/json" },
  { name: "application/pdf", pathname: "/oversized.pdf", contentType: "application/pdf" },
];

for (const oversized of oversizedBodies) {
  Deno.test(`import does not read or keep a ${oversized.name} requirement larger than the pipeline accepts`, async () => {
    await exclusive(() => assertOversizedIsNotConsumed(oversized.pathname, oversized.contentType));
  });
}
