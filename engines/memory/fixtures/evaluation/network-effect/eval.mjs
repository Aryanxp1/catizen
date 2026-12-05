#!/usr/bin/env node
// NET-01..06 collective-learning evaluation: does one repository's verified fix make a peer safer?
//
//   node fixtures/evaluation/network-effect/eval.mjs
//
// Four temporary repositories join one organization on a loopback Catizen sync server.
//   origin     discovers a stale-completion bug in a cache, fixes it, verifies the fix and publishes it.
//   peer       same failure family, different code and filenames. Measured before and after enrollment.
//   exception  similar symptom, but no explicit invalidation path, so the transfer is rejected (NET-04).
//   healthy    unrelated repository and negative control for false positives.
//
// The sync server implements the fix-sync and exploration-ledger routes of apps/api/src/server.ts with the real
// request parsers from apps/api/src/fix-sync.ts. Storage is in memory instead of PostgreSQL. Repair patches are
// written by this script, not produced by a model. results.json is written only when every expectation holds.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { digestJson, fixEventIdPattern } from "@catizen/protocol";
import { FixSyncError, fixFeedPageSize, parseFixCursor, parseFixEvent, transferRejections } from "../../../apps/api/src/fix-sync.ts";
import { assessApplicability } from "../../../packages/mcp/src/fix-applicability.ts";
import { configureFixSync, connectFixSync } from "../../../packages/mcp/src/fix-sync.ts";
import { openFixStore } from "../../../packages/mcp/src/fix-store.ts";
import { buildImmunityGraph, readDiscoveries, summarizeFamilies } from "../../../packages/mcp/src/immunity-graph.ts";
import { matchFixToRepository, operatorsForFamilies, profileRepository, readPropagationConfig, readPropagationState } from "../../../packages/mcp/src/propagation.ts";
import { fixDatabasePath, loadImmunity, protectInLock, runGuard, saveImmunity } from "../../../packages/mcp/src/repo-immunity.ts";
import { exploreScenario } from "../../../packages/engine/src/discovery/index.ts";
import { recordDiscoveries } from "../../../packages/cli/src/discover.ts";
import { coordinatedExplore, runPropagateCommand } from "../../../packages/cli/src/network.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const staleFixture = join(root, "fixtures", "discovery", "stale-cache");
const communityPath = join(root, "data", "community-fixes.json");
const resultsPath = join(here, "results.json");

const TOKEN = "network-effect-eval-token-0123456789";
const CONTRACT = "catizen.contract/read-through-cache-stale-completion/v1";
const SCENARIO = ".catizen/scenarios/cache.scenario.mjs";
const PEER_SCENARIO = ".catizen/scenarios/resolver.scenario.mjs";
const EXCEPTION_SCENARIO = ".catizen/scenarios/quote.scenario.mjs";
const ORIGIN_SEED = 7;
const CLI_SEED = 1; // `catizen propagate --run` and `catizen discover` default to seed 1.
const LEDGER_RUNS = 30;
const CLI_RUNS = 60; // `catizen discover` default maxRuns.
const BUDGET_MS = 60_000;

const sha256 = (value) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const ms = (start) => Math.round(performance.now() - start);

// --- Shared fix published by the origin -------------------------------------------------------------------------------

const FIX = {
  title: "Discard in-flight cache loads that finish after invalidation",
  symptom: "A cache load that started before invalidate() finished afterwards and repopulated the cache with a stale value from before the invalidation.",
  context: "Node async read-through cache that shares in-flight loads per key. Refreshes are scheduled through p-queue and can overlap with invalidation.",
  rootCause: "invalidate() clears the stored values and the in-flight map, but a pending load still writes its completion into the cache when it resolves, because nothing records which invalidation generation the load began in.",
  resolution: "Record a generation counter at invalidation, capture it when a load starts, and write the result only if the generation is unchanged. Remove the in-flight entry only while it still refers to that load.",
  verification: { check: "a load that resolves after invalidate() must not populate the cache", outcome: "passed" },
};

const QUOTE_QUERY = {
  symptom: "Quotes served from the cache stay stale after the upstream price changes, and overlapping refreshes wait on in-flight loads.",
  context: "Pricing service quote cache with p-queue workers",
};

// --- Repository contents ------------------------------------------------------------------------------------------------

const PEER_CACHE = `// Tenant configuration resolver with a read-through cache. Lookups for the same tenant share one
// in-flight load, and completed loads are kept until the cache is invalidated.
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

// The repair the peer applies after its own check fails. Same generation-guard idea as the origin fix, with local names.
const PEER_CACHE_FIXED = `// Tenant configuration resolver with a read-through cache. Lookups for the same tenant share one
// in-flight load, and completed loads are kept until the cache is invalidated.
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

const PEER_SCENARIO_SOURCE = `import { createResolverCache } from "../../lib/resolver-cache.js";

// The backing configuration changes on every write; the cache must never keep a config older than the store,
// and a transient fetch failure must not poison later lookups.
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
      if (cached !== undefined && cached !== key + "@" + ctx.db.version) {
        throw new Error("stale value " + cached + " cached after the store moved to version " + ctx.db.version);
      }
    }
    try {
      await ctx.cache.lookup("a");
    } catch (error) {
      throw new Error("lookup keeps failing after a transient error: " + error.message);
    }
  },
};
`;

// Same failure family as the origin's fix, but the code has no explicit invalidation path to race with.
const QUOTE_CACHE = `// Quote cache with stale-while-revalidate: an expired quote is served once while one background refresh
// per key runs, and in-flight refreshes are shared. Entries expire by TTL only.
export function createQuoteCache(fetchQuote, { ttlMs = 1000 } = {}) {
  const entries = new Map();
  const refreshing = new Map();
  function refresh(key) {
    if (refreshing.has(key)) return refreshing.get(key);
    const job = fetchQuote(key).then((value) => {
      entries.set(key, { value, at: Date.now() });
      return value;
    }).finally(() => refreshing.delete(key));
    refreshing.set(key, job);
    return job;
  }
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

const QUOTE_SCENARIO = `import { createQuoteCache } from "../../src/quote-cache.js";

// Concurrent quotes for one key must share a single upstream refresh.
export default {
  name: "quote cache refresh",
  setup() {
    const ctx = { inflight: new Map(), maxInflight: 0 };
    ctx.cache = createQuoteCache(async (key) => {
      const count = (ctx.inflight.get(key) ?? 0) + 1;
      ctx.inflight.set(key, count);
      ctx.maxInflight = Math.max(ctx.maxInflight, count);
      await new Promise((resolve) => setTimeout(resolve, 5));
      ctx.inflight.set(key, ctx.inflight.get(key) - 1);
      return key + "@" + Date.now();
    }, { ttlMs: 1 });
    return ctx;
  },
  operations: {
    load: { input: ({ rng }) => rng.pick(["a", "b"]), run: (ctx, key) => ctx.cache.quote(key) },
  },
  baseline: [{ op: "load", input: "a" }, { op: "load", input: "a" }],
  settleMs: 20,
  invariant(ctx) {
    if (ctx.maxInflight > 1) throw new Error("overlapping refreshes started " + ctx.maxInflight + " concurrent upstream fetches for one key");
  },
};
`;

const HEALTHY_SOURCE = `// Counts business days between two calendar dates, skipping weekends and listed holidays.
export function businessDaysBetween(start, end, holidays = []) {
  const skip = new Set(holidays);
  let count = 0;
  for (const day = new Date(start); day < end; day.setUTCDate(day.getUTCDate() + 1)) {
    const weekday = day.getUTCDay();
    const iso = day.toISOString().slice(0, 10);
    if (weekday !== 0 && weekday !== 6 && !skip.has(iso)) count++;
  }
  return count;
}
`;

const HEALTHY_SERVER = `import express from "express";
import { businessDaysBetween } from "./business-days.js";

const app = express();
app.get("/business-days", (request, response) => {
  response.json({ days: businessDaysBetween(request.query.start, request.query.end) });
});
export default app;
`;

// --- Git helpers --------------------------------------------------------------------------------------------------------

function git(cwd, args) {
  return execFileSync("git", ["-c", "user.email=eval@example.invalid", "-c", "user.name=network-effect-eval", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createRepo(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "initial import"]);
}

function runNodeTest(cwd, file) {
  const env = { ...process.env };
  // A nested `node --test` must not inherit the outer test-runner context, or it can exit 0 on failure.
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_V8_COVERAGE;
  return spawnSync(process.execPath, ["--test", file], { cwd, env, encoding: "utf8", timeout: 60_000 }).status;
}

function discoveredTests(dir) {
  const directory = join(dir, "test", "catizen-discovered");
  return readdirSync(directory).filter((name) => name.endsWith(".test.mjs")).map((name) => join("test", "catizen-discovered", name));
}

function discoveryRecords(dir) {
  const directory = join(dir, ".catizen", "discoveries");
  return readdirSync(directory).filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(directory, name), "utf8")));
}

// --- Loopback sync server (apps/api fix-sync and exploration-ledger contract) -------------------------------------------

async function startSyncServer() {
  const feed = [];
  const transfers = [];
  const ledgers = new Map();
  const requests = [];
  const readBody = (request) => new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
  const saved = (id) => feed.some((row) => row.payload.type === "save" && row.payload.id === id);
  const aggregate = () => {
    const byFix = new Map();
    for (const report of transfers) {
      const reasons = byFix.get(report.id) ?? {};
      reasons[report.reason] = (reasons[report.reason] ?? 0) + 1;
      byFix.set(report.id, reasons);
    }
    return [...byFix].map(([id, reasons]) => ({ id, reasons }));
  };
  const server = createServer(async (request, response) => {
    const send = (status, payload) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      requests.push(`${request.method} ${url.pathname}`);
      if (request.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { code: "UNAUTHORIZED", message: "A valid bearer token is required" });
      const raw = request.method === "POST" ? await readBody(request) : undefined;
      let body;
      if (raw !== undefined) {
        try { body = JSON.parse(raw); } catch { return send(422, { code: "INVALID_JSON", message: "Malformed JSON" }); }
      }
      if (url.pathname === "/api/v1/fixes" && request.method === "GET") {
        const cursor = parseFixCursor(url.searchParams.get("since"));
        const limit = Number(url.searchParams.get("limit") ?? fixFeedPageSize);
        const rows = feed.filter((row) => row.sequence > Number(cursor)).slice(0, limit + 1);
        const items = rows.slice(0, limit);
        const hasMore = rows.length > items.length;
        const page = { items: items.map((row) => row.payload), nextCursor: items.at(-1)?.sequence.toString() ?? cursor, hasMore };
        if (url.searchParams.get("transfers") === "1" && !hasMore) page.transfers = aggregate();
        return send(200, page);
      }
      if (url.pathname === "/api/v1/fixes" && request.method === "POST") {
        const event = parseFixEvent(body);
        const existing = feed.find((row) => row.payload.eventId === event.eventId);
        if (existing) {
          if (digestJson(existing.payload) !== digestJson(event)) return send(409, { code: "EVENT_CONFLICT", message: "This eventId was already used for a different event" });
          return send(200, { eventId: event.eventId, sequence: String(existing.sequence), duplicate: true });
        }
        if (event.type === "save") {
          const same = feed.find((row) => row.payload.type === "save" && row.payload.id === event.id);
          if (same) return send(200, { eventId: event.eventId, sequence: String(same.sequence), duplicate: true });
        } else if (!saved(event.id)) {
          return send(404, { code: "FIX_NOT_FOUND", message: "The fix was not found in this organization" });
        }
        const sequence = feed.length + 1;
        feed.push({ sequence, payload: event });
        return send(201, { eventId: event.eventId, sequence: String(sequence), duplicate: false });
      }
      if (url.pathname === "/api/v1/fixes/transfers" && request.method === "POST") {
        if (typeof body?.eventId !== "string" || !fixEventIdPattern.test(body.eventId)) return send(422, { code: "INVALID_TRANSFER_REPORT", message: "eventId must be a UUID" });
        if (typeof body.id !== "string" || !/^sha256:[a-f0-9]{64}$/.test(body.id)) return send(422, { code: "INVALID_TRANSFER_REPORT", message: "id must be a fix id" });
        if (!transferRejections.includes(body.reason)) return send(422, { code: "INVALID_TRANSFER_REPORT", message: "reason is not a transfer rejection" });
        if (!saved(body.id)) return send(404, { code: "FIX_NOT_FOUND", message: "The fix was not found in this organization" });
        if (transfers.some((report) => report.eventId === body.eventId)) return send(200, { eventId: body.eventId, duplicate: true });
        transfers.push({ eventId: body.eventId, id: body.id, reason: body.reason });
        return send(201, { eventId: body.eventId, duplicate: false });
      }
      const exploration = /^\/api\/v1\/exploration\/([^/]+)$/.exec(url.pathname);
      if (exploration) {
        const key = exploration[1];
        if (!/^[a-f0-9]{32}$/.test(key)) return send(422, { code: "INVALID_SCENARIO_KEY", message: "Scenario key must be 32 hex characters" });
        const ledger = ledgers.get(key) ?? { schedules: new Set(), signatures: new Set() };
        ledgers.set(key, ledger);
        if (request.method === "GET") return send(200, { schedules: [...ledger.schedules], signatures: [...ledger.signatures] });
        if (request.method === "POST") {
          const digests = (value) => (Array.isArray(value) && value.every((item) => typeof item === "string" && /^sha256:[a-f0-9]{64}$/.test(item)) ? value : undefined);
          const schedules = digests(body?.schedules ?? []);
          const signatures = digests(body?.signatures ?? []);
          if (!schedules || !signatures) return send(422, { code: "INVALID_EXPLORATION_MARKS", message: "Marks must be sha256 digests" });
          for (const digest of schedules) ledger.schedules.add(digest);
          for (const digest of signatures) ledger.signatures.add(digest);
          return send(200, { accepted: schedules.length + signatures.length });
        }
      }
      return send(404, { code: "NOT_FOUND", message: "Unknown endpoint" });
    } catch (error) {
      if (error instanceof FixSyncError) return send(error.status, { code: error.code, message: error.message });
      throw error;
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    feedLength: () => feed.length,
    transferCount: () => transfers.length,
    requests,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

// --- Main ---------------------------------------------------------------------------------------------------------------

async function main() {
  const base = mkdtempSync(join(tmpdir(), "catizen-network-effect-"));
  const server = await startSyncServer();
  const repos = {
    origin: join(base, "stale-cache-service"),
    peer: join(base, "resolver-cache-service"),
    exception: join(base, "pricing-quotes"),
    healthy: join(base, "calendar-rules"),
  };
  const repoEnv = (name) => ({
    CATIZEN_API_URL: server.url,
    CATIZEN_API_TOKEN: TOKEN,
    CATIZEN_NO_AUTH_FILE: "1",
    CATIZEN_FIX_DB: join(base, `${name}.fixes.sqlite3`),
    CATIZEN_CONFIG_DIR: join(base, "config", name),
  });
  // Each repository is its own machine: its own fix library, lock and CLI environment.
  const useRepo = (name) => Object.assign(process.env, repoEnv(name));
  // Opened the way the CLI opens it (sync mode follows the configured sync server), so reads match what `propagate` sees.
  const withStore = (name, run) => {
    const env = repoEnv(name);
    const config = configureFixSync(env);
    const store = openFixStore(fixDatabasePath(env, config?.namespace), Boolean(config));
    try { return run(store); } finally { store.close(); }
  };
  const syncRepo = async (name) => {
    const env = repoEnv(name);
    const config = configureFixSync(env);
    const store = openFixStore(fixDatabasePath(env, config.namespace), true);
    const client = connectFixSync(config, store);
    try {
      const ok = await client.refresh();
      return { ok, fixes: store.list().length };
    } finally {
      client.close();
      store.close();
    }
  };
  // The CLI prints its report; capture it so the harness can read the JSON.
  const cli = async (run, args) => {
    const lines = [];
    const log = console.log;
    const error = console.error;
    console.log = (...items) => lines.push(items.join(" "));
    console.error = (...items) => lines.push(items.join(" "));
    try {
      const code = await run(args);
      return { code, output: lines.join("\n") };
    } finally {
      console.log = log;
      console.error = error;
    }
  };
  const readAdvisories = (dir) => readPropagationState(dir).advisories;

  try {
    createRepo(repos.origin, {
      "package.json": JSON.stringify({ name: "stale-cache-service", version: "1.4.0", type: "module", dependencies: { "p-queue": "^8.1.0" } }, null, 2),
      "src/cache.mjs": readFileSync(join(staleFixture, "target", "src", "cache.mjs"), "utf8"),
      [SCENARIO]: readFileSync(join(staleFixture, "target", ".catizen", "scenarios", "cache.scenario.mjs"), "utf8"),
    });
    createRepo(repos.peer, {
      "package.json": JSON.stringify({ name: "resolver-cache-service", version: "2.0.3", type: "module", dependencies: { "p-queue": "^8.1.0", express: "^4.21.2" } }, null, 2),
      "lib/resolver-cache.js": PEER_CACHE,
      [PEER_SCENARIO]: PEER_SCENARIO_SOURCE,
    });
    createRepo(repos.exception, {
      "package.json": JSON.stringify({ name: "pricing-quotes", version: "0.9.0", type: "module", dependencies: { "p-queue": "^8.1.0" } }, null, 2),
      "src/quote-cache.js": QUOTE_CACHE,
      [EXCEPTION_SCENARIO]: QUOTE_SCENARIO,
    });
    createRepo(repos.healthy, {
      "package.json": JSON.stringify({ name: "calendar-rules", version: "3.1.0", type: "module", dependencies: { express: "^4.21.2" } }, null, 2),
      "src/business-days.js": HEALTHY_SOURCE,
      "src/server.mjs": HEALTHY_SERVER,
    });

    // ===== BEFORE enrollment ========================================================================================
    // The peer has not enrolled, its library is empty, and no fix has been published to the network.
    useRepo("peer");
    const peerEnrolledBefore = readPropagationConfig(repos.peer).enabled;
    const peerSyncBefore = await syncRepo("peer");
    const peerAdvisoriesBefore = readAdvisories(repos.peer).length;
    const peerRoutineGuardBefore = await runGuard({ repo: repos.peer });
    const peerDiscoveriesBefore = readDiscoveries(repos.peer).length;
    assert.equal(peerEnrolledBefore, false);
    assert.equal(peerSyncBefore.fixes, 0, "the network has no fix before the origin publishes");
    assert.equal(peerAdvisoriesBefore, 0);
    assert.equal(peerRoutineGuardBefore.exitCode, 0);
    assert.equal(peerDiscoveriesBefore, 0);

    // A developer who suspects the peer could still search by hand. This is the cost without the network.
    const manualStart = performance.now();
    const manual = await exploreScenario({ repo: repos.peer, scenario: PEER_SCENARIO, maxRuns: CLI_RUNS, budgetMs: BUDGET_MS, seed: CLI_SEED });
    const manualMs = ms(manualStart);
    const manualConfirmed = manual.discoveries.filter((item) => item.status === "confirmed");
    assert.equal(manual.status, "DISCOVERED", "manual search finds the latent peer bug at this budget");
    const manualFoundAt = Math.min(...manualConfirmed.map((item) => item.foundAtRun));

    // ===== ORIGIN discovers, fixes, verifies and publishes ==========================================================
    useRepo("origin");
    const originExplore = await coordinatedExplore({
      repo: repos.origin, scenario: SCENARIO, seed: ORIGIN_SEED, maxRuns: LEDGER_RUNS, budgetMs: BUDGET_MS,
      emitDir: "test/catizen-discovered", contract: CONTRACT,
    });
    const originResult = originExplore.result;
    assert.equal(originResult.status, "DISCOVERED");
    recordDiscoveries(repos.origin, originResult, false);
    const originTests = discoveredTests(repos.origin);
    const originStaleTest = originTests.find((file) => readFileSync(join(repos.origin, file), "utf8").includes("stale value"));
    assert.ok(originStaleTest, "the origin emits a regression test for the stale completion");
    // Every emitted reproduction fails three times on the buggy revision.
    const originFailsBefore = originTests.map((file) => [0, 1, 2].map(() => runNodeTest(repos.origin, file)));
    assert.ok(originFailsBefore.every((runs) => runs.every((code) => code !== 0)), "each reproduction fails on the buggy revision every time");

    // Fix: the corrected revision from the discovery fixture, which generation-guards completions.
    writeFileSync(join(repos.origin, "src/cache.mjs"), readFileSync(join(staleFixture, "corrected", "src", "cache.mjs"), "utf8"));
    const originPassesAfter = originTests.map((file) => [0, 1, 2].map(() => runNodeTest(repos.origin, file)));
    assert.ok(originPassesAfter.every((runs) => runs.every((code) => code === 0)), "each reproduction passes on the fixed revision every time");

    const fixId = withStore("origin", (store) => store.save(FIX).id);
    const originLock = loadImmunity(repos.origin);
    const originCheck = { command: ["node", "--test", originStaleTest], testPaths: [originStaleTest, SCENARIO] };
    protectInLock(originLock, {
      repo: repos.origin, digest: fixId, fixId, title: FIX.title, family: "caching",
      watchPaths: ["src/cache.mjs", originStaleTest, SCENARIO], check: originCheck,
      result: { passed: true, outputDigest: sha256(JSON.stringify({ command: originCheck.command, status: "PASS" })) },
    });
    saveImmunity(repos.origin, originLock);
    assert.equal((await runGuard({ repo: repos.origin })).exitCode, 0);

    const publishedAt = Date.now();
    const originSync = await syncRepo("origin");
    assert.ok(originSync.ok && server.feedLength() === 1, "the verified fix reaches the shared sync server");

    // ===== AFTER enrollment: the peer enrolls once and then runs routinely =========================================
    useRepo("peer");
    await cli(runPropagateCommand, ["--repo", repos.peer, "--enable", "--auto-run"]);
    assert.equal(readPropagationConfig(repos.peer).enabled, true);
    const peerRunStart = Date.now();
    const peerRun = await cli(runPropagateCommand, ["--repo", repos.peer, "--json"]);
    const peerRunEnd = Date.now();
    const peerReport = JSON.parse(peerRun.output);
    const peerAdvisories = peerReport.added;
    assert.equal(peerAdvisories.length, 1, "the propagated advisory matches the origin fix");
    assert.equal(peerAdvisories[0].fixId, fixId);
    const peerExploration = peerReport.scheduled.explorations[0];
    assert.equal(peerExploration.status, "DISCOVERED", "scheduled exploration confirms the latent bug automatically");
    // Replay the advisory-focused exploration with identical options on the still-buggy peer, to count runs to detection.
    const propagatedOperators = operatorsForFamilies([...new Set(readAdvisories(repos.peer).slice(0, 20).flatMap((item) => item.families))]);
    const automatedReplay = await exploreScenario({
      repo: repos.peer, scenario: PEER_SCENARIO, operators: propagatedOperators, maxRuns: CLI_RUNS, budgetMs: BUDGET_MS, seed: CLI_SEED,
    });
    const automatedFoundAt = Math.min(...automatedReplay.discoveries.filter((item) => item.status === "confirmed").map((item) => item.foundAtRun));
    assert.equal(peerRun.code, 1, "the CLI reports a discovered violation");
    const peerRecord = discoveryRecords(repos.peer).find((record) => record.testFile && /stale value/.test(record.violation));
    assert.ok(peerRecord?.testFile, "the discovery carries an emitted regression test for the stale completion");
    const peerTest = peerRecord.testFile;
    const peerCheck = { command: ["node", "--test", peerTest], testPaths: [peerTest, PEER_SCENARIO] };
    const peerWatch = ["lib/resolver-cache.js", peerTest, PEER_SCENARIO];

    // NET-02: the protection for the discovered bug fails on the current code and guard reports it.
    const peerLock = loadImmunity(repos.peer);
    protectInLock(peerLock, {
      repo: repos.peer, digest: peerRecord.signature, fixId, title: FIX.title, family: "caching",
      watchPaths: peerWatch, check: peerCheck, result: { passed: false, outputDigest: peerRecord.signature },
    });
    saveImmunity(repos.peer, peerLock);
    const guardBeforeRepair = await runGuard({ repo: repos.peer });
    assert.equal(guardBeforeRepair.exitCode, 1, "the protection check detects the latent bug");
    assert.equal(guardBeforeRepair.results[0].status, "FAIL");
    const peerFailsBefore = [0, 1].map(() => runNodeTest(repos.peer, peerTest));
    assert.ok(peerFailsBefore.every((code) => code !== 0));

    // Repair (scripted): apply the generation guard with the peer's own names, then re-run the identical check.
    writeFileSync(join(repos.peer, "lib/resolver-cache.js"), PEER_CACHE_FIXED);
    const peerPassesAfter = [0, 1, 2].map(() => runNodeTest(repos.peer, peerTest));
    assert.ok(peerPassesAfter.every((code) => code === 0), "the identical check passes after repair");
    const repairedLock = loadImmunity(repos.peer);
    protectInLock(repairedLock, {
      repo: repos.peer, digest: peerRecord.signature, fixId, title: FIX.title, family: "caching",
      watchPaths: peerWatch, check: peerCheck, result: { passed: true, outputDigest: sha256(JSON.stringify({ command: peerCheck.command, status: "PASS" })) },
    });
    saveImmunity(repos.peer, repairedLock);
    const guardAfterRepair = await runGuard({ repo: repos.peer });
    assert.equal(guardAfterRepair.exitCode, 0);

    // NET-03: the isolated PASS is reported as a positive outcome for the shared fix.
    withStore("peer", (store) => store.mutate({ type: "outcome", id: fixId, outcome: "helped" }));
    const peerOutcomeSync = await syncRepo("peer");
    assert.ok(peerOutcomeSync.ok);
    const peerHelped = withStore("peer", (store) => store.get(fixId).helpedCount ?? 0);
    assert.equal(peerHelped, 1);
    // The origin learns the outcome on its next sync.
    useRepo("origin");
    await syncRepo("origin");
    const originHelpedAfter = withStore("origin", (store) => store.get(fixId).helpedCount ?? 0);
    assert.equal(originHelpedAfter, 1);

    // NET-04: the exception repository enrolls. Its advisory is real, but its code lacks the prerequisite.
    useRepo("exception");
    await cli(runPropagateCommand, ["--repo", repos.exception, "--enable", "--auto-run"]);
    const exceptionRun = await cli(runPropagateCommand, ["--repo", repos.exception, "--json"]);
    const exceptionReport = JSON.parse(exceptionRun.output);
    assert.equal(exceptionReport.added.length, 1, "the similar symptom still produces an advisory");
    assert.equal(exceptionReport.scheduled.explorations[0].status, "NO_DISCOVERY");
    const exceptionSource = readFileSync(join(repos.exception, "src/quote-cache.js"), "utf8");
    const hasInvalidationPath = /\b(invalidate|reset|evict)\s*\(/.test(exceptionSource);
    assert.equal(hasInvalidationPath, false, "the prerequisite (explicit invalidation racing a load) is absent");
    const exceptionBefore = withStore("exception", (store) => store.get(fixId));
    const confidenceBefore = assessApplicability(QUOTE_QUERY, exceptionBefore, { similarity: 0.82 });
    const matchBefore = matchFixToRepository(exceptionBefore, profileRepository(repos.exception));
    withStore("exception", (store) => store.recordTransfer(fixId, "architectural_exception", randomUUID(), "pricing-quotes"));
    const exceptionSync = await syncRepo("exception");
    assert.ok(exceptionSync.ok);
    const exceptionAfter = withStore("exception", (store) => store.get(fixId));
    const confidenceAfter = assessApplicability(QUOTE_QUERY, exceptionAfter, { similarity: 0.82 });
    const matchAfter = matchFixToRepository(exceptionAfter, profileRepository(repos.exception));
    assert.deepEqual(exceptionAfter.transferRejections, { architectural_exception: 1 });
    assert.equal(exceptionAfter.failedCount ?? 0, 0, "a rejected transfer is never counted as a failure");
    assert.equal(exceptionAfter.retiredReason, undefined, "a rejected transfer does not retire the fix");
    assert.equal(server.transferCount(), 1);

    // ===== Healthy repository: negative control =====================================================================
    useRepo("healthy");
    await cli(runPropagateCommand, ["--repo", repos.healthy, "--enable", "--auto-run"]);
    const healthyRun = await cli(runPropagateCommand, ["--repo", repos.healthy, "--json"]);
    const healthyReport = JSON.parse(healthyRun.output);
    assert.equal(healthyRun.code, 0);
    assert.equal(healthyReport.added.length, 0, "the healthy repository receives no network advisory");
    const community = JSON.parse(readFileSync(communityPath, "utf8")).items;
    const healthyProfile = profileRepository(repos.healthy);
    const corpusMatchedItems = community.filter((item) => matchFixToRepository({
      id: item.id, createdAt: item.createdAt, title: item.fix.title, symptom: item.fix.symptom, context: item.fix.context,
      ...(item.fix.rootCause ? { rootCause: item.fix.rootCause } : {}), resolution: item.fix.resolution,
      verification: { check: item.fix.verification.check, outcome: "passed" },
    }, healthyProfile));
    const corpusMatches = corpusMatchedItems.length;

    // ===== NET-05: immunity graph across the four repositories =====================================================
    // One network view: fix aggregates (feedback, transfer rejections) come from the shared feed and are counted once.
    // Protections and discoveries keep their repository identity through repository nodes.
    assert.ok((await syncRepo("origin")).ok, "the origin pulls the current feed, including transfer reports");
    const networkFixes = withStore("origin", (store) => store.list());
    const locks = Object.fromEntries(Object.entries(repos).map(([name, dir]) => [name, loadImmunity(dir)]));
    const discoveriesByRepo = Object.fromEntries(Object.entries(repos).map(([name, dir]) => [name, readDiscoveries(dir)]));
    const base0 = buildImmunityGraph({
      fixes: networkFixes, lock: { schema_version: 2, vaccines: Object.values(locks).flatMap((lock) => lock.vaccines) },
      discoveries: Object.values(discoveriesByRepo).flat(),
    });
    const graph = { nodes: [...base0.nodes], edges: [...base0.edges] };
    for (const [name, lock] of Object.entries(locks)) {
      const repositoryId = `repository:${name}`;
      graph.nodes.push({ id: repositoryId, kind: "repository", label: name, weight: 1 });
      for (const entry of lock.vaccines) graph.edges.push({ from: repositoryId, to: `protection:${entry.digest}`, kind: "protected_by", weight: 1 });
      for (const record of discoveriesByRepo[name]) graph.edges.push({ from: repositoryId, to: `discovery:${record.signature}`, kind: "discovered", weight: 1 });
    }
    const rejectingRepository = withStore("exception", (store) => store.get(fixId).transferRejections?.architectural_exception ?? 0);
    graph.edges.push({ from: "repository:exception", to: `fix:${fixId}`, kind: "transfer_rejected", weight: rejectingRepository });
    const caching = summarizeFamilies(graph).find((item) => item.family === "caching");
    assert.ok(caching, "the canonical caching family exists");
    assert.ok(caching.discoveries >= 1, "repository 1's discovery links to the family");
    assert.ok(caching.protections >= 2, "verified protections from repositories 1 and 2 guard the family");
    assert.ok(caching.verifiedReuse >= 1, "verified outcome from repository 2 strengthens the fix");
    assert.ok(caching.rejectedTransfers >= 1, "repository 3's rejected transfer is attached to the same family");
    const edgeKinds = graph.edges.reduce((counts, item) => ({ ...counts, [item.kind]: (counts[item.kind] ?? 0) + 1 }), {});

    // ===== NET-06: coordinated exploration ledger ===================================================================
    // Repository 1 published its explored schedules under the shared contract. Repository 2 explores the same contract.
    const ledger = new Set(originExplore.result.exploredDigests);
    const baselineStart = performance.now();
    const peerBaseline = await exploreScenario({ repo: repos.peer, scenario: PEER_SCENARIO, seed: ORIGIN_SEED, maxRuns: LEDGER_RUNS, budgetMs: BUDGET_MS });
    const baselineMs = ms(baselineStart);
    const coordinatedStart = performance.now();
    const peerCoordinated = await coordinatedExplore({
      repo: repos.peer, scenario: PEER_SCENARIO, seed: ORIGIN_SEED, maxRuns: LEDGER_RUNS, budgetMs: BUDGET_MS, contract: CONTRACT,
    });
    const coordinatedMs = ms(coordinatedStart);
    // The first digest is the baseline schedule, which runs regardless of the ledger, so exploration runs start at index 1.
    const baselineRuns = peerBaseline.exploredDigests.slice(1);
    const coordinatedRuns = peerCoordinated.result.exploredDigests.slice(1);
    const redundantBaseline = baselineRuns.filter((digest) => ledger.has(digest)).length;
    const redundantCoordinated = coordinatedRuns.filter((digest) => ledger.has(digest)).length;
    assert.ok(redundantBaseline > 0, "without the ledger, repository 2 repeats schedules repository 1 already ran");
    assert.equal(redundantCoordinated, 0, "with the ledger, repository 2 runs no schedule repository 1 already ran");

    const output = {
      schema: "catizen.network-effect-eval-result/v1",
      generatedAt: new Date().toISOString(),
      node: process.version,
      setup: {
        repositories: 4,
        contract: CONTRACT,
        syncServer: "loopback HTTP; apps/api fix-sync parsers and exploration-ledger contract; in-memory storage",
        seeds: { origin: ORIGIN_SEED, cli: CLI_SEED },
        limits: { ledgerRuns: LEDGER_RUNS, cliRuns: CLI_RUNS, budgetMs: BUDGET_MS },
      },
      before: {
        peer: {
          enrolled: peerEnrolledBefore, networkFixes: peerSyncBefore.fixes, advisories: peerAdvisoriesBefore,
          routineGuard: { exitCode: peerRoutineGuardBefore.exitCode, protections: peerRoutineGuardBefore.results.length },
          discoveries: peerDiscoveriesBefore,
          manualSearch: { status: manual.status, runs: manual.runs, runsToDetection: manualFoundAt, durationMs: manualMs },
        },
        exception: { advisories: 0 },
        healthy: { advisories: 0 },
      },
      after: {
        peer: {
          advisories: peerAdvisories.map((item) => ({ fixId: item.fixId, catizen_ops: item.catizen_ops, score: item.score, families: item.families })),
          operators: peerReport.scheduled.operators,
          exploration: { status: peerExploration.status, runs: peerExploration.runs, discoveries: peerExploration.discoveries },
          runsToDetection: automatedFoundAt,
          cliExitCode: peerRun.code,
          publishToCompletionMs: peerRunEnd - publishedAt,
          propagateAndCheckMs: peerRunEnd - peerRunStart,
          guardBeforeRepair: { exitCode: guardBeforeRepair.exitCode, status: guardBeforeRepair.results[0].status },
          guardAfterRepair: { exitCode: guardAfterRepair.exitCode, status: guardAfterRepair.results[0].status },
          outcome: { helped: peerHelped },
        },
        exception: {
          advisories: exceptionReport.added.length,
          exploration: exceptionReport.scheduled.explorations[0].status,
          rejections: exceptionAfter.transferRejections,
          failedCount: exceptionAfter.failedCount ?? 0,
          retired: Boolean(exceptionAfter.retiredReason),
          applicability: { before: round(confidenceBefore.confidence), after: round(confidenceAfter.confidence), catizen_opsBefore: confidenceBefore.catizen_ops, catizen_opsAfter: confidenceAfter.catizen_ops },
          propagationScore: { before: matchBefore?.score ?? null, after: matchAfter?.score ?? null },
          reasonAdded: confidenceAfter.reasons.find((text) => /Did not apply/.test(text)) ?? null,
        },
        healthy: {
          networkAdvisories: healthyReport.added.length,
          corpusCandidates: community.length,
          corpusMatches,
          corpusMatchedFixes: corpusMatchedItems.map((item) => ({ id: item.id, title: item.fix.title, repo: item.repo })),
        },
        origin: { fixId, reproductions: originTests.length, failedBeforeFix: originFailsBefore.flat().filter((code) => code !== 0).length, passedAfterFix: originPassesAfter.flat().filter((code) => code === 0).length, helpedAfterSync: originHelpedAfter },
      },
      graph: {
        nodes: graph.nodes.length,
        edges: graph.edges.length,
        edgeKinds,
        caching,
        linkedUnderOneFamily: caching.discoveries >= 1 && caching.protections >= 2 && caching.rejectedTransfers >= 1,
      },
      ledger: {
        schedulesPublishedByOrigin: ledger.size,
        baselineRuns: baselineRuns.length,
        redundantWithoutLedger: redundantBaseline,
        redundantWithLedger: redundantCoordinated,
        redundantRunsAvoidedPct: round(100 * redundantBaseline / baselineRuns.length),
        baselineMs,
        coordinatedRuns: coordinatedRuns.length,
        coordinatedMs,
        alreadyKnownSignatures: peerCoordinated.coordination.alreadyKnown,
      },
      metrics: {
        detectionRate: { beforeRoutine: 0, beforeManualSearch: 1, afterEnrollment: peerExploration.status === "DISCOVERED" ? 1 : 0, of: 1 },
        falsePositives: { healthyNetworkAdvisories: healthyReport.added.length, healthyCorpusRate: round(corpusMatches / community.length) },
      },
      caveats: [
        "Sync server storage is in memory; the real apps/api routes were not run against PostgreSQL in this harness.",
        "Repair patches are scripted by this file and not produced by a model; the check that gates them is a discovered regression test.",
        "Ledger redundancy is measured with identical seeds and identical operation vocabularies. Different seeds produce disjoint schedule digests by construction.",
        "Latency values are wall-clock on the machine that ran the harness; counts and catizen_opss are deterministic.",
        "The ledger key is a contract id shared by the two repositories; the discover CLI does not yet expose --contract.",
      ],
    };
    writeFileSync(resultsPath, `${JSON.stringify(output, null, 2)}\n`);
    console.log(`network-effect: detection before ${output.metrics.detectionRate.beforeRoutine}/1 routine, ${output.metrics.detectionRate.beforeManualSearch}/1 manual; after ${output.metrics.detectionRate.afterEnrollment}/1 automatic`);
    console.log(`  runs to detection: manual ${manualFoundAt}, automated ${automatedFoundAt} (of ${CLI_RUNS})`);
    console.log(`  peer advisories ${output.before.peer.advisories} -> ${output.after.peer.advisories.length}; exception rejections ${JSON.stringify(output.after.exception.rejections)}`);
    console.log(`  healthy false positives: network ${healthyReport.added.length}, corpus ${corpusMatches}/${community.length}`);
    console.log(`  ledger: redundant without ${redundantBaseline}/${baselineRuns.length} (${output.ledger.redundantRunsAvoidedPct}%), with ${redundantCoordinated}`);
    console.log(`  graph: ${graph.nodes.length} nodes, ${graph.edges.length} edges; caching family ${JSON.stringify(caching)}`);
    console.log(`wrote ${relative(root, resultsPath)}`);
  } finally {
    await server.close();
    for (const key of ["CATIZEN_API_URL", "CATIZEN_API_TOKEN", "CATIZEN_NO_AUTH_FILE", "CATIZEN_FIX_DB", "CATIZEN_CONFIG_DIR"]) delete process.env[key];
    rmSync(base, { recursive: true, force: true });
  }
}

const round = (value) => (typeof value === "number" ? Number(value.toFixed(4)) : value);

await main();
