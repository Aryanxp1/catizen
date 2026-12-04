import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { canonicalJson, digestJson } from "@catizen/protocol";
import type { ImmunityLockV2 } from "./immunity-memory.ts";

const DOMAIN = "catizen.immunity-lock/v2\n";

export interface LockSignature {
  algorithm: "ed25519";
  keyId: string;
  publicKey: string;
  signedAt: string;
  payloadDigest: string;
  value: string;
}

export type LockVerificationResult =
  | { status: "unsigned" }
  | { status: "valid"; keyId: string; publicKey: string; signedAt: string }
  | { status: "invalid"; reason: string };

function unsignedLock(lock: ImmunityLockV2): Omit<ImmunityLockV2, "signature"> {
  const { signature: _signature, ...body } = lock;
  return body;
}

function decodeBase64(value: string): Buffer {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value) || Buffer.from(value, "base64").toString("base64") !== value) {
    throw new Error("Invalid base64");
  }
  return Buffer.from(value, "base64");
}

function keyId(publicKey: ReturnType<typeof createPublicKey>): string {
  return `sha256:${createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex")}`;
}

export function generateLockSigningKeyPair() {
  const pair = generateKeyPairSync("ed25519");
  const publicKey = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  return {
    keyId: keyId(pair.publicKey),
    publicKey,
    privateKey: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

export function signImmunityLock(lock: ImmunityLockV2, privateKey: string, options: { signedAt?: string } = {}): ImmunityLockV2 {
  const body = unsignedLock(lock);
  const publicKey = createPublicKey(createPrivateKey(privateKey));
  if (publicKey.asymmetricKeyType !== "ed25519") throw new Error("Immunity lock signing key must be Ed25519");
  const publicKeyText = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const payload = canonicalJson(body);
  const signature: LockSignature = {
    algorithm: "ed25519",
    keyId: keyId(publicKey),
    publicKey: publicKeyText,
    signedAt: options.signedAt ?? new Date().toISOString(),
    payloadDigest: digestJson(body),
    value: sign(null, Buffer.from(`${DOMAIN}${payload}`), createPrivateKey(privateKey)).toString("base64"),
  };
  return { ...body, signature };
}

export function verifyImmunityLockSignature(
  lock: ImmunityLockV2,
  options: { trustedPublicKeys?: readonly string[] } = {},
): LockVerificationResult {
  if (!Object.hasOwn(lock, "signature")) return { status: "unsigned" };
  try {
    if (!lock.signature || typeof lock.signature !== "object") return { status: "invalid", reason: "Malformed lock signature" };
    const signature = lock.signature;
    if (signature.algorithm !== "ed25519" || typeof signature.publicKey !== "string" || typeof signature.value !== "string" ||
        typeof signature.payloadDigest !== "string" || typeof signature.keyId !== "string" || typeof signature.signedAt !== "string") {
      return { status: "invalid", reason: "Malformed lock signature" };
    }
    const publicKey = createPublicKey({ key: decodeBase64(signature.publicKey), format: "der", type: "spki" });
    if (publicKey.asymmetricKeyType !== "ed25519" || keyId(publicKey) !== signature.keyId) {
      return { status: "invalid", reason: "Lock signature key fingerprint mismatch" };
    }
    if (options.trustedPublicKeys?.length && !options.trustedPublicKeys.includes(signature.publicKey)) {
      return { status: "invalid", reason: "Lock signing key is not trusted" };
    }
    const body = unsignedLock(lock);
    if (digestJson(body) !== signature.payloadDigest ||
        !verify(null, Buffer.from(`${DOMAIN}${canonicalJson(body)}`), publicKey, decodeBase64(signature.value))) {
      return { status: "invalid", reason: "Lock signature verification failed" };
    }
    return { status: "valid", keyId: signature.keyId, publicKey: signature.publicKey, signedAt: signature.signedAt };
  } catch {
    return { status: "invalid", reason: "Malformed lock signature" };
  }
}
