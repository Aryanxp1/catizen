import type { VaccineManifest } from "../src/index.ts";

export function exampleManifest(): VaccineManifest {
  return {
    schema_version: 1,
    id: "catizen.async.latest-result",
    version: "0.1.0",
    title: "Latest result wins",
    failure_family: "stale_completion",
    contract: "Only the latest request can update the visible value",
    prerequisites: ["Overlapping requests are supported"],
    exclusions: ["Completion order determines the visible value"],
    operations: [
      { name: "start", args: ["string"], returns: "handle" },
      { name: "resolve", args: ["handle"], returns: "void" },
      { name: "observe", args: [], returns: "string" },
    ],
    experiment: [
      { id: "first", op: "start", args: ["old"] },
      { id: "second", op: "start", args: ["new"] },
      { id: "completeSecond", op: "resolve", args: [{ ref: "second" }] },
      { id: "completeFirst", op: "resolve", args: [{ ref: "first" }] },
      { id: "idle", op: "settle", args: [] },
      { id: "visible", op: "observe", args: [] },
    ],
    oracle: { op: "eq", left: { ref: "visible" }, right: "new" },
    controls: [{
      id: "singleRequest",
      experiment: [
        { id: "first", op: "start", args: ["only"] },
        { id: "complete", op: "resolve", args: [{ ref: "first" }] },
        { id: "idle", op: "settle", args: [] },
        { id: "visible", op: "observe", args: [] },
      ],
      oracle: { op: "eq", left: { ref: "visible" }, right: "only" },
    }],
    mutations: [{ kind: "reorder", max_variants: 2 }],
    limits: { max_steps: 10, timeout_ms: 1_000 },
    provenance: {
      source_url: "https://example.com/synthetic-test-only",
      buggy_sha: "a".repeat(40),
      fixed_sha: "b".repeat(40),
      license: "MIT",
      attribution: "Synthetic protocol fixture",
    },
  };
}
