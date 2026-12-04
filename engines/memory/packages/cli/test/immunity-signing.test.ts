import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const hash = (c: string) => `sha256:${c.repeat(64)}`;

test("immunity signing commands protect lock integrity and private key permissions", () => {
  const root = mkdtempSync(join(tmpdir(), "catizen-lock-signing-"));
  const config = join(root, "config");
  const lockDir = join(root, ".catizen");
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(root, "test.js"), "// regression test\n");
  writeFileSync(join(lockDir, "immunity.lock.json"), JSON.stringify({ schema_version: 2, vaccines: [{
    digest: hash("a"), state: "protected", environment: { runtime: "node24", dependencyHash: hash("b") },
    watchPaths: ["src/a.ts"], check: { command: [process.execPath, "test.js"], testPaths: ["test.js"] },
  }] }));
  const run = (...args: string[]) => {
    const env: NodeJS.ProcessEnv = { ...process.env, CATIZEN_CONFIG_DIR: config };
    delete env.NODE_TEST_CONTEXT;
    return spawnSync(process.execPath, [cli, ...args, "--repo", root], { encoding: "utf8", env, timeout: 30_000 });
  };
  try {
    assert.equal(run("immunity", "verify").status, 0, "unsigned locks remain compatible by default");
    assert.equal(run("immunity", "verify", "--require-signed").status, 3);
    assert.equal(run("guard", "--require-signed").status, 3);
    assert.equal(run("immunity", "keygen", "--trust", "--json").status, 0);
    const keyPath = join(config, "immunity-signing-key.json");
    assert.equal(statSync(keyPath).mode & 0o777, 0o600);
    assert.equal(run("immunity", "sign").status, 0);
    assert.equal(run("immunity", "verify", "--require-signed").status, 0);
    assert.equal(run("guard", "--require-signed").status, 0);
    const lockPath = join(lockDir, "immunity.lock.json");
    const signed = JSON.parse(readFileSync(lockPath, "utf8"));
    signed.vaccines[0].watchPaths[0] = "src/tampered.ts";
    writeFileSync(lockPath, JSON.stringify(signed));
    const verify = run("immunity", "verify");
    assert.equal(verify.status, 3);
    assert.match(verify.stderr, /LOCK_SIGNATURE_INVALID/);
    const guard = run("guard", "--require-signed");
    assert.equal(guard.status, 3);
    assert.match(guard.stderr, /LOCK_SIGNATURE_INVALID/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
