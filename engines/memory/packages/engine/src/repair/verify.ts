import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { digestJson, parseManifest } from "@catizen/protocol";
import { adapterDigest, runIsolated, SandboxError } from "@catizen/runner/sandbox";
import type { SandboxEvidence } from "@catizen/runner/sandbox";

const exec = promisify(execFile);
const patchDigest = (patch: string) => `sha256:${createHash("sha256").update(patch).digest("hex")}`;

export interface RepairVerificationInput {
  repository: string;
  baseRevision: string;
  patchPath: string;
  expectedPatchDigest: string;
  approvedPaths: string[];
  baselineImageId: string;
  buildRepairedImage(worktree: string): Promise<string>;
  manifest: unknown;
  reviewedAdapter: { source: string; digest: string };
  evidence: string[];
  /** Runs the target's agreed existing checks (suite, build, typecheck) in the repaired worktree. */
  runTargetChecks(worktree: string): Promise<TargetCheckResult[]>;
  seed?: number;
}

export interface TargetCheckResult {
  name: string;
  command: string;
  exitCode: number;
  summary?: string;
}

export interface RepairVerificationResult {
  baseRevision: string;
  patchDigest: string;
  changedPaths: string[];
  build: "PASS";
  frozen: { manifestDigest: string; adapterDigest: string };
  repairedImageId: string;
  targetChecks: TargetCheckResult[];
  before: SandboxEvidence[];
  after: SandboxEvidence[];
}

export async function verifyReviewedRepair(input: RepairVerificationInput): Promise<RepairVerificationResult> {
  if (!/^[0-9a-f]{40}$/.test(input.baseRevision) ||
      !/^sha256:[0-9a-f]{64}$/.test(input.expectedPatchDigest) ||
      !/^sha256:[0-9a-f]{64}$/.test(input.baselineImageId)) {
    throw new SandboxError("DENIED", "Repair pins are invalid");
  }
  const manifest = parseManifest(input.manifest);
  if (input.reviewedAdapter.digest !== adapterDigest(input.reviewedAdapter.source) || !input.evidence.length) {
    throw new SandboxError("DENIED", "The frozen witness or applicability evidence is invalid");
  }
  const frozen = { manifestDigest: digestJson(manifest), adapterDigest: input.reviewedAdapter.digest };
  const patch = await readFile(input.patchPath, "utf8");
  const actualDigest = patchDigest(patch);
  if (actualDigest !== input.expectedPatchDigest) throw new SandboxError("DENIED", "Repair patch digest differs from approval");

  const approved = [...new Set(input.approvedPaths)].sort();
  if (approved.length !== input.approvedPaths.length || approved.some((path) =>
    !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(path) ||
    /(^|\/)(test|tests|__tests__|fixture|fixtures)(\/|$)/i.test(path))) {
    throw new SandboxError("DENIED", "Approved paths must be unique production paths");
  }

  const worktree = await mkdtemp(join(tmpdir(), "catizen-repair-"));
  try {
    await rm(worktree, { recursive: true, force: true });
    await exec("git", ["-C", input.repository, "worktree", "add", "--detach", worktree, input.baseRevision]);
    await exec("git", ["-C", worktree, "apply", "--check", input.patchPath]);
    await exec("git", ["-C", worktree, "apply", input.patchPath]);
    const { stdout } = await exec("git", ["-C", worktree, "diff", "--name-only", "--diff-filter=ACDMRTUXB", input.baseRevision]);
    const changedPaths = stdout.trim().split("\n").filter(Boolean).sort();
    if (changedPaths.length !== approved.length || changedPaths.some((path, i) => path !== approved[i])) {
      throw new SandboxError("DENIED", "Repair changed paths differ from the approved production paths");
    }
    await exec("git", ["-C", worktree, "diff", "--check", input.baseRevision]);

    const before = await replay(input, manifest, input.baselineImageId);
    const repairedImageId = await input.buildRepairedImage(worktree);
    if (!/^sha256:[0-9a-f]{64}$/.test(repairedImageId) || repairedImageId === input.baselineImageId) {
      throw new SandboxError("SETUP_FAILED", "Repair build did not produce a distinct local image");
    }
    const after = await replay(input, manifest, repairedImageId);
    const targetChecks = await input.runTargetChecks(worktree);
    if (before.some((run) => run.result.status !== "FAIL") || after.some((run) => run.result.status !== "PASS") ||
        before.some((run) => run.outputDigest !== before[0]?.outputDigest) ||
        after.some((run) => run.outputDigest !== after[0]?.outputDigest)) {
      throw new SandboxError("RUN_FAILED", "The frozen witness did not reproduce fail-before and pass-after");
    }
    if (!targetChecks.length || targetChecks.some((check) => check.exitCode !== 0)) {
      throw new SandboxError("RUN_FAILED", "The target's agreed checks did not pass on the repaired worktree");
    }
    // The witness and oracle must be byte-identical to what was approved before the repair started.
    if (digestJson(manifest) !== frozen.manifestDigest || adapterDigest(input.reviewedAdapter.source) !== frozen.adapterDigest) {
      throw new SandboxError("DENIED", "Frozen verifier inputs changed during repair");
    }
    return {
      baseRevision: input.baseRevision, patchDigest: actualDigest, changedPaths, build: "PASS",
      frozen, repairedImageId, targetChecks, before, after,
    };
  } finally {
    await exec("git", ["-C", input.repository, "worktree", "remove", "--force", worktree]).catch(() => {});
    await rm(worktree, { recursive: true, force: true });
  }
}

async function replay(input: RepairVerificationInput, manifest: ReturnType<typeof parseManifest>, imageId: string) {
  const evidence: SandboxEvidence[] = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    evidence.push(await runIsolated({
      manifest, seed: input.seed ?? 0, imageId,
      reviewedAdapter: input.reviewedAdapter,
      applicability: { decision: "YES", evidence: input.evidence },
    }));
  }
  return evidence;
}
