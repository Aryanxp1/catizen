import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { digestJson, fixEventIdPattern } from "@catizen/protocol";
import { FixSyncError, fixFeedPageSize, parseFixCursor, parseFixEvent, transferRejections } from "../../../apps/api/src/fix-sync.ts";
import { exploreScenario } from "../../engine/src/discovery/index.ts";
import { coordinatedExplore } from "../../cli/src/network.ts";
import { configureFixSync, connectFixSync } from "../src/fix-sync.ts";
import { openFixStore, type FixInput, type FixStore } from "../src/fix-store.ts";
import { buildImmunityGraph, summarizeFamilies } from "../src/immunity-graph.ts";
import { matchFixToRepository, profileRepository, propagate, readPropagationConfig, writePropagationConfig } from "../src/propagation.ts";
import { fixDatabasePath, loadImmunity, protectInLock, runGuard, saveImmunity } from "../src/repo-immunity.ts";

/**
 * Core NET-01..06 collective-learning assertions, run by `npm test`. The loopback sync server speaks the fix-sync and
 * exploration-ledger routes of apps/api with its real parsers and keeps data in memory. The full measured comparison
 * (discovery search, timings, false-positive corpus) lives in fixtures/evaluation/network-effect/eval.mjs.
 */

const TOKEN = "network-effect-test-token-0123456789";
const CONTRACT = "catizen.contract/read-through-cache-stale-completion/v1";
const SCENARIO = ".catizen/scenarios/resolver.scenario.mjs";
const fixturesRoot = join(import.meta.dirname, "..", "..", "..", "fixtures", "discovery", "stale-cache");

const FIX: FixInput = {
  title: "Discard in-flight cache loads that finish after invalidation",
  symptom: "A cache load that started before invalidate() finished afterwards and repopulated the cache with a stale value from before the invalidation.",
  context: "Node async read-through cache that shares in-flight loads per key. Refreshes are scheduled through p-queue and can overlap with invalidation.",
  rootCause: "invalidate() clears the stored values and the in-flight map, but a pending load still writes its completion into the cache when it resolves.",
  resolution: "Record a generation counter at invalidation, capture it when a load starts, and write the result only if the generation is unchanged.",
  verification: { check: "a load that resolves after invalidate() must not populate the cache", outcome: "passed" },
};

const PEER_BUGGY = `// Tenant configuration resolver with a read-through cache. Lookups for one tenant share an in-flight load.
export function createResolverCache(loadConfig) {
  const resolved = new Map();
  const pending = new Map();
  return {
    async lookup(tenant) {
      if (resolved.has(tenant)) return resolved.get(tenant);
      if (pending.has(tenant)) return pending.get(tenant);
      const job = loadConfig(tenant).then((config) => {
        resolved.set(tenant, config);
        return config;
      });
      pending.set(tenant, job);
      job.then(() => pending.delete(tenant), () => pending.delete(tenant));
      return job;
    },
    // Cache invalidation: drops the stored configs and forgets in-flight loads.
    reset() {
      resolved.clear();
      pending.clear();
    },
    peek(tenant) {
      return resolved.get(tenant);
    },
  };
}
`;

const PEER_FIXED = `// Tenant configuration resolver with a read-through cache. Lookups for one tenant share an in-flight load.
export function createResolverCache(loadConfig) {
  const resolved = new Map();
  const pending = new Map();
  let generation = 0;
  return {
    async lookup(tenant) {
      if (resolved.has(tenant)) return resolved.get(tenant);
      if (pending.has(tenant)) return pending.get(tenant);
      const started = generation;
      const job = loadConfig(tenant).then((config) => {
        // Discard completions that began before an invalidation.
        if (started === generation) resolved.set(tenant, config);
        return config;
      }).finally(() => {
        if (pending.get(tenant) === job) pending.delete(tenant);
      });
      pending.set(tenant, job);
      return job;
    },
    // Cache invalidation: drops the stored configs and forgets in-flight loads.
    reset() {
      generation++;
      resolved.clear();
      pending.clear();
    },
    peek(tenant) {
      return resolved.get(tenant);
    },
  };
}
`;

// Deterministic reproduction of the same invariant, written against the peer's own module.
const PEER_REGRESSION = `import assert from "node:assert/strict";
import test from "node:test";
import { createResolverCache } from "../lib/resolver-cache.js";
test("a lookup that finishes after reset() does not repopulate the cache", async () => {
  let finish;
  const cache = createResolverCache(() => new Promise((resolve) => { finish = resolve; }));
  const pending = cache.lookup("a");
  cache.reset();
  finish("old");
  await pending;
  assert.equal(cache.peek("a"), undefined);
});
`;

// Same failure family in the exception repository, but with no explicit invalidation path to race a load.
const QUOTE_CACHE = `// Quote cache with stale-while-revalidate and shared in-flight refreshes. Entries expire by TTL only.
export function createQuoteCache(fetchQuote, { ttlMs = 1000 } = {}) {
  const entries = new Map();
  const refreshing = new Map();
  const refresh = (key) => {
    if (refreshing.has(key)) return refreshing.get(key);
    const job = fetchQuote(key).then((value) => {
      entries.set(key, { value, at: Date.now() });
      return value;
    }).finally(() => refreshing.delete(key));
    refreshing.set(key, job);
    return job;
  };
  return {
    async quote(key) {
      const entry = entries.get(key);
      if (entry && Date.now() - entry.at < ttlMs) return entry.value;
      if (entry) {
        refresh(key).catch(() => {});
        return entry.value;
      }
      return refresh(key);
    },
  };
}
`;

// The contract-level scenario: the same operations and inputs a contract peer exposes, so schedule digests are comparable.
const LEDGER_SCENARIO = `import { createResolverCache } from "../../lib/resolver-cache.js";
export default {
  name: "tenant resolver cache",
  faultPoints: ["net"],
  setup({ faults }) {
    const db = { version: 0 };
    const net = faults.wrap("net", async (tenant, version) => tenant + "@" + version);
    const cache = createResolverCache(async (tenant) => net(tenant, db.version));
    return { db, cache };
  },
  operations: {
    load: { input: ({ rng }) => rng.pick(["a", "b"]), run: (ctx, key) => ctx.cache.lookup(key) },
    write: { run: (ctx) => { ctx.db.version++; ctx.cache.reset(); } },
  },
  baseline: [{ op: "load", input: "a" }, { op: "load", input: "b" }],
  async invariant(ctx) {
    for (const key of ["a", "b"]) {
      const cached = ctx.cache.peek(key);
      if (cached !== undefined && cached !== key + "@" + ctx.db.version) throw new Error("stale value " + cached);
    }
  },
};
`;

function git(cwd: string, args: string[]) {
  execFileSync("git", ["-c", "user.email=test@example.invalid", "-c", "user.name=network-effect-test", ...args], { cwd, stdio: "ignore" });
}

function createRepo(dir: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "initial import"]);
}

function runNodeTest(cwd: string, file: string) {
  const env = { ...process.env };
  // A nested `node --test` must not inherit the outer runner context, or it can exit 0 on failure.
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_V8_COVERAGE;
  return spawnSync(process.execPath, ["--test", file], { cwd, env, encoding: "utf8", timeout: 60_000 }).status;
}

const sha256 = (value: string) => `sha256:${digestJson(value).slice(7)}`;

type Feed = { sequence: number; payload: ReturnType<typeof parseFixEvent> }[];

async function startSyncServer() {
  const feed: Feed = [];
  const transfers: { eventId: string; id: string; reason: string }[] = [];
  const ledgers = new Map<string, { schedules: Set<string>; signatures: Set<string> }>();
  const saved = (id: string) => feed.some((row) => row.payload.type === "save" && row.payload.id === id);
  const readBody = (request: IncomingMessage) => new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const send = (status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { code: "UNAUTHORIZED", message: "A valid bearer token is required" });
      const raw = request.method === "POST" ? await readBody(request) : undefined;
      let body: any;
      try { body = raw === undefined ? undefined : JSON.parse(raw); } catch { return send(422, { code: "INVALID_JSON", message: "Malformed JSON" }); }
      if (url.pathname === "/api/v1/fixes" && request.method === "GET") {
        const cursor = parseFixCursor(url.searchParams.get("since"));
        const limit = Number(url.searchParams.get("limit") ?? fixFeedPageSize);
        const rows = feed.filter((row) => row.sequence > Number(cursor)).slice(0, limit + 1);
        const items = rows.slice(0, limit);
        const hasMore = rows.length > items.length;
        const page: Record<string, unknown> = { items: items.map((row) => row.payload), nextCursor: items.at(-1)?.sequence.toString() ?? cursor, hasMore };
        if (url.searchParams.get("transfers") === "1" && !hasMore) {
          const byFix = new Map<string, Record<string, number>>();
          for (const report of transfers) byFix.set(report.id, { ...byFix.get(report.id), [report.reason]: (byFix.get(report.id)?.[report.reason] ?? 0) + 1 });
          page.transfers = [...byFix].map(([id, reasons]) => ({ id, reasons }));
        }
        return send(200, page);
      }
      if (url.pathname === "/api/v1/fixes" && request.method === "POST") {
        const event = parseFixEvent(body);
        const existing = feed.find((row) => row.payload.eventId === event.eventId);
        if (existing) {
          if (digestJson(existing.payload) !== digestJson(event)) return send(409, { code: "EVENT_CONFLICT", message: "eventId reused" });
          return send(200, { eventId: event.eventId, sequence: String(existing.sequence), duplicate: true });
        }
        if (event.type !== "save" && !saved(event.id)) return send(404, { code: "FIX_NOT_FOUND", message: "The fix was not found in this organization" });
        const sequence = feed.length + 1;
        feed.push({ sequence, payload: event });
        return send(201, { eventId: event.eventId, sequence: String(sequence), duplicate: false });
      }
      if (url.pathname === "/api/v1/fixes/transfers" && request.method === "POST") {
        if (typeof body?.eventId !== "string" || !fixEventIdPattern.test(body.eventId)) return send(422, { code: "INVALID_TRANSFER_REPORT", message: "eventId must be a UUID" });
        if (!transferRejections.includes(body.reason)) return send(422, { code: "INVALID_TRANSFER_REPORT", message: "reason is not a transfer rejection" });
        if (!saved(body.id)) return send(404, { code: "FIX_NOT_FOUND", message: "The fix was not found in this organization" });
        if (transfers.some((report) => report.eventId === body.eventId)) return send(200, { eventId: body.eventId, duplicate: true });
        transfers.push({ eventId: body.eventId, id: body.id, reason: body.reason });
        return send(201, { eventId: body.eventId, duplicate: false });
      }
      const exploration = /^\/api\/v1\/exploration\/([^/]+)$/.exec(url.pathname);
      if (exploration?.[1]) {
        const ledger = ledgers.get(exploration[1]) ?? { schedules: new Set<string>(), signatures: new Set<string>() };
        ledgers.set(exploration[1], ledger);
        if (request.method === "GET") return send(200, { schedules: [...ledger.schedules], signatures: [...ledger.signatures] });
        for (const digest of body?.schedules ?? []) ledger.schedules.add(digest);
        for (const digest of body?.signatures ?? []) ledger.signatures.add(digest);
        return send(200, { accepted: 1 });
      }
      return send(404, { code: "NOT_FOUND", message: "Unknown endpoint" });
    } catch (error) {
      if (error instanceof FixSyncError) return send(error.status, { code: error.code, message: error.message });
      throw error;
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("sync server did not bind");
  return {
    url: `http://127.0.0.1:${address.port}`,
    feedLength: () => feed.length,
    transferCount: () => transfers.length,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

test("collective learning: a verified fix protects a peer only after enrollment, and rejected transfers stay non-destructive", async () => {
  const root = mkdtempSync(join(tmpdir(), "catizen-network-effect-"));
  const server = await startSyncServer();
  try {
    const dirs = { origin: join(root, "stale-cache-service"), peer: join(root, "resolver-cache-service"), exception: join(root, "pricing-quotes") };
    const envFor = (name: string) => ({
      CATIZEN_API_URL: server.url, CATIZEN_API_TOKEN: TOKEN, CATIZEN_NO_AUTH_FILE: "1",
      CATIZEN_FIX_DB: join(root, `${name}.sqlite3`), CATIZEN_CONFIG_DIR: join(root, "config", name),
    });
    const withStore = <T>(name: string, run: (store: FixStore) => T): T => {
      const env = envFor(name);
      const config = configureFixSync(env);
      const store = openFixStore(fixDatabasePath(env, config?.namespace), Boolean(config));
      try { return run(store); } finally { store.close(); }
    };
    const sync = async (name: string) => {
      const env = envFor(name);
      const config = configureFixSync(env);
      assert.ok(config, "sync is configured");
      const store = openFixStore(fixDatabasePath(env, config.namespace), true);
      const client = connectFixSync(config, store);
      try { return await client.refresh(); } finally { client.close(); store.close(); }
    };

    createRepo(dirs.origin, {
      "package.json": JSON.stringify({ name: "stale-cache-service", type: "module", dependencies: { "p-queue": "^8.1.0" } }),
      "src/cache.mjs": readFileSync(join(fixturesRoot, "target", "src", "cache.mjs"), "utf8"),
      "test/generation.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { createCache } from "../src/cache.mjs";
test("a load that finishes after invalidate() does not repopulate the cache", async () => {
  let finish;
  const cache = createCache(() => new Promise((resolve) => { finish = resolve; }));
  const pending = cache.load("a");
  cache.invalidate();
  finish("old");
  await pending;
  assert.equal(cache.peek("a"), undefined);
});
`,
    });
    createRepo(dirs.peer, {
      "package.json": JSON.stringify({ name: "resolver-cache-service", type: "module", dependencies: { "p-queue": "^8.1.0", express: "^4.21.2" } }),
      "lib/resolver-cache.js": PEER_BUGGY,
      "test/resolver.test.mjs": PEER_REGRESSION,
    });
    createRepo(dirs.exception, {
      "package.json": JSON.stringify({ name: "pricing-quotes", type: "module", dependencies: { "p-queue": "^8.1.0" } }),
      "src/quote-cache.js": QUOTE_CACHE,
    });

    await withEnvAsync(envFor("peer"), async () => {
      // BEFORE: not enrolled, empty library, no advisories, and the routine guard has nothing to run.
      assert.equal(readPropagationConfig(dirs.peer).enabled, false);
      assert.equal(await sync("peer"), true);
      assert.equal(withStore("peer", (store) => store.list().length), 0);
      assert.equal((await runGuard({ repo: dirs.peer })).exitCode, 0);
    });

    // The origin fixes the bug in its own code, verifies the reproduction, and publishes the fix.
    const fixId = await withEnvAsync(envFor("origin"), async () => {
      assert.equal(runNodeTest(dirs.origin, "test/generation.test.mjs"), 1, "the reproduction fails before the fix");
      writeFileSync(join(dirs.origin, "src/cache.mjs"), readFileSync(join(fixturesRoot, "corrected", "src", "cache.mjs"), "utf8"));
      assert.equal(runNodeTest(dirs.origin, "test/generation.test.mjs"), 0, "the reproduction passes after the fix");
      const id = withStore("origin", (store) => store.save(FIX).id);
      const lock = loadImmunity(dirs.origin);
      protectInLock(lock, {
        repo: dirs.origin, digest: id, fixId: id, title: FIX.title, family: "caching",
        watchPaths: ["src/cache.mjs", "test/generation.test.mjs"],
        check: { command: ["node", "--test", "test/generation.test.mjs"], testPaths: ["test/generation.test.mjs"] },
        result: { passed: true, outputDigest: sha256("origin PASS") },
      });
      saveImmunity(dirs.origin, lock);
      assert.equal(await sync("origin"), true);
      return id;
    });
    assert.equal(server.feedLength(), 1, "the verified fix reaches the sync server");

    // AFTER enrollment (NET-01): the peer's library matches the new fix automatically.
    await withEnvAsync(envFor("peer"), async () => {
      writePropagationConfig(dirs.peer, { enabled: true, autoRun: true });
      assert.equal(await sync("peer"), true);
      const outcome = propagate(dirs.peer, withStore("peer", (store) => store.list()));
      assert.deepEqual(outcome.added.map((item) => item.fixId), [fixId], "the peer matches the origin fix without a search");
      assert.equal(outcome.added[0]!.catizen_ops, "LIKELY_APPLICABLE");

      // NET-02: the protection check for the propagated advisory fails on the peer's latent bug.
      const lock = loadImmunity(dirs.peer);
      const check = { command: ["node", "--test", "test/resolver.test.mjs"], testPaths: ["test/resolver.test.mjs"] };
      const watchPaths = ["lib/resolver-cache.js", "test/resolver.test.mjs"];
      protectInLock(lock, {
        repo: dirs.peer, digest: sha256("peer stale completion"), fixId, title: FIX.title, family: "caching",
        watchPaths, check, result: { passed: false, outputDigest: sha256("peer FAIL") },
      });
      saveImmunity(dirs.peer, lock);
      const detected = await runGuard({ repo: dirs.peer });
      assert.equal(detected.exitCode, 1, "the latent bug is detected after enrollment");
      assert.equal(detected.results[0]!.status, "FAIL");

      // Repair, then re-run the identical check and record the verified protection (NET-02/03).
      writeFileSync(join(dirs.peer, "lib/resolver-cache.js"), PEER_FIXED);
      assert.equal(runNodeTest(dirs.peer, "test/resolver.test.mjs"), 0, "the identical check passes after repair");
      const repaired = loadImmunity(dirs.peer);
      protectInLock(repaired, {
        repo: dirs.peer, digest: sha256("peer stale completion"), fixId, title: FIX.title, family: "caching",
        watchPaths, check, result: { passed: true, outputDigest: sha256("peer PASS") },
      });
      saveImmunity(dirs.peer, repaired);
      assert.equal((await runGuard({ repo: dirs.peer })).exitCode, 0);
      withStore("peer", (store) => store.mutate({ type: "outcome", id: fixId, outcome: "helped" }));
      assert.equal(await sync("peer"), true);
    });
    await withEnvAsync(envFor("origin"), async () => {
      assert.equal(await sync("origin"), true);
      assert.equal(withStore("origin", (store) => store.get(fixId)?.helpedCount), 1, "the origin learns the verified outcome");
    });

    // NET-04: the exception repository has the advisory but lacks the prerequisite, so its transfer is rejected.
    await withEnvAsync(envFor("exception"), async () => {
      writePropagationConfig(dirs.exception, { enabled: true });
      assert.equal(await sync("exception"), true);
      const before = withStore("exception", (store) => store.get(fixId)!);
      assert.equal(propagate(dirs.exception, [before]).added.length, 1, "a similar symptom still produces an advisory");
      assert.doesNotMatch(readFileSync(join(dirs.exception, "src/quote-cache.js"), "utf8"), /\b(invalidate|reset|evict)\s*\(/, "no explicit invalidation path exists");
      const profile = profileRepository(dirs.exception);
      const scoreBefore = matchFixToRepository(before, profile)?.score;
      assert.ok(scoreBefore !== undefined);
      withStore("exception", (store) => store.recordTransfer(fixId, "architectural_exception", randomUUID(), "pricing-quotes"));
      assert.equal(await sync("exception"), true);
      assert.equal(server.transferCount(), 1, "the rejection reaches the network as a transfer report");
      const after = withStore("exception", (store) => store.get(fixId)!);
      assert.deepEqual(after.transferRejections, { architectural_exception: 1 });
      assert.equal(after.failedCount ?? 0, 0, "a rejected transfer is never counted as a failure");
      assert.equal(after.retiredReason, undefined, "the fix stays active");
      // One verified success offsets one rejection, so the match is unchanged here (the penalty needs rejections > successes).
      assert.equal(matchFixToRepository(after, profile)?.score, scoreBefore);
      const unverifiedBefore = matchFixToRepository({ ...before, helpedCount: undefined }, profile)?.score;
      const unverifiedAfter = matchFixToRepository({ ...after, helpedCount: undefined }, profile)?.score;
      assert.ok(unverifiedBefore !== undefined && unverifiedAfter !== undefined && unverifiedAfter < unverifiedBefore, "rejections that outnumber verified outcomes lower the match");
    });

    // NET-05: the family view links the origin's discovery, the peer's verified protection and the rejected transfer.
    const graph = await withEnvAsync(envFor("origin"), async () => {
      await sync("origin");
      const fixes = withStore("origin", (store) => store.list());
      const lock = loadImmunity(dirs.origin);
      const discovery = { signature: sha256("origin stale completion"), violation: "stale value a@0 cached after the store moved to version 1", families: ["stale-state", "state-transition"] };
      const peerLock = loadImmunity(dirs.peer);
      return buildImmunityGraph({ fixes, lock: { schema_version: 2, vaccines: [...lock.vaccines, ...peerLock.vaccines] }, discoveries: [discovery] });
    });
    const caching = summarizeFamilies(graph).find((item) => item.family === "caching");
    assert.ok(caching, "the canonical caching family exists");
    assert.equal(caching.discoveries, 1, "the origin's discovery links to the family");
    assert.equal(caching.protections, 2, "protections from the origin and the peer guard the family");
    assert.equal(caching.verifiedReuse, 1, "the peer's verified outcome strengthens the fix");
    assert.equal(caching.rejectedTransfers, 1, "the rejected transfer is attached to the same family");

    // NET-02 false positives: an unrelated repository receives no network advisory.
    await withEnvAsync(envFor("healthy"), async () => {
      const healthy = join(root, "calendar-rules");
      createRepo(healthy, {
        "package.json": JSON.stringify({ name: "calendar-rules", type: "module", dependencies: { express: "^4.21.2" } }),
        "src/business-days.js": "export function businessDaysBetween(start, end) { return end - start; }\n",
      });
      assert.equal(await sync("healthy"), true);
      assert.equal(propagate(healthy, withStore("healthy", (store) => store.list())).added.length, 0);
    });
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("exploration ledger: a peer skips schedules a contract peer already explored", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "catizen-network-ledger-"));
  const server = await startSyncServer();
  const env = { CATIZEN_API_URL: server.url, CATIZEN_API_TOKEN: TOKEN, CATIZEN_NO_AUTH_FILE: "1", CATIZEN_FIX_DB: join(root, "fixes.sqlite3"), CATIZEN_CONFIG_DIR: join(root, "config") };
  try {
    const repoFiles = {
      "package.json": JSON.stringify({ name: "resolver-cache-service", type: "module" }),
      "lib/resolver-cache.js": PEER_FIXED,
      [SCENARIO]: LEDGER_SCENARIO,
    };
    const first = join(root, "first");
    const second = join(root, "second");
    createRepo(first, repoFiles);
    createRepo(second, repoFiles);
    await withEnvAsync(env, async () => {
      const baseline = await exploreScenario({ repo: second, scenario: SCENARIO, seed: 7, maxRuns: 8, budgetMs: 60_000 });
      const published = await coordinatedExplore({ repo: first, scenario: SCENARIO, seed: 7, maxRuns: 8, budgetMs: 60_000, contract: CONTRACT });
      assert.equal(published.coordination.pushed, true);
      const ledger = new Set(published.result.exploredDigests);
      const coordinated = await coordinatedExplore({ repo: second, scenario: SCENARIO, seed: 7, maxRuns: 8, budgetMs: 60_000, contract: CONTRACT });
      // Index 0 is the baseline schedule, which runs regardless of the ledger.
      const repeated = baseline.exploredDigests.slice(1).filter((digest) => ledger.has(digest)).length;
      const repeatedWithLedger = coordinated.result.exploredDigests.slice(1).filter((digest) => ledger.has(digest)).length;
      assert.ok(repeated > 0, "without a ledger the peer repeats the contract peer's schedules");
      assert.equal(repeatedWithLedger, 0, "with the ledger the peer runs no schedule the contract peer already ran");
    });
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

async function withEnvAsync<T>(values: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const keys = Object.keys(values);
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    return await run();
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}
