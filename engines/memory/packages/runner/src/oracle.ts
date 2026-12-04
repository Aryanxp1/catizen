import type { Argument, Oracle, Scalar, ValueType } from "@catizen/protocol";

export type RuntimeValue = Scalar | symbol;

export function valueType(value: RuntimeValue | undefined): ValueType | "void" | "invalid" {
  if (value === undefined) return "void";
  if (value === null) return "null";
  if (typeof value === "symbol") return "handle";
  if (typeof value === "number") return Number.isFinite(value) ? "number" : "invalid";
  if (typeof value === "string") return value.isWellFormed() && value.length <= 4096 ? "string" : "invalid";
  return typeof value === "boolean" ? "boolean" : "invalid";
}

export function resolveArgument(value: Argument, results: ReadonlyMap<string, RuntimeValue>): RuntimeValue {
  if (typeof value !== "object" || value === null) return value;
  const result = results.get(value.ref);
  if (result === undefined) throw new Error("Result missing");
  return result;
}

export function evaluate(oracle: Oracle, results: ReadonlyMap<string, RuntimeValue>) {
  const actual = resolveArgument(oracle.left, results);
  const expected = resolveArgument(oracle.right, results);
  if (typeof actual === "symbol" || typeof expected === "symbol") throw new Error("Oracle received a handle");
  let holds: boolean;
  switch (oracle.op) {
    case "eq": holds = actual === expected; break;
    case "neq": holds = actual !== expected; break;
    case "lte": holds = Number(actual) <= Number(expected); break;
    case "gte": holds = Number(actual) >= Number(expected); break;
  }
  return { op: oracle.op, actual, expected, holds };
}
