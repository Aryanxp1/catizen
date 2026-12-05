// Retrieval ablation for the vaccine -> repository direction (G2).
// Usage: node fixtures/evaluation/retrieval/run.ts '{"<pair id>":"<local clone path>",...}' > results.json
//
// Arms: B-lexical       = BM25 only (no inference client);
//       C-dense-norerank = BM25 + SIE dense, reciprocal rank fusion;
//       C-full           = BM25 + SIE dense, reciprocal rank fusion, SIE cross-encoder rerank of the top 20.
//
// Cache isolation: every (pair, arm) that uses SIE gets its own fresh InferenceClient with its own content
// cache. Its cold pass runs first; its warm pass then runs on that same client and cache, so a warm cache
// hit can only come from that arm's own cold pass. Client creation (model verification) happens before the
// timers start and is excluded from wall times. Nothing is shared across pairs or arms.
//
// The content cache is raised from the 2,048-entry default to CONTENT_CACHE_ENTRIES because the swr snapshot
// has 3,721 chunks. The default FIFO cache would evict early embeddings before the warm pass could reuse them.
// The client does not cache rerank results, so warm C-full still makes one SIE rerank call per pair.
// Server-side model state is loaded once by an untimed warm-up request before the matrix runs.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { matchVaccineToRepository } from "../../../packages/engine/src/match/index.ts";
import type { MatchInferenceDriver, MatchResult } from "../../../packages/engine/src/match/types.ts";
import { indexRepository } from "../../../packages/indexer/src/index.ts";
import {
  createInferenceClient,
  loadInferenceConfig,
  MemoryInferenceCache,
  type BudgetStatus,
  type InferenceCache,
  type InferenceClient,
} from "../../../packages/inference/src/index.ts";
import { parseManifest } from "../../../packages/protocol/src/index.ts";

const CONTENT_CACHE_ENTRIES = 8_192;
const PASSES = ["cold", "warm"] as const;
type Pass = (typeof PASSES)[number];

const ARMS = {
  "B-lexical": { dense: false, rerank: false },
  "C-dense-norerank": { dense: true, rerank: false },
  "C-full": { dense: true, rerank: true },
} as const;
type Arm = keyof typeof ARMS;

type Row = Record<string, any>;

const root = resolve(import.meta.dirname, "../../..");
const spec = JSON.parse(await readFile(resolve(import.meta.dirname, "cases.json"), "utf8"));
const clones: Record<string, string> = JSON.parse(process.argv[2] ?? "{}");
const config = loadInferenceConfig();

/** Counts content-cache lookups. Each miss is a text that is sent to SIE for embedding. */
class CountingCache implements InferenceCache {
  private readonly inner = new MemoryInferenceCache(CONTENT_CACHE_ENTRIES);
  hits = 0;
  misses = 0;
  get(key: string): unknown {
    const value = this.inner.get(key);
    if (value === undefined) this.misses += 1;
    else this.hits += 1;
    return value;
  }
  set(key: string, value: unknown): void {
    this.inner.set(key, value);
  }
}

interface SieCalls {
  embedCalls: number;
  embedTexts: number;
  rerankCalls: number;
  rerankDocs: number;
}

const zeroCalls = (): SieCalls => ({ embedCalls: 0, embedTexts: 0, rerankCalls: 0, rerankDocs: 0 });

function instrument(client: InferenceClient, calls: SieCalls): MatchInferenceDriver {
  return {
    embed: async (texts, mode, options) => {
      calls.embedCalls += 1;
      calls.embedTexts += texts.length;
      return client.embed(texts, mode, options);
    },
    rerank: async (query, docs, options) => {
      calls.rerankCalls += 1;
      calls.rerankDocs += docs.length;
      return client.rerank(query, docs, options);
    },
  };
}

function metrics(ranked: readonly string[], relevant: readonly string[]) {
  const first = ranked.findIndex((path) => relevant.includes(path));
  return {
    firstRelevantRank: first < 0 ? null : first + 1,
    hitAt1: first === 0,
    hitAt5: first >= 0 && first < 5,
    reciprocalRank: first < 0 ? 0 : 1 / (first + 1),
  };
}

// Untimed warm-up: loads the configured SIE models so the first matrix row is not a server-side cold start.
const warmupStarted = performance.now();
const warmupClient = await createInferenceClient({ config });
await warmupClient.embed(["warm-up"], "dense", { isQuery: true });
await warmupClient.rerank("warm-up", [{ id: "warm-up", text: "warm-up" }]);
await warmupClient.close();
const warmupMs = Math.round(performance.now() - warmupStarted);

const runs: Row[] = [];
const budgets: BudgetStatus[] = [];

for (const pair of spec.pairs) {
  const repoPath = clones[pair.id];
  if (!repoPath) {
    for (const arm of Object.keys(ARMS)) for (const pass of PASSES) {
      runs.push({ pair: pair.id, split: pair.split, arm, cache: pass, status: "SKIPPED", reason: "NO_LOCAL_CLONE" });
    }
    continue;
  }
  const manifest = parseManifest(JSON.parse(await readFile(resolve(root, pair.vaccine), "utf8")));
  const snapshot = indexRepository({ repoPath, revision: pair.revision });
  // A labelled file that the indexer excluded can never be ranked, so the pair cannot measure retrieval.
  const indexedPaths = new Set(snapshot.chunks.map((chunk) => chunk.path));
  const corpus = {
    indexedFiles: indexedPaths.size,
    excludedByReason: snapshot.coverage.excludedByReason,
    relevantMissing: (pair.relevant as string[]).filter((path) => !indexedPaths.has(path)),
  };

  for (const arm of Object.keys(ARMS) as Arm[]) {
    const def = ARMS[arm];
    const base = { pair: pair.id, split: pair.split, arm, commit: snapshot.commit, chunks: snapshot.chunks.length, corpus };

    // B-lexical never touches SIE, so it needs no client and has no cache to confound.
    if (!def.dense) {
      let coldIds: string[] | undefined;
      for (const pass of PASSES) {
        const started = performance.now();
        let result: MatchResult;
        try {
          result = await matchVaccineToRepository({ manifest, snapshot, options: { rerank: false, limits: spec.limits } });
        } catch (error) {
          runs.push({ ...base, cache: pass, status: "ERROR", error: `${(error as Error).name}: ${(error as Error).message.slice(0, 200)}` });
          continue;
        }
        const ids = result.candidates.map((candidate) => candidate.id);
        const row: Row = {
          ...base, cache: pass, status: "OK", ...metrics(result.candidates.map((c) => c.chunk?.path ?? ""), pair.relevant),
          top5: result.shortlist.map((candidate) => `${candidate.chunk?.path}:${candidate.chunk?.startLine}`),
          candidates: result.candidates.length, wallMs: Math.round(performance.now() - started),
          calls: zeroCalls(), cacheLookups: null,
        };
        if (pass === "cold") coldIds = ids;
        else row.sameRankingAsCold = JSON.stringify(ids) === JSON.stringify(coldIds);
        runs.push(row);
      }
      continue;
    }

    // SIE arms: fresh client and fresh content cache per (pair, arm); cold then warm on the same instance.
    let client: InferenceClient;
    const cache = new CountingCache();
    try {
      client = await createInferenceClient({ config, cache });
    } catch (error) {
      for (const pass of PASSES) {
        runs.push({ ...base, cache: pass, status: "ERROR", error: `${(error as Error).name}: ${(error as Error).message.slice(0, 200)}` });
      }
      continue;
    }
    const calls = zeroCalls();
    const inference = instrument(client, calls);
    let coldIds: string[] | undefined;
    try {
      for (const pass of PASSES) {
        const before = { ...calls };
        const hitsBefore = cache.hits;
        const missesBefore = cache.misses;
        const started = performance.now();
        let result: MatchResult;
        try {
          result = await matchVaccineToRepository({
            manifest, snapshot, inference, options: { rerank: def.rerank, limits: spec.limits },
          });
        } catch (error) {
          runs.push({ ...base, cache: pass, status: "ERROR", error: `${(error as Error).name}: ${(error as Error).message.slice(0, 200)}` });
          continue;
        }
        const wallMs = Math.round(performance.now() - started);
        const ids = result.candidates.map((candidate) => candidate.id);
        const row: Row = {
          ...base, cache: pass, status: "OK", ...metrics(result.candidates.map((c) => c.chunk?.path ?? ""), pair.relevant),
          top5: result.shortlist.map((candidate) => `${candidate.chunk?.path}:${candidate.chunk?.startLine}`),
          candidates: result.candidates.length, wallMs,
          calls: {
            embedCalls: calls.embedCalls - before.embedCalls,
            embedTexts: calls.embedTexts - before.embedTexts,
            rerankCalls: calls.rerankCalls - before.rerankCalls,
            rerankDocs: calls.rerankDocs - before.rerankDocs,
          },
          cacheLookups: { hits: cache.hits - hitsBefore, misses: cache.misses - missesBefore },
        };
        if (pass === "cold") coldIds = ids;
        else row.sameRankingAsCold = JSON.stringify(ids) === JSON.stringify(coldIds);
        runs.push(row);
      }
    } finally {
      budgets.push(client.budgetStatus());
      await client.close();
    }
  }
}

function quality(scored: Row[]) {
  const n = scored.length;
  return {
    pairs: n,
    recallAt1: `${scored.filter((run) => run.hitAt1).length}/${n}`,
    recallAt5: `${scored.filter((run) => run.hitAt5).length}/${n}`,
    mrr: n ? Number((scored.reduce((sum, run) => sum + run.reciprocalRank, 0) / n).toFixed(3)) : null,
  };
}

const summary: Record<string, unknown> = {};
for (const arm of Object.keys(ARMS)) {
  const perPass: Record<string, unknown> = {};
  for (const pass of PASSES) {
    const scored = runs.filter((run) => run.arm === arm && run.cache === pass && run.status === "OK");
    const errors = runs.filter((run) => run.arm === arm && run.cache === pass && run.status === "ERROR").length;
    const n = scored.length;
    const totalWallMs = scored.reduce((sum, run) => sum + run.wallMs, 0);
    perPass[pass] = {
      errors,
      ...quality(scored),
      // Pairs whose every labelled file is in the indexed corpus. Excludes held-out Qyu (see caveats).
      scorable: quality(scored.filter((run) => run.corpus.relevantMissing.length === 0)),
      totalWallMs,
      // Texts actually sent to SIE for embedding (content-cache misses), not logical driver calls.
      sieEmbedTextsSent: scored.reduce((sum, run) => sum + (run.cacheLookups?.misses ?? 0), 0),
      sieRerankDocs: scored.reduce((sum, run) => sum + run.calls.rerankDocs, 0),
    };
  }
  summary[arm] = perPass;
}

const budget = {
  maxCredits: null,
  settledCredits: budgets.reduce((sum, status) => sum + status.settledCredits, 0),
  unknownUsageRequests: budgets.reduce((sum, status) => sum + status.unknownUsageRequests, 0),
  remainingCredits: null,
  exhausted: budgets.some((status) => status.exhausted),
};

console.log(JSON.stringify({
  frozen: spec.frozen,
  labeling: spec.labeling,
  limits: spec.limits,
  models: { embed: config.models.embed, rerank: config.models.rerank },
  sie: { baseUrl: config.baseUrl, cacheEnabled: config.cacheEnabled, maxBatchSize: config.maxBatchSize },
  isolation: {
    clients: "one fresh InferenceClient per (pair, SIE arm); none shared across pairs or arms",
    contentCache: `MemoryInferenceCache(${CONTENT_CACHE_ENTRIES}), FIFO eviction, one instance per client`,
    passes: "cold then warm on the same client; warm hits can only come from that arm's own cold pass",
    excludedFromWallMs: "client creation and model verification, index building, and the untimed server warm-up",
    serverWarmupMs: warmupMs,
    rerankCache: "not cached by the client: warm C-full still issues one rerank call per pair",
    cacheLookups: "hits and misses are content-cache lookups; each pass looks up 1 query text plus every document text; misses are the texts sent to SIE",
  },
  budget,
  note: "Wall times are per (pair, arm, pass) and include SIE round trips; server-side caching of SIE itself, if any, is not controlled.",
  summary,
  runs,
}, null, 2));
