import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const fixture = import.meta.dirname;
assert.ok(process.argv[2], "Usage: node fixtures/cases/swr-4355-stale-page/repair/verify-repair.ts <local swr clone>");
const repository = resolve(process.argv[2]);
const baseRevision = "9ed1240a4cf799e316a793c22c6800cc6482d389";
const expectedPatchDigest = "sha256:39b2b0b697d0ac59e262e77f14d50d26094c5b6ed20c93c3190346fac7943065";
const approvedPaths = ["src/infinite/index.ts"];
const pnpmVersion = "10.33.0";
const replayPath = "test/stale-completion.replay.test.tsx";
const attempts = 3;
const frozenFiles = ["../vaccine.json", "../replay.test.tsx", "repair.patch"];
const approvedPathPattern = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;
const protectedPathPattern = /(^|\/)(test|tests|__tests__|fixture|fixtures)(\/|$)/i;
const ansi = /\u001b\[[0-9;]*m/g;

const sha256 = (bytes: Uint8Array | string) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

function git(cwd: string, args: string[]) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

async function freezeInputs() {
  const entries = await Promise.all(frozenFiles.map(async (file) => [file, sha256(await readFile(resolve(fixture, file)))] as const));
  return Object.fromEntries(entries);
}

// Every offline step runs in a user+network namespace that exposes only loopback.
function assertLoopbackOnly() {
  const devices = execFileSync("unshare", ["-rn", "cat", "/proc/net/dev"], { encoding: "utf8" })
    .split("\n").slice(2).map((line) => line.split(":")[0]?.trim()).filter(Boolean);
  assert.deepEqual(devices, ["lo"], "offline namespace must expose only loopback");
}

function offline(cwd: string, bin: string, args: string[]) {
  return spawnSync("unshare", ["-rn", bin, ...args], {
    cwd, encoding: "utf8", timeout: 300_000, maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, NODE_ENV: "test" },
  });
}

function installLocked(dir: string) {
  // Dependencies come from the upstream lockfile at the pinned revision; lifecycle scripts stay disabled.
  const result = spawnSync("npm", ["exec", "--yes", `--package=pnpm@${pnpmVersion}`, "--", "pnpm", "install", "--frozen-lockfile", "--ignore-scripts"], {
    cwd: dir, encoding: "utf8", timeout: 600_000, maxBuffer: 64 * 1024 * 1024, env: process.env,
  });
  assert.equal(result.status, 0, `locked install failed: ${result.stderr}`);
}

function changedPaths(dir: string) {
  return git(dir, ["diff", "--name-only", baseRevision]).trim().split("\n").filter(Boolean).sort();
}

async function withWorktree<T>(use: (dir: string, scratch: string) => Promise<T>): Promise<T> {
  const scratch = await mkdtemp(join(tmpdir(), "catizen-swr-4355-repair-"));
  const dir = join(scratch, "worktree");
  git(repository, ["worktree", "add", "--detach", dir, baseRevision]);
  try {
    return await use(dir, scratch);
  } finally {
    spawnSync("git", ["-C", repository, "worktree", "remove", "--force", dir]);
    await rm(scratch, { recursive: true, force: true });
    spawnSync("git", ["-C", repository, "worktree", "prune"]);
  }
}

type Assertion = { title: string; status: string; observed: string[] };
type JestReport = {
  exitCode: number; total: number; passed: number; failed: number; pending: number;
  suitesPassed: number; suitesTotal: number; assertions: Assertion[];
};

function jest(dir: string, scratch: string, label: string, args: string[]): JestReport {
  const output = join(scratch, `${label}.json`);
  const result = offline(dir, "node_modules/.bin/jest", ["--ci", "--runInBand", "--reporters=default", "--json", `--outputFile=${output}`, ...args]);
  const raw = JSON.parse(readFileSync(output, "utf8"));
  // --testNamePattern still lists unselected tests (as skipped); only executed assertions count.
  const assertions: Assertion[] = raw.testResults.flatMap((file: { assertionResults: { title: string; status: string; failureMessages: string[] }[] }) =>
    file.assertionResults.filter((a) => a.status === "passed" || a.status === "failed").map((a) => ({
      title: a.title,
      status: a.status,
      observed: a.failureMessages.flatMap((message) =>
        message.replace(ansi, "").split("\n").map((line) => line.trim()).filter((line) => /^(Expected|Received):/.test(line))),
    })));
  return {
    exitCode: result.status ?? -1, total: raw.numTotalTests, passed: raw.numPassedTests, failed: raw.numFailedTests,
    pending: raw.numPendingTests, suitesPassed: raw.numPassedTestSuites, suitesTotal: raw.numTotalTestSuites, assertions,
  };
}

type Outcome = { status: "PASS" | "FAIL"; title: string; observed: string[] };

// One replay of the frozen control and regression, each in its own Jest process.
function replayOnce(dir: string, scratch: string, label: string) {
  const run = (pattern: "control" | "superseded"): Outcome => {
    const report = jest(dir, scratch, `${label}-${pattern}`, [replayPath, `--testNamePattern=${pattern}`]);
    assert.equal(report.assertions.length, 1, `${label} ${pattern}: expected exactly one matching test`);
    const assertion = report.assertions[0];
    assert.ok(assertion, `${label} ${pattern}: no executed test`);
    assert.ok(assertion.title.includes(pattern), `${label} ${pattern}: unexpected test ${assertion.title}`);
    assert.ok(assertion.status === "passed" || assertion.status === "failed", `${label} ${pattern}: status ${assertion.status}`);
    assert.equal(report.exitCode, assertion.status === "passed" ? 0 : 1, `${label} ${pattern}: exit code disagrees with result`);
    return { status: assertion.status === "passed" ? "PASS" : "FAIL", title: assertion.title, observed: assertion.observed };
  };
  return { control: run("control"), regression: run("superseded") };
}

async function replay(dir: string, scratch: string, label: string) {
  await copyFile(resolve(fixture, "../replay.test.tsx"), join(dir, replayPath));
  assert.equal(sha256(await readFile(join(dir, replayPath))), sha256(await readFile(resolve(fixture, "../replay.test.tsx"))), "copied replay differs from frozen input");
  const runs = [];
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const { control, regression } = replayOnce(dir, scratch, `${label}-${attempt}`);
    runs.push({
      attempt, control: control.status, status: regression.status,
      outputDigest: sha256(JSON.stringify({ control, regression })),
      observed: regression.observed,
    });
  }
  // Remove the replay so the upstream checks count only upstream tests.
  await rm(join(dir, replayPath), { force: true });
  return runs;
}

type TargetCheck = { name: string; command: string; exitCode: number; summary?: string };

function targetChecks(dir: string, scratch: string): TargetCheck[] {
  const results: TargetCheck[] = [];
  const tools = [
    { name: "typecheck", tool: "tsc", args: ["--noEmit"] },
    { name: "lint-changed", tool: "oxlint", args: ["src/infinite/index.ts"] },
    { name: "format-changed", tool: "oxfmt", args: ["--check", "src/infinite/index.ts"] },
  ];
  for (const { name, tool, args } of tools) {
    const result = offline(dir, `node_modules/.bin/${tool}`, args);
    assert.equal(result.status, 0, `${name} failed:\n${result.stdout}${result.stderr}`);
    results.push({ name, command: ["unshare -rn", `node_modules/.bin/${tool}`, ...args].join(" "), exitCode: result.status });
  }
  const suites = [
    { name: "infinite-suite", files: ["test/use-swr-infinite.test.tsx", "test/use-swr-infinite-preload.test.tsx"] },
    { name: "upstream-suite", files: [] as string[] },
  ];
  for (const { name, files } of suites) {
    const report = jest(dir, scratch, name, files);
    assert.equal(report.exitCode, 0, `${name} failed with exit ${report.exitCode}`);
    assert.equal(report.failed, 0, `${name} reported failures`);
    results.push({
      name,
      command: ["unshare -rn", "node_modules/.bin/jest", "--ci", "--runInBand", ...(files.length ? files : ["(all test files; e2e excluded by jest.config.js)"])].join(" "),
      exitCode: report.exitCode,
      summary: `tests ${report.total}; pass ${report.passed}; fail ${report.failed}; skipped ${report.pending}; suites ${report.suitesPassed}/${report.suitesTotal}`,
    });
  }
  return results;
}

// ---- execution ----
assertLoopbackOnly();
assert.equal(git(repository, ["rev-parse", "--verify", `${baseRevision}^{commit}`]).trim(), baseRevision, "base revision missing");

const frozenBefore = await freezeInputs();
const patchPath = resolve(fixture, "repair.patch");
assert.equal(frozenBefore["repair.patch"], expectedPatchDigest, "repair patch digest differs from approval");
assert.ok(approvedPaths.every((path) => approvedPathPattern.test(path) && !protectedPathPattern.test(path)), "approved paths must be production paths");

// Buggy baseline: unmodified worktree at the pinned revision.
const before = await withWorktree(async (dir, scratch) => {
  assert.deepEqual(changedPaths(dir), [], "baseline worktree must be pristine");
  installLocked(dir);
  return replay(dir, scratch, "before");
});

// Repaired: the same revision with the approved patch applied.
const repaired = await withWorktree(async (dir, scratch) => {
  git(dir, ["apply", "--check", patchPath]);
  git(dir, ["apply", patchPath]);
  const changed = changedPaths(dir);
  assert.ok(changed.length > 0, "repair patch changes no files");
  assert.ok(changed.every((path) => approvedPaths.includes(path)), `repair changed unapproved paths: ${changed.join(", ")}`);
  git(dir, ["diff", "--check", baseRevision]);
  installLocked(dir);
  assert.deepEqual(changedPaths(dir), changed, "dependency install changed tracked files");
  const after = await replay(dir, scratch, "after");
  const checks = targetChecks(dir, scratch);
  return { changed, after, checks };
});

const frozenAfter = await freezeInputs();
assert.deepEqual(frozenAfter, frozenBefore, "frozen verifier inputs changed during repair");

// Invariants: buggy must fail the regression with the stale page; repaired must pass it. Each state is deterministic.
assert.ok(before.every((run) => run.control === "PASS" && run.status === "FAIL" && run.observed.includes('Received: "stale"')),
  "baseline did not reproduce: control must pass and the regression must observe stale");
assert.ok(repaired.after.every((run) => run.control === "PASS" && run.status === "PASS"),
  "repaired revision did not pass control and regression");
assert.ok(new Set(before.map((run) => run.outputDigest)).size === 1 && new Set(repaired.after.map((run) => run.outputDigest)).size === 1,
  "replay summaries are not deterministic across attempts");

const strip = ({ observed, ...rest }: { observed: string[]; attempt: number; control: string; status: string; outputDigest: string }) => rest;
const evidence = {
  baseRevision,
  patchDigest: frozenBefore["repair.patch"],
  changedPaths: repaired.changed,
  frozen: { files: frozenAfter },
  targetChecks: repaired.checks,
  before: before.map(strip),
  after: repaired.after.map(strip),
  executionNetwork: "none (unshare -rn; loopback only)",
  toolchain: { node: process.version, pnpm: pnpmVersion },
};
const json = `${JSON.stringify(evidence, null, 2)}\n`;
await writeFile(resolve(fixture, "evidence.json"), json);
process.stdout.write(json);
