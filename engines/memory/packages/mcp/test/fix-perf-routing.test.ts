import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { FixRouter } from "../src/fix-routing.ts";
import { searchSavedFixes, type FixSearchInference } from "../src/fix-search.ts";
import { openFixStore, type SavedFix } from "../src/fix-store.ts";
import { configureFixSync } from "../src/fix-sync.ts";
import { fixInstructions, registerFixTools } from "../src/fix-tools.ts";

const fix: SavedFix = {
  id: "fix-1", createdAt: "2026-01-01T00:00:00Z", title: "Cache refresh",
  symptom: "Repeated stale cache reads launch duplicate refresh operations.", context: "A JavaScript cache",
  resolution: "Reuse the pending refresh promise.", verification: { check: "Regression test", outcome: "passed" },
};
function inference(vector: Float32Array, rerank = false) {
  let embeds = 0, reranks = 0;
  const client: FixSearchInference = {
    async embed(texts) { embeds += 1; return { mode: "dense", vectors: texts.map(() => vector), items: [] }; },
    ...(rerank ? { async rerank(_query, docs) { reranks += 1; return docs.map((doc, index) => ({ id: doc.id ?? null, index, score: 0.9, rank: index, provenance: { modelId: "mock" } as never })); } } : {}),
  };
  return { client, counts: () => ({ embeds, reranks }) };
}

test("L0 exact symptom path avoids inference calls", async () => {
  const client = inference(Float32Array.of(1));
  const result = await searchSavedFixes({ symptom: fix.symptom }, [fix], client.client);
  assert.equal(result.search.tier, "L0");
  assert.equal(result.search.reranked, false);
  assert.equal(client.counts().embeds, 0);
});

test("adaptive reranking skips confident L2 and reranks ambiguous L2", async () => {
  const confident = inference(Float32Array.of(1), true);
  const skipped = await searchSavedFixes({ symptom: "A distinct cache refresh remains pending across readers." }, [fix], confident.client, { getVector: () => Float32Array.of(0.9) });
  assert.equal(skipped.search.tier, "L2");
  assert.equal(confident.counts().reranks, 0);

  const other = { ...fix, id: "fix-2", symptom: "Cache reader refresh behavior differs." };
  const ambiguous = inference(Float32Array.of(1), true);
  const triggered = await searchSavedFixes({ symptom: "A different cache reader refresh is delayed." }, [fix, other], ambiguous.client, {
    getVector: () => Float32Array.of(0.81), lexicalIds: [fix.id, other.id],
  });
  assert.equal(triggered.search.tier, "L3");
  assert.equal(ambiguous.counts().reranks, 1);
});

test("store vector cache loads vectors once and serves repeat reads from memory", () => {
  const dir = mkdtempSync(join(tmpdir(), "catizen-vector-cache-"));
  const store = openFixStore(join(dir, "fixes.sqlite"));
  try {
    const saved = store.save(fix, { model: "m", vector: Float32Array.of(0.6, 0.8) });
    const cache = store.getAllVectors("m");
    assert.ok(Math.abs(cache.get(saved.id)![0]! - 0.6) < 1e-6);
    assert.ok(Math.abs(cache.get(saved.id)![1]! - 0.8) < 1e-6);
    cache.set("hot", Float32Array.of(1, 0));
    assert.equal(cache.get("hot")?.[0], 1);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("router uses expected benefit and EWMA outcomes", () => {
  const router = new FixRouter({ matchProbability: 0.2, lookupMs: 100, agentMs: 1000, reuseMs: 100, missMs: 50, alpha: 0.5 });
  assert.equal(router.benefit(), 0.2 * 900 - 100 - 0.8 * 50);
  assert.equal(router.shouldSearchRemote("short"), false);
  router.recordLookup(3000, false);
  assert.ok(router.benefit() < 0);
  assert.equal(router.shouldSearchRemote("A longer symptom query"), false);
});

async function withTools(env: Record<string, string | undefined>, run: (client: Client) => Promise<void>) {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(env)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  const server = new McpServer({ name: "perf-routing-test", version: "1" }, { instructions: fixInstructions });
  const close = registerFixTools(server);
  server.server.onclose = close;
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "perf-routing-test-client", version: "1" });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    await run(client);
  } finally {
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
    for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}

test("remote SIE timeout returns a non-error fallback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catizen-timeout-"));
  const api = createServer(() => {});
  await new Promise<void>(resolve => api.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  const db = join(dir, "fixes.sqlite");
  const store = openFixStore(db);
  store.save(fix);
  store.close();
  try {
  await withTools({ CATIZEN_FIX_DB: db, SIE_BASE_URL: baseUrl, SIE_API_KEY: "test", SIE_EMBED_MODEL: "mock", CATIZEN_SEARCH_TIMEOUT_MS: "30", CATIZEN_API_URL: undefined, CATIZEN_API_TOKEN: undefined, CATIZEN_NO_AUTH_FILE: "1" }, async client => {
      const response = await client.callTool({ name: "search_fixes", arguments: { symptom: "A different cache refresh operation remains unexpectedly pending." } });
      assert.equal(response.isError, false);
      assert.equal((response.structuredContent as { fallback: string }).fallback, "TIMEOUT");
      assert.equal((response.structuredContent as { action: string }).action, "CONTINUE_WITHOUT_CATIZEN");
    });
  } finally { api.closeAllConnections(); await new Promise<void>(resolve => api.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); }
});

test("local exact hit returns without waiting for background team sync", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catizen-local-first-"));
  const api = createServer(() => {});
  await new Promise<void>(resolve => api.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  const db = join(dir, "fixes.sqlite");
  const namespaceConfig = configureFixSync({ CATIZEN_API_URL: baseUrl, CATIZEN_API_TOKEN: "test" })!;
  const store = openFixStore(`${db}.team-${namespaceConfig.namespace}`, true);
  store.save(fix);
  store.close();
  try {
    await withTools({ CATIZEN_FIX_DB: db, CATIZEN_API_URL: baseUrl, CATIZEN_API_TOKEN: "test", SIE_BASE_URL: undefined, SIE_API_KEY: undefined, SIE_EMBED_MODEL: undefined }, async client => {
      const started = performance.now();
      const response = await client.callTool({ name: "search_fixes", arguments: { symptom: fix.symptom } });
      assert.ok(performance.now() - started < 500);
      assert.equal((response.structuredContent as { search: { tier: string } }).search.tier, "L0");
    });
  } finally { api.closeAllConnections(); await new Promise<void>(resolve => api.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); }
});

test("maxSyncEmbed bounds cold-store embedding and prioritizes lexical shortlist candidates", async () => {
  const target: SavedFix = {
    id: "fix-target",
    createdAt: "2026-01-01T00:00:00Z",
    title: "Reject negative axios timeout",
    symptom: "Axios request with negative timeout crashes Node with RangeError",
    context: "Node.js axios HTTP client",
    resolution: "Validate timeout >= 0 before creating the timer.",
    verification: { check: "unit test", outcome: "passed" },
  };
  const corpus: SavedFix[] = [
    target,
    ...Array.from({ length: 60 }, (_, i) => ({
      ...fix,
      id: `fix-filler-${i}`,
      title: `Filler issue ${i}`,
      symptom: `Unrelated background worker failure ${i}`,
    })),
  ];
  let embeddedDocCount = 0;
  const mock: FixSearchInference = {
    async embed(texts, _mode, opts) {
      if (!opts?.isQuery) embeddedDocCount += texts.length;
      return {
        mode: "dense",
        vectors: texts.map(t => /axios/i.test(t) ? Float32Array.of(1, 0) : Float32Array.of(0, 1)),
        items: [],
      };
    },
  };
  const stored = new Map<string, Float32Array>();
  const res = await searchSavedFixes(
    { symptom: "Passing timeout -1 to axios throws RangeError" },
    corpus,
    mock,
    {
      lexicalIds: ["fix-target"],
      maxSyncEmbed: 10,
      getVector: id => stored.get(id),
      putVector: (id, vec) => { stored.set(id, vec); },
    },
  );
  assert.equal(embeddedDocCount, 10);
  assert.equal(stored.size, 10);
  assert.equal(res.status, "CANDIDATES");
  assert.equal(res.candidates[0]?.id, "fix-target");
});

