import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { verifyReviewedRepair } from "../../../../packages/engine/src/repair/verify.ts";
import { adapterDigest } from "../../../../packages/runner/src/sandbox.ts";
import { parseManifest } from "../../../../packages/protocol/src/index.ts";

const fixture = import.meta.dirname;
const repository = process.argv[2];
assert.ok(repository, "Usage: node fixtures/cases/async-deduplication/repair/verify-repair.ts <local async-cache-dedupe clone>");
const baseRevision = "9d7bcdbf867885245747fa62567f07056c229fa0";
const expectedPatchDigest = "sha256:81e89a64f0238a2bbd1099a651c0722175372afb71cc2de33082525db6a92e1c";
const approvedPaths = ["src/cache.js"];
const suiteLockDigest = "sha256:c89dd2c67cf20cc10019d10995667c45d907d0d8c5b372f1aab2daf4ca1ab4ae";
const manifest = parseManifest(JSON.parse(await readFile(resolve(fixture, "../vaccine.json"), "utf8")));
const source = await readFile(resolve(fixture, "../adapter.mjs"), "utf8");
const imageTag = `catizen-async-cache-dedupe:${baseRevision}`;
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
    // Dependencies come from the pinned suite lock with lifecycle scripts disabled; the suite then runs offline.
    // Upstream's `npm test` runs borp with coverage over every test file; the Redis-backed files
    // (base, transformer, storage-redis) and the wrangler-backed cloudflare file cannot run with --network none,
    // so they are excluded and named explicitly below.
    await copyFile(resolve(fixture, "suite-lock.json"), join(worktree, "package-lock.json"));
    const mount = ["--rm", "--user", "0", "-e", "HOME=/tmp", "-v", `${worktree}:/w`, "-w", "/w", "--entrypoint", "sh", "catizen-runner:kickoff", "-c"];
    docker(["run", "--network", "host", ...mount, "npm ci --package-lock=true --include=dev --ignore-scripts --no-audit --no-fund"]);
    const offlineSuite = [
      "test/cache.test.js", "test/clear.test.js", "test/stale.test.js", "test/storage-base.test.js",
      "test/storage-custom.test.js", "test/storage-memory.test.js", "test/ttl.test.js", "test/util.test.js",
    ].join(" ");
    const checks = [
      { name: "existing-suite", command: `./node_modules/.bin/borp --expose-gc ${offlineSuite}` },
      { name: "lint", command: "./node_modules/.bin/eslint" },
      { name: "types", command: "./node_modules/.bin/tsd" },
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
    // Same two-stage Dockerfile as the baseline image; only the repaired upstream sources differ.
    const context = await mkdtemp(join(tmpdir(), "catizen-async-cache-dedupe-repair-"));
    try {
      await cp(resolve(fixture, "../subject"), context, { recursive: true });
      await mkdir(join(context, "source", "src"), { recursive: true });
      await copyFile(join(worktree, "index.js"), join(context, "source", "index.js"));
      await cp(join(worktree, "src"), join(context, "source", "src"), { recursive: true });
      const tag = `catizen-async-cache-dedupe-repair:${expectedPatchDigest.slice(7, 19)}`;
      execFileSync("docker", [
        "build", "--network", "host", "--build-arg", `TARGET_SHA=${baseRevision}`,
        "--label", `org.catizen.repair.digest=${expectedPatchDigest}`,
        "--tag", tag, context,
      ], { stdio: ["ignore", "inherit", "inherit"] });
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
