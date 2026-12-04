import assert from "node:assert/strict";
import test from "node:test";
import {
  computeEvidenceKey,
  hashSources,
  invalidateAffectedEntries,
  isEvidenceValid,
  recordEvidence,
  upgradeLockV1ToV2,
  type CachedEvidence,
  type ImmunityEntryV2,
  type ImmunityLockV1,
  type ImmunityLockV2,
} from "../src/immunity-memory.ts";

const hash = (char: string) => `sha256:${char.repeat(64)}`;
const ENV = hash("e");
const ENV_NEW = hash("f");
const SOURCES = { "src/queue.ts": hash("1"), "src/db.ts": hash("2") };

function entry(digest: string, watchPaths: string[], state: ImmunityEntryV2["state"] = "applicable"): ImmunityEntryV2 {
  return {
    digest,
    state,
    adapter: { path: `adapters/${digest.slice(7, 15)}.ts`, digest: hash("a") },
    environment: { runtime: "docker", dependencyHash: ENV },
    watchPaths,
  };
}

function evidenceFor(item: ImmunityEntryV2, sources: Record<string, string>, envHash = ENV): CachedEvidence {
  return {
    sourceHash: hashSources(item.watchPaths, sources),
    envHash,
    artifactDigest: item.digest,
    status: "PASS",
    verifiedAt: "2026-12-05T00:00:00.000Z",
    outputDigest: hash("9"),
  };
}

function lockOf(vaccines: ImmunityEntryV2[]): ImmunityLockV2 {
  return { schema_version: 2, vaccines };
}

test("a V1 lock upgrades to V2 with applicable entries and carried-over fields", () => {
  const v1: ImmunityLockV1 = {
    schema_version: 1,
    vaccines: [{
      digest: hash("b"),
      adapter: { path: "adapters/b.ts", digest: hash("c") },
      imageId: hash("d"),
      required: true,
      watchPaths: ["src/queue.ts"],
      evidence: ["https://example.test/issue/1"],
    }],
    registry: { origin: "https://registry.example.test", publicKey: "keys/registry.pub" },
  };
  const v2 = upgradeLockV1ToV2(v1);
  assert.equal(v2.schema_version, 2);
  assert.deepEqual(v2.registry, v1.registry);
  const [upgraded] = v2.vaccines;
  assert.ok(upgraded);
  assert.equal(upgraded.state, "applicable");
  assert.deepEqual(upgraded.environment, { runtime: "docker", dependencyHash: hash("d") });
  assert.deepEqual(upgraded.adapter, { path: "adapters/b.ts", digest: hash("c") });
  assert.equal(upgraded.cachedEvidence, undefined);
  assert.equal(upgraded.required, true);
  assert.equal(upgraded.imageId, hash("d"));
  assert.deepEqual(upgraded.evidence, ["https://example.test/issue/1"]);

  // The upgrade must not alias the input arrays.
  v1.vaccines[0]?.watchPaths.push("src/db.ts");
  assert.deepEqual(upgraded.watchPaths, ["src/queue.ts"]);
});

test("upgrading a lock that is not schema_version 1 is rejected", () => {
  assert.throws(
    () => upgradeLockV1ToV2({ schema_version: 2, vaccines: [] } as unknown as ImmunityLockV1),
    /schema_version 1/,
  );
});

test("evidence cache hits only when sources, environment, and artifact all still match", () => {
  const item = entry(hash("b"), ["src/queue.ts", "src/db.ts"], "protected");
  item.cachedEvidence = evidenceFor(item, SOURCES);

  assert.equal(isEvidenceValid(item, SOURCES, ENV), true, "hit");
  assert.equal(isEvidenceValid(item, { ...SOURCES, "src/db.ts": hash("3") }, ENV), false, "source miss");
  assert.equal(isEvidenceValid(item, SOURCES, ENV_NEW), false, "environment miss");

  const wrongArtifact = { ...item, cachedEvidence: { ...evidenceFor(item, SOURCES), artifactDigest: hash("c") } };
  assert.equal(isEvidenceValid(wrongArtifact, SOURCES, ENV), false, "artifact miss");

  const notProtected = { ...item, state: "applicable" as const };
  assert.equal(isEvidenceValid(notProtected, SOURCES, ENV), false, "non-protected state");

  const noWatch = { ...item, watchPaths: [] };
  assert.equal(isEvidenceValid(noWatch, SOURCES, ENV), false, "empty watch list is never trusted");
});

test("a deleted watched file counts as a source change", () => {
  const item = entry(hash("b"), ["src/queue.ts"], "protected");
  item.cachedEvidence = evidenceFor(item, SOURCES);
  const { "src/queue.ts": _removed, ...rest } = SOURCES;
  assert.equal(isEvidenceValid(item, rest, ENV), false);
});

test("evidence keys are deterministic and change with any input", () => {
  const base = { sourceHashes: SOURCES, envHash: ENV, artifactDigest: hash("b") };
  const key = computeEvidenceKey(base);
  assert.match(key, /^sha256:[a-f0-9]{64}$/);
  assert.equal(computeEvidenceKey({ ...base, sourceHashes: { "src/db.ts": hash("2"), "src/queue.ts": hash("1") } }), key);
  assert.notEqual(computeEvidenceKey({ ...base, envHash: ENV_NEW }), key);
  assert.notEqual(computeEvidenceKey({ ...base, artifactDigest: hash("c") }), key);
});

test("a watched file change invalidates only the entries that watch it", () => {
  const queue = entry(hash("b"), ["src/queue.ts"], "protected");
  const db = entry(hash("c"), ["src/db.ts"], "protected");
  queue.cachedEvidence = evidenceFor(queue, SOURCES);
  db.cachedEvidence = evidenceFor(db, SOURCES);
  const lock = lockOf([queue, db]);

  assert.deepEqual(invalidateAffectedEntries(lock, ["src/queue.ts"]), [hash("b")]);
  assert.equal(queue.cachedEvidence, undefined);
  assert.equal(queue.state, "applicable");
  assert.ok(db.cachedEvidence, "unrelated entry keeps its evidence");
  assert.equal(db.state, "protected");
  assert.equal(isEvidenceValid(db, SOURCES, ENV), true);

  assert.deepEqual(invalidateAffectedEntries(lock, ["README.md"]), [], "unrelated path invalidates nothing");
});

test("a dependency environment change invalidates every entry once", () => {
  const queue = entry(hash("b"), ["src/queue.ts"], "protected");
  const db = entry(hash("c"), ["src/db.ts"], "protected");
  queue.cachedEvidence = evidenceFor(queue, SOURCES);
  db.cachedEvidence = evidenceFor(db, SOURCES);
  const lock = lockOf([queue, db]);

  assert.deepEqual(invalidateAffectedEntries(lock, [], ENV_NEW), [hash("b"), hash("c")]);
  assert.equal(queue.environment.dependencyHash, ENV_NEW);
  assert.equal(queue.cachedEvidence, undefined);
  assert.equal(isEvidenceValid(queue, SOURCES, ENV_NEW), false);

  // The same environment again is not a new change.
  assert.deepEqual(invalidateAffectedEntries(lock, [], ENV_NEW), []);
});

test("state transitions: applicable to protected on PASS, to failing on FAIL, protected back to applicable on change", () => {
  const passing = entry(hash("b"), ["src/queue.ts"]);
  recordEvidence(passing, evidenceFor(passing, SOURCES));
  assert.equal(passing.state, "protected");

  const failing = entry(hash("c"), ["src/db.ts"]);
  recordEvidence(failing, { ...evidenceFor(failing, SOURCES), status: "FAIL" });
  assert.equal(failing.state, "failing");
  assert.equal(isEvidenceValid(failing, SOURCES, ENV), false, "failing evidence is never a cache hit");

  invalidateAffectedEntries(lockOf([passing]), ["src/queue.ts"]);
  assert.equal(passing.state, "applicable");
});

test("rejected and unresolved entries cannot receive evidence, and mismatched evidence is refused", () => {
  const rejected = entry(hash("b"), ["src/queue.ts"], "rejected");
  assert.throws(() => recordEvidence(rejected, evidenceFor(rejected, SOURCES)), /Cannot record evidence for rejected/);

  const unresolved = entry(hash("c"), [], "unresolved");
  unresolved.adapter = undefined;
  assert.throws(() => recordEvidence(unresolved, evidenceFor(unresolved, SOURCES)), /unresolved/);

  const item = entry(hash("d"), ["src/queue.ts"]);
  assert.throws(
    () => recordEvidence(item, { ...evidenceFor(item, SOURCES), artifactDigest: hash("e") }),
    /artifact digest differs/,
  );
  assert.throws(
    () => recordEvidence(item, evidenceFor(item, SOURCES, ENV_NEW)),
    /environment differs/,
  );
  assert.equal(item.state, "applicable", "refused evidence leaves the state untouched");
});
