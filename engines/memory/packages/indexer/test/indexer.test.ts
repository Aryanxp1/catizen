import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { indexRepository } from "../src/index.ts";

test("indexes a pinned Git tree with bounded evidence and incremental paths", () => {
  const repo = mkdtempSync(path.join(os.tmpdir(), "catizen-indexer-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
  const put = (name: string, content: string | Uint8Array) => {
    const target = path.join(repo, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  try {
    git("init", "-q");
    git("config", "user.email", "indexer@example.test");
    git("config", "user.name", "Indexer Test");
    put("src/lib.ts", "export function greet(name: string) { return `hello ${name}`; }\nexport const answer = 42;\n");
    put("src/main.ts", "import { greet } from './lib.js';\nexport { greet };\n");
    put("test/lib.test.ts", "import { test } from 'node:test';\ntest('greets a caller', () => { if (true) throw new Error('bad'); });\n");
    put("README.md", "# Guide\n\nOverview.\n\n## Usage\n\nUse greet.\n");
    put("CHANGELOG.md", "## Features\n\n- Item\n\n## Features\n\n- Item\n\n## End\n");
    put("obsolete.md", "# Retired\n");
    put("node_modules/ignored/index.ts", "export const ignored = 1;");
    put("dist/generated.ts", "export const generated = 1;");
    put("secrets/config.ts", "export const localValue = 'placeholder';\n");
    put("assets/data.js", new Uint8Array([0, 1, 2]));
    put("large.ts", "x".repeat(256));
    git("add", "-A");
    git("commit", "-qm", "base");
    const base = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    put("src/lib.ts", "export function greet(name: string) { return `hi ${name}`; }\nexport const answer = 42;\n");
    rmSync(path.join(repo, "obsolete.md"));
    git("add", "-A");
    git("commit", "-qm", "update");
    const revision = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

    const snapshot = indexRepository({ repoPath: repo, revision, baseRevision: base, repoId: "fixture", maxFileBytes: 128 });
    assert.equal(snapshot.commit, revision);
    assert.equal(snapshot.baseCommit, base);
    assert(snapshot.chunks.some((chunk) => chunk.path === "src/lib.ts" && chunk.symbol === "greet" && chunk.exported));
    assert(snapshot.chunks.some((chunk) => chunk.path === "src/main.ts" && chunk.symbol === "greet" && chunk.exported));
    assert(snapshot.chunks.some((chunk) => chunk.path === "test/lib.test.ts" && chunk.kind === "test" && chunk.symbol === "greets a caller"));
    assert(snapshot.chunks.some((chunk) => chunk.path === "README.md"));
    const repeated = snapshot.chunks.filter((chunk) => chunk.path === "CHANGELOG.md" && chunk.symbol === "Features");
    assert.deepEqual(repeated.map((chunk) => chunk.startLine), [1, 5]);
    assert.equal(repeated[0]?.contentHash, repeated[1]?.contentHash);
    assert.notEqual(repeated[0]?.id, repeated[1]?.id);
    assert(snapshot.imports.some((edge) => edge.fromPath === "src/main.ts" && edge.toPath === "src/lib.ts"));
    assert.deepEqual(snapshot.changedPaths, ["src/lib.ts"]);
    assert.deepEqual(snapshot.deletedPaths, ["obsolete.md"]);
    assert(!snapshot.chunks.some((chunk) => /node_modules|dist|secrets|assets|large\.ts/.test(chunk.path)));
    assert(snapshot.coverage.complete);
    assert((snapshot.coverage.excludedByReason.generatedOrDependency ?? 0) >= 2);
    assert.equal(snapshot.coverage.excludedByReason.secretPath, 1);
    assert.equal(snapshot.coverage.excludedByReason.binary, 1);
    assert.equal(snapshot.coverage.excludedByReason.oversized, 1);
    assert(snapshot.chunks.every((chunk) => /^[a-f0-9]{64}$/.test(chunk.contentHash) && chunk.commit === revision));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("excludes secret-bearing content and validates bounds", () => {
  const repo = mkdtempSync(path.join(os.tmpdir(), "catizen-indexer-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
  try {
    git("init", "-q");
    git("config", "user.email", "indexer@example.test");
    git("config", "user.name", "Indexer Test");
    writeFileSync(path.join(repo, "source.js"), "const API_TOKEN = 'abc123456789';\n");
    writeFileSync(path.join(repo, "env-snippet.txt"), "API_TOKEN=abc123456789\n");
    writeFileSync(
      path.join(repo, "queue.ts"),
      "export class Queue {\n  private whenEmptyDeferred: Promise<void> | null = null;\n  add(task: () => void) { return task; }\n}\n",
    );
    writeFileSync(
      path.join(repo, "helper.ts"),
      "export function makeFetcher(fn: () => string) {\n  const fetcherWithToken = fn();\n  return fetcherWithToken;\n}\n",
    );
    git("add", "-A");
    git("commit", "-qm", "secret fixture");
    const revision = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const snapshot = indexRepository({ repoPath: repo, revision });
    assert.equal(snapshot.coverage.excludedByReason.secretContent, 2);
    assert(snapshot.chunks.some((chunk) => chunk.path === "queue.ts" && chunk.symbol === "Queue"));
    assert(snapshot.chunks.some((chunk) => chunk.path === "helper.ts" && chunk.symbol === "makeFetcher"));
    assert(!snapshot.chunks.some((chunk) => chunk.path === "source.js" || chunk.path === "env-snippet.txt"));
    assert.throws(() => indexRepository({ repoPath: repo, revision, maxFileBytes: 0 }), RangeError);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
