import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { adapterDigest, runIsolated } from "../../../packages/runner/src/sandbox.ts";
import type { SandboxEvidence } from "../../../packages/runner/src/sandbox.ts";
import { digestJson, parseManifest } from "../../../packages/protocol/src/index.ts";

const image = process.argv[2] ?? "catizen-stale-completion-transfer:5.108.4";
const revision = "b76051ab6375cda69c97be5651f04d88c93145ee";
const inspect = (format: string, target: string) =>
  execFileSync("docker", ["image", "inspect", "-f", format, target], { encoding: "utf8" }).trim();
const imageId = inspect("{{.Id}}", image);
assert.equal(inspect('{{ index .Config.Labels "org.catizen.source.revision" }}', imageId), revision);
const manifest = parseManifest(JSON.parse(await readFile(new URL("../../cases/swr-4355-stale-page/vaccine.json", import.meta.url), "utf8")));
const source = await readFile(new URL("./adapter.mjs", import.meta.url), "utf8");
const reviewedAdapter = { source, digest: adapterDigest(source) };
const applicability = {
  decision: "YES" as const,
  evidence: [
    "@tanstack/query-core 5.108.4 (MIT) InfiniteQueryObserver.refetch defaults to cancelRefetch: true; Query.fetch cancels a running fetch when the query already has data, so the superseded fetch's completion is discarded.",
  ],
};
const expectedManifestDigest = digestJson(manifest);

const runs: SandboxEvidence[] = [];
for (let index = 0; index < 3; index++) {
  const evidence = await runIsolated({ manifest, reviewedAdapter, applicability, imageId });
  assert.equal(evidence.result.manifestDigest, expectedManifestDigest);
  assert.equal(evidence.result.status, "PASS");
  assert.equal(evidence.result.controls[0]?.assertion?.actual, "fresh");
  assert.equal(evidence.result.experiment?.assertion?.actual, "fresh");
  runs.push(evidence);
}
assert.ok(runs.every((run) => run.outputDigest === runs[0]!.outputDigest));
assert.ok(runs.every((run) => run.adapterDigest === reviewedAdapter.digest && run.imageId === imageId));
assert.ok(runs.every((run) => JSON.stringify(run.result) === JSON.stringify(runs[0]!.result)));

const lock = await readFile(new URL("./package-lock.json", import.meta.url));
console.log(JSON.stringify({
  package: { name: "@tanstack/query-core", version: "5.108.4", license: "MIT", revision },
  vaccine: "fixtures/cases/swr-4355-stale-page/vaccine.json",
  imageId,
  adapterDigest: reviewedAdapter.digest,
  packageLockDigest: `sha256:${createHash("sha256").update(lock).digest("hex")}`,
  manifestDigest: expectedManifestDigest,
  runs: runs.map((run) => ({ outputDigest: run.outputDigest, status: run.result.status })),
  result: runs[0]!.result,
}, null, 2));
