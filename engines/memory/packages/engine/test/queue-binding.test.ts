import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { adapterDigest } from "@catizen/runner/sandbox";
import { digestJson, parseManifest } from "@catizen/protocol";
import type { EvidenceChunk, RepositorySnapshot } from "@catizen/indexer";
import { compileQueueBinding } from "../src/index.ts";

const manifest = parseManifest(JSON.parse(readFileSync(new URL(
  "../../../fixtures/cases/p-queue-241-queued-abort/vaccine.json", import.meta.url,
), "utf8")));
const commit = "a".repeat(40);
const preAborted = `async () => {
  const q = new Qyu({ concurrency: 1 });
  const callback = sinon.spy();
  const abortedSignal = AbortSignal.abort();
  const result = q.add({ fn: callback, signal: abortedSignal });
  await expect(result).to.eventually.be.rejected.and.be.instanceOf(DOMException).and.contain({ name: "AbortError" });
  expect(callback.notCalled).to.be.true;
}`;
const queued = `async () => {
  const q = new Qyu({ concurrency: 1 });
  const fn = sinon.spy();
  const controller = new AbortController();
  const blocker = q.add(mockAsyncFn);
  const result = q.add({ fn, signal: controller.signal });
  controller.abort();
  await expect(result).to.eventually.be.rejected.and.be.instanceOf(DOMException).and.contain({ name: "AbortError" });
  await blocker;
  expect(fn.notCalled).to.be.true;
}`;

function evidence(id: string, path: string, excerpt: string, kind: EvidenceChunk["kind"]): EvidenceChunk {
  return {
    id, path, excerpt, kind, commit, repoId: "example", symbol: id, startLine: 1,
    endLine: excerpt.split("\n").length, contentHash: createHash("sha256").update(excerpt).digest("hex"),
    language: "typescript", exported: kind === "symbol",
  };
}

function snapshot(): RepositorySnapshot {
  const testPath = "src/queue.spec.ts";
  return {
    repoId: "example", commit, baseCommit: null, changedPaths: [], deletedPaths: [],
    chunks: [evidence("entry", "src/index.ts", "export { Qyu };", "symbol"),
      evidence("pre-aborted", testPath, preAborted, "test"), evidence("queued", testPath, queued, "test")],
    imports: [[testPath, "spec/libraryEntrypoint.ts"], ["spec/libraryEntrypoint.ts", "src/index.ts"], ["src/index.ts", "src/Qyu.ts"]]
      .map(([fromPath, toPath]) => ({ fromPath: fromPath!, toPath: toPath!, specifier: "fixture", kind: "import", line: 1 })),
    coverage: { trackedFiles: 4, indexedFiles: 4, chunkedFiles: 2, excludedFiles: 0, excludedByReason: {}, complete: true },
  };
}

test("binds the queue operations to cited source and compiles a reproducible adapter", () => {
  const target = snapshot();
  const result = compileQueueBinding(manifest, target);
  assert.equal(result.applicability.decision, "YES");
  assert.deepEqual(result.applicability.evidence, ["pre-aborted", "queued"]);
  assert.deepEqual(result.applicability.requirements.map(requirement => requirement.decision), ["YES", "YES", "NO"]);
  assert.ok(result.binding);
  assert.equal(result.binding.plan.targetRevision, commit);
  assert.equal(result.binding.plan.vaccineDigest, digestJson(manifest));
  assert.deepEqual(result.binding.plan.citations.map(citation => citation.id), ["entry", "pre-aborted", "queued"]);
  assert.equal(result.binding.adapter.digest, adapterDigest(result.binding.adapter.source));
  assert.deepEqual(compileQueueBinding(manifest, target), result);

  const differentOracle = parseManifest({ ...manifest, oracle: { ...manifest.oracle, right: "OtherError" } });
  const rebound = compileQueueBinding(differentOracle, target);
  assert.deepEqual(rebound.binding?.adapter, result.binding.adapter);
  assert.notEqual(rebound.binding?.plan.vaccineDigest, result.binding.plan.vaccineDigest);
});

test("abstains when cited test behavior is truncated, disconnected or only appears in a string", () => {
  const target = snapshot();
  const chunk = target.chunks[2]!;
  for (const incomplete of [
    { ...target, chunks: target.chunks.slice(0, 2) },
    { ...target, chunks: [...target.chunks.slice(0, 2), { ...chunk, excerpt: queued.slice(0, -1) }] },
    { ...target, chunks: [target.chunks[0]!, evidence("quoted", chunk.path, JSON.stringify(preAborted), "test"), chunk] },
    { ...target, imports: target.imports.slice(1) },
  ]) {
    const result = compileQueueBinding(manifest, incomplete);
    assert.equal(result.applicability.decision, "UNKNOWN");
    assert.equal(result.binding, null);
  }
});

test("requires the known behavioral contract and operation signatures", () => {
  const unsupported = parseManifest({ ...manifest, prerequisites: [...manifest.prerequisites, "Another requirement"] });
  assert.equal(compileQueueBinding(unsupported, snapshot()).applicability.decision, "UNKNOWN");
  const otherOperations = parseManifest({ ...manifest, operations: [...manifest.operations, { name: "reset", args: [], returns: "void" }] });
  const result = compileQueueBinding(otherOperations, snapshot());
  assert.equal(result.applicability.decision, "YES");
  assert.equal(result.binding, null);
});
