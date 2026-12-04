import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FixRouter } from "../src/fix-routing.ts";
import { openFixStore } from "../src/fix-store.ts";

test("router EMA and sample count persist across store restarts", () => {
  const dir = mkdtempSync(join(tmpdir(), "catizen-router-state-"));
  const path = join(dir, "fixes.sqlite");
  try {
    const first = openFixStore(path);
    const router = new FixRouter({ ...first.routerState("workspace-a"), probability: 0.2, lookupMs: 100, agentMs: 1000, reuseMs: 100, missMs: 50, alpha: 0.5 });
    router.recordLookup(3000, false);
    router.recordAgentDuration(50, true);
    router.recordMissDuration(500);
    first.saveRouterState("workspace-a", router.state());
    first.close();

    const reopened = openFixStore(path);
    const state = reopened.routerState("workspace-a");
    assert.equal(state?.sampleCount, 1);
    assert.equal(state?.probability, 0.1);
    assert.equal(state?.lookupMs, 1550);
    assert.equal(state?.reuseMs, 75);
    assert.equal(state?.missMs, 275);
    const calibrated = new FixRouter(state);
    assert.ok(calibrated.benefit() < 0);
    assert.equal(calibrated.shouldSearchRemote("A sufficiently long symptom query"), false);
    reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("router state is isolated by workspace key", () => {
  const dir = mkdtempSync(join(tmpdir(), "catizen-router-scope-"));
  const store = openFixStore(join(dir, "fixes.sqlite"));
  try {
    store.saveRouterState("repo-a", { probability: 0.8, lookupMs: 20, agentMs: 120_000, reuseMs: 20_000, missMs: 0, sampleCount: 4 });
    assert.equal(store.routerState("repo-b"), undefined);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
