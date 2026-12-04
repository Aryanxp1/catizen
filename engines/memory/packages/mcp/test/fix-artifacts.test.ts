import assert from "node:assert/strict";
import test from "node:test";
import { digestJson, parseManifest } from "@catizen/protocol";
import {
  formatCompactArtifact,
  qualifyEvidenceLevel,
  upgradeFixToArtifact,
} from "../src/fix-artifacts.ts";

const manifest = parseManifest({
  schema_version: 1,
  id: "catizen.async.dedupe",
  version: "1.0.0",
  title: "Dedupe in-flight work",
  failure_family: "duplicate_execution",
  contract: "At most one in-flight load per key.",
  prerequisites: ["async runtime"],
  exclusions: [],
  operations: [{ name: "load", args: [], returns: "number" }],
  experiment: [{ id: "one", op: "load", args: [] }],
  oracle: { op: "eq", left: { ref: "one" }, right: 1 },
  controls: [
    {
      id: "control",
      experiment: [{ id: "control-load", op: "load", args: [] }],
      oracle: { op: "eq", left: { ref: "control-load" }, right: 1 },
    },
  ],
  mutations: [],
  limits: { max_steps: 10, timeout_ms: 1000 },
  provenance: {
    source_url: "https://example.com/repo",
    buggy_sha: "a".repeat(40),
    fixed_sha: "b".repeat(40),
    license: "MIT",
    attribution: "test fixture",
  },
});

const fix = {
  title: "Coalesce duplicate refreshes",
  symptom: "Concurrent reads trigger duplicate background refresh requests.",
  context: "The dashboard fires several reads while the cache is cold.",
  rootCause: "Background reload calls were not deduplicated.",
  resolution:
    "Track each in-flight refresh in a per-key map and remove the entry in finally when it settles.",
  verification: { check: "node --test packages/mcp/test/fix-artifacts.test.ts", outcome: "passed" as const },
};

test("upgrades a plain fix into a structured repair artifact", () => {
  const artifact = upgradeFixToArtifact(fix);

  assert.equal(artifact.evidenceLevel, "agent-reported");
  assert.equal(artifact.artifact?.failureFamily, "async-concurrency");
  assert.equal(artifact.artifact?.mechanism, "repeated-work");
  assert.equal(artifact.artifact?.repairPlan.templateId, "in-flight-dedupe");
  assert.ok(artifact.artifact?.applicability.requires.includes("async-concurrency"));
  assert.ok((artifact.artifact?.repairPlan.constraints.length ?? 0) > 0);
  assert.match(artifact.artifact?.evidence.digest ?? "", /^sha256:[a-f0-9]{64}$/);
  assert.equal(artifact.verification.outcome, "passed");
});

test("links a protocol vaccine manifest digest into the artifact evidence", () => {
  const artifact = upgradeFixToArtifact(fix, {
    vaccineManifest: manifest,
    evidenceLevel: "vaccine-qualified",
    sourceRevision: "deadbeef",
  });
  const expected = digestJson(manifest);

  assert.equal(artifact.evidenceLevel, "vaccine-qualified");
  assert.equal(artifact.artifact?.vaccineDigest, expected);
  assert.equal(artifact.artifact?.evidence.level, "vaccine-qualified");
  assert.equal(artifact.artifact?.evidence.manifestDigest, expected);
  assert.equal(artifact.artifact?.evidence.sourceRevision, "deadbeef");
});

test("formats a compact machine-actionable summary under the token budget", () => {
  const artifact = upgradeFixToArtifact(fix, { vaccineManifest: manifest });
  const compact = formatCompactArtifact(artifact);

  assert.ok(compact.length <= 600, `expected <= 600 chars, got ${compact.length}`);
  assert.match(compact, /failure: async-concurrency/);
  assert.match(compact, /mechanism: repeated-work/);
  assert.match(compact, /strategy: /);
  assert.match(compact, /constraints: /);
  assert.match(compact, /verify: /);
  assert.match(compact, /evidence: agent-reported/);
  assert.match(compact, /template: in-flight-dedupe/);
});

test("qualifies evidence levels from decreasingly strong signals", () => {
  assert.equal(qualifyEvidenceLevel({ vaccineDigest: digestJson(manifest) }), "vaccine-qualified");
  assert.equal(qualifyEvidenceLevel({ isolatedVerification: true }), "independently-verified");
  assert.equal(qualifyEvidenceLevel({ reproduced: true }), "reproduced");
  assert.equal(qualifyEvidenceLevel({}), "agent-reported");
});
