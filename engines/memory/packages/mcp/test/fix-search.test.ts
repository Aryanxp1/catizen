import assert from "node:assert/strict";
import { test } from "node:test";
import { InferenceClient, loadInferenceConfig, type SIETransport } from "@catizen/inference";
import {
  cosineSimilarity,
  fixDocument,
  normalized,
  searchSavedFixes,
  type FixSearchInference,
  type SearchableFix,
} from "../src/fix-search.ts";
import { compareKnownResolutions } from "../src/fix-mechanism.ts";
import type { SavedFix } from "../src/fix-store.ts";

const baseFix: SavedFix = {
  id: "test-a",
  createdAt: "2026-12-02T00:00:00Z",
  title: "Queue cancellation",
  symptom: "An already-aborted task stays pending.",
  context: "A JavaScript job queue",
  resolution: "Reject the promise before adding the task to the queue.",
  verification: { check: "A local regression test", outcome: "passed" },
};

function makeFix(overrides: Partial<SearchableFix> & { id: string }): SearchableFix {
  return {
    ...baseFix,
    ...overrides,
  };
}

function makeInference(
  vectorsByText: ReadonlyMap<string, Float32Array>,
  rerankScores?: ReadonlyMap<string, number>,
): {
  driver: FixSearchInference;
  embedCalls: Array<{ texts: readonly string[]; isQuery: boolean | undefined }>;
  rerankCalls: Array<{ query: string; docs: ReadonlyArray<{ id?: string; text: string }> }>;
} {
  const embedCalls: Array<{ texts: readonly string[]; isQuery: boolean | undefined }> = [];
  const rerankCalls: Array<{ query: string; docs: ReadonlyArray<{ id?: string; text: string }> }> = [];
  const driver: FixSearchInference = {
    async embed(texts, mode, options) {
      assert.equal(mode, "dense");
      embedCalls.push({ texts, isQuery: options?.isQuery });
      const vectors = texts.map((text) => {
        const vec = vectorsByText.get(text);
        if (vec === undefined) throw new Error(`Unexpected text passed to embed: ${text}`);
        return vec;
      });
      return { mode, vectors, items: [] };
    },
    ...(rerankScores === undefined
      ? {}
      : {
          async rerank(query, docs) {
            rerankCalls.push({ query, docs });
            return docs.map((doc, index) => {
              const id = doc.id ?? `doc-${index}`;
              const score = rerankScores.get(id);
              if (score === undefined) throw new Error(`Missing mock rerank score for ${id}`);
              return {
                index,
                id,
                score,
                rank: index,
                provenance: {
                  provider: "sie",
                  operation: "rerank",
                  modelId: "mock-reranker",
                  latencyMs: 1,
                  requestId: "req-rerank",
                  inputDigest: "0".repeat(64),
                  usage: null,
                  cacheHit: false,
                  attempts: 1,
                },
              };
            });
          },
        }),
  };
  return { driver, embedCalls, rerankCalls };
}

test("fixDocument, normalized, and cosineSimilarity support save-time checks and guard bad vectors", () => {
  const withRootCause: SearchableFix = {
    ...baseFix,
    rootCause: "Abort signal was only checked after enqueueing.",
  };
  assert.equal(
    fixDocument(baseFix),
    `${baseFix.title}\n${baseFix.symptom}\n${baseFix.context}`,
  );
  assert.equal(
    fixDocument(withRootCause),
    `${baseFix.title}\n${baseFix.symptom}\n${baseFix.context}\n${withRootCause.rootCause}`,
  );
  assert.equal(
    fixDocument({ ...baseFix, rootCause: "   " }),
    fixDocument(baseFix),
  );
  assert.ok(!fixDocument(withRootCause).includes(baseFix.resolution));
  assert.ok(!fixDocument(withRootCause).includes(baseFix.verification.check));

  const unit = normalized(Float32Array.of(3, 4));
  assert.ok(unit instanceof Float32Array);
  assert.ok(Math.abs(unit[0]! - 0.6) < 1e-6);
  assert.ok(Math.abs(unit[1]! - 0.8) < 1e-6);

  assert.ok(Math.abs(cosineSimilarity(Float32Array.of(3, 4), Float32Array.of(6, 8)) - 1) < 1e-6);
  assert.ok(Math.abs(cosineSimilarity(Float32Array.of(1, 0), Float32Array.of(0, 1))) < 1e-6);

  assert.throws(() => normalized(Float32Array.of()), /unusable embedding/);
  assert.throws(() => normalized(Float32Array.of(0, 0)), /unusable embedding/);
  assert.throws(() => normalized(Float32Array.of(Number.NaN, 1)), /unusable embedding/);
  assert.throws(() => normalized(Float32Array.of(Number.POSITIVE_INFINITY, 1)), /unusable embedding/);
  assert.throws(
    () => cosineSimilarity(Float32Array.of(1, 0), Float32Array.of(1, 0, 0)),
    /inconsistent embedding dimensions/,
  );
  assert.throws(
    () => cosineSimilarity(Float32Array.of(0, 0), Float32Array.of(1, 0)),
    /unusable embedding/,
  );
  assert.throws(
    () => cosineSimilarity(Float32Array.of(Number.NaN, 1), Float32Array.of(1, 0)),
    /unusable embedding/,
  );
});

test("semantic search returns relevant resolutions and only sends bug summaries (with optional rootCause) to SIE", async () => {
  const cancellation = makeFix({
    id: "test-a",
    rootCause: "Aborted signals were ignored before queueing.",
  });
  const unrelated = makeFix({
    id: "test-b",
    title: "PDF spacing",
    symptom: "Headers overlap in a report",
    context: "PDF printer",
    resolution: "Adjust print CSS page margins.",
    verification: { check: "Rendered report check", outcome: "passed" },
  });
  const query = { symptom: "Adding a previously cancelled job leaves it unresolved." };
  const vectors = new Map<string, Float32Array>([
    [query.symptom, Float32Array.of(1, 0)],
    [fixDocument(cancellation), Float32Array.of(3, 1)],
    [fixDocument(unrelated), Float32Array.of(1, 3)],
  ]);
  const { driver, embedCalls } = makeInference(vectors);

  const result = await searchSavedFixes(query, [cancellation, unrelated], driver, {
    model: "test-minilm",
  });
  assert.equal(result.status, "CANDIDATES");
  assert.equal(result.search.model, "test-minilm");
  assert.equal(result.search.reranked, false);
  assert.deepEqual(
    result.candidates.map((candidate) => [candidate.id, candidate.resolution, candidate.verificationSource]),
    [[cancellation.id, cancellation.resolution, "agent-reported"]],
  );
  const allSentTexts = embedCalls.flatMap((call) => call.texts);
  assert.ok(allSentTexts.includes(fixDocument(cancellation)));
  assert.ok(allSentTexts.every((text) => !text.includes(cancellation.resolution)));
  assert.ok(allSentTexts.every((text) => !text.includes(cancellation.verification.check)));
});

test("below-threshold scores are a miss, cross-domain matches above 0.50 qualify, and invalid embeddings fail", async () => {
  const query = { symptom: "A PDF export changes line spacing." };
  const doc = fixDocument(baseFix);
  const singleVectorDriver = (vector: Float32Array): FixSearchInference => ({
    async embed(texts) {
      return {
        mode: "dense",
        vectors: texts.map((text) => (text === query.symptom ? Float32Array.of(1, 0) : vector)),
        items: [],
      };
    },
  });

  assert.deepEqual((await searchSavedFixes(query, [baseFix], singleVectorDriver(Float32Array.of(0, 1)))).candidates, []);
  assert.deepEqual(
    (await searchSavedFixes(query, [baseFix], singleVectorDriver(Float32Array.of(0.49, Math.sqrt(1 - 0.49 ** 2))))).candidates,
    [],
  );
  const crossDomain = await searchSavedFixes(
    query,
    [baseFix],
    singleVectorDriver(Float32Array.of(0.55, Math.sqrt(1 - 0.55 ** 2))),
  );
  assert.equal(crossDomain.status, "CANDIDATES");
  assert.equal(crossDomain.candidates.length, 1);
  assert.equal(crossDomain.candidates[0]?.lexicalRank, null);
  await assert.rejects(
    searchSavedFixes(query, [baseFix], singleVectorDriver(Float32Array.of(0, 0))),
    /unusable embedding/,
  );
  await assert.rejects(
    searchSavedFixes(query, [baseFix], singleVectorDriver(Float32Array.of(1, 0, 0))),
    /inconsistent embedding dimensions/,
  );
  assert.ok(doc.length > 0);
});

test("caches normalized Float32Array vectors keyed by id so warm searches embed only the query, and bounds batches via client", async () => {
  const fixA = makeFix({ id: "fix-a", title: "Alpha" });
  const fixB = makeFix({ id: "fix-b", title: "Beta" });
  const fixC = makeFix({ id: "fix-c", title: "Gamma" });
  const query = { symptom: "Queue ignores aborted signal" };

  const store = new Map<string, Float32Array>();
  const vectors = new Map<string, Float32Array>([
    [query.symptom, Float32Array.of(1, 0)],
    [fixDocument(fixA), Float32Array.of(3, 4)],
    [fixDocument(fixB), Float32Array.of(0, 5)],
    [fixDocument(fixC), Float32Array.of(4, 3)],
  ]);

  const cold = makeInference(vectors);
  const coldResult = await searchSavedFixes(query, [fixA, fixB], cold.driver, {
    getVector: (id) => store.get(id),
    putVector: (id, vec) => {
      store.set(id, vec);
    },
  });
  assert.equal(coldResult.candidates.map((c) => c.id).join(","), "fix-a");
  assert.equal(cold.embedCalls.length, 2);
  assert.ok(store.get("fix-a") instanceof Float32Array);
  assert.ok(Math.abs(store.get("fix-a")![0]! - 0.6) < 1e-6);

  // Warm search: all fixes cached -> embeds ONLY the query text
  const warm = makeInference(new Map([[query.symptom, Float32Array.of(1, 0)]]));
  const warmResult = await searchSavedFixes(query, [fixA, fixB], warm.driver, {
    getVector: (id) => store.get(id),
    putVector: (id, vec) => {
      store.set(id, vec);
    },
  });
  assert.equal(warm.embedCalls.length, 1);
  assert.deepEqual(warm.embedCalls[0]?.texts, [query.symptom]);
  assert.equal(warm.embedCalls[0]?.isQuery, true);
  assert.equal(warmResult.candidates[0]?.id, "fix-a");

  // Stale/wrong-dimension cached vector is safely re-embedded instead of corrupting cosine
  store.set("fix-a", Float32Array.of(1, 0, 0));
  const healed = makeInference(
    new Map([
      [query.symptom, Float32Array.of(1, 0)],
      [fixDocument(fixA), Float32Array.of(3, 4)],
    ]),
  );
  const healedResult = await searchSavedFixes(query, [fixA, fixB], healed.driver, {
    getVector: (id) => store.get(id),
    putVector: (id, vec) => {
      store.set(id, vec);
    },
  });
  assert.equal(healed.embedCalls.length, 2);
  assert.deepEqual(healed.embedCalls[1]?.texts, [fixDocument(fixA)]);
  assert.equal(store.get("fix-a")?.length, 2);
  assert.equal(healedResult.candidates[0]?.id, "fix-a");

  // Verify InferenceClient bounds batches using SIE_MAX_BATCH=2
  const encodeBatchSizes: number[] = [];
  const transport: SIETransport = {
    async encode(model, items) {
      encodeBatchSizes.push(items.length);
      return items.map((item) => ({
        ...(item.id === undefined ? {} : { id: item.id }),
        model,
        dense: Float32Array.of(1, 0),
        request: { id: "req-batch" },
      }));
    },
    async score() {
      throw new Error("unused");
    },
    async extract() {
      throw new Error("unused");
    },
  };
  const client = new InferenceClient({
    config: loadInferenceConfig({
      SIE_BASE_URL: "http://127.0.0.1:18080",
      SIE_EMBED_MODEL: "minilm",
      SIE_MAX_BATCH: "2",
    }, { embedOnly: true }),
    transport,
  });
  try {
    const batchResult = await searchSavedFixes(query, [fixA, fixB, fixC], client, { rerank: false });
    assert.equal(batchResult.search.model, "minilm");
    assert.deepEqual(encodeBatchSizes.sort((a, b) => a - b), [1, 1, 2]);
  } finally {
    await client.close();
  }
});

test("uses engine RRF with top-20 bounds and avoids lexical-only false positives without reranking", async () => {
  const query = { symptom: "Aborted queued task never rejects" };
  const denseOnlyBest = makeFix({ id: "dense-best", title: "Dense best" });
  const hybridSecond = makeFix({ id: "hybrid-second", title: "Hybrid second" });
  const lexicalDistractor = makeFix({
    id: "lexical-distractor",
    title: "Request timeout",
    symptom: "Pending task rejects only after timeout",
    context: "HTTP client queue",
  });

  const vectors = new Map<string, Float32Array>([
    [query.symptom, Float32Array.of(1, 0)],
    [fixDocument(denseOnlyBest), Float32Array.of(0.85, Math.sqrt(1 - 0.85 ** 2))],
    [fixDocument(hybridSecond), Float32Array.of(0.75, Math.sqrt(1 - 0.75 ** 2))],
    // Below 0.50 dense threshold, even though it matches lexically on "task", "pending", "rejects"
    [fixDocument(lexicalDistractor), Float32Array.of(0.30, Math.sqrt(1 - 0.30 ** 2))],
  ]);
  const { driver } = makeInference(vectors);

  const result = await searchSavedFixes(
    query,
    [denseOnlyBest, hybridSecond, lexicalDistractor],
    driver,
    { lexicalIds: [lexicalDistractor.id, hybridSecond.id] },
  );

  assert.equal(result.status, "CANDIDATES");
  // lexicalDistractor is rejected without reranking because dense similarity (0.30) < 0.50
  assert.deepEqual(result.candidates.map((c) => c.id), [hybridSecond.id, denseOnlyBest.id]);
  assert.equal(result.candidates[0]?.denseRank, 2);
  assert.equal(result.candidates[0]?.lexicalRank, 2);
  assert.equal(result.candidates[1]?.denseRank, 1);
  assert.equal(result.candidates[1]?.lexicalRank, null);

  // Verify top-20 cap on both dense and lexical rankings
  const extraFixes: SearchableFix[] = [];
  const manyVectors = new Map<string, Float32Array>([[query.symptom, Float32Array.of(1, 0)]]);
  for (let index = 0; index < 22; index += 1) {
    const fix = makeFix({ id: `f-${String(index).padStart(2, "0")}`, title: `Fix ${index}` });
    extraFixes.push(fix);
    const sim = 0.99 - index * 0.01;
    manyVectors.set(fixDocument(fix), Float32Array.of(sim, Math.sqrt(1 - sim ** 2)));
  }
  const { driver: manyDriver } = makeInference(manyVectors);
  // Put f-21 (rank 22 densely) at position 21 in lexicalIds (index 20 -> outside top-20 lexical cap)
  const lexical21 = Array.from({ length: 21 }, (_, index) =>
    index === 20 ? "f-21" : `f-${String(index).padStart(2, "0")}`,
  );
  const capped = await searchSavedFixes(query, extraFixes, manyDriver, {
    lexicalIds: lexical21,
  });
  assert.equal(capped.candidates.length, 3);
  assert.ok(capped.candidates.every((c) => (c.denseRank ?? 0) <= 20 && (c.lexicalRank ?? 0) <= 20));
});

test("timeout vs cancellation distractor test: top-10 optional rerank uses separate explicit cutoff", async () => {
  const query = {
    symptom: "Passing an already-aborted AbortSignal leaves the queued promise pending forever.",
    context: "Async worker queue",
  };
  const cancellationFix = makeFix({
    id: "fix-cancellation",
    title: "Reject pre-aborted queued jobs immediately",
    symptom: "An already-aborted task stays pending in the queue.",
    context: "JavaScript job queue",
    resolution: "Check signal.aborted synchronously before pushing onto the queue.",
  });
  const timeoutDistractor = makeFix({
    id: "fix-timeout-distractor",
    title: "Enforce per-job execution timeout",
    symptom: "A hung queued job stays pending forever when the downstream socket stalls.",
    context: "Async worker queue",
    resolution: "Wrap the worker execution in Promise.race with an abortable timer.",
  });

  // Build 11 total matches so we also verify top-10 rerank bound
  const fillers = Array.from({ length: 10 }, (_, index) =>
    makeFix({
      id: `filler-${index}`,
      title: `Queue fix ${index}`,
      symptom: `Queue edge case ${index}`,
    }),
  );
  const allFixes = [timeoutDistractor, cancellationFix, ...fillers];
  const queryText = `${query.symptom}\n${query.context}`;
  const vectors = new Map<string, Float32Array>([
    [queryText, Float32Array.of(1, 0)],
    // Distractor shares queue/pending/forever vocabulary so both dense and lexical rank it high
    [fixDocument(timeoutDistractor), Float32Array.of(0.84, Math.sqrt(1 - 0.84 ** 2))],
    [fixDocument(cancellationFix), Float32Array.of(0.76, Math.sqrt(1 - 0.76 ** 2))],
    ...fillers.map((fix, index): [string, Float32Array] => {
      const sim = 0.70 - index * 0.01;
      return [fixDocument(fix), Float32Array.of(sim, Math.sqrt(1 - sim ** 2))];
    }),
  ]);
  const rerankScores = new Map<string, number>([
    [cancellationFix.id, 0.91],
    [timeoutDistractor.id, 0.14],
    ...fillers.map((fix): [string, number] => [fix.id, 0.10]),
  ]);

  const { driver, rerankCalls } = makeInference(vectors, rerankScores);
  const result = await searchSavedFixes(query, allFixes, driver, {
    lexicalIds: [timeoutDistractor.id, cancellationFix.id],
    adaptive: false,
    rerankMode: "always",
  });

  assert.equal(rerankCalls.length, 1);
  assert.equal(rerankCalls[0]?.docs.length, 5);
  // Ensure neither resolution nor verification was sent to rerank
  for (const doc of rerankCalls[0]!.docs) {
    assert.ok(!doc.text.includes("Promise.race"));
    assert.ok(!doc.text.includes("signal.aborted synchronously"));
    assert.ok(!doc.text.includes("A local regression test"));
  }
  assert.equal(result.status, "CANDIDATES");
  assert.equal(result.search.reranked, true);
  assert.equal("rerankModel" in result.search ? result.search.rerankModel : undefined, "mock-reranker");
  assert.deepEqual(result.candidates.map((c) => c.id), [cancellationFix.id]);
  assert.equal(result.candidates[0]?.rerankScore, 0.91);
  assert.equal(result.candidates[0]?.rerankRank, 1);

  // When rerank is explicitly disabled, rerank() is not called
  const { driver: noRerankDriver, rerankCalls: skippedRerank } = makeInference(vectors, rerankScores);
  const unreranked = await searchSavedFixes(query, [timeoutDistractor, cancellationFix], noRerankDriver, {
    lexicalIds: [timeoutDistractor.id, cancellationFix.id],
    rerank: false,
  });
  assert.equal(skippedRerank.length, 0);
  assert.equal(unreranked.search.reranked, false);
  assert.equal(unreranked.candidates[0]?.id, timeoutDistractor.id);
});

test("configurable thresholds control dense and rerank cutoffs independently", async () => {
  const query = { symptom: "Cache stampede on expired entry" };
  const fix = makeFix({ id: "cache-fix", title: "Coalesce refresh" });
  const vectors = new Map<string, Float32Array>([
    [query.symptom, Float32Array.of(1, 0)],
    [fixDocument(fix), Float32Array.of(0.45, Math.sqrt(1 - 0.45 ** 2))],
  ]);

  // Dense similarity 0.45 passes when minSimilarity is lowered to 0.40
  const { driver: loweredDense } = makeInference(vectors);
  const lowDenseResult = await searchSavedFixes(query, [fix], loweredDense, {
    minSimilarity: 0.40,
  });
  assert.equal(lowDenseResult.status, "CANDIDATES");

  // Dense similarity 0.70 fails when minSimilarity is raised to 0.75
  const highVectors = new Map<string, Float32Array>([
    [query.symptom, Float32Array.of(1, 0)],
    [fixDocument(fix), Float32Array.of(0.70, Math.sqrt(1 - 0.70 ** 2))],
  ]);
  const { driver: raisedDense } = makeInference(highVectors);
  const highDenseResult = await searchSavedFixes(query, [fix], raisedDense, {
    minSimilarity: 0.75,
  });
  assert.equal(highDenseResult.status, "NO_MATCH");

  // Separate explicit minRerankScore cutoff rejects a high-cosine candidate whose rerank score is low
  const { driver: rerankLow } = makeInference(highVectors, new Map([[fix.id, 0.45]]));
  assert.equal(
    (await searchSavedFixes(query, [fix], rerankLow, { minRerankScore: 0.60 })).status,
    "NO_MATCH",
  );
  const { driver: rerankAdmit } = makeInference(highVectors, new Map([[fix.id, 0.45]]));
  assert.equal(
    (await searchSavedFixes(query, [fix], rerankAdmit, { minRerankScore: 0.40 })).status,
    "CANDIDATES",
  );

  await assert.rejects(
    searchSavedFixes(query, [fix], loweredDense, { minSimilarity: 1.2 }),
    /minSimilarity/,
  );
  await assert.rejects(
    searchSavedFixes(query, [fix], loweredDense, { minRerankScore: Number.NaN }),
    /minRerankScore/,
  );
});

test("outcome feedback ranks helped fixes above neutral and failed fixes without rescuing misses", async () => {
  const query = { symptom: "Stale closure reads outdated state" };
  const failedFix = makeFix({ id: "a-failed", title: "Fix A", helpedCount: 0, failedCount: 4 });
  const neutralFix = makeFix({ id: "b-neutral", title: "Fix B" });
  const helpedFix = makeFix({ id: "c-helped", title: "Fix C", helpedCount: 4, failedCount: 0 });
  const irrelevantHelped = makeFix({
    id: "d-irrelevant",
    title: "Unrelated",
    helpedCount: 50,
    failedCount: 0,
  });

  const vectors = new Map<string, Float32Array>([
    [query.symptom, Float32Array.of(1, 0)],
    [fixDocument(failedFix), Float32Array.of(0.80, Math.sqrt(1 - 0.80 ** 2))],
    [fixDocument(neutralFix), Float32Array.of(0.80, Math.sqrt(1 - 0.80 ** 2))],
    [fixDocument(helpedFix), Float32Array.of(0.79, Math.sqrt(1 - 0.79 ** 2))],
    [fixDocument(irrelevantHelped), Float32Array.of(0.20, Math.sqrt(1 - 0.20 ** 2))],
  ]);

  // Without reranking
  const { driver: noRerank } = makeInference(vectors);
  const unreranked = await searchSavedFixes(
    query,
    [failedFix, neutralFix, helpedFix, irrelevantHelped],
    noRerank,
  );
  assert.deepEqual(
    unreranked.candidates.map((c) => c.id),
    [helpedFix.id, neutralFix.id, failedFix.id],
  );

  // With reranking
  const rerankScores = new Map<string, number>([
    [failedFix.id, 0.80],
    [neutralFix.id, 0.80],
    [helpedFix.id, 0.79],
    [irrelevantHelped.id, 0.10],
  ]);
  const { driver: withRerank } = makeInference(vectors, rerankScores);
  const reranked = await searchSavedFixes(
    query,
    [failedFix, neutralFix, helpedFix, irrelevantHelped],
    withRerank,
  );
  assert.deepEqual(
    reranked.candidates.map((c) => c.id),
    [helpedFix.id, neutralFix.id, failedFix.id],
  );
});

test("conflicting async failure mechanisms cannot be promoted by lexical, dense or rerank scores", async () => {
  const duplicateRefresh = makeFix({
    id: "duplicate-refresh",
    title: "Coalesce background refreshes",
    symptom: "Repeated stale reads invoke the loader on every read instead of deduplicating the pending refresh.",
    context: "Cold loads already track in-flight promises.",
    rootCause: "Background loader invocations were duplicated. Invalidation could also race with an earlier refresh settling and writing stale state.",
  });
  const lateWrite = makeFix({
    id: "late-write",
    title: "Discard obsolete load results",
    symptom: "After a cache key is invalidated, its original pending request completes and repopulates the cache.",
    context: "One initial snapshot request is still in flight.",
  });
  const vectors = new Map([
    [lateWrite.symptom, Float32Array.of(1, 0)],
    [fixDocument(duplicateRefresh), Float32Array.of(1, 0)],
    [fixDocument(lateWrite), Float32Array.of(1, 0)],
  ]);
  const { driver, rerankCalls } = makeInference(vectors, new Map([
    [duplicateRefresh.id, 5], [lateWrite.id, 1.2],
  ]));
  const query = { symptom: lateWrite.symptom };
  const result = await searchSavedFixes(query, [duplicateRefresh, lateWrite], driver, {
    lexicalIds: [duplicateRefresh.id, lateWrite.id],
    adaptive: false,
    rerankMode: "always",
  });

  assert.deepEqual(result.candidates.map(item => item.id), [lateWrite.id]);
  assert.deepEqual(rerankCalls[0]?.docs.map(item => item.id), [lateWrite.id]);
  const noMatch = await searchSavedFixes(query, [duplicateRefresh], driver, { lexicalIds: [duplicateRefresh.id], adaptive: false, rerankMode: "always" });
  assert.equal(noMatch.status, "NO_MATCH");
});

test("lexical recall still recovers cross-project duplicate work below the dense cutoff", async () => {
  const saved = makeFix({
    id: "duplicate-refresh",
    symptom: "Repeated stale reads invoke the loader on every read instead of deduplicating the pending refresh.",
    rootCause: "Invalidating a key could also race with an earlier refresh settling and writing stale state.",
  });
  const query = { symptom: "FlagStore grace-window reads trigger a fetch on every concurrent call instead of one background reload per environment." };
  const { driver } = makeInference(new Map([
    [query.symptom, Float32Array.of(1, 0)],
    [fixDocument(saved), Float32Array.of(0.49, 0.87)],
  ]), new Map([[saved.id, 1.2]]));
  const result = await searchSavedFixes(query, [saved], driver, { lexicalIds: [saved.id] });
  assert.equal(result.candidates[0]?.id, saved.id);
  assert.equal(result.candidates[0]?.denseRank, null);
  assert.equal(result.candidates[0]?.lexicalRank, 1);
  assert.equal(result.search.reranked, true);
});

test("scoped refresh coalescing resolutions deduplicate across projects while a different remedy remains distinct", () => {
  const first = {
    symptom: "Repeated stale reads cause duplicate background loader invocations.",
    resolution: "Track each in-flight refresh in a per-key map. Remove it in finally if it still matches.",
  };
  const second = {
    symptom: "Each concurrent call during the grace window launches another background snapshot fetch.",
    resolution: "Keep the pending reload in a per-environment map and delete its entry when the promise settles.",
  };
  assert.equal(compareKnownResolutions(first, second), "equivalent");
  assert.equal(compareKnownResolutions(first, { ...second, resolution: "Refresh on a single scheduler instead of starting work on reads." }), undefined);
  assert.equal(compareKnownResolutions(first, {
    ...second, symptom: "An invalidated entry is repopulated when the pending request completes.",
  }), undefined);
});
