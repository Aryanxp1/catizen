import { Type } from "@sinclair/typebox";
import type { Static, TProperties } from "@sinclair/typebox";

const strict = <T extends TProperties>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });
const label = Type.String({ minLength: 1, maxLength: 512 });
const identifier = Type.String({ pattern: "^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$" });
const scalar = Type.Union([Type.String({ maxLength: 4096 }), Type.Number(), Type.Boolean(), Type.Null()]);
const reference = strict({ ref: identifier });
const argument = Type.Union([scalar, reference]);
const valueType = Type.Union([
  Type.Literal("string"), Type.Literal("number"), Type.Literal("boolean"),
  Type.Literal("null"), Type.Literal("handle"),
]);
const resultType = Type.Union([valueType, Type.Literal("void")]);
const operation = strict({
  name: identifier,
  args: Type.Array(valueType, { maxItems: 16 }),
  returns: resultType,
});
const step = strict({
  id: identifier,
  op: identifier,
  args: Type.Array(argument, { maxItems: 16 }),
  after: Type.Optional(Type.Array(identifier, { maxItems: 20 })),
});
const oracle = strict({
  op: Type.Union([Type.Literal("eq"), Type.Literal("neq"), Type.Literal("lte"), Type.Literal("gte")]),
  left: argument,
  right: argument,
});
const steps = Type.Array(step, { minItems: 1, maxItems: 100 });
const control = strict({ id: identifier, experiment: steps, oracle });
const mutation = strict({
  kind: Type.Union([
    Type.Literal("reorder"), Type.Literal("insert_rejection"),
    Type.Literal("insert_retry"), Type.Literal("insert_cancel"), Type.Literal("vary_input"),
  ]),
  max_variants: Type.Integer({ minimum: 1, maximum: 12 }),
});
const digest = Type.String({ pattern: "^sha256:[a-f0-9]{64}$" });
const sha = Type.String({ pattern: "^[a-f0-9]{40}$" });
const url = Type.String({ pattern: "^https://[^\\s]+$", maxLength: 2048 });

export const vaccineSchema = strict({
  schema_version: Type.Literal(1),
  id: Type.String({ pattern: "^[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)+$", maxLength: 128 }),
  version: Type.String({
    // Numeric components are strict. Prerelease/build identifiers follow SemVer.
    pattern: "^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)(?:\\.(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$",
    maxLength: 128,
  }),
  title: label,
  failure_family: Type.Union([
    Type.Literal("stale_completion"), Type.Literal("queued_cancellation"), Type.Literal("duplicate_execution"),
  ]),
  contract: label,
  prerequisites: Type.Array(label, { minItems: 1, maxItems: 32 }),
  exclusions: Type.Array(label, { maxItems: 32 }),
  operations: Type.Array(operation, { minItems: 1, maxItems: 32 }),
  experiment: steps,
  oracle,
  controls: Type.Array(control, { minItems: 1, maxItems: 8 }),
  mutations: Type.Array(mutation, { maxItems: 8 }),
  limits: strict({
    max_steps: Type.Integer({ minimum: 1, maximum: 100 }),
    timeout_ms: Type.Integer({ minimum: 1, maximum: 60_000 }),
  }),
  provenance: strict({
    source_url: url,
    buggy_sha: sha,
    fixed_sha: Type.Optional(sha),
    license: label,
    attribution: label,
  }),
  parent_digest: Type.Optional(digest),
});

export type VaccineManifest = Static<typeof vaccineSchema>;
export type Operation = Static<typeof operation>;
export type Step = Static<typeof step>;
export type Oracle = Static<typeof oracle>;
export type Argument = Static<typeof argument>;
export type ValueType = Static<typeof valueType>;
export type Scalar = Static<typeof scalar>;
