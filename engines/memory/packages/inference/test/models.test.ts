import assert from "node:assert/strict";
import test from "node:test";
import { ServerError } from "@superlinked/sie-sdk";
import {
  ConfigurationError,
  createInferenceClient,
  InferenceClient,
  ProviderError,
} from "../src/index.ts";
import { FakeTransport, makeConfig } from "./fakes.ts";

test("verifyModels checks each explicit model ID", async () => {
  const transport = new FakeTransport();
  const client = new InferenceClient({
    config: makeConfig(),
    transport,
    sleep: async () => undefined,
  });

  const checks = await client.verifyModels();
  assert.deepEqual(checks.map((check) => check.modelId), [
    "BAAI/bge-m3",
    "urchade/gliner_multi-v2.1",
    "BAAI/bge-reranker-v2-m3",
  ]);
  assert.ok(checks.every((check) => check.found && check.state === "available"));
  assert.deepEqual(transport.getModelCalls, checks.map((check) => check.modelId));
});

test("verifyModels deduplicates repeated model IDs", async () => {
  const transport = new FakeTransport();
  const client = new InferenceClient({
    config: makeConfig({
      models: {
        embed: "one/model",
        extract: "one/model",
        rerank: "one/model",
      },
    }),
    transport,
    sleep: async () => undefined,
  });

  const checks = await client.verifyModels();
  assert.equal(checks.length, 1);
  assert.equal(transport.getModelCalls.length, 1);
});

test("createInferenceClient verifies models by default", async () => {
  const transport = new FakeTransport();
  const client = await createInferenceClient({
    config: makeConfig(),
    transport,
    sleep: async () => undefined,
  });

  assert.equal(transport.getModelCalls.length, 3);
  await client.close();
  assert.equal(transport.closed, 1);
});

test("createInferenceClient fails startup when a model is unavailable", async () => {
  const transport = new FakeTransport();
  transport.getModelImpl = async () => {
    throw new ServerError("model load failed", "MODEL_LOAD_FAILED", 503);
  };

  await assert.rejects(
    () => createInferenceClient({
      config: makeConfig(),
      transport,
      sleep: async () => undefined,
    }),
    (error: unknown) => error instanceof ProviderError &&
      error.kind === "unavailable" &&
      error.operation === "verify",
  );
  assert.equal(transport.closed, 1);
});

test("createInferenceClient can skip startup verification when asked", async () => {
  const transport = new FakeTransport();
  const client = await createInferenceClient({
    config: makeConfig(),
    transport,
    sleep: async () => undefined,
    verifyModels: false,
  });

  assert.equal(transport.getModelCalls.length, 0);
  await client.close();
});

test("a closed client rejects further calls", async () => {
  const transport = new FakeTransport();
  const client = new InferenceClient({
    config: makeConfig(),
    transport,
    sleep: async () => undefined,
  });
  await client.close();
  await assert.rejects(() => client.embed(["a"]), ConfigurationError);
});
