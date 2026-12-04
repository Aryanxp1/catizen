import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { scenarioKey } from "../src/network.ts";

const KEY = /^[0-9a-f]{32}$/;

function repoWithOrigin(parent: string, name: string, origin: string | undefined) {
  const root = join(parent, name);
  mkdirSync(join(root, "scenarios"), { recursive: true });
  writeFileSync(join(root, "scenarios", "cache.mjs"), "export default {};\n");
  execFileSync("git", ["init", "-q"], { cwd: root });
  if (origin) execFileSync("git", ["remote", "add", "origin", origin], { cwd: root });
  return root;
}

test("default scenario keys are per repository identity and never embed a Promise", async () => {
  const parent = mkdtempSync(join(tmpdir(), "catizen-scenario-key-"));
  try {
    const origin = repoWithOrigin(parent, "origin", "https://github.com/acme/cache.git");
    const peer = repoWithOrigin(parent, "peer", "https://github.com/other/cache.git");
    const clone = repoWithOrigin(parent, "clone", "https://github.com/acme/cache.git");
    const keyOrigin = await scenarioKey(origin, "scenarios/cache.mjs");
    const keyPeer = await scenarioKey(peer, "scenarios/cache.mjs");
    const keyClone = await scenarioKey(clone, "scenarios/cache.mjs");

    assert.match(keyOrigin, KEY);
    assert.match(keyPeer, KEY);
    assert.notEqual(keyOrigin, keyPeer, "repositories with different origins must not share a default ledger key");
    assert.equal(keyOrigin, keyClone, "the same origin and scenario content identify the same ledger");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("a shared contract yields one ledger key across repositories", async () => {
  const parent = mkdtempSync(join(tmpdir(), "catizen-scenario-contract-"));
  try {
    const origin = repoWithOrigin(parent, "origin", "https://github.com/acme/cache.git");
    const peer = repoWithOrigin(parent, "peer", "https://github.com/other/cache.git");
    const keyOrigin = await scenarioKey(origin, "scenarios/cache.mjs", "stale-completion-v1");
    const keyPeer = await scenarioKey(peer, "scenarios/cache.mjs", "stale-completion-v1");

    assert.match(keyOrigin, KEY);
    assert.equal(keyOrigin, keyPeer, "the same contract must share one ledger across repositories");
    assert.notEqual(keyOrigin, await scenarioKey(origin, "scenarios/cache.mjs"), "a contract key differs from the default key");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("default scenario keys require an origin remote", async () => {
  const parent = mkdtempSync(join(tmpdir(), "catizen-scenario-noorigin-"));
  try {
    const bare = repoWithOrigin(parent, "bare", undefined);
    await assert.rejects(() => scenarioKey(bare, "scenarios/cache.mjs"), /git remote named origin/);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
