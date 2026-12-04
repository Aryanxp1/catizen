import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  GO_IMAGE, PYTHON_IMAGE, detectLanguage, goTestTargets, inferPythonTestCommand, inferTestCommand,
  planGoInstall, planPythonInstall, qualifyByReplay, sandboxDockerArgs, selectReplayImage,
} from "../src/replay-qualify.ts";

const gitEnv = ["-c", "user.email=t@example.com", "-c", "user.name=t"];

function scratch(prefix = "catizen-replay-lang-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function git(root: string, args: string[]): string {
  return execFileSync("git", [...gitEnv, ...args], { cwd: root, encoding: "utf8" }).trim();
}

function commit(root: string, message: string): string {
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", message]);
  return git(root, ["rev-parse", "HEAD"]);
}

function pythonHistory(options: { testDetectsBug: boolean }): { root: string; buggy: string; fixed: string } {
  const root = scratch();
  git(root, ["init", "-q"]);
  writeFileSync(join(root, "calc.py"), "def clamp(n, lo, hi):\n    return max(lo, n)\n");
  const buggy = commit(root, "buggy clamp");
  writeFileSync(join(root, "calc.py"), "def clamp(n, lo, hi):\n    return min(hi, max(lo, n))\n");
  writeFileSync(join(root, "test_calc.py"), [
    "import unittest",
    "from calc import clamp",
    "",
    "class ClampTest(unittest.TestCase):",
    `    def test_upper_bound(self):`,
    `        self.assertEqual(clamp(${options.testDetectsBug ? "9, 0, 5" : "1, 0, 5"}), ${options.testDetectsBug ? 5 : 1})`,
    "",
    'if __name__ == "__main__":',
    "    unittest.main()",
    "",
  ].join("\n"));
  const fixed = commit(root, "clamp upper bound");
  return { root, buggy, fixed };
}

function goHistory(options: { testDetectsBug: boolean }): { root: string; buggy: string; fixed: string } {
  const root = scratch();
  git(root, ["init", "-q"]);
  writeFileSync(join(root, "go.mod"), "module example.com/fixture\n\ngo 1.23\n");
  mkdirSync(join(root, "calc"));
  writeFileSync(join(root, "calc/calc.go"), "package calc\n\nfunc Clamp(n, lo, hi int) int {\n\tif n < lo {\n\t\treturn lo\n\t}\n\treturn n\n}\n");
  const buggy = commit(root, "buggy clamp");
  writeFileSync(join(root, "calc/calc.go"), "package calc\n\nfunc Clamp(n, lo, hi int) int {\n\tif n < lo {\n\t\treturn lo\n\t}\n\tif n > hi {\n\t\treturn hi\n\t}\n\treturn n\n}\n");
  writeFileSync(join(root, "calc/calc_test.go"), [
    "package calc",
    "",
    'import "testing"',
    "",
    "func TestClamp(t *testing.T) {",
    `\tif got := Clamp(${options.testDetectsBug ? "9, 0, 5" : "1, 0, 5"}); got != ${options.testDetectsBug ? 5 : 1} {`,
    `\t\tt.Fatalf("Clamp = %d", got)`,
    "\t}",
    "}",
    "",
  ].join("\n"));
  const fixed = commit(root, "clamp upper bound");
  return { root, buggy, fixed };
}

test("language detection follows test extensions before manifests", () => {
  const root = scratch();
  try {
    assert.equal(detectLanguage(root, ["a.test.ts"]), "node");
    assert.equal(detectLanguage(root, ["tests/test_x.py"]), "python");
    assert.equal(detectLanguage(root, ["pkg/x_test.go"]), "go");
    writeFileSync(join(root, "go.mod"), "module example.com/x\n");
    assert.equal(detectLanguage(root, []), "go");
    rmSync(join(root, "go.mod"));
    writeFileSync(join(root, "requirements.txt"), "pytest\n");
    assert.equal(detectLanguage(root, []), "python");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Python and Go test commands follow pytest, unittest and package directories", () => {
  const root = scratch();
  try {
    assert.deepEqual(inferTestCommand(root, ["tests/test_x.py"]), ["python", "-m", "pytest", "-q", "tests/test_x.py"]);
    writeFileSync(join(root, "test_unittest.py"), "import unittest\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        pass\n");
    assert.deepEqual(inferTestCommand(root, ["test_unittest.py"]), ["python", "-m", "unittest", "test_unittest"]);
    assert.deepEqual(inferPythonTestCommand(root, ["tests/test_x.py"]), ["python", "-m", "pytest", "-q", "tests/test_x.py"]);
    writeFileSync(join(root, "pyproject.toml"), "[tool.pytest.ini_options]\ntestpaths = [\"tests\"]\n");
    assert.deepEqual(inferPythonTestCommand(root, ["tests/test_x.py"]), ["python", "-m", "pytest", "-q", "tests/test_x.py"]);
    assert.deepEqual(goTestTargets(["pkg/a_test.go", "pkg/b_test.go", "root_test.go"]), ["./pkg", "."]);
    assert.deepEqual(inferTestCommand(root, ["pkg/a_test.go", "pkg/b_test.go"]), ["go", "test", "./pkg"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pinned images are selected per language and overrides win", () => {
  const root = scratch();
  try {
    assert.deepEqual(selectReplayImage(root, "python"), { image: PYTHON_IMAGE });
    assert.deepEqual(selectReplayImage(root, "go"), { image: GO_IMAGE });
    assert.equal(PYTHON_IMAGE, "python:3.12-slim");
    assert.equal(GO_IMAGE, "golang:1.23-bookworm");
    assert.deepEqual(selectReplayImage(root, "python", "python:3.11-slim"), { image: "python:3.11-slim" });
    assert.deepEqual(selectReplayImage(root, "go", "golang:1.22-alpine"), { image: "golang:1.22-alpine" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("dependency plans are content-addressed and download through pip/go mod", () => {
  const root = scratch();
  try {
    writeFileSync(join(root, "requirements.txt"), "requests==2.32.0\n");
    writeFileSync(join(root, "pyproject.toml"), "[project]\nname = \"fixture\"\nversion = \"0.0.0\"\n");
    const python = planPythonInstall(root);
    assert.match(python.cacheKey, /^[0-9a-f]{32}$/);
    assert.deepEqual(python.prepare, ["python", "-m", "venv", "--clear", "/deps"]);
    const pythonCommands = python.alternatives.flat();
    assert.ok(pythonCommands.some(command => command.join(" ").includes("pip install") && command.includes("-r") && command.includes("requirements.txt")));
    assert.ok(pythonCommands.some(command => command.join(" ").includes("pip install") && command.includes("pytest")));
    assert.ok(pythonCommands.every(command => command[0] === "/deps/bin/python"), "all pip commands use the replay venv");

    writeFileSync(join(root, "go.mod"), "module example.com/fixture\n\ngo 1.23\n");
    writeFileSync(join(root, "go.sum"), "");
    const go = planGoInstall(root);
    assert.match(go.cacheKey, /^[0-9a-f]{32}$/);
    assert.deepEqual(go.prepare, []);
    assert.deepEqual(go.alternatives.flat(), [["go", "mod", "download"], ["go", "mod", "download", "all"]]);

    const before = python.cacheKey;
    writeFileSync(join(root, "requirements.txt"), "requests==2.33.0\n");
    assert.notEqual(planPythonInstall(root).cacheKey, before, "dependency changes invalidate the cache");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sandbox invocations always drop capabilities and disable networking for replay", () => {
  const replay = sandboxDockerArgs({
    root: "/tmp/repo", image: PYTHON_IMAGE, command: ["python", "-m", "pytest", "-q", "tests/test_x.py"],
    network: "none", mounts: [{ source: "/tmp/deps", target: "/deps", readonly: true }], env: { PYTHONPATH: "/deps" }, uid: 0, gid: 0,
  });
  assert.equal(replay[replay.indexOf("--network") + 1], "none");
  assert.equal(replay[replay.indexOf("--cap-drop") + 1], "ALL");
  assert.equal(replay[replay.indexOf("--security-opt") + 1], "no-new-privileges");
  assert.ok(replay.includes("type=bind,source=/tmp/repo,target=/work"));
  assert.ok(replay.includes("type=bind,source=/tmp/deps,target=/deps,readonly"));
  assert.ok(replay.includes("PYTHONPATH=/deps"));
  assert.deepEqual(replay.slice(-8), ["-w", "/work", PYTHON_IMAGE, "python", "-m", "pytest", "-q", "tests/test_x.py"]);

  const install = sandboxDockerArgs({
    root: "/tmp/repo", image: GO_IMAGE, command: ["go", "mod", "download"], network: "bridge",
    mounts: [{ source: "/tmp/mod", target: "/gomodcache" }], env: { GOPROXY: "https://proxy.golang.org,direct" },
  });
  assert.equal(install[install.indexOf("--network") + 1], "bridge", "only dependency prefetch may use a network");
  assert.equal(install[install.indexOf("--cap-drop") + 1], "ALL");
  assert.equal(install[install.indexOf("--security-opt") + 1], "no-new-privileges");
  assert.ok(install.includes("GOPROXY=https://proxy.golang.org,direct"));
});

test("a Python unittest regression that fails before and passes after qualifies", { timeout: 60_000 }, async () => {
  const { root, buggy, fixed } = pythonHistory({ testDetectsBug: true });
  try {
    const record = await qualifyByReplay({ repository: root, fixedSha: fixed, fixId: "python:qualify", sandbox: "local-unsafe" });
    assert.equal(record.status, "QUALIFIED", JSON.stringify(record));
    assert.equal(record.language, "python");
    assert.equal(record.buggySha, buggy);
    assert.deepEqual(record.testFiles, ["test_calc.py"]);
    assert.deepEqual(record.command, ["python", "-m", "unittest", "test_calc"]);
    assert.equal(record.evidenceLevel, "reproduced");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a weak Python test is reported as not reproduced", { timeout: 60_000 }, async () => {
  const { root, fixed } = pythonHistory({ testDetectsBug: false });
  try {
    const record = await qualifyByReplay({ repository: root, fixedSha: fixed, sandbox: "local-unsafe" });
    assert.equal(record.status, "NOT_REPRODUCED", JSON.stringify(record));
    assert.equal(record.language, "python");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a Go test regression that fails before and passes after qualifies", { timeout: 120_000 }, async () => {
  const { root, buggy, fixed } = goHistory({ testDetectsBug: true });
  try {
    const record = await qualifyByReplay({ repository: root, fixedSha: fixed, fixId: "go:qualify", sandbox: "local-unsafe" });
    assert.equal(record.status, "QUALIFIED", JSON.stringify(record));
    assert.equal(record.language, "go");
    assert.equal(record.buggySha, buggy);
    assert.deepEqual(record.testFiles, ["calc/calc_test.go"]);
    assert.deepEqual(record.command, ["go", "test", "./calc"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a weak Go test is reported as not reproduced", { timeout: 120_000 }, async () => {
  const { root, fixed } = goHistory({ testDetectsBug: false });
  try {
    const record = await qualifyByReplay({ repository: root, fixedSha: fixed, sandbox: "local-unsafe" });
    assert.equal(record.status, "NOT_REPRODUCED", JSON.stringify(record));
    assert.equal(record.language, "go");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
