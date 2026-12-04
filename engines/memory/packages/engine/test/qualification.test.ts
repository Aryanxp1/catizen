import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { digestJson, parseManifest } from "@catizen/protocol";
import { qualifyManifest } from "../src/qualification.ts";

const manifest = parseManifest(JSON.parse(readFileSync(new URL(
  "../../../fixtures/cases/p-queue-241-queued-abort/vaccine.json", import.meta.url,
), "utf8")));
const manifestDigest = digestJson(manifest);
const digest = `sha256:${"a".repeat(64)}`;
const target = {
  repository: "sindresorhus/p-queue",
  revision: manifest.provenance.buggy_sha,
  imageId: digest,
  adapter: { path: "adapter.ts", digest },
  lockfile: { path: "lock.json", digest },
  evidence: [manifest.provenance.source_url],
};

test("a manifest earns level zero without executing a target", async () => {
  const result = await qualifyManifest(manifest, { manifestDigest }, ".");
  assert.deepEqual(result, { manifestDigest, level: 0, seed: 0, stages: [] });
});

test("qualification rejects detached digests and non-contiguous stages before running", async () => {
  await assert.rejects(qualifyManifest(manifest, { manifestDigest: digest }, "."), /manifest digest differs/);
  await assert.rejects(qualifyManifest(manifest, { manifestDigest, fixed: target }, "."), /stages must be contiguous/);
  const fixed = {
    ...target,
    revision: manifest.provenance.fixed_sha,
    adapter: { ...target.adapter, digest: `sha256:${"b".repeat(64)}` },
  };
  await assert.rejects(qualifyManifest(manifest, { manifestDigest, buggy: target, fixed }, "."), /same reviewed adapter/);
});
