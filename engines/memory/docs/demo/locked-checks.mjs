import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { digestJson, parseManifest } from "@catizen/protocol";

assert.ok(process.argv[2], "Pass the p-queue clone containing the two pinned revisions");
const repository = resolve(process.argv[2]);
const root = resolve(import.meta.dirname, "../..");
const fixture = join(root, "fixtures/cases/p-queue-241-queued-abort");
const manifestPath = join(fixture, "vaccine.json");
const manifest = parseManifest(JSON.parse(await readFile(manifestPath, "utf8")));
const digest = digestJson(manifest);
const adapter = join(fixture, "adapter.mjs");
const adapterDigest = `sha256:${createHash("sha256").update(await readFile(adapter)).digest("hex")}`;
const cli = join(root, "packages/cli/src/cli.ts");
const pins = [manifest.provenance.buggy_sha, manifest.provenance.fixed_sha];
const images = pins.map((pin) => execFileSync("docker", [
  "image", "inspect", "-f", "{{.Id}}", `catizen-p-queue:${pin}`,
], { encoding: "utf8" }).trim());
const scratch = await mkdtemp(join(tmpdir(), "catizen-check-demo-"));
const lockPath = join(scratch, "catizen.lock.json");

async function lock(imageId, reviewedDigest = adapterDigest) {
  await writeFile(lockPath, JSON.stringify({
    schema_version: 1,
    vaccines: [{
      digest, imageId, manifest: manifestPath, required: true, watchPaths: ["source/index.ts"],
      adapter: { path: adapter, digest: reviewedDigest },
      evidence: [manifest.provenance.source_url],
    }],
  }));
}

try {
  for (const [revision, image, reviewedDigest, exitCode, status] of [
    [pins[0], images[0], adapterDigest, 1, "FAIL"],
    [pins[1], images[1], adapterDigest, 0, "PASS"],
    [pins[1], images[1], `sha256:${"0".repeat(64)}`, 2, "INCONCLUSIVE"],
    [pins[1], images[0], adapterDigest, 3, "SETUP_FAILED"],
  ]) {
    await lock(image, reviewedDigest);
    const args = ["check", "--lock", lockPath, "--repo", repository, "--revision", revision, "--json"];
    if (revision === pins[1]) args.push("--changed", "--base", pins[0]);
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 60_000 });
    if (result.error) throw result.error;
    assert.equal(result.status, exitCode, result.stderr || result.stdout);
    const evidence = JSON.parse(result.stdout);
    assert.equal(evidence.results[0]?.status, status);
    console.log(JSON.stringify(evidence));
  }

  await lock(images[1]);
  const client = new Client({ name: "catizen-release-demo", version: "1.0.0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(root, "packages/mcp/src/server.ts")],
    env: {
      PATH: process.env.PATH,
      CATIZEN_MCP_MANIFESTS: JSON.stringify([manifestPath]),
      CATIZEN_MCP_REPO: repository,
      CATIZEN_MCP_REVISION: pins[1],
      CATIZEN_MCP_LOCK: lockPath,
    },
  }));
  try {
    const discovery = await client.callTool({ name: "discover_vaccines", arguments: { task: "Queue rejects aborted tasks" } });
    assert.equal(discovery.structuredContent.suggestions[0].digest, digest);
    const inspection = await client.callTool({ name: "inspect_vaccine", arguments: { digest } });
    assert.equal(inspection.structuredContent.digest, digest);
    const result = await client.callTool({ name: "run_approved_checks", arguments: {} });
    assert.equal(result.structuredContent.exitCode, 0);
    const read = await client.callTool({ name: "read_check_evidence", arguments: {} });
    assert.deepEqual(read.structuredContent.latest, result.structuredContent);
    console.log(JSON.stringify({ transport: "MCP stdio", ...read.structuredContent.latest }));
  } finally {
    await client.close();
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
