import { digestJson } from "@catizen/protocol";

export type ImmunityState = "applicable" | "protected" | "failing" | "rejected" | "unresolved";

export interface CachedEvidence {
  sourceHash: string;
  envHash: string;
  artifactDigest: string;
  status: "PASS" | "FAIL";
  verifiedAt: string;
  outputDigest: string;
}

export interface ImmunityEntryV2 {
  digest: string;
  state: ImmunityState;
  /** Absent for unresolved/rejected entries. */
  adapter?: { path: string; digest: string };
  /** `dependencyHash` is the environment hash used to validate cached evidence. */
  environment: { runtime: string; dependencyHash: string };
  watchPaths: string[];
  cachedEvidence?: CachedEvidence;
  /** Fix-memory protections: the saved fix this entry protects and its executable regression check. */
  fixId?: string;
  title?: string;
  family?: string;
  check?: { command: string[]; testPaths: string[]; timeoutMs?: number };
  /** Recorded independent outcomes (NET-03) and applicability refinements (NET-04). */
  history?: Array<{ at: string; status: "PASS" | "FAIL" | "ERROR"; outputDigest?: string }>;
  // V1 fields carried over so the upgrade is lossless.
  required?: boolean;
  imageId?: string;
  manifest?: string;
  evidence?: string[];
}

export interface ImmunityLockV2 {
  schema_version: 2;
  signature?: import("./lock-signing.ts").LockSignature;
  vaccines: ImmunityEntryV2[];
  registry?: { origin: string; publicKey: string };
}

export interface ImmunityLockV1 {
  schema_version: 1;
  vaccines: Array<{
    digest: string;
    adapter: { path: string; digest: string };
    manifest?: string;
    imageId: string;
    required: boolean;
    watchPaths: string[];
    evidence: string[];
  }>;
  registry?: { origin: string; publicKey: string };
}

const ABSENT = "<absent>";

/** Upgrades a V1 lock. V1 entries are approved but carry no verified evidence, so they start as `applicable`. */
export function upgradeLockV1ToV2(lock: ImmunityLockV1): ImmunityLockV2 {
  if (lock.schema_version !== 1) throw new Error("Expected an immunity lock with schema_version 1");
  return {
    schema_version: 2,
    vaccines: lock.vaccines.map((entry) => ({
      digest: entry.digest,
      state: "applicable",
      adapter: { ...entry.adapter },
      environment: { runtime: "docker", dependencyHash: entry.imageId },
      watchPaths: [...entry.watchPaths],
      required: entry.required,
      imageId: entry.imageId,
      manifest: entry.manifest,
      evidence: [...entry.evidence],
    })),
    ...(lock.registry ? { registry: { ...lock.registry } } : {}),
  };
}

/** Hashes the content of watched paths. Missing paths hash to a fixed marker so deletions are detected. */
export function hashSources(watchPaths: readonly string[], contentHashes: Readonly<Record<string, string>>): string {
  const picked: Record<string, string> = {};
  for (const path of watchPaths) picked[path] = contentHashes[path] ?? ABSENT;
  return digestJson(picked);
}

export function computeEvidenceKey({ sourceHashes, envHash, artifactDigest }: {
  sourceHashes: Readonly<Record<string, string>>;
  envHash: string;
  artifactDigest: string;
}): string {
  return digestJson({ artifactDigest, envHash, sourceHashes });
}

/** True only when cached PASS evidence still matches the current sources, environment, and artifact. */
export function isEvidenceValid(
  entry: ImmunityEntryV2,
  currentSourceHashes: Readonly<Record<string, string>>,
  currentEnvHash: string,
): boolean {
  const evidence = entry.cachedEvidence;
  // An empty watch list cannot prove unchanged sources, so it is never trusted.
  if (!evidence || entry.state !== "protected" || evidence.status !== "PASS" || entry.watchPaths.length === 0) {
    return false;
  }
  return evidence.sourceHash === hashSources(entry.watchPaths, currentSourceHashes)
    && evidence.envHash === currentEnvHash
    && evidence.artifactDigest === entry.digest;
}

/** Records a verification result and applies the matching state transition (PASS → protected, FAIL → failing). */
export function recordEvidence(entry: ImmunityEntryV2, evidence: CachedEvidence): void {
  if (entry.state === "rejected" || entry.state === "unresolved") {
    throw new Error(`Cannot record evidence for ${entry.state} entry ${entry.digest}`);
  }
  if (evidence.artifactDigest !== entry.digest) throw new Error("Evidence artifact digest differs from entry digest");
  if (evidence.envHash !== entry.environment.dependencyHash) throw new Error("Evidence environment differs from entry");
  entry.cachedEvidence = evidence;
  entry.state = evidence.status === "PASS" ? "protected" : "failing";
}

/**
 * Clears cached evidence for entries whose watched paths changed, or for all entries when the
 * environment hash changes. Mutates the lock and returns the digests of affected entries.
 * Protected entries fall back to `applicable` so they are re-verified.
 */
export function invalidateAffectedEntries(
  lock: ImmunityLockV2,
  changedPaths: readonly string[],
  newEnvHash?: string,
): string[] {
  const changed = new Set(changedPaths);
  const invalidated: string[] = [];
  for (const entry of lock.vaccines) {
    // An empty watch list means "any change may matter", so it is invalidated conservatively.
    const filesChanged = changed.size > 0
      && (entry.watchPaths.length === 0 || entry.watchPaths.some((path) => changed.has(path)));
    const envChanged = newEnvHash !== undefined && newEnvHash !== entry.environment.dependencyHash;
    if (!filesChanged && !envChanged) continue;
    if (newEnvHash !== undefined && envChanged) entry.environment.dependencyHash = newEnvHash;
    delete entry.cachedEvidence;
    if (entry.state === "protected") entry.state = "applicable";
    invalidated.push(entry.digest);
  }
  return invalidated;
}
