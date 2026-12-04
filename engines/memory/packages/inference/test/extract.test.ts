import assert from "node:assert/strict";
import test from "node:test";
import { InferenceClient, ProviderError } from "../src/index.ts";
import { FakeTransport, makeConfig } from "./fakes.ts";

const SCHEMA = [
  { name: "failure_mode", label: "failure_mode" },
  { name: "api_operation", label: "api_operation" },
];

test("extract returns typed fields and provider provenance", async () => {
  const transport = new FakeTransport();
  const client = new InferenceClient({
    config: makeConfig(),
    transport,
    sleep: async () => undefined,
  });

  const result = await client.extract(
    { id: "evidence-1", text: "A stale completion resolved after cancellation." },
    SCHEMA,
  );

  assert.equal(result.id, "evidence-1");
  assert.equal(result.fields.length, 2);
  assert.equal(result.fields[0]?.field, "failure_mode");
  assert.equal(result.fields[0]?.values.length, 1);
  assert.equal(result.fields[0]?.values[0]?.label, "failure_mode");
  assert.equal(result.fields[1]?.field, "api_operation");
  assert.deepEqual(result.relations, []);
  assert.deepEqual(result.classifications, []);
  assert.deepEqual(result.objects, []);
  assert.equal(result.provenance.operation, "extract");
  assert.equal(result.provenance.modelId, "urchade/gliner_multi-v2.1");
  assert.equal(result.provenance.requestId, "req-extract-1");
  assert.equal(result.provenance.usage?.creditsCharged, 0.1);
  assert.equal(result.provenance.inputDigest.length, 64);
  assert.deepEqual(transport.extractCalls[0]?.options?.labels, ["failure_mode", "api_operation"]);
});

test("extract cache hit keeps typed field mapping", async () => {
  const transport = new FakeTransport();
  const client = new InferenceClient({
    config: makeConfig(),
    transport,
    sleep: async () => undefined,
  });

  const first = await client.extract({ id: "one", text: "same text" }, SCHEMA);
  const second = await client.extract({ id: "two", text: " same   text " }, SCHEMA);

  assert.equal(transport.extractCalls.length, 1);
  assert.equal(second.id, "two");
  assert.equal(second.fields.length, 2);
  assert.equal(second.fields[0]?.values.length, 1);
  assert.equal(second.provenance.cacheHit, true);
  assert.equal(second.provenance.usage, null);
  assert.deepEqual(second.entities, first.entities);
});

test("extract rejects a per-item provider error instead of faking success", async () => {
  const transport = new FakeTransport();
  transport.extractImpl = async (model, item) => ({
    ...(item.id === undefined ? {} : { id: item.id }),
    model,
    entities: [],
    relations: [],
    classifications: [],
    objects: [],
    error: { code: "UNSUPPORTED_LABEL", message: "label not supported" },
    request: { id: "req-extract-error" },
  });
  const client = new InferenceClient({
    config: makeConfig(),
    transport,
    sleep: async () => undefined,
  });

  await assert.rejects(
    () => client.extract({ text: "x" }, SCHEMA),
    (error: unknown) => error instanceof ProviderError &&
      error.kind === "schema" &&
      error.requestId === "req-extract-error" &&
      error.inferenceStatus === "INCONCLUSIVE",
  );
});
