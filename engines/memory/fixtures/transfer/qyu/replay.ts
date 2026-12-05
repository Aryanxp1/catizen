import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { compileQueueBinding } from "@catizen/engine";
import { indexRepository } from "@catizen/indexer";
import { adapterDigest, runIsolated } from "../../../packages/runner/src/sandbox.ts";
import { digestJson, parseManifest } from "../../../packages/protocol/src/index.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true, options: { generated: { type: "string" } },
});
if (positionals.length > 1) throw new Error("Usage: replay.ts [<image>] [--generated <qyu-checkout>]");
const image = positionals[0] ?? "catizen-qyu-transfer:bb808810";
const revision = "bb808810baa516a3b89bc62844d7611f0dc2c98e";
const inspect = (format: string, target: string) =>
  execFileSync("docker", ["image", "inspect", "-f", format, target], { encoding: "utf8" }).trim();
const imageId = inspect("{{.Id}}", image);
assert.equal(inspect('{{ index .Config.Labels "org.catizen.source.revision" }}', imageId), revision);
const manifest = parseManifest(JSON.parse(await readFile(new URL("../../cases/p-queue-241-queued-abort/vaccine.json", import.meta.url), "utf8")));
const generated = values.generated && compileQueueBinding(manifest, indexRepository({ repoPath: values.generated, revision }));
if (generated) {
  assert.equal(generated.applicability.decision, "YES");
  assert.ok(generated.binding);
}
const source = generated ? generated.binding!.adapter.source : await readFile(new URL("./adapter.mjs", import.meta.url), "utf8");
const result = await runIsolated({
  manifest,
  reviewedAdapter: { source, digest: adapterDigest(source) },
  applicability: {
    decision: "YES",
    evidence: generated ? generated.applicability.evidence :
      ["Qyu 2.1.3 at bb808810baa516a3b89bc62844d7611f0dc2c98e documents per-job AbortSignal and rejects the job promise when the signal is already aborted."],
  },
  imageId,
});
const expectedManifestDigest = digestJson(manifest);
assert.equal(result.result.manifestDigest, expectedManifestDigest);
assert.equal(result.result.status, "PASS");
assert.equal(result.result.controls[0]?.assertion?.actual, "control-queued-value");
assert.equal(result.result.experiment?.assertion?.actual, "AbortError");
const lock = await readFile(new URL("./package-lock.json", import.meta.url));
console.log(JSON.stringify({
  qyuCommit: revision,
  packageLockDigest: `sha256:${createHash("sha256").update(lock).digest("hex")}`,
  imageId: result.imageId,
  adapterDigest: result.adapterDigest,
  manifestDigest: result.result.manifestDigest,
  expectedManifestDigest,
  ...(generated ? { bindingPlan: generated.binding!.plan, applicability: generated.applicability } : {}),
  outputDigest: result.outputDigest,
  result: result.result,
}, null, 2));
