import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AdapterCache, matchDeterministicTemplate, renderRepairGuidance, runIsolatedRegressionCheck, selectExecutionPath } from "../src/fix-repair.ts";
import { upgradeFixToArtifact } from "../src/fix-artifacts.ts";

const asyncFix = {
  title: "Coalesce duplicate refreshes",
  symptom: "Concurrent reads trigger duplicate background refresh requests.",
  context: "The dashboard fires several reads while the cache is cold.",
  resolution: "Track each in-flight refresh in a per-key map and remove the entry in finally when it settles.",
  verification: { check: "node --test", outcome: "passed" as const },
};

const cancelledFix = {
  title: "Ignore pre-aborted work",
  symptom: "A pre-aborted task still invokes its callback instead of rejecting.",
  context: "Callers abort right before the queue drains.",
  resolution: "Check AbortSignal.aborted before enqueueing the task.",
  verification: { check: "node --test", outcome: "passed" as const },
};

const staleFix = {
  title: "Discard stale completions",
  symptom: "An obsolete request completes after invalidation and overwrites fresh state.",
  context: "The cache is cleared while a cold load is pending.",
  resolution: "Capture the generation and discard late results before publishing.",
  verification: { check: "node --test", outcome: "passed" as const },
};

const poolFix = {
  title: "Release connections in finally",
  symptom: "Database connections are not released and the pool is exhausted.",
  context: "Queries throw before the client is returned.",
  resolution: "Release the connection in a finally block on every path.",
  verification: { check: "node --test", outcome: "passed" as const },
};

test("selects all four execution paths from applicability and evidence", () => {
  assert.deepEqual(
    selectExecutionPath({
      applicability: "APPLICABLE",
      confidence: 0.9,
      hasCachedAdapter: true,
      hasDeterministicTemplate: true,
      evidenceLevel: "independently-verified",
    }),
    {
      path: "EXACT_VERIFIED_REUSE",
      frontierTokensNeeded: "zero",
      reason: "Cached adapter and qualified evidence match the current source hashes.",
    },
  );

  assert.equal(
    selectExecutionPath({
      applicability: "APPLICABLE",
      confidence: 0.7,
      hasCachedAdapter: false,
      hasDeterministicTemplate: true,
      evidenceLevel: "reproduced",
    }).path,
    "TRANSFERABLE_ADAPT",
  );

  assert.equal(
    selectExecutionPath({
      applicability: "UNKNOWN",
      confidence: 0.55,
      hasCachedAdapter: false,
      hasDeterministicTemplate: true,
      evidenceLevel: "agent-reported",
    }).path,
    "UNCERTAIN_EVIDENCE",
  );

  assert.equal(
    selectExecutionPath({
      applicability: "NOT_APPLICABLE",
      confidence: 0.9,
      hasCachedAdapter: true,
      hasDeterministicTemplate: true,
      evidenceLevel: "vaccine-qualified",
    }).path,
    "NO_MATCH_FALLBACK",
  );
});

test("matches deterministic templates for known failure families", () => {
  const cases = [
    [asyncFix, "in-flight-dedupe"],
    [cancelledFix, "pre-aborted-signal-guard"],
    [staleFix, "generation-stale-discard"],
    [poolFix, "try-finally-resource-release"],
  ] as const;

  for (const [fix, expected] of cases) {
    const artifact = upgradeFixToArtifact(fix);
    assert.equal(matchDeterministicTemplate(artifact)?.id, expected, fix.title);
  }

  const guidance = renderRepairGuidance("in-flight-dedupe", { symbol: "refresh", file: "src/cache.ts" });
  assert.match(guidance, /src\/cache\.ts/);
  assert.match(guidance, /refresh/);
  assert.throws(() => renderRepairGuidance("missing-template", {}));
});

test("adapter cache persists, invalidates on source hash drift, and revokes", () => {
  const directory = mkdtempSync(join(tmpdir(), "catizen-adapters-"));
  try {
    const digest = "sha256:" + "a".repeat(64);
    const cache = new AdapterCache({ directory, repoFingerprint: "repo-1" });
    const adapter = cache.putAdapter({
      artifactDigest: digest,
      targetFiles: ["src/cache.ts"],
      adapterSource: "export const refresh = coalesce(refresh);",
      adapterDigest: "sha256:" + "b".repeat(64),
      sourceHashes: { "src/cache.ts": "hash-v1" },
      evidenceLevel: "reproduced",
    });
    assert.ok(adapter.verifiedAt);
    assert.equal(statSync(cache.path).mode & 0o777, 0o600);

    const reopened = new AdapterCache({ directory, repoFingerprint: "repo-1" });
    assert.equal(
      reopened.getValidAdapter(digest, { "src/cache.ts": "hash-v1" })?.adapterDigest,
      "sha256:" + "b".repeat(64),
    );
    assert.equal(reopened.getValidAdapter(digest, { "src/cache.ts": "hash-v2" }), undefined);
    assert.equal(reopened.getValidAdapter(digest, { "src/cache.ts": "hash-v1" }), undefined);

    const otherRepo = new AdapterCache({ directory, repoFingerprint: "repo-2" });
    assert.equal(otherRepo.getValidAdapter(digest, { "src/cache.ts": "hash-v1" }), undefined);

    reopened.putAdapter({
      artifactDigest: digest,
      targetFiles: ["src/cache.ts"],
      adapterSource: "export const refresh = coalesce(refresh);",
      adapterDigest: "sha256:" + "b".repeat(64),
      sourceHashes: { "src/cache.ts": "hash-v1" },
      evidenceLevel: "reproduced",
    });
    assert.equal(reopened.revokeArtifact(digest), true);
    assert.equal(reopened.getValidAdapter(digest, { "src/cache.ts": "hash-v1" }), undefined);
    assert.equal(reopened.revokeArtifact(digest), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("isolated regression check passes, fails, strips secrets, and detects test mutation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "catizen-regression-"));
  const testPath = join(directory, "immutable.test.ts");
  writeFileSync(testPath, "export const value = 1;\n");
  const original = readFileSync(testPath, "utf8");
  const previous = process.env.CATIZEN_REGRESSION_TOKEN;
  process.env.CATIZEN_REGRESSION_TOKEN = "super-secret-token";

  try {
    const passing = await runIsolatedRegressionCheck({
      cwd: directory,
      command: ["node", "-e", "console.log('ok')"],
      readOnlyTestPaths: [testPath],
    });
    assert.equal(passing.passed, true);
    assert.equal(passing.exitCode, 0);
    assert.equal(passing.testIntegrityOk, true);
    assert.match(passing.outputDigest, /^sha256:[a-f0-9]{64}$/);
    assert.match(passing.stdoutTail, /ok/);

    const failing = await runIsolatedRegressionCheck({
      cwd: directory,
      command: ["node", "-e", "process.exit(3)"],
    });
    assert.equal(failing.passed, false);
    assert.equal(failing.exitCode, 3);

    const secretCheck = await runIsolatedRegressionCheck({
      cwd: directory,
      command: ["node", "-e", "console.log(process.env.CATIZEN_REGRESSION_TOKEN ?? 'missing')"],
    });
    assert.match(secretCheck.stdoutTail, /missing/);
    assert.doesNotMatch(secretCheck.stdoutTail, /super-secret-token/);

    const tampering = await runIsolatedRegressionCheck({
      cwd: directory,
      command: [
        "node",
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(testPath)}, "export const value = 2;\\n")`,
      ],
      readOnlyTestPaths: [testPath],
    });
    assert.equal(tampering.exitCode, 0);
    assert.equal(tampering.testIntegrityOk, false);
    assert.equal(tampering.passed, false);
    assert.notEqual(readFileSync(testPath, "utf8"), original);
  } finally {
    if (previous === undefined) delete process.env.CATIZEN_REGRESSION_TOKEN;
    else process.env.CATIZEN_REGRESSION_TOKEN = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});
