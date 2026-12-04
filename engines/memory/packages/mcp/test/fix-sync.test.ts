import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { digestJson } from "@catizen/protocol";
import {
  FixSyncError,
  fixFeedPageSize,
  parseFixCursor,
  parseFixEvent,
  type FixEvent as ApiFixEvent,
} from "../../../apps/api/src/fix-sync.ts";
import { configureFixSync, connectFixSync } from "../src/fix-sync.ts";
import { openFixStore, type FixEvent, type FixInput, type FixStore } from "../src/fix-store.ts";

// The fake API mirrors apps/api/src/server.ts for fix routes: it validates bodies with the real
// parseFixEvent, parses cursors with the real parseFixCursor, and pages with the real fixFeedPageSize.
// Only the storage (an in-memory feed instead of Postgres) and auth (a single token) are simplified.

const token = "fixture-token-0123456789";
const nilEventId = "00000000-0000-0000-0000-000000000000";

const fix: FixInput = {
  title: "Retry lost the saved result",
  symptom: "A repeated request created another memory entry.",
  context: "The client retried after its connection closed.",
  resolution: "Use a digest of canonical fix content as the primary key.",
  verification: { check: "node --test packages/mcp/test/fix-sync.test.ts", outcome: "passed" },
};

function variant(index: number): FixInput {
  return { ...fix, title: `Retry lost the saved result ${index}`, symptom: `Repeated request ${index} created another entry.` };
}

function canonicalSave(value: FixInput): ApiFixEvent {
  return { eventId: randomUUID(), type: "save", id: digestJson(value), createdAt: new Date().toISOString(), fix: value };
}

type Result = { status: number; body?: unknown; raw?: string };
type Scripted =
  | Result
  | { redirect: string }
  | { destroy: true }
  | { hang: true }
  | { commitThenDrop: true };

type Recorded = { method: string; path: string; since: string | null; authorization?: string; body?: unknown };

function parseOrUndefined(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

async function startApi(options: { delayMs?: number } = {}) {
  const feed: { sequence: number; payload: ApiFixEvent }[] = [];
  const requests: Recorded[] = [];
  const scripts: Record<"GET" | "POST", Scripted[]> = { GET: [], POST: [] };
  let inFlight = 0;
  let maxInFlight = 0;

  function respond(method: string, url: URL, authorization: string | undefined, rawBody: string | undefined): Result {
    if (authorization !== `Bearer ${token}`) return { status: 401, body: { code: "UNAUTHORIZED", message: "A valid bearer token is required" } };
    if (url.pathname !== "/api/v1/fixes") return { status: 404, body: { code: "NOT_FOUND", message: "Unknown endpoint" } };
    try {
      if (method === "GET") {
        const since = parseFixCursor(url.searchParams.get("since"));
        const rows = feed.filter(row => row.sequence > Number(since)).slice(0, fixFeedPageSize + 1);
        const items = rows.slice(0, fixFeedPageSize);
        return {
          status: 200,
          body: { items: items.map(row => row.payload), nextCursor: items.at(-1)?.sequence.toString() ?? since, hasMore: rows.length > items.length },
        };
      }
      const event = parseFixEvent(JSON.parse(rawBody ?? "null"));
      const existing = feed.find(row => row.payload.eventId === event.eventId);
      if (existing) {
        if (digestJson(existing.payload) !== digestJson(event)) {
          return { status: 409, body: { code: "EVENT_CONFLICT", message: "This eventId was already used for a different event" } };
        }
        return { status: 200, body: { eventId: event.eventId, sequence: String(existing.sequence), duplicate: true } };
      }
      if (event.type !== "save" && !feed.some(row => row.payload.type === "save" && row.payload.id === event.id)) {
        return { status: 404, body: { code: "FIX_NOT_FOUND", message: "The fix was not found in this organization" } };
      }
      const sequence = feed.length + 1;
      feed.push({ sequence, payload: event });
      return { status: 201, body: { eventId: event.eventId, sequence: String(sequence), duplicate: false } };
    } catch (cause) {
      if (cause instanceof FixSyncError) return { status: cause.status, body: { code: cause.code, message: cause.message } };
      if (cause instanceof SyntaxError) return { status: 422, body: { code: "INVALID_JSON", message: "Malformed JSON" } };
      throw cause;
    }
  }

  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      const method = request.method ?? "GET";
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const rawBody = method === "POST" ? await readBody(request) : undefined;
      const authorization = request.headers.authorization;
      requests.push({
        method,
        path: url.pathname,
        since: url.searchParams.get("since"),
        authorization,
        body: rawBody === undefined ? undefined : parseOrUndefined(rawBody),
      });
      if (options.delayMs) await new Promise(resolve => setTimeout(resolve, options.delayMs));
      const scripted = (scripts[method as "GET" | "POST"] ?? []).shift();
      if (scripted && "hang" in scripted) return;
      if (scripted && "destroy" in scripted) {
        request.socket.destroy();
        return;
      }
      if (scripted && "redirect" in scripted) {
        response.writeHead(307, { location: scripted.redirect }).end();
        return;
      }
      if (scripted && "commitThenDrop" in scripted) {
        // The write commits, but the response is lost on the way back.
        respond(method, url, authorization, rawBody);
        request.socket.destroy();
        return;
      }
      const result: Result = scripted && "status" in scripted ? scripted : respond(method, url, authorization, rawBody);
      response.writeHead(result.status, { "content-type": "application/json; charset=utf-8" })
        .end(result.raw ?? JSON.stringify(result.body ?? {}));
    } finally {
      inFlight -= 1;
    }
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    feed,
    requests,
    get maxInFlight() {
      return maxInFlight;
    },
    script(method: "GET" | "POST", reply: Scripted) {
      scripts[method].push(reply);
    },
    seed(payload: ApiFixEvent) {
      feed.push({ sequence: feed.length + 1, payload });
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

type FakeApi = Awaited<ReturnType<typeof startApi>>;
type Sync = ReturnType<typeof connectFixSync>;
type Fixture = {
  api: FakeApi;
  path: string;
  open(sync?: boolean): FixStore;
  connect(store: FixStore, options?: { requestTimeoutMs?: number; exchangeTimeoutMs?: number }): Sync;
};

async function withFixture(run: (fixture: Fixture) => Promise<void>, options?: { delayMs?: number }) {
  const api = await startApi(options);
  const directory = mkdtempSync(join(tmpdir(), "catizen-fix-sync-"));
  const path = join(directory, "fixes.sqlite");
  const config = configureFixSync({ CATIZEN_API_URL: api.url, CATIZEN_API_TOKEN: api.token });
  assert.ok(config);
  const stores: FixStore[] = [];
  const syncs: Sync[] = [];
  const fixture: Fixture = {
    api,
    path,
    open(sync = true) {
      const store = openFixStore(path, sync);
      stores.push(store);
      return store;
    },
    connect(store, syncOptions) {
      const sync = connectFixSync(config, store, syncOptions);
      syncs.push(sync);
      return sync;
    },
  };
  try {
    await run(fixture);
  } finally {
    for (const sync of syncs) sync.close();
    for (const store of stores) {
      try {
        store.close();
      } catch {
        // The test may already have closed and reopened this database to simulate a restart.
      }
    }
    await api.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function postsOf(api: FakeApi) {
  return api.requests.filter(request => request.method === "POST");
}

function countPosts(api: FakeApi, eventId: string | undefined) {
  return postsOf(api).filter(request => (request.body as { eventId?: string } | undefined)?.eventId === eventId).length;
}

async function until(condition: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test("fix sync is disabled unless both settings are supplied", () => {
  assert.equal(configureFixSync({}), undefined);
  assert.equal(configureFixSync({ CATIZEN_API_URL: "  ", CATIZEN_API_TOKEN: " " }), undefined);
  assert.throws(() => configureFixSync({ CATIZEN_API_URL: "https://api.example.test" }),
    /Both CATIZEN_API_URL and CATIZEN_API_TOKEN are required/);
  assert.throws(() => configureFixSync({ CATIZEN_API_TOKEN: token }),
    /Both CATIZEN_API_URL and CATIZEN_API_TOKEN are required/);
});

test("fix sync accepts only HTTPS or loopback HTTP endpoints without URL credentials", () => {
  for (const base of ["https://api.example.test", "  http://localhost:3000  ", "http://127.0.0.1:3000", "http://[::1]:3000"]) {
    const config = configureFixSync({ CATIZEN_API_URL: base, CATIZEN_API_TOKEN: token });
    assert.equal(config?.endpoint.pathname, "/api/v1/fixes", base);
  }
  for (const base of [
    "http://api.example.test",
    "http://10.0.0.5:3000",
    "http://localhost.example.test",
    "https://user:secret@api.example.test",
    "https://user@api.example.test",
    "ftp://api.example.test",
  ]) {
    assert.throws(() => configureFixSync({ CATIZEN_API_URL: base, CATIZEN_API_TOKEN: token }),
      /HTTPS or loopback HTTP/, base);
  }
});

test("the local namespace is stable per endpoint and token and does not expose the token", () => {
  const base = { CATIZEN_API_URL: "https://api.example.test", CATIZEN_API_TOKEN: token };
  const namespace = configureFixSync(base)?.namespace;
  assert.match(namespace ?? "", /^[0-9a-f]{32}$/);
  assert.equal(configureFixSync(base)?.namespace, namespace);
  assert.notEqual(configureFixSync({ ...base, CATIZEN_API_TOKEN: "another-token-0123456789" })?.namespace, namespace);
  assert.notEqual(configureFixSync({ ...base, CATIZEN_API_URL: "https://other.example.test" })?.namespace, namespace);
  assert.ok(!namespace?.includes(token));
});

test("a saved fix is pushed with bearer auth, acknowledged, and the cursor advances", () => withFixture(async ({ api, open, connect }) => {
  const store = open();
  const sync = connect(store);
  const { id } = store.save(fix);
  const [queued] = store.pending();
  assert.ok(queued);
  assert.equal(await sync.refresh(), true);
  assert.deepEqual(store.pending(), []);
  assert.deepEqual(api.requests.map(request => [request.method, request.since]), [["POST", null], ["GET", "0"]]);
  assert.equal(api.requests[0]?.authorization, `Bearer ${token}`);
  assert.deepEqual(api.requests[0]?.body, queued);
  assert.equal(api.feed.length, 1);
  assert.equal(api.feed[0]?.payload.id, id);
  assert.equal(store.cursor(), "1");
  assert.equal(store.get(id)?.title, fix.title);
}));

test("pages apply in order and a restarted client resumes from the persisted cursor", () => withFixture(async ({ api, open, connect }) => {
  for (let index = 0; index < 150; index += 1) api.seed(canonicalSave(variant(index)));
  let store = open();
  assert.equal(await connect(store).refresh(), true);
  assert.equal(store.list().length, 150);
  assert.equal(store.cursor(), "150");
  assert.deepEqual(api.requests.filter(request => request.method === "GET").map(request => request.since), ["0", "100"]);

  store.close();
  api.seed(canonicalSave(variant(150)));
  store = open();
  assert.equal(await connect(store).refresh(), true);
  assert.equal(api.requests.at(-1)?.since, "150");
  assert.equal(store.list().length, 151);
  assert.equal(store.cursor(), "151");
}));

test("a dropped request keeps the event queued across a restart and the retry is accepted once", () => withFixture(async ({ api, open, connect }) => {
  let store = open();
  store.save(fix);
  const [event] = store.pending();
  assert.ok(event);
  api.script("POST", { destroy: true });
  assert.equal(await connect(store).refresh(), false);
  assert.equal(store.pending().length, 1);

  store.close();
  store = open();
  assert.equal(await connect(store).refresh(), true);
  assert.deepEqual(store.pending(), []);
  assert.equal(api.feed.length, 1);
  assert.equal(countPosts(api, event.eventId), 2);
}));

test("a lost acknowledgement is retried and accepted as a duplicate without a second feed entry", () => withFixture(async ({ api, open, connect }) => {
  const store = open();
  store.save(fix);
  const [event] = store.pending();
  assert.ok(event);
  api.script("POST", { commitThenDrop: true });
  const sync = connect(store);
  assert.equal(await sync.refresh(), false);
  assert.equal(api.feed.length, 1);
  assert.equal(store.pending().length, 1);
  assert.equal(store.cursor(), "0");

  assert.equal(await sync.refresh(), true);
  assert.equal(api.feed.length, 1);
  assert.equal(countPosts(api, event.eventId), 2);
  assert.deepEqual(store.pending(), []);
  assert.equal(store.rejections().count, 0);
  assert.equal(store.cursor(), "1");
}));

test("concurrent refreshes are serialized and push each queued event once", () => withFixture(async ({ api, open, connect }) => {
  const store = open();
  for (let index = 0; index < 3; index += 1) store.save(variant(index));
  const sync = connect(store);
  assert.deepEqual(await Promise.all([sync.refresh(), sync.refresh(), sync.refresh()]), [true, true, true]);
  assert.equal(api.maxInFlight, 1);
  const eventIds = postsOf(api).map(request => (request.body as { eventId: string }).eventId);
  assert.equal(eventIds.length, 3);
  assert.equal(new Set(eventIds).size, 3);
  assert.equal(api.feed.length, 3);
  assert.equal(store.cursor(), "3");
}, { delayMs: 20 }));

test("closing the sync aborts an in-flight exchange and blocks later exchanges", () => withFixture(async ({ api, open, connect }) => {
  const store = open();
  store.save(fix);
  api.script("POST", { hang: true });
  const sync = connect(store);
  const inFlight = sync.refresh();
  await until(() => postsOf(api).length === 1);
  sync.close();
  assert.equal(await inFlight, false);
  const requestsBefore = api.requests.length;
  assert.equal(await sync.refresh(), false);
  assert.equal(api.requests.length, requestsBefore);
  assert.equal(store.pending().length, 1);
}));

test("a server that never answers is abandoned at the exchange deadline", { timeout: 15_000 }, () => withFixture(async ({ api, open, connect }) => {
  const store = open();
  store.save(fix);
  api.script("POST", { hang: true });
  const started = performance.now();
  assert.equal(await connect(store).refresh(), false);
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 2900 && elapsed < 10_000, `deadline elapsed after ${elapsed}ms`);
  assert.equal(store.pending().length, 1);
}));

test("multiple moderately slow requests can exceed the per-request timeout in total", () => withFixture(async ({ api, open, connect }) => {
  const store = open();
  store.save(variant(0));
  store.save(variant(1));
  store.save(variant(2));
  const sync = connect(store, { requestTimeoutMs: 120, exchangeTimeoutMs: 2000 });
  assert.equal(await sync.refresh(), true);
  assert.equal(store.pending().length, 0);
  assert.equal(api.feed.length, 3);
  assert.equal(api.requests.length, 4);
}, { delayMs: 75 }));

test("a single request exceeding its timeout aborts cleanly", { timeout: 5_000 }, () => withFixture(async ({ api, open, connect }) => {
  const store = open();
  store.save(fix);
  api.script("POST", { hang: true });
  const started = performance.now();
  assert.equal(await connect(store, { requestTimeoutMs: 120, exchangeTimeoutMs: 2000 }).refresh(), false);
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 100 && elapsed < 1000, `request deadline elapsed after ${elapsed}ms`);
  assert.equal(store.pending().length, 1);
}));

test("a legacy outbox row with a nil event ID is quarantined while later valid events still sync", () => withFixture(async ({ api, open, connect, path }) => {
  open(false).close();
  const legacyFix = variant(0);
  const legacy = new DatabaseSync(path);
  legacy.prepare("INSERT INTO fix_events (event_id, outbox) VALUES (?, ?)").run(nilEventId, JSON.stringify({
    eventId: nilEventId, type: "save", id: digestJson(legacyFix), createdAt: new Date().toISOString(), fix: legacyFix,
  }));
  legacy.close();

  const store = open();
  store.save(variant(1));
  assert.equal(await connect(store).refresh(), true);
  assert.equal((api.requests[0]?.body as { eventId?: string } | undefined)?.eventId, nilEventId);
  assert.deepEqual(store.rejections().events.map(({ eventId, status, code, type }) => ({ eventId, status, code, type })), [
    { eventId: nilEventId, status: 422, code: "INVALID_FIX_EVENT", type: "save" },
  ]);
  assert.equal(store.rejections().count, 1);
  assert.deepEqual(api.feed.map(row => row.payload.id), [digestJson(variant(1))]);
  assert.deepEqual(store.pending(), []);
}));

test("a rejected outcome is rolled back, its event ID stays retired, and a corrected outcome counts once", () => withFixture(async ({ api, open, connect }) => {
  const store = open();
  const sync = connect(store);
  const { id } = store.save(fix);
  assert.equal(await sync.refresh(), true);

  api.script("POST", { status: 404, body: { code: "FIX_NOT_FOUND", message: "The fix was not found in this organization" } });
  const rejected = randomUUID();
  assert.equal(store.mutate({ type: "outcome", id, outcome: "helped" }, rejected), "RECORDED");
  assert.equal(store.get(id)?.helpedCount, 1);
  assert.equal(await sync.refresh(), true);
  assert.equal(store.get(id)?.helpedCount, undefined);
  assert.deepEqual(store.rejections().events.map(event => [event.eventId, event.status, event.code]), [[rejected, 404, "FIX_NOT_FOUND"]]);
  assert.equal(store.mutate({ type: "outcome", id, outcome: "helped" }, rejected), "REJECTED_EVENT_ID");

  const corrected = randomUUID();
  assert.equal(store.mutate({ type: "outcome", id, outcome: "failed" }, corrected), "RECORDED");
  assert.equal(await sync.refresh(), true);
  assert.equal(store.get(id)?.failedCount, 1);
  assert.equal(store.get(id)?.helpedCount, undefined);
  assert.equal(api.feed.length, 2);
  assert.deepEqual(api.feed[1]?.payload, { eventId: corrected, type: "outcome", id, outcome: "failed" });
  assert.equal(countPosts(api, rejected), 1);
}));

test("a save the parser refuses is quarantined and the corrected fix syncs", () => withFixture(async ({ api, open, connect }) => {
  const store = open();
  const sync = connect(store);
  store.save({ ...fix, title: " Padded title " });
  assert.equal(await sync.refresh(), true);
  assert.deepEqual(store.rejections().events.map(event => [event.status, event.code]), [[422, "INVALID_FIX_EVENT"]]);
  assert.equal(api.feed.length, 0);

  const { id } = store.save(fix);
  assert.equal(await sync.refresh(), true);
  assert.equal(api.feed.length, 1);
  assert.equal(api.feed[0]?.payload.id, id);
  assert.equal(store.rejections().count, 1);
}));

const terminalReplies: [string, number, string][] = [
  ["invalid event", 422, "INVALID_FIX_EVENT"],
  ["digest mismatch", 422, "FIX_DIGEST_MISMATCH"],
  ["event conflict", 409, "EVENT_CONFLICT"],
  ["unknown fix", 404, "FIX_NOT_FOUND"],
];

for (const [name, status, code] of terminalReplies) {
  test(`terminal ${name} (${status} ${code}) quarantines only the rejected event`, () => withFixture(async ({ api, open, connect }) => {
    const store = open();
    store.save(variant(1));
    store.save(variant(2));
    const [first, second] = store.pending();
    api.script("POST", { status, body: { code, message: code } });
    assert.equal(await connect(store).refresh(), true);
    assert.deepEqual(store.rejections().events.map(event => [event.eventId, event.status, event.code]), [[first?.eventId, status, code]]);
    assert.deepEqual(api.feed.map(row => row.payload.id), [second?.id]);
    assert.deepEqual(store.pending(), []);
  }));
}

const retryableReplies: [string, Scripted][] = [
  ["unauthorized", { status: 401, body: { code: "UNAUTHORIZED" } }],
  ["forbidden", { status: 403, body: { code: "FORBIDDEN" } }],
  ["rate limited", { status: 429, body: { code: "RATE_LIMITED" } }],
  ["server error", { status: 500, body: { code: "INTERNAL_ERROR" } }],
  ["unavailable", { status: 503, body: { code: "API_UNAVAILABLE" } }],
  ["sync disabled", { status: 503, body: { code: "FIX_SYNC_DISABLED" } }],
  ["generic conflict", { status: 409, body: { code: "CONFLICT" } }],
  ["generic not found", { status: 404, body: { code: "NOT_FOUND" } }],
  ["unlisted validation code", { status: 422, body: { code: "INVALID_INPUT" } }],
  ["unparseable validation body", { status: 422, raw: "<html>gateway</html>" }],
];

for (const [name, reply] of retryableReplies) {
  test(`retryable ${name} keeps the batch queued, stops before the next event, and succeeds after recovery`, () => withFixture(async ({ api, open, connect }) => {
    const store = open();
    store.save(variant(1));
    store.save(variant(2));
    const sync = connect(store);
    api.script("POST", reply);
    assert.equal(await sync.refresh(), false);
    assert.equal(store.pending().length, 2);
    assert.equal(store.rejections().count, 0);
    assert.equal(postsOf(api).length, 1);
    assert.equal(api.feed.length, 0);

    assert.equal(await sync.refresh(), true);
    assert.deepEqual(store.pending(), []);
    assert.equal(api.feed.length, 2);
  }));
}

test("acknowledgements that do not match the request keep the event queued until a valid ack arrives", () => withFixture(async ({ api, open, connect }) => {
  const store = open();
  store.save(fix);
  const [event] = store.pending();
  assert.ok(event);
  const { eventId } = event;
  const sync = connect(store);
  const badAcks: Scripted[] = [
    { status: 201, body: { eventId: randomUUID(), sequence: "1", duplicate: false } },
    { status: 201, body: { eventId, sequence: "0", duplicate: false } },
    { status: 201, body: { eventId, sequence: "01", duplicate: false } },
    { status: 201, body: { eventId, sequence: "9223372036854775808", duplicate: false } },
    { status: 201, body: { eventId, sequence: "1" } },
    { status: 201, body: { eventId, sequence: "1", duplicate: "false" } },
    { status: 201, raw: "not json" },
    { status: 201, body: { eventId, sequence: "1", duplicate: false, extra: true } },
  ];
  for (const reply of badAcks) {
    api.script("POST", reply);
    assert.equal(await sync.refresh(), false);
    assert.deepEqual(store.pending().map(pending => pending.eventId), [eventId]);
  }
  assert.equal(await sync.refresh(), true);
  assert.deepEqual(store.pending(), []);
  assert.equal(countPosts(api, eventId), badAcks.length + 1);
  assert.equal(api.feed.length, 1);
}));

test("redirects are not followed, so a write is not replayed to another location", () => withFixture(async ({ api, open, connect }) => {
  const store = open();
  store.save(fix);
  api.script("POST", { redirect: "/elsewhere" });
  assert.equal(await connect(store).refresh(), false);
  assert.equal(store.pending().length, 1);
  assert.equal(api.requests.some(request => request.path === "/elsewhere"), false);
}));

test("invalid pull pages are refused without moving the cursor or applying events", () => withFixture(async ({ api, open, connect }) => {
  const valid = canonicalSave(fix);
  api.seed(valid);
  const tampered = { ...canonicalSave(variant(1)), id: digestJson(variant(2)) } as ApiFixEvent;
  const store = open();
  const sync = connect(store);
  const pages: Scripted[] = [
    { status: 200, body: { items: [], nextCursor: "5", hasMore: false } },
    { status: 200, body: { items: [valid], nextCursor: "3", hasMore: false } },
    { status: 200, body: { items: [], nextCursor: "0", hasMore: true } },
    { status: 200, body: { items: [tampered], nextCursor: "1", hasMore: false } },
    { status: 200, body: { items: [{ ...valid, extra: true }], nextCursor: "1", hasMore: false } },
    { status: 200, body: { items: [], nextCursor: "01", hasMore: false } },
    { status: 200, body: { items: [], nextCursor: "0", hasMore: false, extra: true } },
    { status: 500, body: { code: "API_UNAVAILABLE" } },
  ];
  for (const page of pages) {
    api.script("GET", page);
    assert.equal(await sync.refresh(), false);
    assert.equal(store.cursor(), "0");
    assert.deepEqual(store.list(), []);
  }
  assert.equal(await sync.refresh(), true);
  assert.equal(store.cursor(), "1");
  assert.deepEqual(store.list().map(row => row.id), [valid.id]);
}));

test("a feed longer than ten pages pauses after ten pages and resumes on the next exchange", () => withFixture(async ({ api, open, connect }) => {
  const total = fixFeedPageSize * 11;
  for (let index = 0; index < total; index += 1) api.seed(canonicalSave(variant(index)));
  const store = open();
  const sync = connect(store);
  assert.equal(await sync.refresh(), false);
  assert.equal(store.cursor(), String(fixFeedPageSize * 10));
  assert.equal(api.requests.filter(request => request.method === "GET").length, 10);

  assert.equal(await sync.refresh(), true);
  assert.equal(store.cursor(), String(total));
  assert.equal(store.list().length, total);
}));

test("a pending event that collides with a different canonical event is quarantined and the canonical event wins", () => withFixture(async ({ api, open, connect }) => {
  const store = open();
  const { id } = store.save(fix);
  const [save] = store.pending();
  assert.ok(save);
  const eventId = randomUUID();
  assert.equal(store.mutate({ type: "outcome", id, outcome: "helped" }, eventId), "RECORDED");
  assert.equal(store.get(id)?.helpedCount, 1);

  api.seed(canonicalSave(fix));
  api.seed({ eventId, type: "outcome", id, outcome: "failed" });
  api.script("POST", { status: 503, body: { code: "API_UNAVAILABLE" } });
  assert.equal(await connect(store).refresh(), false);

  assert.equal(store.get(id)?.helpedCount, undefined);
  assert.equal(store.get(id)?.failedCount, 1);
  assert.deepEqual(store.rejections().events.map(event => [event.eventId, event.status, event.code, event.type]), [
    [eventId, 409, "EVENT_CONFLICT", "outcome"],
  ]);
  assert.deepEqual(store.pending().map(pending => pending.eventId), [save.eventId]);
}));

test("a pending event identical to the canonical event is acknowledged without counting twice", () => withFixture(async ({ api, open, connect }) => {
  const store = open();
  const { id } = store.save(fix);
  const [save] = store.pending();
  assert.ok(save);
  const eventId = randomUUID();
  assert.equal(store.mutate({ type: "outcome", id, outcome: "helped" }, eventId), "RECORDED");

  api.seed(canonicalSave(fix));
  api.seed({ eventId, type: "outcome", id, outcome: "helped" });
  api.script("POST", { status: 503, body: { code: "API_UNAVAILABLE" } });
  assert.equal(await connect(store).refresh(), false);

  assert.equal(store.get(id)?.helpedCount, 1);
  assert.equal(store.rejections().count, 0);
  assert.deepEqual(store.pending().map(pending => pending.eventId), [save.eventId]);
}));

test("queued events beyond one 100-event batch drain across exchanges", () => withFixture(async ({ api, open, connect }) => {
  const store = open();
  for (let index = 0; index < 101; index += 1) store.save(variant(index));
  const sync = connect(store);
  assert.equal(await sync.refresh(), false);
  assert.equal(postsOf(api).length, 100);
  assert.equal(store.pending().length, 1);

  assert.equal(await sync.refresh(), true);
  assert.equal(postsOf(api).length, 101);
  assert.equal(api.feed.length, 101);
  assert.deepEqual(store.pending(), [] as FixEvent[]);
}));

test("concurrent read-only refreshes coalesce into one exchange while pending writes still flush", () => withFixture(async ({ api, open, connect }) => {
  api.seed(canonicalSave(fix));
  const store = open();
  const sync = connect(store);
  const [a, b] = await Promise.all([sync.refresh(), sync.refresh()]);
  assert.equal(a, true);
  assert.equal(b, true);
  assert.equal(api.requests.filter(request => request.method === "GET").length, 1);

  const inFlight = sync.refresh();
  store.save(variant(1));
  const afterSave = sync.refresh();
  assert.deepEqual(await Promise.all([inFlight, afterSave]), [true, true]);
  assert.equal(store.pending().length, 0);
  assert.equal(postsOf(api).length, 1);
}));

