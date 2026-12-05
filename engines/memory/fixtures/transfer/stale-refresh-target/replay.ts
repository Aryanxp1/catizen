import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { adapterDigest, runIsolated } from "../../../packages/runner/src/sandbox.ts";
import type { SandboxEvidence } from "../../../packages/runner/src/sandbox.ts";
import { digestJson, parseManifest } from "../../../packages/protocol/src/index.ts";

const image = process.argv[2] ?? "catizen-stale-refresh-transfer:3.4.2";
// npm tarball integrity; see the Dockerfile for why no upstream commit is used.
const revision = "sha512-SZFJpZU77ce8+orZ25gEfx92wrcnX9yGi70xnp6FgOK/MGm8cvmu0ynMkWsiT3f9ZYs7E3JE6DHTTnNVgI43FQ==";
const inspect = (format: string, target: string) =>
  execFileSync("docker", ["image", "inspect", "-f", format, target], { encoding: "utf8" }).trim();
const imageId = inspect("{{.Id}}", image);
assert.equal(inspect('{{ index .Config.Labels "org.catizen.source.revision" }}', imageId), revision);
const manifest = parseManifest(JSON.parse(await readFile(new URL("../../cases/async-deduplication/vaccine.json", import.meta.url), "utf8")));
const source = await readFile(new URL("./adapter.mjs", import.meta.url), "utf8");
const reviewedAdapter = { source, digest: adapterDigest(source) };
const applicability = {
  decision: "YES" as const,
  evidence: [
    "stale-while-revalidate-cache 3.4.2 (MIT) returns the cached value with status stale when the entry is past minTimeToStale and revalidates in the background; dist/index.mjs revalidateOnce reuses the in-flight revalidation for the same cache key.",
  ],
};
const expectedManifestDigest = digestJson(manifest);

const runs: SandboxEvidence[] = [];
for (let index = 0; index < 3; index++) {
  const evidence = await runIsolated({ manifest, reviewedAdapter, applicability, imageId });
  assert.equal(evidence.result.manifestDigest, expectedManifestDigest);
  assert.equal(evidence.result.status, "PASS");
  assert.equal(evidence.result.controls[0]?.assertion?.actual, 1);
  assert.equal(evidence.result.experiment?.assertion?.actual, 1);
  runs.push(evidence);
}
assert.ok(runs.every((run) => run.outputDigest === runs[0]!.outputDigest));
assert.ok(runs.every((run) => run.adapterDigest === reviewedAdapter.digest && run.imageId === imageId));
assert.ok(runs.every((run) => JSON.stringify(run.result) === JSON.stringify(runs[0]!.result)));

const lock = await readFile(new URL("./package-lock.json", import.meta.url));
console.log(JSON.stringify({
  package: { name: "stale-while-revalidate-cache", version: "3.4.2", license: "MIT", revision },
  vaccine: "fixtures/cases/async-deduplication/vaccine.json",
  imageId,
  adapterDigest: reviewedAdapter.digest,
  packageLockDigest: `sha256:${createHash("sha256").update(lock).digest("hex")}`,
  manifestDigest: expectedManifestDigest,
  runs: runs.map((run) => ({ outputDigest: run.outputDigest, status: run.result.status })),
  result: runs[0]!.result,
}, null, 2));
