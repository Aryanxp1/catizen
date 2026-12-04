import assert from "node:assert/strict";
import test from "node:test";
import {
  MatchInputError,
  buildCapabilityDocuments,
  cosineSimilarity,
  denseRank,
  lexicalRank,
  matchRepositoryToVaccines,
  matchVaccineToRepository,
  reciprocalRankFusion,
  vaccineDocument,
  vaccineKey,
} from "../src/index.ts";
import type { MatchVaccineToRepositoryInput } from "../src/index.ts";
import {
  FakeDriver,
  makeChunk,
  makeManifest,
  rankedDoc,
  vector,
} from "./fixtures.ts";

const manifest = makeManifest({
  id: "catizen.async.latest-result",
  title: "Latest result wins",
  contract: "Only the latest request updates the visible result",
  failureFamily: "stale_completion",
  prerequisites: ["Overlapping requests are supported"],
  exclusions: ["Completion order determines the visible value"],
});

const chunks = [
  makeChunk({
    id: "alpha",
    path: "src/alpha.ts",
    symbol: "alpha",
    kind: "symbol",
    excerpt: "Stores the latest value for callers",
  }),
  makeChunk({
    id: "beta",
    path: "src/beta.ts",
    symbol: "beta",
    kind: "symbol",
    excerpt: "Handles the latest request and returns the latest result",
  }),
  makeChunk({
    id: "gamma",
    path: "src/gamma.ts",
    symbol: "gamma",
    kind: "symbol",
    excerpt: "Processes request payloads",
  }),
  makeChunk({
    id: "delta",
    path: "src/delta.ts",
    symbol: "delta",
    kind: "symbol",
    excerpt: "Unrelated memo cache bookkeeping",
  }),
];

function controlledDriver(): FakeDriver {
  const driver = new FakeDriver();
  driver.embedImpl = (texts) => texts.map((text) => {
    if (text.includes("alpha")) return vector(1, 0, 0);
    if (text.includes("beta")) return vector(0, 1, 0);
    if (text.includes("gamma")) return vector(0.6, 0.8, 0);
    if (text.includes("delta")) return vector(0, 0, 1);
    return vector(1, 0, 0);
  });
  return driver;
}

function vaccineInput(inference: FakeDriver): MatchVaccineToRepositoryInput {
  return { manifest, snapshot: { chunks }, inference };
}

test("reciprocal rank fusion sums 1/(60+rank) and deduplicates ids", () => {
  const scores = reciprocalRankFusion([["a", "b"], ["b", "c"]], 60);
  assert.equal(scores.get("a"), 1 / 61);
  assert.equal(scores.get("b"), 1 / 62 + 1 / 61);
  assert.equal(scores.get("c"), 1 / 62);

  const repeated = reciprocalRankFusion([["a", "a", "b"]], 60);
  assert.equal(repeated.get("a"), 1 / 61);
  assert.equal(repeated.get("b"), 1 / 62);
  assert.throws(() => reciprocalRankFusion([["a"]], 0), MatchInputError);
});

test("lexical and dense retrieval rank independently and stay bounded", () => {
  const lexical = lexicalRank("latest request", [
    { id: "alpha", text: "latest" },
    { id: "beta", text: "latest request" },
    { id: "gamma", text: "request" },
  ], 2);
  assert.equal(lexical.length, 2);
  assert.equal(lexical[0], "beta");

  assert.deepEqual(
    denseRank(vector(1, 0), [
      { id: "alpha", vector: vector(1, 0) },
      { id: "beta", vector: vector(0, 1) },
    ], 1),
    ["alpha"],
  );
  assert.equal(cosineSimilarity(vector(1, 0), vector(0, 1)), 0);
  assert.throws(() => cosineSimilarity(vector(1), vector(1, 0)), MatchInputError);
});

test("vaccine-to-repository fuses dense and lexical candidates without reranking", async () => {
  const driver = controlledDriver();
  const result = await matchVaccineToRepository({
    ...vaccineInput(driver),
    options: {
      rerank: false,
      limits: { denseTopK: 2, lexicalTopK: 2, rerankTopK: 2, shortlistSize: 1 },
    },
  });

  assert.equal(result.direction, "vaccine-to-repository");
  assert.equal(result.shortlist.length, 1);
  assert.equal(result.shortlist[0]?.id, result.candidates[0]?.id);
  assert.ok(result.candidates.length > 0 && result.candidates.length <= 4);
  assert.equal(driver.rerankCalls.length, 0);

  const queryCall = driver.embedCalls.find((call) => call.options?.isQuery === true);
  const documentCall = driver.embedCalls.find((call) => call.options?.isQuery === false);
  assert.ok(queryCall !== undefined);
  assert.equal(queryCall.texts.length, 1);
  assert.ok(documentCall !== undefined);
  assert.equal(documentCall.texts.length, chunks.length);

  for (const candidate of result.candidates) {
    assert.ok(candidate.denseRank !== null || candidate.lexicalRank !== null);
    assert.equal(candidate.rerankRank, null);
    assert.equal(candidate.score, candidate.rrfScore);
    assert.ok(candidate.rrfScore > 0);
  }
  assert.deepEqual(
    result.candidates.map((candidate) => candidate.id).sort(),
    [...new Set(result.candidates.map((candidate) => candidate.id))].sort(),
  );
});

test("optional SIE reranking reorders the bounded top set and selects the shortlist", async () => {
  const fusedDriver = controlledDriver();
  const fused = await matchVaccineToRepository({
    ...vaccineInput(fusedDriver),
    options: { rerank: false },
  });
  const fusedTop = fused.candidates.slice(0, 3).map((candidate) => candidate.id);
  assert.equal(fusedTop.length, 3);

  const rerankDriver = controlledDriver();
  rerankDriver.rerankImpl = (_query, docs) => {
    const reversed = [...docs].reverse();
    return reversed.map((doc, rank) => {
      const index = docs.findIndex((entry) => entry.id === doc.id);
      return rankedDoc(doc.id!, index, rank + 1, rank);
    });
  };
  const reranked = await matchVaccineToRepository({
    ...vaccineInput(rerankDriver),
    options: { limits: { rerankTopK: 3, shortlistSize: 2 } },
  });

  assert.equal(rerankDriver.rerankCalls.length, 1);
  const call = rerankDriver.rerankCalls[0];
  assert.ok(call !== undefined);
  assert.equal(call.docs.length, 3);
  assert.deepEqual(call.docs.map((doc) => doc.id), fusedTop);
  assert.deepEqual(
    reranked.candidates.slice(0, 3).map((candidate) => candidate.id),
    [...fusedTop].reverse(),
  );
  assert.deepEqual(
    reranked.candidates.slice(0, 3).map((candidate) => candidate.rerankRank),
    [1, 2, 3],
  );
  assert.equal(reranked.shortlist.length, 2);
  assert.equal(reranked.shortlist[0]?.id, reranked.candidates[0]?.id);
  assert.equal(reranked.candidates[0]?.score, reranked.candidates[0]?.rerankScore);
});

test("repository-to-vaccine applies hard filters and carries the manifest digest", async () => {
  const queued = makeManifest({
    id: "catizen.async.queued-abort",
    title: "Already-aborted queued work settles",
    contract: "An already aborted signal rejects the add promise",
    failureFamily: "queued_cancellation",
    prerequisites: ["The queue accepts per-task abort signals"],
  });

  const filtered = await matchRepositoryToVaccines({
    capability: { text: "already aborted signal" },
    manifests: [manifest, queued],
    inference: new FakeDriver(),
    filters: { failureFamilies: ["queued_cancellation"] },
  });
  assert.deepEqual(filtered.candidates.map((candidate) => candidate.id), [vaccineKey(queued)]);
  assert.match(filtered.candidates[0]?.digest ?? "", /^sha256:[a-f0-9]{64}$/);

  const revoked = await matchRepositoryToVaccines({
    capability: { text: "latest request" },
    manifests: [manifest, queued],
    inference: new FakeDriver(),
    filters: { revoked: [vaccineKey(manifest)] },
  });
  assert.deepEqual(revoked.candidates.map((candidate) => candidate.id), [vaccineKey(queued)]);

  const digest = vaccineDocument(manifest).digest;
  assert.match(digest ?? "", /^sha256:[a-f0-9]{64}$/);
});

test("language filters drop unsupported code chunks but keep documentation", async () => {
  const languages = [
    makeChunk({
      id: "ts-symbol",
      path: "src/latest.ts",
      symbol: "setLatest",
      kind: "symbol",
      excerpt: "latest request",
    }),
    makeChunk({
      id: "js-symbol",
      path: "src/latest.js",
      symbol: "setLatest",
      kind: "symbol",
      excerpt: "latest request",
      language: "javascript",
    }),
    makeChunk({
      id: "doc-latest",
      path: "README.md",
      symbol: "Latest",
      kind: "documentation",
      excerpt: "latest request",
      language: "markdown",
    }),
  ];
  const result = await matchVaccineToRepository({
    manifest,
    snapshot: { chunks: languages },
    inference: new FakeDriver(),
    filters: { languages: ["typescript"] },
    options: { rerank: false },
  });
  const ids = result.candidates.map((candidate) => candidate.id);
  assert.ok(ids.includes("ts-symbol"));
  assert.ok(!ids.includes("js-symbol"));
  assert.ok(ids.includes("doc-latest"));
});

test("bounds, duplicate ids and malformed rerank responses are rejected", async () => {
  await assert.rejects(
    () => matchVaccineToRepository({
      ...vaccineInput(new FakeDriver()),
      options: { limits: { denseTopK: 0 } },
    }),
    MatchInputError,
  );
  await assert.rejects(
    () => matchVaccineToRepository({
      ...vaccineInput(new FakeDriver()),
      options: { limits: { maxDocuments: 1 } },
    }),
    MatchInputError,
  );
  assert.throws(
    () => buildCapabilityDocuments({ chunks: [chunks[0]!, chunks[0]!] }),
    MatchInputError,
  );

  const driver = controlledDriver();
  driver.rerankImpl = () => [rankedDoc("unknown", 0, 1, 0)];
  await assert.rejects(
    () => matchVaccineToRepository(vaccineInput(driver)),
    MatchInputError,
  );
});
