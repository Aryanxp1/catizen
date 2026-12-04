import { createPublicKey, verify } from "node:crypto";
import { canonicalJson, digestJson, parseManifest } from "@catizen/protocol";
import type { VaccineManifest } from "@catizen/protocol";

const digest = /^sha256:[a-f0-9]{64}$/;
const states = ["published", "superseded", "revoked"] as const;
const maxEvents = 10_000;
type VersionState = typeof states[number];

interface Change {
  sequence: string;
  digest: string;
  state: VersionState;
  keyId: string;
  signature: string;
}

export class RegistrySyncError extends Error {}

function jsonObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RegistrySyncError("The registry returned an invalid object");
  }
  return value as Record<string, unknown>;
}

export function registryOrigin(address: string): string {
  const url = new URL(address);
  if ((url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new RegistrySyncError("Use an HTTPS registry origin or a local HTTP origin");
  }
  return url.origin;
}

export async function syncRegistry({
  address, publicKey, cached, approved,
}: {
  address: string;
  publicKey: string;
  cached?: unknown;
  approved: readonly string[];
}) {
  const origin = registryOrigin(address);
  const key = createPublicKey(publicKey);
  if (key.asymmetricKeyType !== "ed25519") throw new RegistrySyncError("Registry key must be Ed25519");
  const keyId = digestJson(key.export({ type: "spki", format: "pem" }));
  const deadline = AbortSignal.timeout(60_000);
  const history: Change[] = [];
  const versions = new Map<string, VersionState>();
  for (const artifact of approved) {
    if (!digest.test(artifact)) throw new RegistrySyncError("An approved vaccine digest is invalid");
  }

  function append(input: unknown) {
    const event = jsonObject(input);
    const { sequence, digest: version, state, signature } = event;
    if (history.length >= maxEvents || sequence !== String(history.length + 1) ||
        typeof version !== "string" || !digest.test(version) ||
        typeof state !== "string" || !states.includes(state as VersionState) ||
        event.keyId !== keyId || typeof signature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(signature)) {
      throw new RegistrySyncError("Invalid registry change or signing key");
    }
    const data = canonicalJson({ sequence, digest: version, state });
    if (!verify(null, Buffer.from(data), key, Buffer.from(signature, "base64url"))) {
      throw new RegistrySyncError("Registry change signature verification failed");
    }
    const next = state as VersionState;
    const prior = versions.get(version);
    if ((next === "published" && prior !== undefined) ||
        (next === "superseded" && prior !== "published") ||
        (next === "revoked" && prior !== "published" && prior !== "superseded")) {
      throw new RegistrySyncError("Registry change is inconsistent with its prior state");
    }
    versions.set(version, next);
    history.push({ sequence, digest: version, state: next, keyId, signature });
  }

  if (cached !== undefined) {
    const previous = jsonObject(cached);
    if (previous.origin !== origin || previous.keyId !== keyId || !Array.isArray(previous.history)) {
      throw new RegistrySyncError("The local registry cache uses another origin or signing key");
    }
    for (const event of previous.history) append(event);
  }
  const start = history.length;
  for (;;) {
    const page = jsonObject(await fetchRegistryJson(`${origin}/api/v1/changes?cursor=${history.length}`, deadline));
    if (!Array.isArray(page.items) || page.items.length > 100 || typeof page.hasMore !== "boolean" ||
        (page.hasMore && page.items.length === 0)) {
      throw new RegistrySyncError("Invalid registry change page");
    }
    for (const event of page.items) append(event);
    if (page.cursor !== String(history.length)) throw new RegistrySyncError("Unexpected registry cursor");
    if (!page.hasMore) break;
  }

  const revoked: string[] = [];
  const unavailable: string[] = [];
  const manifests: Record<string, VaccineManifest> = {};
  for (const version of new Set(approved)) {
    const state = versions.get(version);
    if (state === "revoked") {
      revoked.push(version);
    } else if (state === undefined) {
      unavailable.push(version);
    } else {
      const payload = jsonObject(await fetchRegistryJson(`${origin}/api/v1/versions/${version}`, deadline));
      const manifest = parseManifest(payload.manifest);
      if (payload.digest !== version || payload.state !== state || digestJson(manifest) !== version) {
        throw new RegistrySyncError("The registry returned a different or outdated vaccine artifact");
      }
      manifests[version] = manifest;
    }
  }

  return {
    cache: { origin, keyId, history, manifests, syncedAt: new Date().toISOString() },
    summary: { cursor: String(history.length), newChanges: history.length - start, cached: Object.keys(manifests), revoked, unavailable },
  };
}

async function fetchRegistryJson(url: string, deadline: AbortSignal): Promise<unknown> {
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(5_000)]);
  const response = await fetch(url, { signal, redirect: "error" }).catch(() => {
    throw new RegistrySyncError("The registry is unavailable");
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new RegistrySyncError(`The registry returned HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > 2 * 1024 * 1024) {
        await reader.cancel();
        throw new RegistrySyncError("Registry response exceeds its size limit");
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    if (error instanceof RegistrySyncError) throw error;
    throw new RegistrySyncError("The registry response could not be read");
  } finally {
    reader.releaseLock();
  }
}
