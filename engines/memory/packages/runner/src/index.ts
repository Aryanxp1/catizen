import { digestJson, parseManifest } from "@catizen/protocol";
import type { Oracle, Scalar, Step, VaccineManifest } from "@catizen/protocol";
import { evaluate, resolveArgument, valueType } from "./oracle.ts";
import type { RuntimeValue } from "./oracle.ts";
import { createScheduler, PendingWorkError } from "./scheduler.ts";
import type { AdapterContext } from "./scheduler.ts";

export { deferred } from "./scheduler.ts";
export type { AdapterContext } from "./scheduler.ts";
export type { RuntimeValue } from "./oracle.ts";

export type Binding = (...args: RuntimeValue[]) => RuntimeValue | undefined | Promise<RuntimeValue | undefined>;
export type AdapterFactory = (context: AdapterContext) => ReadonlyMap<string, Binding>;

export type Applicability =
  | { decision: "YES"; evidence: readonly string[] }
  | { decision: "NO" | "UNKNOWN"; reason: string };

export interface StepEvent {
  id: string;
  op: string;
  outcome: "completed" | "error";
  value?: Scalar | { handle: true };
}

export interface ScheduleEvidence {
  id: string;
  trace: StepEvent[];
  assertion?: { op: Oracle["op"]; actual: Scalar; expected: Scalar; holds: boolean };
  reason?: "TIMEOUT" | "PENDING_WORK" | "BINDING_ERROR";
}

export interface ExperimentResult {
  status: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_APPLICABLE";
  reason?: string;
  manifestDigest: string;
  seed: number;
  controls: ScheduleEvidence[];
  experiment?: ScheduleEvidence;
}

async function runSchedule(
  id: string,
  steps: Step[],
  oracle: Oracle,
  operations: VaccineManifest["operations"],
  createAdapter: AdapterFactory,
  seed: number,
  signal: AbortSignal,
): Promise<ScheduleEvidence> {
  const trace: StepEvent[] = [];
  const scheduler = createScheduler();
  const values = new Map<string, RuntimeValue>();
  const declared = new Map(operations.map((op) => [op.name, op]));
  let current: Step | undefined;
  // A slow asynchronous binding may ignore the signal. The outer process is still
  // responsible for hard resource limits and terminating synchronous or detached work.
  let abortListener: (() => void) | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      abortListener = () => reject(signal.reason);
      signal.addEventListener("abort", abortListener, { once: true });
      if (signal.aborted) abortListener();
    });
    const execute = async () => {
      signal.throwIfAborted();
      const adapter = createAdapter({ signal, seed, track: scheduler.track });
      for (const step of steps) {
        signal.throwIfAborted();
        current = step;
        if (step.op === "settle") {
          await scheduler.settle(signal);
        } else {
          const binding = adapter.get(step.op);
          const operation = declared.get(step.op);
          if (!binding || !operation) throw new Error("Operation is not bound");
          const result = await binding(...step.args.map((arg) => resolveArgument(arg, values)));
          signal.throwIfAborted();
          if (valueType(result) !== operation.returns) throw new Error("Binding returned the wrong type");
          if (result !== undefined) values.set(step.id, result);
        }
        const result = values.get(step.id);
        trace.push({
          id: step.id,
          op: step.op,
          outcome: "completed",
          ...(result === undefined ? {} : { value: typeof result === "symbol" ? { handle: true } : result }),
        });
        current = undefined;
      }
      await scheduler.finish(signal);
      return evaluate(oracle, values);
    };
    const assertion = await Promise.race([deadline, execute()]);
    return { id, trace, assertion };
  } catch (error) {
    if (current) trace.push({ id: current.id, op: current.op, outcome: "error" });
    const reason = signal.aborted ? "TIMEOUT" : error instanceof PendingWorkError ? "PENDING_WORK" : "BINDING_ERROR";
    return { id, trace, reason };
  } finally {
    if (abortListener) signal.removeEventListener("abort", abortListener);
  }
}

export async function runExperiment(
  input: unknown,
  createAdapter: AdapterFactory,
  applicability: Applicability,
  seed = 0,
): Promise<ExperimentResult> {
  const manifest = parseManifest(input);
  if (!Number.isSafeInteger(seed) || seed < 0) throw new RangeError("Seed must be a nonnegative safe integer");
  const controls: ScheduleEvidence[] = [];
  const result = { manifestDigest: digestJson(manifest), seed, controls };
  if (applicability.decision !== "YES") {
    return {
      ...result,
      status: applicability.decision === "NO" ? "NOT_APPLICABLE" : "INCONCLUSIVE",
      reason: applicability.reason,
    };
  }
  if (applicability.evidence.length === 0 || applicability.evidence.some((entry) => !entry.trim())) {
    return { ...result, status: "INCONCLUSIVE", reason: "MISSING_APPLICABILITY_EVIDENCE" };
  }
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error("Experiment timed out")), manifest.limits.timeout_ms);
  try {
    for (const control of manifest.controls) {
      const evidence = await runSchedule(
        control.id, control.experiment, control.oracle, manifest.operations, createAdapter, seed, deadline.signal,
      );
      controls.push(evidence);
      if (!evidence.assertion?.holds) return { ...result, status: "INCONCLUSIVE", reason: "CONTROL_FAILED" };
    }
    const experiment = await runSchedule(
      "experiment", manifest.experiment, manifest.oracle, manifest.operations, createAdapter, seed, deadline.signal,
    );
    if (!experiment.assertion) {
      return { ...result, experiment, status: "INCONCLUSIVE", reason: experiment.reason ?? "NO_ASSERTION" };
    }
    return { ...result, experiment, status: experiment.assertion.holds ? "PASS" : "FAIL" };
  } finally {
    clearTimeout(timer);
  }
}
