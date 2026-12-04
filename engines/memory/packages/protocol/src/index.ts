import { createHash } from "node:crypto";
import { TypeCompiler } from "@sinclair/typebox/compiler";
import { vaccineSchema } from "./schema.ts";
import type { Argument, Operation, Oracle, Step, VaccineManifest, ValueType } from "./schema.ts";

export { vaccineSchema } from "./schema.ts";
export type { Argument, Operation, Oracle, Scalar, Step, VaccineManifest, ValueType } from "./schema.ts";

// Sync event IDs use lowercase RFC UUIDs with a version and variant.
export const fixEventIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const maxFixSequence = 9223372036854775807n;

const validator = TypeCompiler.Compile(vaccineSchema);
const settle: Operation = { name: "settle", args: [], returns: "void" };

export class ManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ManifestError";
  }
}

function argumentType(value: Argument, results: ReadonlyMap<string, ValueType>): ValueType {
  if (typeof value === "object" && value !== null) {
    const type = results.get(value.ref);
    if (!type) throw new ManifestError(`Unknown, forward, or void result reference: ${value.ref}`);
    return type;
  }
  if (typeof value === "number" && !Number.isFinite(value)) throw new ManifestError("Non-finite argument");
  if (value === null) return "null";
  if (typeof value === "string") return "string";
  if (typeof value === "boolean") return "boolean";
  return "number";
}

function checkSchedule(
  steps: Step[], oracle: Oracle, operations: ReadonlyMap<string, Operation>, maxSteps: number,
): void {
  if (steps.length > maxSteps) throw new ManifestError("Schedule exceeds max_steps");
  const seen = new Set<string>();
  const results = new Map<string, ValueType>();
  for (const step of steps) {
    if (seen.has(step.id)) throw new ManifestError(`Duplicate step: ${step.id}`);
    const operation = operations.get(step.op);
    if (!operation) throw new ManifestError(`Unknown operation: ${step.op}`);
    if (step.after?.some((id) => !seen.has(id))) throw new ManifestError(`Invalid dependency: ${step.id}`);
    if (operation.args.length !== step.args.length || step.args.some(
      (arg, i) => argumentType(arg, results) !== operation.args[i],
    )) throw new ManifestError(`Argument types do not match operation: ${step.op}`);
    seen.add(step.id);
    if (operation.returns !== "void") results.set(step.id, operation.returns);
  }
  const left = argumentType(oracle.left, results);
  const right = argumentType(oracle.right, results);
  if (left !== right || left === "handle" || (["lte", "gte"].includes(oracle.op) && left !== "number")) {
    throw new ManifestError("Oracle operands are incompatible");
  }
}

export function parseManifest(input: unknown): VaccineManifest {
  // Normalize before schema validation so only canonical JSON data crosses the wire.
  const candidate: unknown = JSON.parse(canonicalJson(input));
  if (!validator.Check(candidate)) {
    const first = validator.Errors(candidate).First();
    throw new ManifestError(`Invalid manifest at ${first?.path || "/"}: ${first?.message ?? "schema mismatch"}`);
  }
  const operations = new Map<string, Operation>([[settle.name, settle]]);
  for (const op of candidate.operations) {
    if (operations.has(op.name)) throw new ManifestError(`Duplicate or reserved operation: ${op.name}`);
    operations.set(op.name, op);
  }
  checkSchedule(candidate.experiment, candidate.oracle, operations, candidate.limits.max_steps);
  const controls = new Set<string>();
  for (const control of candidate.controls) {
    if (controls.has(control.id)) throw new ManifestError(`Duplicate control: ${control.id}`);
    controls.add(control.id);
    checkSchedule(control.experiment, control.oracle, operations, candidate.limits.max_steps);
  }
  if (candidate.provenance.buggy_sha === candidate.provenance.fixed_sha) {
    throw new ManifestError("Buggy and fixed revisions must differ");
  }
  return candidate;
}

export function canonicalJson(input: unknown): string {
  const active = new Set<object>();
  function serialize(value: unknown, depth: number): string {
    if (depth > 64) throw new ManifestError("Canonical JSON depth limit exceeded");
    if (typeof value === "string" && value.isWellFormed()) return JSON.stringify(value);
    if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
    if (typeof value === "boolean" || value === null) return JSON.stringify(value);
    if (typeof value !== "object" || value === null) throw new ManifestError("Expected a JSON value");
    if (active.has(value)) throw new ManifestError("Cyclic JSON value");
    active.add(value);
    let result: string;
    if (Array.isArray(value)) {
      result = `[${Array.from(value, (child: unknown) => serialize(child, depth + 1)).join(",")}]`;
    } else {
      const prototype: unknown = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) throw new ManifestError("Expected a plain JSON object");
      const object = value as Record<string, unknown>;
      const entries = Object.keys(object).sort().map(
        (key) => `${serialize(key, depth + 1)}:${serialize(object[key], depth + 1)}`,
      );
      result = `{${entries.join(",")}}`;
    }
    active.delete(value);
    return result;
  }
  return serialize(input, 0);
}

export function digestJson(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

export function vaccineDigest(input: unknown): string {
  return digestJson(parseManifest(input));
}
