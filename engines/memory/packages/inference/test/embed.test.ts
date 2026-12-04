import assert from "node:assert/strict";
import test from "node:test";
import { InferenceClient, ProviderError } from "../src/index.ts";
import { FakeTransport, makeConfig } from "./fakes.ts";

function deterministicClock(): () => number {
  let value = 0;
  return () => {
    value += 5;
    return value;
  };
}

test("dense embed batches inputs, preserves order and records provenance", async () => {
  const transport = new FakeTransport();
  const client = new InferenceClient({
    config: makeConfig({ maxBatchSize: 2, maxInflight: 2 }),
    transport,
    now: deterministicClock(),
    sleep: async () => undefined,
  });

  const result = await client.embed(["a", "b", "c", "d", "e"]);
  assert.equal(result.mode, "dense");
  assert.equal(result.vectors.length, 5);
  assert.deepEqual(result.items.map((item) => item.index), [0, 1, 2, 3, 4]);
  assert.deepEqual(result.vectors.map((vector) => vector.length), [3, 3, 3, 3, 3]);
  assert.deepEqual(transport.encodeCalls.map((call) => call.items.length), [2, 2, 1]);
  assert.equal(transport.encodeCalls[0]?.options?.outputTypes?.[0], "dense");

  const first = result.items[0];
  assert.ok(first);
  assert.equal(first.provenance.provider, "sie");
  assert.equal(first.provenance.operation, "embed");
  assert.equal(first.provenance.modelId, "BAAI/bge-m3");
  assert.match(first.provenance.requestId ?? "", /^req-encode-/);
  assert.equal(first.provenance.inputDigest.length, 64);
  assert.equal(first.provenance.cacheHit, false);
  assert.equal(first.provenance.attempts, 1);
  assert.equal(first.provenance.usage?.inputTokens, 2);
  assert.equal(first.provenance.usage?.creditsCharged, 0.5);
});

test("dense embed respects MAX_INFLIGHT", async () => {
  const transport = new FakeTransport();
  const client = new InferenceClient({
    config: makeConfig({ maxBatchSize: 1, maxInflight: 2 }),
    transport,
    sleep: async () => undefined,
  });

  await client.embed(["a", "b", "c", "d", "e", "f"]);
  assert.equal(transport.encodeCalls.length, 6);
  assert.ok(transport.maxActiveEncodes <= 2, `saw ${transport.maxActiveEncodes} concurrent encodes`);
});

test("dense embed caches by model and normalized content", async () => {
  const transport = new FakeTransport();
  const client = new InferenceClient({
    config: makeConfig(),
    transport,
    sleep: async () => undefined,
  });

  const first = await client.embed(["stale  completion"]);
  const second = await client.embed([" stale completion "]);
  assert.equal(transport.encodeCalls.length, 1);
  assert.equal(second.items[0]?.provenance.cacheHit, true);
  assert.equal(second.items[0]?.provenance.attempts, 0);
  assert.equal(second.items[0]?.provenance.usage, null);
  assert.deepEqual(second.vectors[0], first.vectors[0]);
});

test("a cache namespace isolates embeddings", async () => {
  const transport = new FakeTransport();
  const client = new InferenceClient({
    config: makeConfig(),
    transport,
    sleep: async () => undefined,
  });

  await client.embed(["same"], "dense", { namespace: "tenant-a" });
  await client.embed(["same"], "dense", { namespace: "tenant-b" });
  assert.equal(transport.encodeCalls.length, 2);
});

test("dense embed rejects a response without a dense vector", async () => {
  const transport = new FakeTransport();
  transport.encodeImpl = async (model, items) => items.map((item) => ({
    ...(item.id === undefined ? {} : { id: item.id }),
    model,
    request: { id: "req-no-dense" },
  }));
  const client = new InferenceClient({
    config: makeConfig(),
    transport,
    sleep: async () => undefined,
  });

  await assert.rejects(
    () => client.embed(["a"]),
    (error: unknown) => error instanceof ProviderError &&
      error.kind === "schema" &&
      error.operation === "embed" &&
      error.retryable === false,
  );
});
