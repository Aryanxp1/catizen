import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { digestJson, parseManifest } from "@catizen/protocol";

const fixture = import.meta.dirname;
const transfer = resolve(fixture, "../../transfer/qyu");
const manifest = parseManifest(JSON.parse(readFileSync(resolve(fixture, "vaccine.json"), "utf8")));
const fixed = manifest.provenance.fixed_sha;
assert.ok(fixed);

function artifact(path: string) {
  return { path, digest: `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}` };
}

function imageId(tag: string) {
  return execFileSync("docker", ["image", "inspect", "-f", "{{.Id}}", tag], { encoding: "utf8" }).trim();
}

function historical(revision: string) {
  return {
    repository: "sindresorhus/p-queue", revision, imageId: imageId(`catizen-p-queue:${revision}`),
    adapter: artifact(resolve(fixture, "adapter.mjs")),
    lockfile: artifact(resolve(fixture, "subject/package-lock.json")),
    evidence: [manifest.provenance.source_url],
  };
}

console.log(JSON.stringify({
  manifestDigest: digestJson(manifest),
  buggy: historical(manifest.provenance.buggy_sha),
  fixed: historical(fixed),
  transfer: {
    repository: "shtaif/Qyu",
    revision: "bb808810baa516a3b89bc62844d7611f0dc2c98e",
    imageId: imageId("catizen-qyu-transfer:bb808810"),
    adapter: artifact(resolve(transfer, "adapter.mjs")),
    lockfile: artifact(resolve(transfer, "package-lock.json")),
    evidence: [
      "https://github.com/shtaif/Qyu/blob/bb808810baa516a3b89bc62844d7611f0dc2c98e/src/QyuBase.ts#L125-L174",
      "https://github.com/shtaif/Qyu/blob/bb808810baa516a3b89bc62844d7611f0dc2c98e/src/qyu.spec.ts#L321-L375",
    ],
  },
}, null, 2));
