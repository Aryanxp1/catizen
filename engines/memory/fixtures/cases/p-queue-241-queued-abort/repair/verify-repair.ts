import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { verifyReviewedRepair } from "../../../../packages/engine/src/repair/verify.ts";
import { adapterDigest } from "../../../../packages/runner/src/sandbox.ts";
import { parseManifest } from "../../../../packages/protocol/src/index.ts";

const fixture = import.meta.dirname;
const repository = process.argv[2];
assert.ok(repository, "Usage: node fixtures/cases/p-queue-241-queued-abort/repair/verify-repair.ts <local p-queue clone>");
const baseRevision = "3bd13ea130b105d8521e0ba4115a68671967200d";
const expectedPatchDigest = "sha256:dd0165d72f11a202714c2baa9f845fa937ba25011916fe91b1f81444b956827d";
const approvedPaths = ["source/index.ts"];
const suiteLockDigest = "sha256:da18cd43f00c1051b98a26df5c1b3c1130e73017c82fe0f6025692e7e6228823";
const manifest = parseManifest(JSON.parse(await readFile(resolve(fixture, "../vaccine.json"), "utf8")));
const source = await readFile(resolve(fixture, "../adapter.mjs"), "utf8");
const imageTag = `catizen-p-queue:${baseRevision}`;
const baselineImageId = execFileSync("docker", ["image", "inspect", "-f", "{{.Id}}", imageTag], { encoding: "utf8" }).trim();
assert.equal(execFileSync("docker", ["image", "inspect", "-f", '{{ index .Config.Labels "org.catizen.source.revision" }}', baselineImageId], { encoding: "utf8" }).trim(), baseRevision);

const sha = (bytes: string | Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const frozenFiles = ["../vaccine.json", "../adapter.mjs", "repair.patch", "suite-lock.json"];
const frozenBefore = await Promise.all(frozenFiles.map(async (file) => sha(await readFile(resolve(fixture, file)))));
assert.equal(frozenBefore[3], suiteLockDigest);
const docker = (args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const result = await verifyReviewedRepair({
  repository: resolve(repository), baseRevision,
  patchPath: resolve(fixture, "repair.patch"), expectedPatchDigest, approvedPaths,
  baselineImageId, manifest,
  reviewedAdapter: { source, digest: adapterDigest(source) },
  evidence: [manifest.provenance.source_url],
  async runTargetChecks(worktree) {
    // Dependencies come from the pinned suite lock with lifecycle scripts disabled; checks then run offline.
    await copyFile(resolve(fixture, "suite-lock.json"), join(worktree, "package-lock.json"));
    const mount = ["--rm", "--user", "0", "-e", "HOME=/tmp", "-v", `${worktree}:/w`, "-w", "/w", "--entrypoint", "sh", "catizen-runner:kickoff", "-c"];
    docker(["run", "--network", "host", ...mount, "npm ci --package-lock=true --include=dev --ignore-scripts --no-audit --no-fund"]);
    const checks = [
      { name: "existing-suite", command: "node --import=tsx/esm --test --test-timeout=60000 test/*.ts" },
      { name: "typecheck", command: "./node_modules/.bin/tsc --noEmit -p ." },
      { name: "lint-changed", command: "./node_modules/.bin/xo source/index.ts" },
    ];
    return checks.map(({ name, command }) => {
      try {
        const out = docker(["run", "--network", "none", ...mount, `${command} 2>&1`]);
        const summary = out.split("\n").filter((line) => /^ℹ (tests|pass|fail) /.test(line)).join("; ") || undefined;
        return { name, command, exitCode: 0, summary };
      } catch (error) {
        return { name, command, exitCode: (error as { status?: number }).status ?? 1 };
      }
    });
  },
  async buildRepairedImage(worktree) {
    const context = await mkdtemp(join(tmpdir(), "catizen-p-queue-repair-image-"));
    try {
      await cp(resolve(fixture, "../subject"), context, { recursive: true });
      await cp(join(worktree, "source"), join(context, "source"), { recursive: true, force: true });
      execFileSync("npm", ["ci", "--include=dev", "--ignore-scripts"], { cwd: context, stdio: ["ignore", 2, 2] });
      execFileSync("./node_modules/.bin/tsc", ["--ignoreConfig", "--target", "ES2024", "--module", "NodeNext", "--types", "node", "--strict", "--skipLibCheck", "--outDir", "dist", "source/index.ts"], { cwd: context, stdio: ["ignore", "inherit", "inherit"] });
      execFileSync("npm", ["prune", "--omit=dev", "--ignore-scripts"], { cwd: context, stdio: ["ignore", 2, 2] });
      await rm(join(context, ".dockerignore"), { force: true });
      await writeFile(join(context, "Dockerfile.repair"), [
        "FROM catizen-runner:kickoff",
        `LABEL org.catizen.repair.digest=${expectedPatchDigest}`,
        "COPY package.json /subject/package.json",
        "COPY node_modules /subject/node_modules",
        "COPY dist /subject/dist",
      ].join("\n") + "\n");
      const tag = `catizen-p-queue-repair:${expectedPatchDigest.slice(7, 19)}`;
      execFileSync("docker", ["build", "-f", join(context, "Dockerfile.repair"), "--tag", tag, context], { stdio: ["ignore", "inherit", "inherit"] });
      return execFileSync("docker", ["image", "inspect", "-f", "{{.Id}}", tag], { encoding: "utf8" }).trim();
    } finally {
      await rm(context, { recursive: true, force: true });
    }
  },
});
const frozenAfter = await Promise.all(frozenFiles.map(async (file) => sha(await readFile(resolve(fixture, file)))));
assert.deepEqual(frozenAfter, frozenBefore, "frozen verifier inputs changed during repair");
const summarize = (runs: typeof result.before) => runs.map(({ result: run, outputDigest }) => ({ status: run.status, outputDigest }));
console.log(JSON.stringify({
  baseRevision: result.baseRevision, patchDigest: result.patchDigest, changedPaths: result.changedPaths,
  frozen: { ...result.frozen, files: Object.fromEntries(frozenFiles.map((file, i) => [file, frozenAfter[i]])) },
  repairedImageId: result.repairedImageId, targetChecks: result.targetChecks,
  before: summarize(result.before), after: summarize(result.after), executionNetwork: "none",
}, null, 2));
