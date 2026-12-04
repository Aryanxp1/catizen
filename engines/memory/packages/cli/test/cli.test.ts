import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { vaccineDigest } from "@catizen/protocol";
import { readFileSync } from "node:fs";

const executable = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const fixture = fileURLToPath(new URL("../../../fixtures/cases/p-queue-241-queued-abort/vaccine.json", import.meta.url));
const repository = fileURLToPath(new URL("../../..", import.meta.url));

function cli(...args: string[]) {
  const result = spawnSync(process.execPath, [executable, ...args], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw result.error;
  return result;
}

test("validate returns the pinned historical manifest digest as JSON", () => {
  const result = cli("validate", fixture, "--json");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).digest, vaccineDigest(JSON.parse(readFileSync(fixture, "utf8"))));
  const invalid = cli("validate", executable);
  assert.equal(invalid.status, 3);
  assert.equal(invalid.stdout, "");
});

test("import --draft retains a local manifest as unqualified evidence", () => {
  const result = cli("import", fixture, "--draft");
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  const manifest = JSON.parse(readFileSync(fixture, "utf8"));
  assert.equal(output.draft.status, "UNQUALIFIED");
  assert.deepEqual(output.draft.manifest, manifest);
  assert.equal(output.evidence.manifestDigest, vaccineDigest(manifest));
  assert.equal(output.evidence.revisions.basis, "DECLARED_MANIFEST");
  assert.equal(cli("import", fixture, "--draft", "--extract").status, 3);
});

test("index checks an immutable local snapshot through the CLI", () => {
  const result = cli("index", "--repo", repository, "--revision", "HEAD", "--json");
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.match(output.commit, /^[0-9a-f]{40}$/);
  assert.ok(output.chunks.some((chunk: { path: string }) => chunk.path === "README.md"));
});

test("scan ranks pinned spans without treating relevance as applicability", () => {
  const result = cli("scan", "--vaccine", fixture, "--repo", repository, "--json");
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.match(output.commit, /^[0-9a-f]{40}$/);
  assert.equal(output.mode, "lexical");
  assert.equal(output.applicability.decision, "UNKNOWN");
  assert.ok(output.candidates.length > 0 && output.candidates.length <= 5);
  assert.equal(output.candidates[0].denseRank, null);
  assert.match(output.candidates[0].contentHash, /^[0-9a-f]{64}$/);
});
