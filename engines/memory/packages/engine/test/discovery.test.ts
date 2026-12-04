import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { exploreScenario, mechanismSignature, minimizeScheduleStable, violationSignature, type Schedule } from "../src/index.ts";

const fixture = fileURLToPath(new URL("../../../fixtures/discovery/stale-cache/", import.meta.url));

function copyFixture() {
  const root = mkdtempSync(join(tmpdir(), "catizen-discovery-"));
  cpSync(fixture, root, { recursive: true });
  return root;
}

test("discovers, minimizes, emits and qualifies distinct failure variants from a passing baseline", { timeout: 120_000 }, async () => {
  const root = copyFixture();
  try {
    const result = await exploreScenario({
      repo: join(root, "target"), scenario: ".catizen/scenarios/cache.scenario.mjs",
      correctedRepo: join(root, "corrected"), emitDir: "test/discovered", seed: 7, maxRuns: 80,
    });
    assert.equal(result.baseline.violation, null, "the baseline schedule passes");
    assert.equal(result.status, "DISCOVERED");
    const confirmed = result.discoveries.filter(item => item.status === "confirmed");
    const stale = confirmed.find(item => /stale value/.test(item.violation));
    const poisoned = confirmed.find(item => /keeps failing/.test(item.violation));
    assert.ok(stale, "stale completion after invalidation is found");
    assert.ok(poisoned, "cached rejection after a transient failure is found");
    assert.equal(confirmed.filter(item => /stale value/.test(item.violation)).length, 1, "input-masked mechanisms dedupe");
    for (const item of [stale!, poisoned!]) {
      assert.ok(item.minimized.events.length <= item.schedule.events.length);
      assert.ok(item.minimized.events.length <= 2, "counterexamples are minimized");
      assert.equal(item.reproductions, 3);
      assert.ok(item.foundAtRun >= 1 && item.foundAtRun <= result.runs);
      assert.equal(item.qualification?.qualified, true);
      assert.equal(item.derivative?.evidenceLevel, "independently-verified");
      assert.equal(item.derivative?.publishable, true);
      assert.ok(item.testFile);
      // The emitted regression test fails on the target and passes once copied next to the corrected code.
      const target = spawnSync(process.execPath, ["--test", item.testFile!], { cwd: join(root, "target"), encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
      assert.notEqual(target.status, 0, target.stdout);
      writeFileSync(join(root, "corrected", "regression.test.mjs"), readFileSync(join(root, "target", item.testFile!), "utf8")
        .replace(/from "[^"]*cache\.scenario\.mjs"/, 'from "./.catizen/scenarios/cache.scenario.mjs"'));
      const corrected = spawnSync(process.execPath, ["--test", "regression.test.mjs"], { cwd: join(root, "corrected"), encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
      assert.equal(corrected.status, 0, corrected.stdout);
    }
    assert.ok(result.coverage.blocks > 0, "V8 coverage guides exploration");
    assert.ok(result.exploredDigests.length >= result.runs - 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("corrected code yields an honest no-discovery result and skipped digests are not re-explored", { timeout: 120_000 }, async () => {
  const root = copyFixture();
  try {
    const first = await exploreScenario({ repo: join(root, "corrected"), scenario: ".catizen/scenarios/cache.scenario.mjs", seed: 3, maxRuns: 25 });
    assert.equal(first.status, "NO_DISCOVERY");
    assert.equal(first.discoveries.length, 0);
    const second = await exploreScenario({
      repo: join(root, "corrected"), scenario: ".catizen/scenarios/cache.scenario.mjs", seed: 3, maxRuns: 25,
      skipDigests: new Set(first.exploredDigests.slice(1)),
    });
    const overlap = second.exploredDigests.slice(1).filter(digest => first.exploredDigests.includes(digest));
    assert.equal(overlap.length, 0, "coordinated exploration avoids redundant schedules");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("signatures normalize numbers and mask schedule inputs", () => {
  assert.equal(violationSignature("stale a@0 at version 1"), violationSignature("stale a@3 at version 9"));
  const schedule = { seed: 1, events: [{ op: "load", input: "a" }] };
  const other = { seed: 1, events: [{ op: "load", input: "b" }] };
  assert.equal(mechanismSignature("stale value a@0 cached", schedule), mechanismSignature("stale value b@0 cached", other));
  assert.notEqual(mechanismSignature("stale value a@0 cached", schedule), mechanismSignature("load keeps failing", schedule));
});

test("minimized schedules are re-confirmed; an unstable reduction falls back to the original schedule", async () => {
  const original: Schedule = { seed: 1, events: [{ op: "a" }, { op: "b" }, { op: "c" }] };
  let sawReduction = false;
  const flaky = async (candidate: Schedule) => {
    if (candidate.events.length === original.events.length) return true;
    if (!sawReduction) {
      sawReduction = true;
      return true;
    }
    return false;
  };
  const result = await minimizeScheduleStable(original, flaky, 3, 20);
  assert.equal(result.events.length, original.events.length, "unstable minimized schedule is rejected in favour of the confirmed original");

  const stable = async (candidate: Schedule) => candidate.events.length >= 1;
  const reduced = await minimizeScheduleStable(original, stable, 3, 20);
  assert.ok(reduced.events.length < original.events.length, "a deterministic reduction is kept");
  assert.ok(reduced.events.length >= 1);
});
