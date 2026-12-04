import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  addedTestTitles, detectPackageManager, inferNodeMajor, inferTestCommand, packageRoots, planInstall, qualifyByReplay, selectNodeImage,
} from "../src/replay-qualify.ts";

const gitEnv = ["-c", "user.email=t@example.com", "-c", "user.name=t"];

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "catizen-replay-unit-"));
}

function writeJson(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value));
}

function withDir(run: (root: string) => void) {
  const root = scratch();
  try { run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

function history(options: { testDetectsBug: boolean; includeTest?: boolean }) {
  const root = mkdtempSync(join(tmpdir(), "catizen-replay-src-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  mkdirSync(join(root, "src")); mkdirSync(join(root, "test"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", type: "module" }));
  writeFileSync(join(root, "src/clamp.js"), "export const clamp = (n, lo, hi) => Math.max(lo, n);\n");
  execFileSync("git", [...gitEnv, "add", "."], { cwd: root });
  execFileSync("git", [...gitEnv, "commit", "-qm", "buggy"], { cwd: root });
  const buggy = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  writeFileSync(join(root, "src/clamp.js"), "export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));\n");
  if (options.includeTest !== false) {
    writeFileSync(join(root, "test/clamp.test.js"), `import assert from "node:assert/strict";\nimport test from "node:test";\nimport { clamp } from "../src/clamp.js";\ntest("clamp", () => assert.equal(clamp(${options.testDetectsBug ? 9 : 1}, 0, 5), ${options.testDetectsBug ? 5 : 1}));\n`);
  }
  execFileSync("git", [...gitEnv, "add", "."], { cwd: root });
  execFileSync("git", [...gitEnv, "commit", "-qm", "fix upper bound"], { cwd: root });
  const fixed = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  return { root, buggy, fixed };
}

test("a regression test that fails before and passes after the fix qualifies the fix", { timeout: 60_000 }, async () => {
  const { root, buggy, fixed } = history({ testDetectsBug: true });
  try {
    const record = await qualifyByReplay({ repository: root, fixedSha: fixed, fixId: "sha256:x", sandbox: "local-unsafe", repeats: 2 });
    assert.equal(record.status, "QUALIFIED", JSON.stringify(record));
    assert.equal(record.buggySha, buggy, "the parent commit is the buggy revision");
    assert.deepEqual(record.testFiles, ["test/clamp.test.js"]);
    assert.deepEqual(record.command, ["node", "--test", "--test-name-pattern", "(?:clamp)", "test/clamp.test.js"]);
    assert.equal(record.runs.length, 4);
    assert.equal(record.evidenceLevel, "reproduced");
    assert.equal(execFileSync("git", ["worktree", "list"], { cwd: root, encoding: "utf8" }).trim().split("\n").length, 1, "worktrees are cleaned up");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tests that do not detect the bug, missing tests, and bad revisions are reported honestly", { timeout: 60_000 }, async () => {
  const weak = history({ testDetectsBug: false });
  const untested = history({ testDetectsBug: true, includeTest: false });
  try {
    assert.equal((await qualifyByReplay({ repository: weak.root, fixedSha: weak.fixed, sandbox: "local-unsafe" })).status, "NOT_REPRODUCED");
    const missing = await qualifyByReplay({ repository: untested.root, fixedSha: untested.fixed, sandbox: "local-unsafe" });
    assert.deepEqual([missing.status, missing.reason], ["INCONCLUSIVE", "NO_REGRESSION_TEST"]);
    assert.equal((await qualifyByReplay({ repository: weak.root, fixedSha: "nope", sandbox: "local-unsafe" })).reason, "INVALID_REVISION");
  } finally {
    rmSync(weak.root, { recursive: true, force: true });
    rmSync(untested.root, { recursive: true, force: true });
  }
});

test("test commands follow the project's own runner", () => {
  const root = mkdtempSync(join(tmpdir(), "catizen-replay-cmd-"));
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ devDependencies: { vitest: "3" } }));
    assert.deepEqual(inferTestCommand(root, ["a.test.ts"]), ["node_modules/.bin/vitest", "run", "a.test.ts"]);
    rmSync(join(root, "package.json"));
    assert.deepEqual(inferTestCommand(root, ["tests/test_x.py"]), ["python", "-m", "pytest", "-q", "tests/test_x.py"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("package managers are detected from lockfiles, including npm without a lockfile", () => {
  withDir(root => {
    assert.deepEqual(detectPackageManager(root), { manager: "none" });
    writeJson(join(root, "package.json"), { name: "x" });
    assert.deepEqual(detectPackageManager(root), { manager: "npm" }, "package.json without a lockfile still installs with npm");
    writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    assert.equal(detectPackageManager(root).manager, "pnpm");
    rmSync(join(root, "pnpm-lock.yaml"));
    writeFileSync(join(root, "yarn.lock"), "# yarn\n");
    assert.equal(detectPackageManager(root).manager, "yarn");
    rmSync(join(root, "yarn.lock"));
    writeFileSync(join(root, "package-lock.json"), "{}");
    assert.equal(detectPackageManager(root).manager, "npm");
  });
});

test("every install plan keeps lifecycle scripts disabled and never fetches a runner on demand", () => {
  const plans = [
    { root: scratch(), setup: (root: string) => { writeJson(join(root, "package.json"), { dependencies: { x: "1" } }); writeFileSync(join(root, "package-lock.json"), "{}"); } },
    { root: scratch(), setup: (root: string) => { writeJson(join(root, "package.json"), { dependencies: { x: "1" } }); } },
    { root: scratch(), setup: (root: string) => { writeJson(join(root, "package.json"), { packageManager: "pnpm@12.6.0", dependencies: { x: "1" } }); writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n"); } },
    { root: scratch(), setup: (root: string) => { writeJson(join(root, "package.json"), { dependencies: { x: "1" } }); writeFileSync(join(root, "yarn.lock"), "# yarn\n"); } },
    { root: scratch(), setup: (root: string) => { writeJson(join(root, "package.json"), { packageManager: "yarn@4.5.0", dependencies: { x: "1" } }); writeFileSync(join(root, "yarn.lock"), "# yarn\n"); writeFileSync(join(root, ".yarnrc.yml"), "nodeLinker: node-modules\n"); } },
  ];
  try {
    for (const { root, setup } of plans) {
      setup(root);
      const plan = planInstall(root);
      assert.ok(plan.commands.length > 0);
      for (const command of plan.commands) {
        const scriptsDisabled = command.args.includes("--ignore-scripts") || command.env?.YARN_ENABLE_SCRIPTS === "false";
        assert.ok(scriptsDisabled, `lifecycle scripts stay disabled: ${JSON.stringify(command)}`);
        assert.ok(!command.args.some(arg => /^(test|run)$/.test(arg)), "install never runs a test script");
      }
    }
    const pnpm = planInstall(plans[2]!.root);
    assert.equal(pnpm.manager, "pnpm");
    assert.match(pnpm.commands[0]!.file, /npx/);
    assert.ok(pnpm.commands[0]!.args.includes("pnpm@12"), "uses the declared pnpm major");
    assert.ok(pnpm.commands[0]!.args.includes("--frozen-lockfile"));
    const npmLocked = planInstall(plans[0]!.root);
    assert.ok(npmLocked.commands[0]!.args.includes("ci"));
    const npmUnlocked = planInstall(plans[1]!.root);
    assert.ok(npmUnlocked.commands[0]!.args.includes("--package-lock=false"));
    const yarnClassic = planInstall(plans[3]!.root);
    assert.ok(yarnClassic.commands[0]!.args.includes("--frozen-lockfile"));
    const yarnBerry = planInstall(plans[4]!.root);
    assert.equal(yarnBerry.commands[0]!.env?.YARN_ENABLE_SCRIPTS, "false");
  } finally {
    for (const { root } of plans) rmSync(root, { recursive: true, force: true });
  }
});

test("Node image selection follows nvmrc, engines, old toolchains and the @types/node hint", () => {
  withDir(root => {
    writeJson(join(root, "package.json"), {});
    writeFileSync(join(root, ".nvmrc"), "v24.22.2\n");
    assert.equal(inferNodeMajor(root), 24);
    assert.deepEqual(selectNodeImage(root), { image: "node:24-bookworm-slim", major: 24 });
    assert.deepEqual(selectNodeImage(root, "node:26-slim"), { image: "node:26-slim", major: 26 }, "an explicit image always wins");
  });
  withDir(root => {
    writeJson(join(root, "package.json"), { engines: { node: ">=22.19.0" } });
    assert.equal(inferNodeMajor(root), 22);
  });
  withDir(root => {
    writeJson(join(root, "package.json"), { engines: { node: "^20.19.0 || ^22.13.0 || >=24" } });
    assert.equal(inferNodeMajor(root), 20);
  });
  withDir(root => {
    writeJson(join(root, "package.json"), { devDependencies: { mocha: "^8.2.1" } });
    assert.equal(inferNodeMajor(root), 20, "old mocha predates Node 26");
    assert.equal(selectNodeImage(root).image, "node:20-bookworm-slim");
  });
  withDir(root => {
    writeJson(join(root, "package.json"), { devDependencies: { "@types/node": "^26.6.6" } });
    assert.equal(selectNodeImage(root).image, "node:26-slim");
  });
  withDir(root => {
    writeJson(join(root, "package.json"), { engines: { node: "^24.0.0" } });
    writeFileSync(join(root, ".node-version"), "24.22.2\n");
    assert.equal(inferNodeMajor(root), 24);
  });
});

test("monorepo runner inference reads the subpackage manifest and the test file's imports", () => {
  withDir(root => {
    writeJson(join(root, "package.json"), { devDependencies: { mocha: "^11.0.0" } });
    mkdirSync(join(root, "packages/foo/src"), { recursive: true });
    writeJson(join(root, "packages/foo/package.json"), { devDependencies: { vitest: "^5.0.0" } });
    writeFileSync(join(root, "packages/foo/src/foo.test.ts"), `import { expect, test } from "vitest";\ntest("x", () => expect(1).toBe(1));\n`);
    assert.deepEqual(packageRoots(root, ["packages/foo/src/foo.test.ts"]), [root, join(root, "packages/foo")]);
    assert.deepEqual(inferTestCommand(root, ["packages/foo/src/foo.test.ts"]), ["node_modules/.bin/vitest", "run", "packages/foo/src/foo.test.ts"]);
  });
  withDir(root => {
    writeJson(join(root, "package.json"), { devDependencies: { tsx: "^4.0.0" } });
    mkdirSync(join(root, "test"), { recursive: true });
    writeFileSync(join(root, "test/advanced.test.ts"), `import test from "node:test";\nimport assert from "node:assert/strict";\ntest("x", () => assert.equal(1, 1));\n`);
    assert.deepEqual(inferTestCommand(root, ["test/advanced.test.ts"]), ["node", "--import=tsx/esm", "--test", "test/advanced.test.ts"]);
  });
  withDir(root => {
    writeJson(join(root, "package.json"), { devDependencies: { mocha: "^11.7.5" } });
    writeJson(join(root, "package.json"), { devDependencies: { mocha: "^11.7.5" }, scripts: { test: "mocha --require test/support/env --check-leaks test/" } });
    mkdirSync(join(root, "test"), { recursive: true });
    writeFileSync(join(root, "test/res.test.js"), `describe("x", () => { it("works", () => {}); });\n`);
    assert.deepEqual(inferTestCommand(root, ["test/res.test.js"]), ["node_modules/.bin/mocha", "--require", "test/support/env", "--check-leaks", "test/res.test.js"]);
  });
});

test("added test titles focus slow suites on the regression", () => {
  const diff = [
    "+  it(\"should connect through a symlink\", function () {})",
    "+  test('rejects the inherited key', () => {})",
    "-  it(\"removed\", () => {})",
    "+++ b/test/unit/http.js",
  ].join("\n");
  assert.deepEqual(addedTestTitles(diff), ["should connect through a symlink", "rejects the inherited key"]);
  withDir(root => {
    writeJson(join(root, "package.json"), { devDependencies: { mocha: "^8.2.1" } });
    mkdirSync(join(root, "test"), { recursive: true });
    writeFileSync(join(root, "test/http.js"), "describe('x', () => { it('y', () => {}); });\n");
    assert.deepEqual(
      inferTestCommand(root, ["test/http.js"], { grep: ["should connect through a symlink", "rejects the inherited key"] }),
      ["node_modules/.bin/mocha", "--grep", "(?:should connect through a symlink|rejects the inherited key)", "test/http.js"],
    );
  });
});
