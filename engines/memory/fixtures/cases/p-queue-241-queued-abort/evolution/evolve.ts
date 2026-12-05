import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { evolveExperiment } from "../../../../packages/engine/src/evolution/index.ts";
import { adapterDigest, runIsolated } from "../../../../packages/runner/src/sandbox.ts";

// Replays every candidate in the network-disabled sandbox: target = buggy image, corrected = upstream fixed image.
const here = import.meta.dirname;
const manifest = JSON.parse(await readFile(resolve(here, "vaccine-0.2.0.json"), "utf8"));
const reviewed = JSON.parse(await readFile(resolve(here, "reviewed.json"), "utf8"));
const source = await readFile(resolve(here, "../adapter.mjs"), "utf8");
const image = (sha: string) => {
  const id = execFileSync("docker", ["image", "inspect", "-f", "{{.Id}}", `catizen-p-queue:${sha}`], { encoding: "utf8" }).trim();
  const label = execFileSync("docker", ["image", "inspect", "-f", '{{ index .Config.Labels "org.catizen.source.revision" }}', id], { encoding: "utf8" }).trim();
  assert.equal(label, sha, "image label must match the pinned revision");
  return id;
};
const images = { target: image(manifest.provenance.buggy_sha), corrected: image(manifest.provenance.fixed_sha) };
const reviewedAdapter = { source, digest: adapterDigest(source) };
let replays = 0;

const result = await evolveExperiment(manifest, reviewed, async (request) => {
  replays++;
  const evidence = await runIsolated({
    manifest: request.manifest, reviewedAdapter, applicability: request.applicability,
    imageId: images[request.revision.role], seed: request.seed,
  });
  return evidence.result;
}, { seed: 0, minimize: true, budgetMs: 10 * 60_000 });

console.log(JSON.stringify({
  parentDigest: result.parentDigest, status: result.status, reason: result.reason ?? null, limits: result.limits,
  images, adapterDigest: reviewedAdapter.digest, replays,
  baseline: result.baseline && { witnessSignature: result.baseline.witnessSignature, status: result.baseline.result.status,
    assertion: result.baseline.result.experiment?.assertion ?? null },
  candidates: result.candidates.map((c) => ({
    index: c.index, kind: c.kind, description: c.description, status: c.status, reason: c.reason ?? null,
    manifestDigest: c.manifestDigest, schedule: c.manifest.experiment.map((step) => `${step.id}:${step.op}(${step.args.join(",")})`),
    witnessSignature: c.witnessSignature ?? null,
    target: c.targetRuns.map((run) => run.status + (run.experiment?.assertion ? `:${run.experiment.assertion.actual}` : run.reason ? `:${run.reason}` : "")),
    corrected: c.correctedRuns.map((run) => run.status + (run.experiment?.assertion ? `:${run.experiment.assertion.actual}` : run.reason ? `:${run.reason}` : "")),
  })),
  derivatives: result.derivatives.map((d) => ({ manifestDigest: d.manifestDigest, minimized: d.minimized })),
}, null, 2));
