import assert from "node:assert/strict";
import test from "node:test";
import { InferenceClient, ProviderError } from "../src/index.ts";
import { FakeTransport, makeConfig } from "./fakes.ts";

test("rerank sorts scores globally, assigns ranks and records provenance", async () => {
  const transport = new FakeTransport();
  transport.scoreImpl = async (model, _query, items) => ({
    model,
    scores: items
      .map((item, index) => ({
        itemId: item.id ?? `item-${index}`,
        score: index === 0 ? 0.2 : index === 1 ? 0.9 : 0.5,
        rank: index,
      }))
      .sort((left, right) => right.score - left.score),
    request: {
      id: "req-score-1",
      usage: { inputTokens: items.length, creditsCharged: 0.25 },
    },
  });
  const client = new InferenceClient({
    config: makeConfig(),
    transport,
    sleep: async () => undefined,
  });

  const ranked = await client.rerank("stale completion", [
    { id: "low", text: "low" },
    { id: "high", text: "high" },
    { id: "medium", text: "medium" },
  ]);

  assert.deepEqual(ranked.map((doc) => doc.id), ["high", "medium", "low"]);
  assert.deepEqual(ranked.map((doc) => doc.rank), [0, 1, 2]);
  assert.deepEqual(ranked.map((doc) => doc.index), [1, 2, 0]);
  assert.equal(ranked[0]?.provenance.requestId, "req-score-1");
  assert.equal(ranked[0]?.provenance.usage?.creditsCharged, 0.25);
  assert.equal(ranked[0]?.provenance.inputDigest.length, 64);
});

test("rerank merges bounded score batches", async () => {
  const transport = new FakeTransport();
  const client = new InferenceClient({
    config: makeConfig({ maxBatchSize: 2 }),
    transport,
    sleep: async () => undefined,
  });

  const ranked = await client.rerank("query", [
    { id: "a", text: "a" },
    { id: "b", text: "b" },
    { id: "c", text: "c" },
  ]);

  assert.equal(transport.scoreCalls.length, 2);
  assert.deepEqual(transport.scoreCalls.map((call) => call.items.length), [2, 1]);
  assert.deepEqual(ranked.map((doc) => doc.id), ["a", "b", "c"]);
  assert.deepEqual(ranked.map((doc) => doc.rank), [0, 1, 2]);
});

test("rerank returns an empty result without calling the provider", async () => {
  const transport = new FakeTransport();
  const client = new InferenceClient({
    config: makeConfig(),
    transport,
    sleep: async () => undefined,
  });

  const ranked = await client.rerank("query", []);
  assert.deepEqual(ranked, []);
  assert.equal(transport.scoreCalls.length, 0);
});

test("rerank rejects a response that omits a document", async () => {
  const transport = new FakeTransport();
  transport.scoreImpl = async (model, _query, items) => ({
    model,
    scores: [{
      itemId: items[0]?.id ?? "missing",
      score: 1,
      rank: 0,
    }],
    request: { id: "req-short" },
  });
  const client = new InferenceClient({
    config: makeConfig(),
    transport,
    sleep: async () => undefined,
  });

  await assert.rejects(
    () => client.rerank("query", [{ id: "a", text: "a" }, { id: "b", text: "b" }]),
    (error: unknown) => error instanceof ProviderError &&
      error.kind === "schema" &&
      error.requestId === "req-short",
  );
});

test("rerank rejects duplicate item ids", async () => {
  const transport = new FakeTransport();
  transport.scoreImpl = async (model, _query, items) => ({
    model,
    scores: items.map(() => ({
      itemId: "candidate-0",
      score: 1,
      rank: 0,
    })),
    request: { id: "req-dupe" },
  });
  const client = new InferenceClient({
    config: makeConfig(),
    transport,
    sleep: async () => undefined,
  });

  await assert.rejects(
    () => client.rerank("query", [{ text: "a" }, { text: "b" }]),
    (error: unknown) => error instanceof ProviderError && error.kind === "schema",
  );
});
