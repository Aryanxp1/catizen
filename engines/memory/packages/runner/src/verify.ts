import assert from "node:assert/strict";
import { digestJson } from "@catizen/protocol";
import type { Oracle, Step, VaccineManifest } from "@catizen/protocol";
import type { ExperimentResult, ScheduleEvidence } from "./index.ts";
import { evaluate, valueType } from "./oracle.ts";
import type { RuntimeValue } from "./oracle.ts";

// This verifier runs outside the adapter process. A reviewed adapter remains
// responsible for observing the target honestly.
export function verifyResult(manifest: VaccineManifest, data: unknown, seed: number): ExperimentResult {
  const result = data as ExperimentResult;
  assert.equal(result.manifestDigest, digestJson(manifest));
  assert.equal(result.seed, seed);
  assert.ok(Array.isArray(result.controls));
  assert.ok(result.controls.length > 0 && result.controls.length <= manifest.controls.length);
  const declared = new Map(manifest.operations.map((operation) => [operation.name, operation.returns]));
  declared.set("settle", "void");

  function verifySchedule(evidence: ScheduleEvidence, id: string, steps: Step[], oracle: Oracle): boolean | undefined {
    assert.equal(evidence.id, id);
    assert.ok(Array.isArray(evidence.trace) && evidence.trace.length <= steps.length);
    const observations = new Map<string, RuntimeValue>();
    let completed = 0;
    for (const [index, event] of evidence.trace.entries()) {
      const step = steps[index];
      assert.ok(step);
      assert.equal(event.id, step.id);
      assert.equal(event.op, step.op);
      if (event.outcome === "error") {
        assert.equal(index, evidence.trace.length - 1);
        assert.equal(event.value, undefined);
        break;
      }
      assert.equal(event.outcome, "completed");
      let value: RuntimeValue | undefined;
      if (typeof event.value === "object" && event.value !== null) {
        assert.deepEqual(event.value, { handle: true });
        value = Symbol();
      } else {
        value = event.value;
      }
      assert.equal(valueType(value), declared.get(step.op));
      if (value !== undefined) observations.set(step.id, value);
      completed++;
    }
    if (!evidence.assertion) {
      assert.ok(evidence.reason && ["BINDING_ERROR", "TIMEOUT", "PENDING_WORK"].includes(evidence.reason));
      return undefined;
    }
    assert.equal(completed, steps.length);
    assert.equal(evidence.reason, undefined);
    const assertion = evaluate(oracle, observations);
    assert.deepEqual(evidence.assertion, assertion);
    return assertion.holds;
  }

  for (const [index, evidence] of result.controls.entries()) {
    const control = manifest.controls[index];
    assert.ok(control);
    const holds = verifySchedule(evidence, control.id, control.experiment, control.oracle);
    if (!holds) {
      assert.equal(index, result.controls.length - 1);
      assert.equal(result.experiment, undefined);
      assert.equal(result.status, "INCONCLUSIVE");
      assert.equal(result.reason, "CONTROL_FAILED");
      return result;
    }
  }
  assert.equal(result.controls.length, manifest.controls.length);
  assert.ok(result.experiment);
  const holds = verifySchedule(result.experiment, "experiment", manifest.experiment, manifest.oracle);
  assert.equal(result.status, holds === undefined ? "INCONCLUSIVE" : holds ? "PASS" : "FAIL");
  assert.equal(result.reason, holds === undefined ? result.experiment.reason : undefined);
  return result;
}
