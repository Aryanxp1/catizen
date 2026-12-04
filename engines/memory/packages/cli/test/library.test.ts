import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const executable = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

test("library stats finds its bundled corpus from an unrelated working directory", () => {
  const cwd = mkdtempSync(join(tmpdir(), "catizen-library-"));
  try {
    const result = spawnSync(process.execPath, [executable, "library", "stats", "--json"], { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(JSON.parse(result.stdout).total > 0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
