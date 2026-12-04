import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalJson, parseManifest, vaccineDigest } from "../src/index.ts";
import { exampleManifest } from "./example.ts";

test("a validated manifest has a stable content digest independent of key order", () => {
  const manifest = exampleManifest();
  const sorted = JSON.parse(canonicalJson(manifest));
  assert.deepEqual(parseManifest(sorted), manifest);
  assert.equal(vaccineDigest(manifest), vaccineDigest(sorted));
  assert.notEqual(vaccineDigest(manifest), vaccineDigest({
    ...manifest,
    oracle: { ...manifest.oracle, right: "old" },
  }));
});

test("schema and schedule validation reject malformed or unexecutable experiments", () => {
  const manifest = exampleManifest();
  assert.throws(() => parseManifest({ ...manifest, schema_version: 2 }), /schema_version/);
  assert.throws(() => parseManifest({ ...manifest, command: "arbitrary shell" }), /Invalid manifest/);
  assert.throws(() => parseManifest({
    ...manifest, experiment: [{ id: "one", op: "unknown", args: [] }],
  }), /Unknown operation/);
  assert.throws(() => parseManifest({
    ...manifest, experiment: [{ id: "one", op: "start", args: ["new"], after: ["one"] }],
  }), /Invalid dependency/);
  assert.throws(() => parseManifest({
    ...manifest, experiment: [{ id: "one", op: "resolve", args: [{ ref: "later" }] }],
  }), /forward/);
  assert.throws(() => parseManifest({
    ...manifest, experiment: [{ id: "one", op: "resolve", args: ["not a handle"] }],
  }), /Argument types/);
  assert.throws(() => parseManifest({ ...manifest, limits: { max_steps: 1, timeout_ms: 1 } }), /max_steps/);
});

test("canonical JSON rejects values that JSON encoding would silently discard or modify", () => {
  assert.equal(canonicalJson({ "10": 1, "2": 2 }), '{"10":1,"2":2}');
  assert.throws(() => canonicalJson({ missing: undefined }), /JSON value/);
  assert.throws(() => canonicalJson([Infinity]), /JSON value/);
  assert.throws(() => canonicalJson(new Date()), /plain JSON object/);
  const cyclic: unknown[] = [];
  cyclic.push(cyclic);
  assert.throws(() => canonicalJson(cyclic), /Cyclic JSON/);
});
