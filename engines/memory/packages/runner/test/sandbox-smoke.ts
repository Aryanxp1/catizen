import assert from "node:assert/strict";
import { exampleManifest } from "../../protocol/test/example.ts";
import { adapterDigest, runIsolated } from "../src/sandbox.ts";

const imageId = process.argv[2];
assert.ok(imageId, "Pass the runner Docker image ID");

const source = `
  import { readFileSync, writeFileSync } from "node:fs";
  import assert from "node:assert/strict";
  assert.equal(process.getuid(), 1000);
  assert.equal(process.env.SIE_API_KEY, undefined);
  assert.throws(() => writeFileSync("/input/unauthorized.txt", "denied"), { code: "EROFS" });
  assert.throws(() => writeFileSync("/app/unauthorized.txt", "denied"), { code: "EROFS" });
  assert.match(readFileSync("/proc/net/dev", "utf8"), /lo:/);
  assert.doesNotMatch(readFileSync("/proc/net/dev", "utf8"), /eth[0-9]+:/);
  export default () => {
    const values = new Map();
    let visible = "";
    let latest;
    return new Map([
      ["start", (value) => {
        latest = Symbol();
        values.set(latest, value);
        return latest;
      }],
      ["resolve", (handle) => {
        if (handle === latest) visible = values.get(handle);
      }],
      ["observe", () => visible],
    ]);
  };
`;
const input = {
  manifest: exampleManifest(),
  reviewedAdapter: { source, digest: adapterDigest(source) },
  applicability: { decision: "YES", evidence: ["Synthetic latest-request contract"] } as const,
  imageId,
  seed: 12,
};
await assert.rejects(runIsolated({
  ...input,
  reviewedAdapter: { ...input.reviewedAdapter, source: source + "\n// altered" },
}), { code: "DENIED" });
const result = await runIsolated(input);
assert.equal(result.result.status, "PASS");
assert.equal(result.result.seed, 12);
assert.equal(result.result.experiment?.assertion?.actual, "new");
assert.match(result.outputDigest, /^sha256:[0-9a-f]{64}$/);
console.log("Sandbox isolation smoke passed");
