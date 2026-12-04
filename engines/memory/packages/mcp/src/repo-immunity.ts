import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  hashSources,
  invalidateAffectedEntries,
  isEvidenceValid,
  recordEvidence,
  type ImmunityEntryV2,
  type ImmunityLockV2,
} from "@catizen/engine/immunity-memory";
import { generateLockSigningKeyPair, signImmunityLock, verifyImmunityLockSignature } from "@catizen/engine/lock-signing";
import type { CapabilityIndex } from "@catizen/indexer";
import { digestJson } from "@catizen/protocol";

/**
 * Repository immune memory (MEM-01..05, PRE-04/05, FIX-06).
 *
 * `.catizen/immunity.lock.json` is a schema-v2 immunity lock committed with the repository. Each
 * entry pins a fix (or ad-hoc regression check) to an argv-only command, the files it watches, the
 * environment hash it was verified under and the last PASS/FAIL evidence. Unchanged sources plus an
 * unchanged environment reuse cached evidence, so rerunning known protections needs zero frontier tokens.
 */

export const IMMUNITY_FILE = join(".catizen", "immunity.lock.json");
const REPAIR_DIR = join(".catizen", "repairs");
const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "requirements.txt",
  "poetry.lock", "uv.lock", "Pipfile.lock", "go.sum", "Cargo.lock", "Gemfile.lock", "composer.lock"];
const SHARED_BRANCH = /^(?:main|master|develop|development|trunk|production|release(?:[/-].*)?)$/;
const HISTORY_LIMIT = 20;
const MAX_ENTRIES = 500;

export class ImmunityConfigError extends Error {}

const IGNORED = ["repairs/", "*.tmp", "index.json", "attempts.jsonl"];

function ensureIgnore(root: string) {
  const path = join(root, ".catizen", ".gitignore");
  let current = "";
  try { current = readFileSync(path, "utf8"); } catch { /* new */ }
  const lines = new Set(current.split("\n").map(line => line.trim()).filter(Boolean));
  const missing = IGNORED.filter(line => !lines.has(line));
  if (!missing.length) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${current}${current && !current.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`);
}

export type ProtectionCheck = { command: string[]; testPaths: string[]; timeoutMs?: number };

function sha256(value: string | Buffer) {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

/** Resolves a repository-relative path and rejects anything that escapes the repository. */
export function repoRelative(repo: string, path: string): string {
  const root = resolve(repo);
  const full = resolve(root, path);
  const rel = relative(root, full);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new ImmunityConfigError(`Path escapes the repository: ${path}`);
  return rel.split(sep).join("/");
}

function emptyLock(): ImmunityLockV2 {
  return { schema_version: 2, vaccines: [] };
}

function validEntry(value: unknown): value is ImmunityEntryV2 {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<ImmunityEntryV2>;
  const states = ["applicable", "protected", "failing", "rejected", "unresolved"];
  return typeof entry.digest === "string" && states.includes(entry.state as string) &&
    Array.isArray(entry.watchPaths) && entry.watchPaths.every(path => typeof path === "string") &&
    typeof entry.environment?.dependencyHash === "string" &&
    (entry.check === undefined || (Array.isArray(entry.check.command) && entry.check.command.length > 0 &&
      entry.check.command.every(part => typeof part === "string") && Array.isArray(entry.check.testPaths)));
}

export function loadImmunity(repo: string): ImmunityLockV2 {
  const path = join(resolve(repo), IMMUNITY_FILE);
  if (!existsSync(path)) return emptyLock();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new ImmunityConfigError(`${IMMUNITY_FILE} is not valid JSON`);
  }
  const lock = parsed as Partial<ImmunityLockV2>;
  if (lock?.schema_version !== 2 || !Array.isArray(lock.vaccines) || !lock.vaccines.every(validEntry)) {
    throw new ImmunityConfigError(`${IMMUNITY_FILE} is not a schema_version 2 immunity lock`);
  }
  return lock as ImmunityLockV2;
}

export const TRUSTED_KEYS_FILE = join(".catizen", "trusted-keys.json");

export function immunityConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.CATIZEN_CONFIG_DIR?.trim();
  if (configured) return resolve(configured);
  return join(env.XDG_CONFIG_HOME?.trim() ? resolve(env.XDG_CONFIG_HOME) : join(resolve(env.HOME?.trim() || homedir()), ".config"), "catizen");
}

export function localSigningKeyPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(immunityConfigDir(env), "immunity-signing-key.json");
}

export function loadLocalSigningKey(env: NodeJS.ProcessEnv = process.env): { keyId: string; publicKey: string; privateKey: string } | undefined {
  try {
    const value = JSON.parse(readFileSync(localSigningKeyPath(env), "utf8")) as { keyId: string; publicKey: string; privateKey: string };
    if (typeof value.keyId !== "string" || typeof value.publicKey !== "string" || typeof value.privateKey !== "string") return undefined;
    const publicKey = createPublicKey(createPrivateKey(value.privateKey));
    const der = publicKey.export({ type: "spki", format: "der" });
    if (publicKey.asymmetricKeyType !== "ed25519" || der.toString("base64") !== value.publicKey ||
        `sha256:${createHash("sha256").update(der).digest("hex")}` !== value.keyId) return undefined;
    return value;
  } catch { return undefined; }
}

export function createLocalSigningKey(env: NodeJS.ProcessEnv = process.env) {
  const path = localSigningKeyPath(env);
  const existing = loadLocalSigningKey(env);
  if (existing) { chmodSync(path, 0o600); return existing; }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const keys = generateLockSigningKeyPair();
  writeFileSync(path, `${JSON.stringify(keys, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(path, 0o600);
  return keys;
}

export function loadTrustedPublicKeys(repo: string): string[] | undefined {
  const path = join(resolve(repo), TRUSTED_KEYS_FILE);
  if (!existsSync(path)) return undefined;
  try {
    const trusted = JSON.parse(readFileSync(path, "utf8")) as { schema_version?: number; publicKeys?: unknown };
    if (trusted.schema_version !== 1 || !Array.isArray(trusted.publicKeys) || !trusted.publicKeys.every(key => typeof key === "string")) {
      throw new Error("LOCK_SIGNATURE_INVALID: trusted-keys.json is malformed");
    }
    return trusted.publicKeys as string[];
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("LOCK_SIGNATURE_INVALID:")) throw error;
    throw new Error("LOCK_SIGNATURE_INVALID: trusted-keys.json is malformed");
  }
}

export function saveTrustedPublicKey(repo: string, publicKey: string) {
  const path = join(resolve(repo), TRUSTED_KEYS_FILE);
  mkdirSync(dirname(path), { recursive: true });
  let keys = loadTrustedPublicKeys(repo) ?? [];
  keys = [...new Set([...keys, publicKey])].sort();
  writeFileSync(path, `${JSON.stringify({ schema_version: 1, publicKeys: keys }, null, 2)}\n`);
}

export function saveImmunity(repo: string, lock: ImmunityLockV2, options: { sign?: boolean } = {}) {
  const root = resolve(repo);
  const path = join(root, IMMUNITY_FILE);
  mkdirSync(dirname(path), { recursive: true });
  ensureIgnore(root);
  let sorted: ImmunityLockV2 = { ...lock, vaccines: [...lock.vaccines].sort((a, b) => a.digest.localeCompare(b.digest)) };
  const key = loadLocalSigningKey();
  const trusted = existsSync(join(root, TRUSTED_KEYS_FILE)) ? loadTrustedPublicKeys(root) : undefined;
  const canSign = Boolean(key && (!trusted?.length || trusted.includes(key.publicKey)));
  if (options.sign && !canSign) throw new ImmunityConfigError("No trusted local immunity signing key is available");
  if (lock.signature && !canSign) throw new ImmunityConfigError("Cannot update signed immunity lock without its trusted local signing key");
  if (canSign && (options.sign || lock.signature || existsSync(join(root, TRUSTED_KEYS_FILE)))) {
    sorted = signImmunityLock(sorted, key!.privateKey);
  }
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(sorted, null, 2)}\n`);
  renameSync(temporary, path);
}

/** Content hashes for repository paths. Missing files are omitted so `hashSources` marks them absent. */
export function hashRepoFiles(repo: string, paths: readonly string[]): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const path of paths) {
    try {
      hashes[path] = sha256(readFileSync(join(resolve(repo), repoRelative(repo, path))));
    } catch { /* absent */ }
  }
  return hashes;
}

// --- Capability index (CTX-06) ---
// Warm guard runs must not load the TypeScript compiler behind `@catizen/indexer`. `currentCapabilityIndex` reads
// `.catizen/index.json` only when it is provably what `updateCapabilityIndex` would return: same source-file list,
// same content hashes. Anything else goes through `refreshCapabilityIndex`, which rebuilds lazily.

const INDEX_FILE = join(".catizen", "index.json");
// Mirrors the cache version and file filters of @catizen/indexer (capability.ts); a mismatch only forces a rebuild.
const INDEX_VERSION = 1;
const INDEX_SOURCE = /\.(?:[cm]?[jt]sx?)$/i;
const INDEX_IGNORE = /(^|\/)(node_modules|dist|build|coverage|vendor|\.catizen)\//;
const INDEX_MAX_FILES = 5000;
const INDEX_MAX_FILE_BYTES = 512 * 1024;

/** Same listing as the indexer: tracked and untracked source files, sorted, capped. Empty outside Git, as in the indexer. */
function listIndexedFiles(root: string): string[] {
  try {
    const tracked = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
    return [...new Set(tracked.split("\n").map(line => line.trim()).filter(file => INDEX_SOURCE.test(file) && !INDEX_IGNORE.test(file)))].sort().slice(0, INDEX_MAX_FILES);
  } catch {
    return [];
  }
}

/** The cached index when every indexed file is unchanged and no file was added or removed; otherwise undefined. */
export function currentCapabilityIndex(repo: string): CapabilityIndex | undefined {
  const root = resolve(repo);
  let previous: CapabilityIndex = { version: INDEX_VERSION, files: {} };
  try {
    const cached = JSON.parse(readFileSync(join(root, INDEX_FILE), "utf8")) as CapabilityIndex;
    if (cached.version === INDEX_VERSION && cached.files && typeof cached.files === "object") previous = cached;
  } catch { /* missing or unreadable: an empty cache is what the indexer starts from */ }
  const list = listIndexedFiles(root);
  if (Object.keys(previous.files).length !== list.length || list.some(file => !previous.files[file])) return undefined;
  for (const file of list) {
    try {
      const full = join(root, file);
      if (statSync(full).size > INDEX_MAX_FILE_BYTES) return undefined;
      if (sha256(readFileSync(full, "utf8")).slice("sha256:".length) !== previous.files[file]!.hash) return undefined;
    } catch {
      return undefined;
    }
  }
  return previous;
}

/**
 * Up-to-date capability index for this repository, rebuilt incrementally (and persisted) when stale. Callers that
 * then use the synchronous helpers (`protectInLock`, `driftedSinceEvidence`) should await this first.
 */
export async function refreshCapabilityIndex(repo: string): Promise<CapabilityIndex | undefined> {
  const current = currentCapabilityIndex(repo);
  if (current) return current;
  try {
    const { updateCapabilityIndex } = await import("@catizen/indexer");
    return updateCapabilityIndex(resolve(repo)).index;
  } catch {
    return undefined;
  }
}

/** Import graph over the indexed files (file → resolved intra-repository imports), as in the indexer. */
function importGraph(index: CapabilityIndex): Map<string, Set<string>> {
  const graph = new Map<string, Set<string>>();
  for (const [file, record] of Object.entries(index.files)) {
    graph.set(file, new Set(record.imports.flatMap(item => item.toPath ? [item.toPath] : [])));
  }
  return graph;
}

/** Transitive dependencies of the given files, excluding themselves (same traversal as the indexer). */
function dependencyClosure(index: CapabilityIndex, paths: readonly string[], limit = 500): string[] {
  const graph = importGraph(index);
  const seen = new Set<string>(paths);
  const queue = [...paths];
  while (queue.length && seen.size < limit) {
    for (const next of graph.get(queue.shift()!) ?? []) if (!seen.has(next)) { seen.add(next); queue.push(next); }
  }
  for (const item of paths) seen.delete(item);
  return [...seen].sort();
}

/** Transitive importers of the given files (same traversal as the indexer). */
function dependentClosure(index: CapabilityIndex, paths: readonly string[], limit = 500): string[] {
  const reverse = new Map<string, Set<string>>();
  for (const [file, targets] of importGraph(index)) for (const target of targets) {
    const group = reverse.get(target) ?? new Set<string>();
    group.add(file);
    reverse.set(target, group);
  }
  const seen = new Set<string>(paths);
  const queue = [...paths];
  while (queue.length && seen.size < limit) {
    for (const next of reverse.get(queue.shift()!) ?? []) if (!seen.has(next)) { seen.add(next); queue.push(next); }
  }
  for (const item of paths) seen.delete(item);
  return [...seen].sort();
}

/**
 * Deep content hashes for watched paths (CTX-06): each path's hash covers its own content plus every
 * repository file it transitively imports, so evidence is invalidated when a dependency changes.
 */
export function createWatchHasher(repo: string, index = currentCapabilityIndex(repo)) {
  const shallow = new Map<string, string | undefined>();
  const file = (path: string) => {
    if (!shallow.has(path)) shallow.set(path, hashRepoFiles(repo, [path])[path]);
    return shallow.get(path);
  };
  return (paths: readonly string[]): Record<string, string> => {
    const result: Record<string, string> = {};
    for (const path of paths) {
      const own = file(path);
      if (own === undefined) continue;
      const deps = index && index.files[path] ? dependencyClosure(index, [path]) : [];
      result[path] = deps.length ? digestJson({ own, deps: deps.map(dep => [dep, file(dep) ?? "<absent>"]) }) : own;
    }
    return result;
  };
}

/** Files whose behavior a change may affect: the changes plus their transitive importers. */
export function impactedPaths(repo: string, changed: readonly string[], index = currentCapabilityIndex(repo)) {
  return index ? [...new Set([...changed, ...dependentClosure(index, changed)])] : [...changed];
}

/** Environment identity: runtime major version plus every dependency lockfile present at the root. */
export function environmentHash(repo: string): string {
  const root = resolve(repo);
  const lockfiles: Record<string, string> = {};
  for (const name of LOCKFILES) {
    try { lockfiles[name] = sha256(readFileSync(join(root, name))); } catch { /* absent */ }
  }
  return digestJson({ node: process.versions.node.split(".")[0], lockfiles });
}

function git(repo: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd: resolve(repo), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 });
  } catch {
    return undefined;
  }
}

/** Working-tree changes against `base` (default HEAD), including untracked files. Empty outside Git. */
export function gitChangedPaths(repo: string, base = "HEAD"): string[] {
  const tracked = git(repo, ["diff", "--name-only", "--no-renames", base, "--"]);
  const untracked = git(repo, ["ls-files", "--others", "--exclude-standard"]);
  return [...new Set(`${tracked ?? ""}\n${untracked ?? ""}`.split(/\r?\n/).map(line => line.trim()).filter(Boolean))]
    .filter(path => !path.startsWith(".catizen/"));
}

export function currentBranch(repo: string): string | undefined {
  return git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim() || undefined;
}

export function isSharedBranch(branch: string | undefined) {
  return Boolean(branch && SHARED_BRANCH.test(branch));
}

export type ProtectInput = {
  repo: string;
  digest: string;
  fixId?: string;
  title?: string;
  family?: string;
  watchPaths: string[];
  check: ProtectionCheck;
  result: { passed: boolean; outputDigest: string };
  required?: boolean;
};

/** Upserts a protection and records its verification evidence (PASS → protected, FAIL → failing). */
export function protectInLock(lock: ImmunityLockV2, input: ProtectInput): ImmunityEntryV2 {
  const watchPaths = [...new Set(input.watchPaths.map(path => repoRelative(input.repo, path)))].sort();
  const check = { ...input.check, testPaths: input.check.testPaths.map(path => repoRelative(input.repo, path)) };
  const envHash = environmentHash(input.repo);
  const index = currentCapabilityIndex(input.repo);
  let entry = lock.vaccines.find(item => item.digest === input.digest);
  if (!entry) {
    if (lock.vaccines.length >= MAX_ENTRIES) throw new ImmunityConfigError(`Immunity lock is limited to ${MAX_ENTRIES} entries`);
    entry = { digest: input.digest, state: "applicable", environment: { runtime: `node${process.versions.node.split(".")[0]}`, dependencyHash: envHash }, watchPaths };
    lock.vaccines.push(entry);
  }
  if (entry.state === "rejected" || entry.state === "unresolved") entry.state = "applicable";
  entry.watchPaths = watchPaths;
  entry.environment.dependencyHash = envHash;
  entry.check = check;
  entry.required = input.required ?? entry.required ?? true;
  if (input.fixId) entry.fixId = input.fixId;
  if (input.title) entry.title = input.title;
  if (input.family) entry.family = input.family;
  if (index) {
    recordEvidence(entry, {
      sourceHash: hashSources(watchPaths, createWatchHasher(input.repo, index)(watchPaths)),
      envHash,
      artifactDigest: entry.digest,
      status: input.result.passed ? "PASS" : "FAIL",
      verifiedAt: new Date().toISOString(),
      outputDigest: input.result.outputDigest,
    });
  } else {
    // Without a current index the transitive source hash is unknown. Recording a shallower hash would let a later
    // guard wrongly trust it, so the protection stays unverified until the next guard run re-checks it.
    delete entry.cachedEvidence;
    entry.state = input.result.passed ? "applicable" : "failing";
  }
  pushHistory(entry, input.result.passed ? "PASS" : "FAIL", input.result.outputDigest);
  return entry;
}

function pushHistory(entry: ImmunityEntryV2, status: "PASS" | "FAIL" | "ERROR", outputDigest?: string) {
  entry.history = [...(entry.history ?? []), { at: new Date().toISOString(), status, ...(outputDigest ? { outputDigest } : {}) }].slice(-HISTORY_LIMIT);
}

/** Entries whose watched files differ from the sources their last evidence was recorded against. */
export function driftedSinceEvidence(repo: string, lock: ImmunityLockV2): string[] {
  const hasher = createWatchHasher(repo);
  return lock.vaccines.filter(entry => entry.cachedEvidence && entry.watchPaths.length > 0 &&
    entry.cachedEvidence.sourceHash !== hashSources(entry.watchPaths, hasher(entry.watchPaths)))
    .map(entry => entry.digest);
}

export type GuardStatus = "PASS" | "FAIL" | "INCONCLUSIVE" | "CACHED_PASS" | "SKIPPED";
export type GuardResult = {
  digest: string;
  fixId?: string;
  title?: string;
  required: boolean;
  affected: boolean;
  status: GuardStatus;
  reason?: string;
  durationMs?: number;
  outputDigest?: string;
  outputTail?: string;
};

export type GuardOptions = {
  repo: string;
  base?: string;
  /** Re-run every check even when cached evidence is still valid. */
  all?: boolean;
  /** Run only the entries whose watched paths changed (cached evidence still applies to the rest). */
  affectedOnly?: boolean;
  digests?: string[];
  changedPaths?: string[];
  timeoutMs?: number;
  requireSigned?: boolean;
};

/**
 * PRE-05 / PRE-06: independently re-executes protections after a change. Exit codes match `catizen check`:
 * 0 pass, 1 confirmed violation, 2 required check inconclusive, 3 invalid configuration.
 */
export async function runGuard(options: GuardOptions) {
  const repo = resolve(options.repo);
  let lock: ImmunityLockV2;
  try {
    lock = loadImmunity(repo);
  } catch (error) {
    return { exitCode: 3 as const, reason: error instanceof Error ? error.message : "INVALID_IMMUNITY_LOCK", results: [] as GuardResult[], changedPaths: [] as string[], invalidated: [] as string[] };
  }
  let trustedPublicKeys: string[] | undefined;
  try {
    trustedPublicKeys = loadTrustedPublicKeys(repo);
    const verification = verifyImmunityLockSignature(lock, { ...(trustedPublicKeys ? { trustedPublicKeys } : {}) });
    if (verification.status === "invalid") {
      return { exitCode: 3 as const, reason: `LOCK_SIGNATURE_INVALID: ${verification.reason}`, results: [] as GuardResult[], changedPaths: [] as string[], invalidated: [] as string[] };
    }
    if (verification.status === "unsigned" && options.requireSigned) {
      return { exitCode: 3 as const, reason: "LOCK_UNSIGNED", results: [] as GuardResult[], changedPaths: [] as string[], invalidated: [] as string[] };
    }
  } catch (error) {
    return { exitCode: 3 as const, reason: error instanceof Error ? error.message : "LOCK_SIGNATURE_INVALID", results: [] as GuardResult[], changedPaths: [] as string[], invalidated: [] as string[] };
  }
  const changedPaths = options.changedPaths ?? gitChangedPaths(repo, options.base);
  const envHash = environmentHash(repo);
  const index = await refreshCapabilityIndex(repo);
  const hasher = createWatchHasher(repo, index);
  // Changed-symbol impact: a change to a helper affects every protection watching one of its importers.
  const changed = new Set(impactedPaths(repo, changedPaths, index));
  const results: GuardResult[] = [];
  for (const entry of lock.vaccines) {
    if (options.digests && !options.digests.includes(entry.digest) && !(entry.fixId && options.digests.includes(entry.fixId))) continue;
    const required = entry.required ?? true;
    const hashes = hasher(entry.watchPaths);
    const drifted = Boolean(entry.cachedEvidence && entry.cachedEvidence.sourceHash !== hashSources(entry.watchPaths, hashes));
    const affected = drifted || entry.watchPaths.length === 0 || entry.watchPaths.some(path => changed.has(path));
    const identity = { digest: entry.digest, ...(entry.fixId ? { fixId: entry.fixId } : {}), ...(entry.title ? { title: entry.title } : {}), required, affected };
    if (entry.state === "rejected" || entry.state === "unresolved" || !entry.check) {
      results.push({ ...identity, status: "SKIPPED", reason: entry.check ? entry.state.toUpperCase() : "NO_EXECUTABLE_CHECK" });
      continue;
    }
    if (!options.all && isEvidenceValid(entry, hashes, envHash)) {
      results.push({ ...identity, status: "CACHED_PASS", reason: "SOURCES_AND_ENVIRONMENT_UNCHANGED" });
      continue;
    }
    if (options.affectedOnly && !affected && entry.state !== "failing") {
      results.push({ ...identity, status: "SKIPPED", reason: "UNAFFECTED" });
      continue;
    }
    // Sources or environment changed since the last evidence: invalidate before re-verifying.
    invalidateAffectedEntries({ schema_version: 2, vaccines: [entry] }, entry.watchPaths, envHash);
    const { runIsolatedRegressionCheck } = await import("./fix-repair.ts");
    let missingTests = false;
    for (const path of entry.check.testPaths) if (!existsSync(join(repo, path))) missingTests = true;
    if (missingTests) {
      pushHistory(entry, "ERROR");
      results.push({ ...identity, status: "INCONCLUSIVE", reason: "TEST_FILE_MISSING" });
      continue;
    }
    const run = await runIsolatedRegressionCheck({
      cwd: repo,
      command: entry.check.command,
      readOnlyTestPaths: entry.check.testPaths.map(path => join(repo, path)),
      timeoutMs: entry.check.timeoutMs ?? options.timeoutMs ?? 120_000,
    });
    const outputTail = (run.stderrTail || run.stdoutTail).slice(-600);
    if (run.exitCode === null) {
      pushHistory(entry, "ERROR", run.outputDigest);
      results.push({ ...identity, status: "INCONCLUSIVE", reason: "COMMAND_DID_NOT_COMPLETE", durationMs: run.durationMs, outputTail });
      continue;
    }
    if (!run.testIntegrityOk) {
      pushHistory(entry, "ERROR", run.outputDigest);
      results.push({ ...identity, status: "INCONCLUSIVE", reason: "TEST_FILES_MODIFIED_DURING_RUN", durationMs: run.durationMs });
      continue;
    }
    recordEvidence(entry, {
      sourceHash: hashSources(entry.watchPaths, hashes), envHash, artifactDigest: entry.digest,
      status: run.passed ? "PASS" : "FAIL", verifiedAt: new Date().toISOString(), outputDigest: run.outputDigest,
    });
    pushHistory(entry, run.passed ? "PASS" : "FAIL", run.outputDigest);
    results.push({ ...identity, status: run.passed ? "PASS" : "FAIL", durationMs: run.durationMs, outputDigest: run.outputDigest, ...(run.passed ? {} : { outputTail }) });
  }
  const localKey = loadLocalSigningKey();
  if (!lock.signature || (localKey && (!trustedPublicKeys?.length || trustedPublicKeys.includes(localKey.publicKey)))) {
    saveImmunity(repo, lock);
  }
  let exitCode: 0 | 1 | 2 | 3 = 0;
  for (const result of results) {
    if (!result.required) continue;
    if (result.status === "INCONCLUSIVE") exitCode = 2;
    else if (result.status === "FAIL" && exitCode === 0) exitCode = 1;
  }
  return { exitCode, results, changedPaths, invalidated: results.filter(r => r.status !== "CACHED_PASS" && r.status !== "SKIPPED").map(r => r.digest) };
}

// --- Repair snapshots with rollback (FIX-06) ---

type Snapshot = { id: string; createdAt: string; fixId?: string; files: Record<string, string | null> };

function snapshotPath(repo: string, id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new ImmunityConfigError("Invalid repairId");
  return join(resolve(repo), REPAIR_DIR, `${id}.json`);
}

export function snapshotFiles(repo: string, files: readonly string[], fixId?: string): Snapshot {
  const id = randomUUID();
  const contents: Record<string, string | null> = {};
  for (const file of files) {
    const rel = repoRelative(repo, file);
    try { contents[rel] = readFileSync(join(resolve(repo), rel), "utf8"); } catch { contents[rel] = null; }
  }
  const snapshot: Snapshot = { id, createdAt: new Date().toISOString(), ...(fixId ? { fixId } : {}), files: contents };
  const path = snapshotPath(repo, id);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  ensureIgnore(resolve(repo));
  writeFileSync(path, JSON.stringify(snapshot), { mode: 0o600 });
  chmodSync(path, 0o600);
  return snapshot;
}

export function readSnapshot(repo: string, id: string): Snapshot | undefined {
  try {
    return JSON.parse(readFileSync(snapshotPath(repo, id), "utf8")) as Snapshot;
  } catch {
    return undefined;
  }
}

export function restoreSnapshot(repo: string, id: string): string[] | undefined {
  const snapshot = readSnapshot(repo, id);
  if (!snapshot) return undefined;
  const restored: string[] = [];
  for (const [rel, content] of Object.entries(snapshot.files)) {
    const full = join(resolve(repo), repoRelative(repo, rel));
    if (content === null) {
      if (existsSync(full)) { unlinkSync(full); restored.push(rel); }
    } else {
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
      restored.push(rel);
    }
  }
  return restored;
}

/** Unified diff of the snapshot files against the working tree, produced by `git diff --no-index`. */
export function diffSinceSnapshot(repo: string, id: string): string | undefined {
  const snapshot = readSnapshot(repo, id);
  if (!snapshot) return undefined;
  const scratch = mkdtempSync(join(tmpdir(), "catizen-diff-"));
  try {
    const parts: string[] = [];
    for (const [rel, content] of Object.entries(snapshot.files)) {
      const before = join(scratch, "a");
      writeFileSync(before, content ?? "");
      const current = join(resolve(repo), rel);
      const after = existsSync(current) ? current : join(scratch, "empty");
      if (!existsSync(current)) writeFileSync(after, "");
      try {
        execFileSync("git", ["diff", "--no-index", "--no-color", "--", before, after], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      } catch (error) {
        const out = String((error as { stdout?: string }).stdout ?? "");
        if (out) parts.push(out.replace(/^diff --git .*$/m, `diff --git a/${rel} b/${rel}`)
          .replace(/^--- .*$/m, `--- a/${rel}`).replace(/^\+\+\+ .*$/m, `+++ b/${rel}`));
      }
    }
    return parts.join("");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function removeSnapshot(repo: string, id: string) {
  rmSync(snapshotPath(repo, id), { force: true });
}

/** Primary language of a repository from its root manifests (used to filter preflight constraints). */
export function detectRepoLanguage(repo: string): string | undefined {
  const root = resolve(repo);
  const has = (name: string) => existsSync(join(root, name));
  if (has("package.json") || has("tsconfig.json") || has("deno.json")) return "javascript";
  if (has("pyproject.toml") || has("requirements.txt") || has("setup.py")) return "python";
  if (has("go.mod")) return "go";
  if (has("Cargo.toml")) return "rust";
  if (has("pom.xml") || has("build.gradle") || has("build.gradle.kts")) return "java";
  if (has("Gemfile")) return "ruby";
  return undefined;
}

/** Local fix database path shared by the MCP server and CLI helpers. */
export function fixDatabasePath(env: NodeJS.ProcessEnv, namespace?: string) {
  const localPath = resolve(env.CATIZEN_FIX_DB?.trim() || join(homedir(), ".catizen", "fixes.sqlite3"));
  return namespace ? `${localPath}.team-${namespace}` : localPath;
}

// --- Repair attempt history (ART-05) and revocation cascade (SEC-06) ---

const ATTEMPTS = join(".catizen", "attempts.jsonl");

export type RepairAttempt = { at: string; fixId?: string; status: "PASS" | "FAIL" | "INCONCLUSIVE" | "TEST_FILES_MODIFIED" | "NOT_REPRODUCED";
  patchDigest?: string; exitCode: number | null; command: string[]; note?: string };

/** Appends a repair attempt, successful or not, so failed strategies and their exceptions are not retried blindly. */
export function recordAttempt(repo: string, attempt: RepairAttempt) {
  const path = join(resolve(repo), ATTEMPTS);
  mkdirSync(dirname(path), { recursive: true });
  ensureIgnore(resolve(repo));
  let existing = "";
  try { existing = readFileSync(path, "utf8"); } catch { /* first attempt */ }
  const lines = existing.split("\n").filter(Boolean).slice(-199);
  writeFileSync(path, `${[...lines, JSON.stringify(attempt)].join("\n")}\n`);
}

export function readAttempts(repo: string, fixId?: string): RepairAttempt[] {
  try {
    return readFileSync(join(resolve(repo), ATTEMPTS), "utf8").split("\n").filter(Boolean).flatMap(line => {
      try { return [JSON.parse(line) as RepairAttempt]; } catch { return []; }
    }).filter(item => !fixId || item.fixId === fixId);
  } catch {
    return [];
  }
}

/**
 * SEC-06: when a fix is retired or revoked, its cached adapters, the protections derived from it and
 * discoveries that cite it stop being trusted in this repository.
 */
export async function revokeFixInRepository(repo: string, fixId: string, reason: string) {
  const root = resolve(repo);
  const { AdapterCache } = await import("./fix-repair.ts");
  const adapters = new AdapterCache({ repoPath: root }).revokeArtifact(fixId);
  let protections = 0;
  try {
    const lock = loadImmunity(root);
    for (const entry of lock.vaccines) {
      if (entry.fixId !== fixId && entry.digest !== fixId) continue;
      entry.state = "rejected";
      delete entry.cachedEvidence;
      entry.history = [...(entry.history ?? []), { at: new Date().toISOString(), status: "ERROR" as const, outputDigest: digestJson({ revoked: reason }) }].slice(-HISTORY_LIMIT);
      protections++;
    }
    if (protections) saveImmunity(root, lock);
  } catch { /* an invalid lock is reported by guard */ }
  return { adapters, protections };
}
