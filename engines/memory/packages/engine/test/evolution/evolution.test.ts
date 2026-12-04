import assert from "node:assert/strict";
import { test } from "node:test";
import { parseManifest } from "@catizen/protocol";
import type { VaccineManifest } from "@catizen/protocol";
import { runExperiment } from "@catizen/runner";
import type { AdapterFactory, Binding } from "@catizen/runner";
import { EvolutionError, evolveExperiment } from "../../src/evolution/index.ts";
import type { EvolutionReplay, EvolutionReplayRequest } from "../../src/evolution/index.ts";

interface ManifestOverrides {
  experiment?: VaccineManifest["experiment"];
  oracle?: VaccineManifest["oracle"];
  mutations?: VaccineManifest["mutations"];
  limits?: VaccineManifest["limits"];
}

function manifest(overrides: ManifestOverrides = {}): VaccineManifest {
  return parseManifest({
    schema_version: 1,
    id: "catizen.synthetic.evolution",
    version: "1.0.0",
    title: "Synthetic evolution fixture",
    failure_family: "stale_completion",
    contract: "Only the latest write is visible",
    prerequisites: ["Writes can be observed"],
    exclusions: [],
    operations: [
      { name: "write", args: ["string"], returns: "void" },
      { name: "observe", args: [], returns: "string" },
    ],
    experiment: [
      { id: "old", op: "write", args: ["old"] },
      { id: "new", op: "write", args: ["new"] },
      { id: "seen", op: "observe", args: [] },
    ],
    oracle: { op: "eq", left: { ref: "seen" }, right: "new" },
    controls: [{
      id: "single",
      experiment: [
        { id: "only", op: "write", args: ["ok"] },
        { id: "seen", op: "observe", args: [] },
      ],
      oracle: { op: "eq", left: { ref: "seen" }, right: "ok" },
    }],
    mutations: [],
    limits: { max_steps: 20, timeout_ms: 1_000 },
    provenance: {
      source_url: "https://example.test/synthetic-evolution",
      buggy_sha: "a".repeat(40),
      fixed_sha: "b".repeat(40),
      license: "MIT",
      attribution: "Synthetic evolution fixture",
    },
    ...overrides,
  });
}

const reviewedApplicability = {
  decision: "YES" as const,
  evidence: ["Synthetic latest-write contract"],
};

function adapter(mode: "buggy" | "fixed"): AdapterFactory {
  return () => {
    let first: string | undefined;
    let latest: string | undefined;
    return new Map<string, Binding>([
      ["write", (value) => {
        const text = String(value);
        if (first === undefined) first = text;
        latest = text;
      }],
      ["observe", () => mode === "buggy" ? (first ?? "") : (latest ?? "")],
    ]);
  };
}

function makeReplay(): { replay: EvolutionReplay; requests: EvolutionReplayRequest[] } {
  const requests: EvolutionReplayRequest[] = [];
  return {
    requests,
    replay: async (request) => {
      requests.push(request);
      return runExperiment(
        request.manifest,
        request.revision.role === "target" ? adapter("buggy") : adapter("fixed"),
        request.applicability,
        request.seed,
      );
    },
  };
}

test("bounded evolution confirms a distinct minimized witness and deduplicates schedules", async () => {
  const parent = manifest({ mutations: [{ kind: "insert_retry", max_variants: 2 }] });
  const reviewed = {
    applicability: reviewedApplicability,
    mutations: [{
      kind: "insert_retry" as const,
      max_variants: 2,
      before: "old",
      steps: [
        { id: "retry", op: "write", args: ["older"] },
        { id: "retry", op: "write", args: ["older"] },
      ],
    }],
  };
  const { replay, requests } = makeReplay();

  const result = await evolveExperiment(parent, reviewed, replay, { seed: 7 });

  assert.equal(result.status, "CONFIRMED");
  assert.equal(result.derivatives.length, 1);
  assert.equal(result.candidates.length, 2);
  assert.equal(result.candidates[0]?.status, "confirmed");
  assert.equal(result.candidates[1]?.status, "duplicate");
  assert.equal(result.candidates[1]?.reason, "DUPLICATE_SCHEDULE");

  const derivative = result.derivatives[0]!;
  assert.equal(derivative.manifest.parent_digest, result.parentDigest);
  assert.deepEqual(derivative.manifest.contract, parent.contract);
  assert.deepEqual(derivative.manifest.controls, parent.controls);
  assert.deepEqual(derivative.manifest.oracle, parent.oracle);
  assert.ok(derivative.minimized);
  assert.ok(derivative.manifest.experiment.length < parent.experiment.length + 1);
  assert.notEqual(derivative.witnessSignature, result.baseline?.witnessSignature);

  assert.equal(derivative.targetRuns.length, 3);
  assert.equal(derivative.correctedRuns.length, 3);
  assert.ok(derivative.targetRuns.every((run) => run.status === "FAIL"));
  assert.ok(derivative.correctedRuns.every((run) => run.status === "PASS"));

  const candidateRequests = requests.filter((request) =>
    request.manifestDigest === derivative.manifestDigest);
  const targetRequests = candidateRequests.filter((request) => request.revision.role === "target");
  const correctedRequests = candidateRequests.filter((request) => request.revision.role === "corrected");
  assert.equal(targetRequests.length, 3);
  assert.equal(correctedRequests.length, 3);
  assert.ok(targetRequests.every((request) => request.revision.sha === parent.provenance.buggy_sha));
  assert.ok(correctedRequests.every((request) => request.revision.sha === parent.provenance.fixed_sha));
  assert.deepEqual(targetRequests.map((request) => request.manifest),
    correctedRequests.map((request) => request.manifest));
});

test("evolution records honest no-discovery when variants are not distinct fixed witnesses", async () => {
  const parent = manifest({ mutations: [{ kind: "reorder", max_variants: 2 }] });
  const reviewed = {
    applicability: reviewedApplicability,
    mutations: [{ kind: "reorder" as const, max_variants: 2 }],
  };
  const { replay } = makeReplay();

  const result = await evolveExperiment(parent, reviewed, replay, { seed: 11, minimize: false });

  assert.equal(result.status, "NO_DISCOVERY");
  assert.equal(result.derivatives.length, 0);
  assert.ok(result.candidates.length > 0);
  assert.ok(result.candidates.every((candidate) => candidate.status !== "confirmed"));
  assert.ok(result.candidates.some((candidate) => candidate.status === "no_violation"));
  // [old, seen, new] observes the same wrong value as the parent, so it is the parent's witness again.
  assert.ok(result.candidates.some((candidate) => candidate.reason === "DUPLICATE_WITNESS"));
});

test("a different schedule that observes the same wrong value is a duplicate witness", async () => {
  const parent = manifest({ mutations: [{ kind: "insert_retry", max_variants: 1 }] });
  const reviewed = {
    applicability: reviewedApplicability,
    mutations: [{
      kind: "insert_retry" as const,
      max_variants: 1,
      before: "seen",
      steps: [{ id: "retry", op: "write", args: ["new"] }],
    }],
  };
  const { replay, requests } = makeReplay();

  const result = await evolveExperiment(parent, reviewed, replay, { seed: 5 });

  assert.equal(result.status, "NO_DISCOVERY");
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0]?.status, "duplicate");
  assert.equal(result.candidates[0]?.reason, "DUPLICATE_WITNESS");
  assert.equal(result.candidates[0]?.witnessSignature, result.baseline?.witnessSignature);
  assert.ok(requests.every((request) => request.revision.role === "target"), "duplicates skip corrected replays");
});

test("reviewed applicability and mutation assumptions must exactly match", async () => {
  const parent = manifest({ mutations: [{ kind: "reorder", max_variants: 2 }] });
  const { replay } = makeReplay();
  const reviewed = {
    applicability: reviewedApplicability,
    mutations: [{ kind: "reorder" as const, max_variants: 2 }],
  };

  await assert.rejects(
    evolveExperiment(parent, { ...reviewed, applicability: { decision: "YES", evidence: [] } }, replay),
    (error: unknown) => error instanceof EvolutionError && error.code === "INVALID_REVIEW",
  );
  await assert.rejects(
    evolveExperiment(parent, { ...reviewed, mutations: [] }, replay),
    /exactly match/,
  );
  await assert.rejects(
    evolveExperiment(parent, {
      ...reviewed,
      mutations: [{ kind: "reorder", max_variants: 1 }],
    }, replay),
    /exactly match/,
  );
  await assert.rejects(
    evolveExperiment(parent, {
      ...reviewed,
      mutations: [{ kind: "reorder", max_variants: 2, steps: [] }],
    }, replay),
    /unexpected key/,
  );
});

test("evolution enforces the twenty-step design limit before replaying", async () => {
  const experiment = Array.from({ length: 21 }, (_, index) => ({
    id: `step${index}`,
    op: "observe",
    args: [],
  }));
  const parent = manifest({
    experiment,
    oracle: { op: "eq", left: { ref: "step20" }, right: "ok" },
    mutations: [{ kind: "reorder", max_variants: 2 }],
    limits: { max_steps: 100, timeout_ms: 1_000 },
  });
  const { replay, requests } = makeReplay();

  await assert.rejects(
    evolveExperiment(parent, {
      applicability: reviewedApplicability,
      mutations: [{ kind: "reorder", max_variants: 2 }],
    }, replay),
    (error: unknown) => error instanceof EvolutionError && error.code === "LIMIT_EXCEEDED",
  );
  assert.equal(requests.length, 0);
});

test("candidate enumeration respects the twelve-candidate cap", async () => {
  const parent = manifest({ mutations: [{ kind: "vary_input", max_variants: 12 }] });
  const alternatives = Array.from({ length: 12 }, (_, index) => [`value${index}`]);
  const reviewed = {
    applicability: reviewedApplicability,
    mutations: [{
      kind: "vary_input" as const,
      max_variants: 12,
      step: "new",
      alternatives,
    }],
  };
  const { replay } = makeReplay();

  const result = await evolveExperiment(parent, reviewed, replay, { seed: 3, minimize: false });

  assert.equal(result.candidates.length, 12);
  assert.ok(result.candidates.every((candidate) => candidate.manifest.experiment.length <= 20));
  assert.equal(result.derivatives.length, 0);
});
