import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adapterDigest, runIsolated } from "../../../packages/runner/src/sandbox.ts";
import { digestJson, parseManifest } from "../../../packages/protocol/src/index.ts";

const upstream = process.argv[2];
assert.ok(upstream, "Usage: node fixtures/cases/async-deduplication/qualify.ts <local async-cache-dedupe clone | --reuse-images>");
const reuseImages = upstream === "--reuse-images";
const caseDir = import.meta.dirname;
const manifest = parseManifest(JSON.parse(await readFile(join(caseDir, "vaccine.json"), "utf8")));
const source = await readFile(join(caseDir, "adapter.mjs"), "utf8");
const lock = await readFile(join(caseDir, "subject", "package-lock.json"), "utf8");
const adapter = { source, digest: adapterDigest(source) };
const fixed = manifest.provenance.fixed_sha;
assert.ok(fixed);

async function buildTarget(repository: string, revision: string, image: string): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "catizen-async-cache-dedupe-"));
  try {
    await cp(join(caseDir, "subject"), dir, { recursive: true });
    await mkdir(join(dir, "source"));
    const archive = execFileSync("git", ["-C", repository, "archive", "--format=tar", revision, "index.js", "src"]);
    execFileSync("tar", ["-x", "-C", join(dir, "source")], { input: archive });
    execFileSync("docker", ["build", "--network", "host", "--build-arg", `TARGET_SHA=${revision}`, "--tag", image, dir], {
      stdio: ["ignore", "inherit", "inherit"],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const lockDigest = digestJson(JSON.parse(lock));
for (const [revision, expected, actual] of [
  [manifest.provenance.buggy_sha, "FAIL", 4],
  [fixed, "PASS", 1],
] as const) {
  const image = `catizen-async-cache-dedupe:${revision}`;
  if (!reuseImages) await buildTarget(upstream, revision, image);
  const inspect = (format: string, name: string) =>
    execFileSync("docker", ["image", "inspect", "-f", format, name], { encoding: "utf8" }).trim();
  const imageId = inspect("{{.Id}}", image);
  assert.equal(inspect('{{ index .Config.Labels "org.catizen.source.revision" }}', imageId), revision);
  for (let attempt = 1; attempt <= 3; attempt++) {
    const evidence = await runIsolated({
      manifest,
      reviewedAdapter: adapter,
      applicability: { decision: "YES", evidence: [manifest.provenance.source_url] },
      imageId,
    });
    assert.equal(evidence.result.controls.length, manifest.controls.length);
    assert.ok(evidence.result.controls.every((entry) => entry.assertion?.holds));
    assert.equal(evidence.result.status, expected);
    assert.equal(evidence.result.experiment?.assertion?.actual, actual);
    console.log(JSON.stringify({ revision, attempt, lockDigest, ...evidence }));
  }
}
console.log("Historical async deduplication fail/pass qualification verified");
