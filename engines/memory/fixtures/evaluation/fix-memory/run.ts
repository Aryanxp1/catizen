import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInferenceClient, loadInferenceConfig } from "../../../packages/inference/src/index.ts";
import { openFixStore } from "../../../packages/mcp/src/fix-store.ts";
import { fixDocument, searchSavedFixes } from "../../../packages/mcp/src/fix-search.ts";
import { generateCorpus, type LabeledQuery } from "./corpus.ts";

const baseUrl = process.env.SIE_BASE_URL ?? "http://127.0.0.1:18080";
const embedModel = process.env.SIE_EMBED_MODEL ?? "sentence-transformers/all-MiniLM-L6-v2";
const rerankModel = process.env.SIE_RERANK_MODEL ?? "cross-encoder/ms-marco-MiniLM-L-6-v2";
const config = loadInferenceConfig({
  ...process.env,
  SIE_BASE_URL: baseUrl,
  SIE_EMBED_MODEL: embedModel,
  SIE_EXTRACT_MODEL: process.env.SIE_EXTRACT_MODEL ?? embedModel,
  SIE_RERANK_MODEL: rerankModel,
  SIE_CACHE: "true",
});
const client = await createInferenceClient({ config, verifyModels: false });
const temp = await mkdtemp(join(tmpdir(), "catizen-fix-memory-"));
const store = openFixStore(join(temp, "fixes.sqlite"));

function percentile(values: number[], fraction: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ?? 0;
}

async function timed<T>(run: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const start = performance.now();
  const value = await run();
  return { value, ms: performance.now() - start };
}

function evaluate(rows: Array<{ query: LabeledQuery; candidates: Array<{ id: string; title: string; similarity: number; rerankScore: number | null }> }>, targets: Map<string, string>) {
  const positives = rows.filter(({ query }) => query.expected === "MATCH");
  const negatives = rows.filter(({ query }) => query.expected === "NO_MATCH");
  const rank = (query: LabeledQuery, candidates: Array<{ id: string }>) => {
    const targetId = query.target ? targets.get(query.target) : undefined;
    return targetId ? candidates.findIndex(candidate => candidate.id === targetId) : -1;
  };
  const reciprocalRanks = positives.map(({ query, candidates }) => {
    const index = rank(query, candidates);
    return index < 0 ? 0 : 1 / (index + 1);
  });
  return {
    positiveQueries: positives.length,
    negativeQueries: negatives.length,
    recallAt1: positives.filter(({ query, candidates }) => rank(query, candidates) === 0).length / positives.length,
    recallAt3: positives.filter(({ query, candidates }) => rank(query, candidates) >= 0 && rank(query, candidates) < 3).length / positives.length,
    mrr: reciprocalRanks.reduce((sum, value) => sum + value, 0) / positives.length,
    distractorFalsePositives: negatives.filter(({ candidates }) => candidates.length > 0).length,
    distractorFalsePositiveRate: negatives.length ? negatives.filter(({ candidates }) => candidates.length > 0).length / negatives.length : 0,
    perQuery: rows.map(({ query, candidates }) => ({
      id: query.id,
      expected: query.expected,
      target: query.target ? targets.get(query.target) : null,
      returned: candidates.map(({ id, title, similarity, rerankScore }) => ({ id, title, similarity, rerankScore })),
      targetRank: rank(query, candidates) < 0 ? null : rank(query, candidates) + 1,
      outcome: query.expected === "MATCH"
        ? (rank(query, candidates) < 0 ? "MISS" : "HIT")
        : (candidates.length ? "FALSE_POSITIVE" : "CORRECT_NO_MATCH"),
    })),
  };
}

try {
  const { fixes, keys, queries } = generateCorpus(600);
  const expectedFamilies = ["async-concurrency", "auth-session", "db-transaction", "resource-lifecycle", "serialization-parsing", "build-config"];
  if (fixes.length !== 600 || queries.length !== 36 || queries.filter(query => query.expected === "MATCH").length !== 24 || queries.filter(query => query.expected === "NO_MATCH").length !== 12) {
    throw new Error("Benchmark corpus shape changed; review the frozen evaluation labels before measuring");
  }
  if (expectedFamilies.some(family => queries.filter(query => query.expected === "MATCH" && query.family === family).length !== 4) ||
      queries.some(query => query.target !== undefined && !keys.has(query.target))) {
    throw new Error("Benchmark query family counts or planted targets are invalid");
  }
  const targetIds = new Map<string, string>();
  const all = new Array<ReturnType<typeof store.list>[number]>();
  for (const [index, fix] of fixes.entries()) {
    const { id } = store.save(fix);
    all.push(store.get(id)!);
    for (const [key, fixIndex] of keys) if (fixIndex === index) targetIds.set(key, id);
  }

  const warmStart = performance.now();
  const batch = await client.embed(all.map(fixDocument), "dense", { isQuery: false });
  if (batch.vectors.length !== all.length) throw new Error(`Expected 600 vectors, received ${batch.vectors.length}`);
  for (const [index, vector] of batch.vectors.entries()) {
    store.putVector(all[index]!.id, batch.items[index]!.provenance.modelId, vector);
  }
  const indexWarmupMs = performance.now() - warmStart;
  const saved = store.list();

  async function runMode(rerank: boolean) {
    const rows: Array<{ query: LabeledQuery; candidates: Array<{ id: string; title: string; similarity: number; rerankScore: number | null }> }> = [];
    const latencies: number[] = [];
    for (const query of queries) {
      const run = await timed(() => searchSavedFixes(query, saved, client, {
        model: config.models.embed,
        rerank,
        lexicalIds: store.lexical(`${query.symptom} ${query.context} ${query.rootCause ?? ""}`),
        getVector: id => store.getVector(id, config.models.embed),
      }));
      latencies.push(run.ms);
      rows.push({ query, candidates: run.value.candidates.map(({ id, title, similarity, rerankScore }) => ({ id, title, similarity, rerankScore })) });
    }
    return {
      metrics: evaluate(rows, targetIds),
      latencyMs: { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95) },
    };
  }

  // First pass measures uncached query embeddings; repeat pass exercises the warmed SIE query cache.
  const cold = await runMode(true);
  const warm = await runMode(true);
  const denseOnly = await runMode(false);
  const result = {
    schemaVersion: 1,
    measuredAt: new Date().toISOString(),
    corpus: { fixes: fixes.length, queries: queries.length, positives: queries.filter(q => q.expected === "MATCH").length, negatives: queries.filter(q => q.expected === "NO_MATCH").length },
    sie: {
      baseUrl: config.baseUrl,
      embedModel: config.models.embed,
      rerankModel: config.models.rerank,
      maxBatchSize: config.maxBatchSize,
      maxInflight: config.maxInflight,
      cacheEnabled: config.cacheEnabled,
      embedDimensions: batch.vectors[0]?.length ?? 0,
      embeddingWarmupMs: indexWarmupMs,
      embeddingRequests: (() => {
        const calls = Array.from({ length: Math.ceil(batch.items.length / config.maxBatchSize) }, (_, index) => batch.items[index * config.maxBatchSize]!).filter(item => !item.provenance.cacheHit);
        const latencies = calls.map(item => item.provenance.latencyMs);
        return { documents: batch.items.length, providerCalls: calls.length, cacheHits: batch.items.filter(item => item.provenance.cacheHit).length, requestLatencyMs: { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95) } };
      })(),
    },
    coldHybridRerank: { metrics: cold.metrics, latencyMs: cold.latencyMs },
    warmHybridRerank: { metrics: warm.metrics, latencyMs: warm.latencyMs },
    warmDenseOnly: { metrics: denseOnly.metrics, latencyMs: denseOnly.latencyMs },
    caveat: "Cold means first query-embedding pass after document index warm-up; warm repeats the same queries with SIE embedding cache hits. Reranker requests still run on each pass.",
  };
  const output = process.argv[2] ? fileURLToPath(new URL(process.argv[2], `file://${process.cwd()}/`)) : fileURLToPath(new URL("./results.json", import.meta.url));
  await writeFile(output, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result, null, 2));
} finally {
  store.close();
  await client.close();
  await rm(temp, { recursive: true, force: true });
}
