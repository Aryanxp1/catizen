import assert from "node:assert/strict";
import test from "node:test";
import { InferenceClient, ProviderError } from "../src/index.ts";
import { FakeTransport, makeConfig } from "./fakes.ts";

test("stops with an explicit budget-exhausted failure after the cap", async () => {
  const transport = new FakeTransport();
  const client = new InferenceClient({
    config: makeConfig({ budgetCredits: 1, maxBatchSize: 2 }),
    transport,
    sleep: async () => undefined,
  });

  await client.embed(["a", "b", "c", "d", "e"]);
  assert.equal(transport.encodeCalls.length, 3);
  assert.equal(client.budgetStatus().settledCredits, 1.5);
  assert.equal(client.budgetStatus().exhausted, true);
  assert.equal(client.budgetStatus().remainingCredits, 0);

  await assert.rejects(
    () => client.embed(["another"]),
    (error: unknown) => error instanceof ProviderError &&
      error.kind === "budget_exhausted" &&
      error.retryable === false,
  );
  assert.equal(transport.encodeCalls.length, 3);
});

test("counts cache hits as zero-cost without recording invented usage", async () => {
  const transport = new FakeTransport();
  const client = new InferenceClient({
    config: makeConfig({ budgetCredits: 1 }),
    transport,
    sleep: async () => undefined,
  });

  await client.embed(["same"]);
  assert.equal(client.budgetStatus().settledCredits, 0.5);
  await client.embed(["same"]);
  assert.equal(client.budgetStatus().settledCredits, 0.5);
  assert.equal(client.budgetStatus().exhausted, false);
});

test("records missing usage as unknown rather than zero spend", async () => {
  const transport = new FakeTransport();
  transport.encodeImpl = async (model, items) => items.map((item) => ({
    ...(item.id === undefined ? {} : { id: item.id }),
    model,
    dense: new Float32Array([1]),
  }));
  const client = new InferenceClient({
    config: makeConfig(),
    transport,
    sleep: async () => undefined,
  });

  await client.embed(["a"]);
  const status = client.budgetStatus();
  assert.equal(status.settledCredits, 0);
  assert.equal(status.unknownUsageRequests, 1);
  assert.equal(status.exhausted, false);
});
