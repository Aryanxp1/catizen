import assert from "node:assert/strict";
import test from "node:test";
import { MatchInputError, assessApplicability } from "../src/index.ts";
import { makeManifest } from "./fixtures.ts";

const manifest = makeManifest({
  id: "catizen.async.applicability",
  title: "Applicability fixture",
  contract: "Queued abort handling",
  prerequisites: [
    "The queue accepts abort signals",
    "Already aborted work is rejected",
  ],
  exclusions: ["Cancellation of a running task"],
});

const [firstPrerequisite, secondPrerequisite] = manifest.prerequisites;
const [exclusion] = manifest.exclusions;

test("explicit supporting and refuting evidence produces a YES decision", () => {
  const decision = assessApplicability({
    manifest,
    evidence: [{
      id: "test-queued-abort",
      text: "A queued task with an aborted signal rejects immediately.",
      supports: [firstPrerequisite!, secondPrerequisite!],
      refutes: [exclusion!],
    }],
  });
  assert.equal(decision.decision, "YES");
  assert.deepEqual(decision.evidence, ["test-queued-abort"]);
  assert.equal(decision.requirements.length, 3);
  assert.ok(decision.requirements.every((requirement) =>
    requirement.decision === "YES" || requirement.decision === "NO"));
});

test("a refuted prerequisite yields a reasoned NO decision", () => {
  const decision = assessApplicability({
    manifest,
    evidence: [{
      id: "test-no-signal",
      text: "The queue does not accept per-task abort signals.",
      refutes: [firstPrerequisite!],
    }],
  });
  assert.equal(decision.decision, "NO");
  if (decision.decision !== "NO") assert.fail("expected NO");
  assert.match(decision.reason, /PREREQUISITE_NOT_SATISFIED/);
  assert.deepEqual(decision.evidence, ["test-no-signal"]);
});

test("a triggered exclusion yields a reasoned NO decision", () => {
  const decision = assessApplicability({
    manifest,
    evidence: [
      {
        id: "prereqs",
        text: "Supported.",
        supports: [firstPrerequisite!, secondPrerequisite!],
      },
      {
        id: "running-cancel",
        text: "Running tasks are cancelled too.",
        supports: [exclusion!],
      },
    ],
  });
  assert.equal(decision.decision, "NO");
  if (decision.decision !== "NO") assert.fail("expected NO");
  assert.match(decision.reason, /EXCLUSION_APPLIES/);
});

test("missing evidence abstains with UNKNOWN", () => {
  const decision = assessApplicability({ manifest, evidence: [] });
  assert.equal(decision.decision, "UNKNOWN");
  if (decision.decision !== "UNKNOWN") assert.fail("expected UNKNOWN");
  assert.match(decision.reason, /INSUFFICIENT_EVIDENCE/);
  assert.deepEqual(decision.evidence, []);
  assert.ok(decision.requirements.every((requirement) => requirement.decision === "UNKNOWN"));
});

test("unclassified excerpts and conflicting evidence abstain", () => {
  const unclassified = assessApplicability({
    manifest,
    evidence: [
      {
        id: "docs-queue",
        text: "The queue never accepts abort signals.",
      },
      {
        id: "docs-abort",
        text: "Already aborted work is rejected before it enters the queue.",
      },
      {
        id: "docs-running",
        text: "Cancellation of a running task is out of scope.",
        refutes: [exclusion!],
      },
    ],
  });
  assert.equal(unclassified.decision, "UNKNOWN");
  assert.equal(unclassified.requirements[0]?.decision, "UNKNOWN");

  const conflicted = assessApplicability({
    manifest: { prerequisites: [firstPrerequisite!], exclusions: [] },
    evidence: [
      {
        id: "docs-queue",
        text: "The queue accepts abort signals.",
        supports: [firstPrerequisite!],
      },
      {
        id: "test-queue",
        text: "The queue ignored the supplied signal.",
        refutes: [firstPrerequisite!],
      },
    ],
  });
  assert.equal(conflicted.decision, "UNKNOWN");
  assert.equal(conflicted.requirements[0]?.reason, "CONTRADICTORY_EVIDENCE");
  assert.deepEqual(conflicted.evidence, ["docs-queue", "test-queue"]);
});

test("evidence ids are required and unique", () => {
  assert.throws(
    () => assessApplicability({
      manifest,
      evidence: [{ id: " ", text: "value" }],
    }),
    MatchInputError,
  );
  assert.throws(
    () => assessApplicability({
      manifest,
      evidence: [
        { id: "same", text: "first" },
        { id: "same", text: "second" },
      ],
    }),
    MatchInputError,
  );
});
