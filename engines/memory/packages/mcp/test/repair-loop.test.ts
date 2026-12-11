import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createLocalSigningKey, runGuard, saveTrustedPublicKey } from "../src/repo-immunity.ts";
import { signImmunityLock, verifyImmunityLockSignature } from "@catizen/engine";

const buggy = `const inflight = new Map();
export async function load(key, fetcher) {
  return fetcher(key);
}
`;
const fixed = `const inflight = new Map();
export async function load(key, fetcher) {
  if (inflight.has(key)) return inflight.get(key);
  const pending = Promise.resolve().then(() => fetcher(key)).finally(() => inflight.delete(key));
  inflight.set(key, pending);
  return pending;
}
`;
const regression = `import assert from "node:assert/strict";
import test from "node:test";
import { load } from "../src/cache.mjs";
test("concurrent loads share one in-flight fetch", async () => {
  let calls = 0;
  const fetcher = async () => { calls += 1; await new Promise(r => setTimeout(r, 5)); return calls; };
  await Promise.all([load("a", fetcher), load("a", fetcher)]);
  assert.equal(calls, 1);
});
`;

function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), "catizen-repair-repo-"));
  execFileSync("git", ["init", "-q", "-b", "feature/dedupe"], { cwd: repo });
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "test"), { recursive: true });
  writeFileSync(join(repo, "src/cache.mjs"), buggy);
  writeFileSync(join(repo, "test/cache.test.mjs"), regression);
  writeFileSync(join(repo, "package-lock.json"), "{}\n");
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: repo });
  return repo;
}

test("prepare → verify → protect → guard → rollback loop over MCP stdio", async () => {
  const home = mkdtempSync(join(tmpdir(), "catizen-repair-home-"));
  const previousConfigDir = process.env.CATIZEN_CONFIG_DIR;
  process.env.CATIZEN_CONFIG_DIR = home;
  const repo = makeRepo();
  const signingKey = createLocalSigningKey({ CATIZEN_CONFIG_DIR: home });
  saveTrustedPublicKey(repo, signingKey.publicKey);
  writeFileSync(join(repo, ".catizen/immunity.lock.json"), JSON.stringify(signImmunityLock({ schema_version: 2, vaccines: [] }, signingKey.privateKey)));
  const executable = fileURLToPath(new URL("../src/server.ts", import.meta.url));
  const client = new Client({ name: "catizen-repair-test", version: "1.0.0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [executable],
    env: { CATIZEN_CONFIG_DIR: home, CATIZEN_FIX_DB: join(home, "fixes.sqlite3"), SIE_BASE_URL: "", SIE_API_KEY: "", CATIZEN_API_URL: "", CATIZEN_API_TOKEN: "", CATIZEN_NO_AUTH_FILE: "1", PATH: process.env.PATH ?? "" },
  }));
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })).structuredContent as Record<string, any>;
  try {
    const saved = await call("save_fix", {
      title: "Deduplicate concurrent cache loads",
      symptom: "Concurrent cache loads for the same key run the fetcher twice instead of sharing one in-flight request.",
      context: "JavaScript async cache with promises",
      rootCause: "No per-key in-flight map, so parallel callers each start a fetch.",
      resolution: "Track each in-flight load in a per-key map and delete the entry in finally when it settles.",
      verification: { check: "concurrent loads share one in-flight fetch", outcome: "passed" },
    });
    const fixId = saved.id as string;

    const preflight = await call("preflight_change", { request: "Add a concurrent async cache loader with in-flight dedupe", repoPath: repo });
    assert.equal(preflight.status, "CONSTRAINTS");
    assert.match(preflight.promptInjection, /Preemptive immunity/);

    const prepared = await call("prepare_repair", { fixId, repoPath: repo, targetFiles: ["src/cache.mjs"], symbol: "load" });
    assert.equal(prepared.status, "READY");
    assert.match(prepared.repairId, /^[a-f0-9-]{36}$/);

    const command = [process.execPath, "--test", "test/cache.test.mjs"];
    const failing = await call("verify_repair", { repoPath: repo, repairId: prepared.repairId, command, testPaths: ["test/cache.test.mjs"] });
    assert.equal(failing.status, "FAIL");

    writeFileSync(join(repo, "src/cache.mjs"), fixed);
    const passing = await call("verify_repair", { repoPath: repo, repairId: prepared.repairId, command, testPaths: ["test/cache.test.mjs"] });
    assert.equal(passing.status, "PASS", JSON.stringify(passing));
    assert.equal(passing.approval, "NOT_REQUIRED");
    assert.equal(passing.protection, fixId);
    assert.deepEqual(passing.changedFiles, ["src/cache.mjs"]);
    assert.equal(passing.outcomeReported, "RECORDED", "isolated PASS is reported as independent evidence (NET-03)");

    const lock = JSON.parse(readFileSync(join(repo, ".catizen/immunity.lock.json"), "utf8"));
    assert.equal(verifyImmunityLockSignature(lock, { trustedPublicKeys: [signingKey.publicKey] }).status, "valid", "verify_repair re-signs a previously signed lock");
    assert.equal(lock.vaccines[0].state, "protected");
    assert.equal(lock.vaccines[0].fixId, fixId);

    // MEM-03/04: the verified adapter and cached evidence promote the next lookup to zero-token reuse.
    const again = await call("search_fixes", { symptom: "Concurrent cache loads for the same key run the fetcher twice instead of sharing one in-flight request.", repoPath: repo });
    assert.equal(again.candidates[0].repoProtection, "PROTECTED");
    assert.equal(again.candidates[0].artifact.evidenceLevel, "independently-verified");
    assert.ok(again.candidates[0].cachedAdapter);
    assert.equal(again.candidates[0].rrfScore, undefined, "internal ranking fields stay server-side");

    assert.deepEqual(again.candidates[0].outcomes, { helped: 1, failed: 0 });

    // NET-04: a rejected transfer is recorded with its reason and never counted as a failure.
    const rejected = await call("report_fix_outcome", { id: fixId, outcome: "not_applicable", reason: "missing_prerequisite" });
    assert.equal(rejected.recordedAs, "transfer_rejection");
    const withRejection = await call("search_fixes", { symptom: "Concurrent cache loads for the same key run the fetcher twice instead of sharing one in-flight request.", repoPath: repo });
    assert.deepEqual(withRejection.candidates[0].transferRejections, { missing_prerequisite: 1 });
    assert.deepEqual(withRejection.candidates[0].outcomes, { helped: 1, failed: 0 });

    // A passing verification must retain the explicit rollback option until the user uses it.
    const verifiedSnapshot = await call("prepare_repair", { fixId, repoPath: repo, targetFiles: ["src/cache.mjs"] });
    const verified = await call("verify_repair", { repoPath: repo, repairId: verifiedSnapshot.repairId, command, testPaths: ["test/cache.test.mjs"] });
    assert.equal(verified.status, "PASS");
    assert.equal((await call("rollback_repair", { repoPath: repo, repairId: verifiedSnapshot.repairId })).status, "ROLLED_BACK");
    const invalidReason = await client.callTool({ name: "report_fix_outcome", arguments: { id: fixId, outcome: "failed", reason: "missing_prerequisite" } });
    assert.equal(invalidReason.isError, true);

    const cached = await runGuard({ repo });
    assert.equal(cached.exitCode, 0);
    assert.equal(cached.results[0]!.status, "CACHED_PASS");

    // PRE-04/05: a regression on the protected file is detected and independently re-executed.
    writeFileSync(join(repo, "src/cache.mjs"), buggy);
    const touched = await call("check_protected_changes", { repoPath: repo });
    assert.equal(touched.status, "PROTECTED_CHANGES");
    const guarded = await call("check_protected_changes", { repoPath: repo, run: true });
    assert.equal(guarded.status, "FAIL");
    assert.equal(guarded.exitCode, 1);

    // FIX-06: rollback restores the pre-repair snapshot.
    writeFileSync(join(repo, "src/cache.mjs"), fixed);
    const second = await call("prepare_repair", { fixId, repoPath: repo, targetFiles: ["src/cache.mjs"] });
    writeFileSync(join(repo, "src/cache.mjs"), "broken");
    const rolled = await call("rollback_repair", { repoPath: repo, repairId: second.repairId });
    assert.equal(rolled.status, "ROLLED_BACK");
    assert.equal(readFileSync(join(repo, "src/cache.mjs"), "utf8"), fixed);
    assert.equal((await runGuard({ repo })).exitCode, 0);

    // FIX-02: a reproduction that already passes blocks applying the fix.
    const unneeded = await call("prepare_repair", { fixId, repoPath: repo, targetFiles: ["src/cache.mjs"], reproduce: { command, testPaths: ["test/cache.test.mjs"] } });
    assert.equal(unneeded.status, "NOT_REPRODUCED");
    writeFileSync(join(repo, "src/cache.mjs"), buggy);
    const reproduced = await call("prepare_repair", { fixId, repoPath: repo, targetFiles: ["src/cache.mjs"], reproduce: { command, testPaths: ["test/cache.test.mjs"] } });
    assert.equal(reproduced.status, "READY");
    assert.equal(reproduced.reproduction.status, "REPRODUCED");
    assert.ok(reproduced.previousAttempts.some((item: { status: string }) => item.status === "FAIL"), "earlier failed attempts are surfaced (ART-05)");
    await call("rollback_repair", { repoPath: repo, repairId: reproduced.repairId });
    writeFileSync(join(repo, "src/cache.mjs"), fixed);

    // Shared branches require explicit approval before committing.
    execFileSync("git", ["checkout", "-q", "-b", "main"], { cwd: repo });
    const onMain = await call("verify_repair", { repoPath: repo, command, testPaths: ["test/cache.test.mjs"], fixId });
    assert.equal(onMain.approval, "REQUIRED_BEFORE_COMMIT");

    // SEC-06: retiring the fix revokes its cached adapter and the protection derived from it.
    const retired = await call("retire_fix", { id: fixId, reason: "Superseded by an upstream change", repoPath: repo });
    assert.equal(retired.revoked.protections, 1);
    assert.equal(typeof retired.revoked.adapters, "boolean", "a stale adapter may already have been invalidated by source changes");
    assert.equal(JSON.parse(readFileSync(join(repo, ".catizen/immunity.lock.json"), "utf8")).vaccines[0].state, "rejected");
    assert.equal((await runGuard({ repo })).results[0]!.status, "SKIPPED");

    const escape = await client.callTool({ name: "prepare_repair", arguments: { fixId, repoPath: repo, targetFiles: ["../outside.js"] } });
    assert.equal(escape.isError, true);
    assert.ok(!existsSync(join(repo, "..", "outside.js")));
  } finally {
    await client.close();
    if (previousConfigDir === undefined) delete process.env.CATIZEN_CONFIG_DIR;
    else process.env.CATIZEN_CONFIG_DIR = previousConfigDir;
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("guard reports invalid locks as configuration errors and missing tests as inconclusive", async () => {
  const repo = makeRepo();
  try {
    mkdirSync(join(repo, ".catizen"), { recursive: true });
    writeFileSync(join(repo, ".catizen/immunity.lock.json"), "{");
    assert.equal((await runGuard({ repo })).exitCode, 3);
    writeFileSync(join(repo, ".catizen/immunity.lock.json"), JSON.stringify({
      schema_version: 2,
      vaccines: [{ digest: "manual", state: "applicable", environment: { runtime: "node", dependencyHash: "x" }, watchPaths: ["src/cache.mjs"], check: { command: [process.execPath, "--test", "test/missing.test.mjs"], testPaths: ["test/missing.test.mjs"] } }],
    }));
    const result = await runGuard({ repo });
    assert.equal(result.exitCode, 2);
    assert.equal(result.results[0]!.reason, "TEST_FILE_MISSING");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("guard re-verifies protections when a transitive dependency of a watched file changes", async () => {
  const { protectInLock, loadImmunity, refreshCapabilityIndex, saveImmunity } = await import("../src/repo-immunity.ts");
  const repo = mkdtempSync(join(tmpdir(), "catizen-deep-hash-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, "test"), { recursive: true });
    writeFileSync(join(repo, "src/helper.mjs"), "export const factor = 2;\n");
    writeFileSync(join(repo, "src/api.mjs"), "import { factor } from './helper.mjs';\nexport const double = (n) => n * factor;\n");
    writeFileSync(join(repo, "test/api.test.mjs"), "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { double } from '../src/api.mjs';\ntest('double', () => assert.equal(double(2), 4));\n");
    // protectInLock records transitive hashes only against a current capability index, as the MCP and CLI callers ensure.
    await refreshCapabilityIndex(repo);
    const lock = loadImmunity(repo);
    protectInLock(lock, { repo, digest: "double", title: "double", watchPaths: ["src/api.mjs", "test/api.test.mjs"],
      check: { command: [process.execPath, "--test", "test/api.test.mjs"], testPaths: ["test/api.test.mjs"] }, result: { passed: true, outputDigest: "x" } });
    saveImmunity(repo, lock);
    assert.equal((await runGuard({ repo })).results[0]!.status, "CACHED_PASS");
    // Only the unwatched helper changes; the shallow watch list would have missed this regression.
    writeFileSync(join(repo, "src/helper.mjs"), "export const factor = 3;\n");
    const result = await runGuard({ repo, changedPaths: ["src/helper.mjs"] });
    assert.equal(result.results[0]!.status, "FAIL");
    assert.equal(result.results[0]!.affected, true, "importers of a changed file are affected");
    assert.match(readFileSync(join(repo, ".catizen/.gitignore"), "utf8"), /index\.json/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a protection recorded without a current index is not trusted until a guard run verifies it", async () => {
  const { protectInLock, loadImmunity, saveImmunity } = await import("../src/repo-immunity.ts");
  const repo = mkdtempSync(join(tmpdir(), "catizen-cold-index-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    writeFileSync(join(repo, "api.test.mjs"), "import test from 'node:test';\ntest('ok', () => {});\n");
    const lock = loadImmunity(repo);
    protectInLock(lock, { repo, digest: "cold", title: "cold", watchPaths: ["api.test.mjs"],
      check: { command: [process.execPath, "--test", "api.test.mjs"], testPaths: ["api.test.mjs"] }, result: { passed: true, outputDigest: "x" } });
    assert.equal(lock.vaccines[0]!.cachedEvidence, undefined, "no shallow hash is stored without an index");
    saveImmunity(repo, lock);
    assert.equal((await runGuard({ repo })).results[0]!.status, "PASS");
    assert.equal((await runGuard({ repo })).results[0]!.status, "CACHED_PASS");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("the warm index reader returns exactly what the indexer rebuilds, and rejects any stale file", async () => {
  const { currentCapabilityIndex, refreshCapabilityIndex } = await import("../src/repo-immunity.ts");
  const { updateCapabilityIndex } = await import("@catizen/indexer");
  const repo = mkdtempSync(join(tmpdir(), "catizen-index-parity-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src/helper.mjs"), "export const factor = 2;\n");
    writeFileSync(join(repo, "src/api.mjs"), "import { factor } from './helper.mjs';\nexport const double = (n) => n * factor;\n");
    writeFileSync(join(repo, "src/api.test.mjs"), "import './api.mjs';\n");
    assert.equal(currentCapabilityIndex(repo), undefined, "no cache yet");
    const rebuilt = await refreshCapabilityIndex(repo);
    assert.deepEqual(currentCapabilityIndex(repo), rebuilt, "the cache is current right after a rebuild");
    assert.deepEqual(rebuilt, updateCapabilityIndex(repo, { persist: false }).index);
    writeFileSync(join(repo, "src/helper.mjs"), "export const factor = 3;\n");
    assert.equal(currentCapabilityIndex(repo), undefined, "an edited file makes the cache stale");
    assert.deepEqual(await refreshCapabilityIndex(repo), updateCapabilityIndex(repo, { persist: false }).index);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("deterministic repair previews attach to a hit without touching the repository", async () => {
  const { withDeterministicPreview } = await import("../src/fix-tools-impl.ts");
  const honoRepo = fileURLToPath(new URL("../../../fixtures/bench/hono-sse-retry-injection/repo", import.meta.url));
  const before = readFileSync(join(honoRepo, "src/sse.js"), "utf8");
  const hit = withDeterministicPreview({ id: "sse", executionPath: "DIRECT_REPAIR" }, honoRepo, [{ path: "src/sse.js" }]);
  assert.equal(hit.executionPath, "EXACT_VERIFIED_REUSE");
  assert.equal(hit.deterministicPatch?.templateId, "sse-crlf-injection-guard");
  assert.equal(hit.deterministicPatch?.filePath, "src/sse.js");
  assert.ok(hit.deterministicPatch?.diffPreview);
  assert.equal(readFileSync(join(honoRepo, "src/sse.js"), "utf8"), before, "the preview must not mutate the repository");
  const untouched = withDeterministicPreview({ id: "csv", executionPath: "DIRECT_REPAIR" }, honoRepo, undefined);
  assert.equal(untouched.deterministicPatch, undefined);
  assert.equal(untouched.executionPath, "DIRECT_REPAIR");
});
