import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// These tests cover invalid and malformed inputs only. Every case fails validation before any Docker call.
const executable = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const caseDirectory = fileURLToPath(new URL("../../../fixtures/cases/p-queue-241-queued-abort/", import.meta.url));
const manifest = join(caseDirectory, "vaccine.json");
const adapter = join(caseDirectory, "adapter.mjs");
const adapterDigest = `sha256:${createHash("sha256").update(readFileSync(adapter)).digest("hex")}`;
const digest = `sha256:${"a".repeat(64)}`;
const revision = "3bd13ea130b105d8521e0ba4115a68671967200d";

function cli(...args: string[]) {
  return spawnSync(process.execPath, [executable, ...args], { encoding: "utf8" });
}

async function withDirectory(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "catizen-workflows-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function replayEvidence(overrides: Record<string, unknown> = {}) {
  return {
    manifest,
    adapter: { path: adapter, digest: adapterDigest },
    imageId: digest,
    seed: 0,
    applicability: { decision: "YES", evidence: ["https://github.com/sindresorhus/p-queue/issues/241"] },
    outputDigest: digest,
    ...overrides,
  };
}

function repairPlan(overrides: Record<string, unknown> = {}) {
  return {
    repository: "/nonexistent/repository",
    baseRevision: revision,
    patchPath: "repair.patch",
    expectedPatchDigest: digest,
    approvedPaths: ["source/index.ts"],
    baselineImageId: digest,
    manifest,
    adapter: { path: adapter, digest: adapterDigest },
    evidence: ["https://github.com/sindresorhus/p-queue/issues/241"],
    buildCommand: ["node", "build.mjs"],
    checks: [{ name: "existing-suite", command: ["node", "--test"] }],
    ...overrides,
  };
}

function evolvePlan(overrides: Record<string, unknown> = {}) {
  return {
    manifest,
    adapter: { path: adapter, digest: adapterDigest },
    targetImageId: digest,
    correctedImageId: digest,
    reviewed: {
      applicability: { decision: "YES", evidence: ["https://github.com/sindresorhus/p-queue/issues/241"] },
      mutations: [],
    },
    ...overrides,
  };
}

async function writePlan(directory: string, name: string, plan: unknown): Promise<string> {
  const path = join(directory, name);
  await writeFile(path, typeof plan === "string" ? plan : JSON.stringify(plan));
  return path;
}

test("help lists the init, replay, repair and evolve commands", () => {
  const result = cli("--help");
  assert.equal(result.status, 0, result.stderr);
  for (const command of ["init", "replay", "repair", "evolve"]) {
    assert.match(result.stdout, new RegExp(`^  ${command} `, "m"));
  }
});

test("replay rejects a missing argument, a missing file and malformed evidence with exit 3", async () => {
  await withDirectory(async (directory) => {
    const missingArgument = cli("replay");
    assert.equal(missingArgument.status, 3);
    assert.equal(missingArgument.stdout, "");

    const missingFile = cli("replay", join(directory, "absent.json"));
    assert.equal(missingFile.status, 3);
    assert.equal(missingFile.stdout, "");

    const malformed = cli("replay", await writePlan(directory, "malformed.json", "{not json"));
    assert.equal(malformed.status, 3);
    assert.equal(malformed.stdout, "");
  });
});

test("replay rejects unreviewed applicability and invalid image IDs before running anything", async () => {
  await withDirectory(async (directory) => {
    const notApplicable = await writePlan(directory, "na.json", replayEvidence({
      applicability: { decision: "UNKNOWN", reason: "not reviewed" },
    }));
    const undecided = cli("replay", notApplicable);
    assert.equal(undecided.status, 3);
    assert.equal(undecided.stdout, "");

    const badImage = await writePlan(directory, "image.json", replayEvidence({ imageId: "p-queue:latest" }));
    const result = cli("replay", badImage);
    assert.equal(result.status, 3);
    assert.equal(result.stdout, "");

    const unknownField = await writePlan(directory, "extra.json", replayEvidence({ status: "PASS" }));
    assert.equal(cli("replay", unknownField).status, 3);
  });
});

test("repair rejects a missing --plan, a missing plan and shell-string commands with exit 3", async () => {
  await withDirectory(async (directory) => {
    const missingFlag = cli("repair");
    assert.equal(missingFlag.status, 3);
    assert.equal(missingFlag.stdout, "");

    const missingPlan = cli("repair", "--plan", join(directory, "absent.json"));
    assert.equal(missingPlan.status, 3);
    assert.equal(missingPlan.stdout, "");

    const malformed = cli("repair", "--plan", await writePlan(directory, "malformed.json", "[]"));
    assert.equal(malformed.status, 3);
    assert.equal(malformed.stdout, "");

    const shellString = await writePlan(directory, "shell.json", repairPlan({ buildCommand: "npm run build" }));
    const result = cli("repair", "--plan", shellString);
    assert.equal(result.status, 3);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /buildCommand/);
  });
});

test("repair rejects a plan whose patch is missing before touching Git or Docker", async () => {
  await withDirectory(async (directory) => {
    const plan = await writePlan(directory, "plan.json", repairPlan({ patchPath: "absent.patch" }));
    const result = cli("repair", "--plan", plan);
    assert.equal(result.status, 3);
    assert.equal(result.stdout, "");
  });
});

test("evolve rejects a missing --plan, a missing plan and malformed reviewed input with exit 3", async () => {
  await withDirectory(async (directory) => {
    const missingFlag = cli("evolve");
    assert.equal(missingFlag.status, 3);
    assert.equal(missingFlag.stdout, "");

    const missingPlan = cli("evolve", "--plan", join(directory, "absent.json"));
    assert.equal(missingPlan.status, 3);
    assert.equal(missingPlan.stdout, "");

    const withoutReview = await writePlan(directory, "no-review.json", evolvePlan({ reviewed: undefined }));
    const missingReview = cli("evolve", "--plan", withoutReview);
    assert.equal(missingReview.status, 3);
    assert.equal(missingReview.stdout, "");

    const notApplicable = await writePlan(directory, "na.json", evolvePlan({
      reviewed: { applicability: { decision: "NO", evidence: ["x"] }, mutations: [] },
    }));
    const rejected = cli("evolve", "--plan", notApplicable);
    assert.equal(rejected.status, 3);
    assert.equal(rejected.stdout, "");
    assert.match(rejected.stderr, /applicability/);
  });
});

test("evolve rejects reviewed mutations that do not match the manifest declarations", async () => {
  await withDirectory(async (directory) => {
    const plan = await writePlan(directory, "mismatch.json", evolvePlan({
      reviewed: {
        applicability: { decision: "YES", evidence: ["https://github.com/sindresorhus/p-queue/issues/241"] },
        mutations: [{ kind: "reorder", max_variants: 99 }],
      },
    }));
    const result = cli("evolve", "--plan", plan);
    assert.equal(result.status, 3);
    assert.equal(result.stdout, "");
  });
});
