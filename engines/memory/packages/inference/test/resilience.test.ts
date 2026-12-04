import assert from "node:assert/strict";
import test from "node:test";
import {
  RateLimitError,
  RequestError,
  ServerError,
} from "@superlinked/sie-sdk";
import { InferenceClient, ProviderError } from "../src/index.ts";
import { FakeTransport, makeConfig } from "./fakes.ts";

test("retries a transient 429 with bounded jittered backoff", async () => {
  const transport = new FakeTransport();
  const delays: number[] = [];
  let attempts = 0;
  transport.encodeImpl = async (model, items) => {
    attempts += 1;
    if (attempts === 1) throw new RateLimitError("slow down", { retryAfter: 5 });
    return items.map((item) => ({
      ...(item.id === undefined ? {} : { id: item.id }),
      model,
      dense: new Float32Array([1]),
      request: { id: "req-after-retry" },
    }));
  };
  const client = new InferenceClient({
    config: makeConfig({ maxAttempts: 3 }),
    transport,
    sleep: async (delay) => { delays.push(delay); },
    random: () => 0,
    now: () => 0,
  });

  const result = await client.embed(["a"]);
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [5]);
  assert.equal(result.items[0]?.provenance.attempts, 2);
  assert.equal(result.items[0]?.provenance.requestId, "req-after-retry");
});

test("stops after MAX attempts and exposes a degraded provider error", async () => {
  const transport = new FakeTransport();
  const delays: number[] = [];
  let attempts = 0;
  transport.encodeImpl = async () => {
    attempts += 1;
    throw new ServerError("upstream unavailable", "INTERNAL", 503);
  };
  const client = new InferenceClient({
    config: makeConfig({ maxAttempts: 3, retryBaseDelayMs: 10, retryMaxDelayMs: 100 }),
    transport,
    sleep: async (delay) => { delays.push(delay); },
    random: () => 0,
    now: () => 0,
  });

  await assert.rejects(
    () => client.embed(["a"]),
    (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.kind, "unavailable");
      assert.equal(error.attempts, 3);
      assert.equal(error.retryable, true);
      assert.equal(error.inferenceStatus, "DEGRADED");
      return true;
    },
  );
  assert.equal(attempts, 3);
  assert.equal(delays.length, 2);
  assert.ok(delays.every((delay) => delay <= 100));
});

test("does not retry authentication failures", async () => {
  const transport = new FakeTransport();
  const delays: number[] = [];
  let attempts = 0;
  transport.encodeImpl = async () => {
    attempts += 1;
    throw new RequestError("invalid key", "AUTH", 401);
  };
  const client = new InferenceClient({
    config: makeConfig({ maxAttempts: 3 }),
    transport,
    sleep: async (delay) => { delays.push(delay); },
    now: () => 0,
  });

  await assert.rejects(
    () => client.embed(["a"]),
    (error: unknown) => error instanceof ProviderError &&
      error.kind === "authentication" &&
      error.attempts === 1 &&
      error.inferenceStatus === "INCONCLUSIVE",
  );
  assert.equal(attempts, 1);
  assert.deepEqual(delays, []);
});

test("provider outage never returns a fabricated empty embedding", async () => {
  const transport = new FakeTransport();
  transport.encodeImpl = async () => {
    throw new ServerError("down", "INTERNAL", 500);
  };
  const client = new InferenceClient({
    config: makeConfig({ maxAttempts: 1 }),
    transport,
    sleep: async () => undefined,
  });

  await assert.rejects(
    () => client.embed(["a"]),
    (error: unknown) => error instanceof ProviderError && error.kind === "unavailable",
  );
});
