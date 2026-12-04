import assert from "node:assert/strict";
import test from "node:test";
import { generateLockSigningKeyPair, signImmunityLock, verifyImmunityLockSignature } from "../src/lock-signing.ts";
import type { ImmunityLockV2 } from "../src/immunity-memory.ts";

function lock(): ImmunityLockV2 {
  return { schema_version: 2, vaccines: [{ digest: "sha256:" + "a".repeat(64), state: "protected",
    environment: { runtime: "node24", dependencyHash: "sha256:" + "b".repeat(64) }, watchPaths: ["src/a.ts"],
    check: { command: ["node", "test.js"], testPaths: ["test.js"] },
    cachedEvidence: { sourceHash: "s", envHash: "e", artifactDigest: "d", status: "PASS", verifiedAt: "now", outputDigest: "o" } }] };
}

test("Ed25519 immunity lock signing and trust verification", () => {
  const keys = generateLockSigningKeyPair();
  const signed = signImmunityLock(lock(), keys.privateKey, { signedAt: "2026-12-06T00:00:00.000Z" });
  assert.equal(verifyImmunityLockSignature(signed).status, "valid");
  assert.equal(verifyImmunityLockSignature(signed, { trustedPublicKeys: [keys.publicKey] }).status, "valid");
  assert.equal(verifyImmunityLockSignature(signed, { trustedPublicKeys: [generateLockSigningKeyPair().publicKey] }).status, "invalid");
  assert.equal(verifyImmunityLockSignature(lock()).status, "unsigned");
  const reordered = JSON.parse(JSON.stringify(signed)) as ImmunityLockV2;
  reordered.vaccines = reordered.vaccines.map(entry => Object.fromEntries(Object.entries(entry).reverse()) as typeof entry);
  assert.equal(verifyImmunityLockSignature(reordered).status, "valid", "object key ordering is canonical");
});

test("signature rejects changes to watched paths, commands, cached evidence, state and signature data", () => {
  const keys = generateLockSigningKeyPair();
  const signed = signImmunityLock(lock(), keys.privateKey);
  const changes: Array<(value: ImmunityLockV2) => void> = [
    value => { value.vaccines[0]!.watchPaths[0] = "src/other.ts"; },
    value => { value.vaccines[0]!.check!.command[1] = "evil.js"; },
    value => { value.vaccines[0]!.cachedEvidence!.status = "FAIL"; },
    value => { value.vaccines[0]!.state = "failing"; },
    value => { value.signature!.keyId = "sha256:" + "0".repeat(64); },
    value => { value.signature!.value = `${value.signature!.value}!!!!`; },
    value => { value.signature!.publicKey = "%%%"; },
    value => { (value as { signature?: unknown }).signature = null; },
  ];
  for (const change of changes) {
    const changed = structuredClone(signed);
    change(changed);
    assert.equal(verifyImmunityLockSignature(changed).status, "invalid");
  }
});
