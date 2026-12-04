import assert from "node:assert/strict";
import { test } from "node:test";
import { exampleManifest } from "../../protocol/test/example.ts";
import { deferred, runExperiment } from "../src/index.ts";
import type { AdapterFactory, Binding } from "../src/index.ts";
import { verifyResult } from "../src/verify.ts";

const applicable = { decision: "YES", evidence: ["Synthetic latest-request contract"] } as const;

function adapter(suppressStale: boolean): AdapterFactory {
  return (context) => {
    const requests = new Map<symbol, () => void>();
    let latest: symbol;
    let visible = "";
    return new Map<string, Binding>([
      ["start", (value) => {
        const handle = Symbol();
        const completion = deferred<void>();
        latest = handle;
        requests.set(handle, () => completion.resolve());
        context.track(completion.promise.then(() => {
          if (!suppressStale || handle === latest) visible = String(value);
        }));
        return handle;
      }],
      ["resolve", (handle) => {
        if (typeof handle !== "symbol") throw new Error("Expected a request handle");
        const resolve = requests.get(handle);
        if (!resolve) throw new Error("Unknown request");
        resolve();
      }],
      ["observe", () => visible],
    ]);
  };
}

test("the frozen experiment distinguishes stale completion with passing controls on both adapters", async () => {
  const manifest = exampleManifest();
  const buggy = await runExperiment(manifest, adapter(false), applicable, 12);
  const fixed = await runExperiment(manifest, adapter(true), applicable, 12);
  assert.equal(buggy.status, "FAIL");
  assert.equal(fixed.status, "PASS");
  assert.equal(buggy.manifestDigest, fixed.manifestDigest);
  assert.deepEqual(buggy.controls, fixed.controls);
  assert.equal(buggy.experiment?.assertion?.actual, "old");
  assert.equal(fixed.experiment?.assertion?.actual, "new");
  assert.deepEqual(await runExperiment(manifest, adapter(false), applicable, 12), buggy);
});

test("a failed control stops execution before the witness and cannot report a defect", async () => {
  const result = await runExperiment(exampleManifest(), () => new Map(), applicable);
  assert.equal(result.status, "INCONCLUSIVE");
  assert.equal(result.reason, "CONTROL_FAILED");
  assert.equal(result.controls[0]?.reason, "BINDING_ERROR");
  assert.equal(result.experiment, undefined);
});

test("ambiguous and contradictory contracts return without creating an adapter", async () => {
  const forbidden: AdapterFactory = () => assert.fail("Adapter should not start");
  const manifest = exampleManifest();
  assert.equal((await runExperiment(manifest, forbidden, { decision: "NO", reason: "different contract" })).status,
    "NOT_APPLICABLE");
  assert.equal((await runExperiment(manifest, forbidden, { decision: "UNKNOWN", reason: "missing docs" })).status,
    "INCONCLUSIVE");
  assert.equal((await runExperiment(manifest, forbidden, { decision: "YES", evidence: [] })).reason,
    "MISSING_APPLICABILITY_EVIDENCE");
});

test("unresolved tracked work and binding timeout are distinct from an assertion failure", async () => {
  const manifest = exampleManifest();
  const pending: AdapterFactory = (ctx) => {
    const bindings = new Map(adapter(true)(ctx));
    bindings.set("resolve", () => undefined);
    return bindings;
  };
  const hung: AdapterFactory = () => new Map([["start", () => deferred<symbol>().promise]]);
  const unsettled = await runExperiment(manifest, pending, applicable);
  const timeout = await runExperiment({ ...manifest, limits: { ...manifest.limits, timeout_ms: 30 } }, hung, applicable);
  assert.equal(unsettled.status, "INCONCLUSIVE");
  assert.equal(unsettled.controls[0]?.reason, "PENDING_WORK");
  assert.equal(timeout.status, "INCONCLUSIVE");
  assert.equal(timeout.controls[0]?.reason, "TIMEOUT");
});

test("the host verifier independently checks controls, trace and the declared outcome", async () => {
  const manifest = exampleManifest();
  const result = await runExperiment(manifest, adapter(false), applicable, 12);
  assert.equal(verifyResult(manifest, result, 12).status, "FAIL");
  assert.throws(() => verifyResult(manifest, { ...result, status: "PASS" }, 12));
  assert.throws(() => verifyResult(manifest, { ...result, controls: [] }, 12));
  const forged = structuredClone(result);
  assert.ok(forged.experiment?.assertion);
  forged.experiment.assertion.actual = "new";
  forged.experiment.assertion.holds = true;
  assert.throws(() => verifyResult(manifest, forged, 12));
});
