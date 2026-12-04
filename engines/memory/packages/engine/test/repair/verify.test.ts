import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { adapterDigest } from "@catizen/runner/sandbox";
import { verifyReviewedRepair } from "../../src/repair/verify.ts";

const zero = "sha256:" + "0".repeat(64);
const fixture = new URL("../../../../fixtures/cases/p-queue-241-queued-abort/", import.meta.url);

test("repair verification rejects an invalid revision before touching Git or Docker", async () => {
  await assert.rejects(verifyReviewedRepair({
    repository: "/missing", baseRevision: "not-a-revision", patchPath: "/missing",
    expectedPatchDigest: zero, approvedPaths: ["source/a.ts"],
    baselineImageId: zero, buildRepairedImage: async () => "",
    manifest: {}, reviewedAdapter: { source: "", digest: "" }, evidence: ["reviewed"],
    runTargetChecks: async () => [],
  }), /Repair pins are invalid/);
});

test("a patch that writes outside the approved production paths is denied before any replay", async (t) => {
  const repo = await mkdtemp(join(tmpdir(), "catizen-repair-scope-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "test");
  await mkdir(join(repo, "source"));
  await mkdir(join(repo, "test"));
  await writeFile(join(repo, "source/index.ts"), "export const value = 1;\n");
  await writeFile(join(repo, "test/oracle.ts"), "export const expected = 1;\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  await writeFile(join(repo, "source/index.ts"), "export const value = 2;\n");
  await writeFile(join(repo, "test/oracle.ts"), "export const expected = 2;\n");
  const patch = git("diff") + "\n";
  git("checkout", "--", ".");
  const patchPath = join(repo, "..", `${repo.split("/").pop()}.patch`);
  await writeFile(patchPath, patch);
  t.after(() => rm(patchPath, { force: true }));

  const manifest = JSON.parse(await readFile(new URL("vaccine.json", fixture), "utf8"));
  const source = await readFile(new URL("adapter.mjs", fixture), "utf8");
  let replayed = false;
  await assert.rejects(verifyReviewedRepair({
    repository: repo, baseRevision: base, patchPath,
    expectedPatchDigest: `sha256:${createHash("sha256").update(patch).digest("hex")}`,
    approvedPaths: ["source/index.ts"], baselineImageId: zero,
    buildRepairedImage: async () => { replayed = true; return zero; },
    manifest, reviewedAdapter: { source, digest: adapterDigest(source) }, evidence: ["reviewed"],
    runTargetChecks: async () => { replayed = true; return []; },
  }), /changed paths differ from the approved production paths/);
  assert.equal(replayed, false);
  assert.equal(git("worktree", "list").split("\n").length, 1, "the disposable worktree is removed");
});

test("approving a test or fixture path for repair is denied", async () => {
  const manifest = JSON.parse(await readFile(new URL("vaccine.json", fixture), "utf8"));
  const source = await readFile(new URL("adapter.mjs", fixture), "utf8");
  const patchDir = await mkdtemp(join(tmpdir(), "catizen-repair-approval-"));
  try {
    const patchPath = join(patchDir, "p.patch");
    await writeFile(patchPath, "x");
    await assert.rejects(verifyReviewedRepair({
      repository: "/missing", baseRevision: "a".repeat(40), patchPath,
      expectedPatchDigest: `sha256:${createHash("sha256").update("x").digest("hex")}`,
      approvedPaths: ["test/advanced.ts"], baselineImageId: zero,
      buildRepairedImage: async () => zero, manifest,
      reviewedAdapter: { source, digest: adapterDigest(source) }, evidence: ["reviewed"],
      runTargetChecks: async () => [],
    }), /Approved paths must be unique production paths/);
  } finally {
    await rm(patchDir, { recursive: true, force: true });
  }
});
