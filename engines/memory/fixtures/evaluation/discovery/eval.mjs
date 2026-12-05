#!/usr/bin/env node
// Evaluate `exploreScenario` against real open-source packages at pinned buggy/fixed revisions.
//
//   node fixtures/evaluation/discovery/eval.mjs
//
// Each package is fetched into the gitignored .cache/ directory by setup-repos.mjs. For a bug package
// we explore the buggy revision with the fixed revision as the qualification checkout, then separately
// explore the fixed revision and the healthy packages with no corrected revision. A confirmed discovery
// on a fixed or healthy revision counts as a false positive.

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { exploreScenario } from "../../../packages/engine/src/discovery/index.ts";
import { prepareRepos, specs } from "./setup-repos.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const SEED_BUGGY = 7;
const SEED_FIXED = 13;
const SEED_HEALTHY = 29;
const MAX_RUNS = 80;
const BUDGET_MS = 55_000;
const RUN_TIMEOUT_MS = 10_000;

const log = (message) => console.log(message);

function testEnvironment() {
  const env = { ...process.env };
  // Nested `node --test` must not inherit the outer test-runner context or it exits 0 even on failure.
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_V8_COVERAGE;
  return env;
}

function runEmittedTest(file, cwd) {
  const attempts = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = spawnSync(process.execPath, ["--test", file], { cwd, env: testEnvironment(), encoding: "utf8", timeout: 60_000 });
    attempts.push(result.status);
  }
  return { attempts, failsEveryTime: attempts.every((code) => code !== 0), passesEveryTime: attempts.every((code) => code === 0) };
}

function summarizeRun(result) {
  const confirmed = result.discoveries.filter((item) => item.status === "confirmed");
  return {
    status: result.status,
    runs: result.runs,
    inconclusiveRuns: result.inconclusiveRuns,
    baselineStatus: result.baseline.status,
    baselineViolation: result.baseline.violation,
    confirmed: confirmed.length,
    falsePositives: confirmed.length,
    discoveries: result.discoveries.map((item) => ({
      status: item.status,
      violation: item.violation,
      operators: item.operators,
      scheduleEvents: item.schedule.events.length,
      minimizedEvents: item.minimized.events.length,
      reproductions: item.reproductions,
      foundAtRun: item.foundAtRun,
      testFile: item.testFile ?? null,
      qualification: item.qualification
        ? { passes: item.qualification.passes, runs: item.qualification.runs, qualified: item.qualification.qualified }
        : null,
      derivative: item.derivative ?? null,
    })),
  };
}

async function explore(repo, scenario, options) {
  return exploreScenario({
    repo,
    scenario,
    maxRuns: MAX_RUNS,
    budgetMs: BUDGET_MS,
    runTimeoutMs: RUN_TIMEOUT_MS,
    repeats: 3,
    ...options,
  });
}

async function evaluateBugPackage(spec, manifest) {
  const directories = manifest[spec.id];
  const scenario = `.catizen/scenarios/${spec.scenario}`;
  log(`\n[${spec.id}] buggy ${spec.buggy.slice(0, 12)} (corrected: fixed ${spec.fixed.slice(0, 12)})`);
  const buggyStarted = Date.now();
  const buggy = await explore(directories.buggy, scenario, {
    seed: SEED_BUGGY,
    correctedRepo: directories.fixed,
    emitDir: ".catizen/regressions",
  });
  const buggyWallMs = Date.now() - buggyStarted;
  const buggySummary = summarizeRun(buggy);

  const emitted = [];
  for (const discovery of buggy.discoveries.filter((item) => item.status === "confirmed" && item.testFile)) {
    const buggyFile = join(directories.buggy, discovery.testFile);
    const fixedFile = join(directories.fixed, discovery.testFile);
    mkdirSync(dirname(fixedFile), { recursive: true });
    copyFileSync(buggyFile, fixedFile);
    const onBuggy = runEmittedTest(discovery.testFile, directories.buggy);
    const onFixed = runEmittedTest(discovery.testFile, directories.fixed);
    emitted.push({
      testFile: discovery.testFile,
      qualifiedInEngine: discovery.qualification?.qualified ?? false,
      failsOnBuggyEveryTime: onBuggy.failsEveryTime,
      passesOnFixedEveryTime: onFixed.passesEveryTime,
      buggyExitCodes: onBuggy.attempts,
      fixedExitCodes: onFixed.attempts,
    });
  }

  log(`[${spec.id}] fixed ${spec.fixed.slice(0, 12)}`);
  const fixedStarted = Date.now();
  const fixed = await explore(directories.fixed, scenario, { seed: SEED_FIXED });
  const fixedWallMs = Date.now() - fixedStarted;
  const fixedSummary = summarizeRun(fixed);

  const primary = buggySummary.discoveries.find((item) => item.status === "confirmed" && item.qualification?.qualified)
    ?? buggySummary.discoveries.find((item) => item.status === "confirmed")
    ?? null;
  const emittedPrimary = primary ? emitted.find((item) => item.testFile === primary.testFile) ?? null : null;

  return {
    id: spec.id,
    package: spec.package,
    repo: spec.repo,
    issueUrl: spec.issueUrl,
    prUrl: spec.prUrl,
    buggySha: spec.buggy,
    fixedSha: spec.fixed,
    buggy: {
      ...buggySummary,
      wallMs: buggyWallMs,
      runsToFind: primary?.foundAtRun ?? null,
      primaryViolation: primary?.violation ?? null,
      primaryOperators: primary?.operators ?? [],
      primaryMinimizedEvents: primary?.minimizedEvents ?? null,
      primaryReproductions: primary?.reproductions ?? null,
      emittedPrimary,
    },
    fixed: { ...fixedSummary, wallMs: fixedWallMs },
    emitted,
  };
}

async function evaluateHealthyPackage(spec, manifest) {
  const directory = manifest[spec.id].healthy;
  const scenario = `.catizen/scenarios/${spec.scenario}`;
  log(`\n[${spec.id}] healthy ${spec.healthy.slice(0, 12)}`);
  const started = Date.now();
  const result = await explore(directory, scenario, { seed: SEED_HEALTHY });
  const summary = summarizeRun(result);
  return {
    id: spec.id,
    package: spec.package,
    repo: spec.repo,
    healthySha: spec.healthy,
    ...summary,
    wallMs: Date.now() - started,
  };
}

async function main() {
  log("Preparing pinned upstream checkouts...");
  const manifest = prepareRepos({ log });
  const bugPackages = [];
  const healthyPackages = [];
  for (const spec of specs) {
    if (spec.healthy) healthyPackages.push(await evaluateHealthyPackage(spec, manifest));
    else bugPackages.push(await evaluateBugPackage(spec, manifest));
  }

  const results = {
    generatedAt: new Date().toISOString(),
    environment: {
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      maxRuns: MAX_RUNS,
      budgetMs: BUDGET_MS,
      runTimeoutMs: RUN_TIMEOUT_MS,
      repeats: 3,
      seeds: { buggy: SEED_BUGGY, fixed: SEED_FIXED, healthy: SEED_HEALTHY },
    },
    packages: bugPackages,
    healthyPackages,
    summary: {
      bugPackages: bugPackages.length,
      bugsFound: bugPackages.filter((item) => item.buggy.primaryViolation && item.buggy.primaryMinimizedEvents !== null).length,
      qualified: bugPackages.filter((item) => item.buggy.emittedPrimary?.qualifiedInEngine && item.buggy.emittedPrimary?.failsOnBuggyEveryTime && item.buggy.emittedPrimary?.passesOnFixedEveryTime).length,
      falsePositivesOnFixed: bugPackages.reduce((sum, item) => sum + item.fixed.falsePositives, 0),
      falsePositivesOnHealthy: healthyPackages.reduce((sum, item) => sum + item.falsePositives, 0),
      fixedBaselineViolations: bugPackages.filter((item) => item.fixed.baselineViolation).length,
    },
  };

  writeFileSync(join(here, "results.json"), `${JSON.stringify(results, null, 2)}\n`);

  log("\n=== discovery evaluation ===");
  for (const item of bugPackages) {
    const found = item.buggy.primaryViolation ? "yes" : "NO";
    const qualified = item.buggy.emittedPrimary?.failsOnBuggyEveryTime && item.buggy.emittedPrimary?.passesOnFixedEveryTime ? "yes" : "NO";
    log(`${item.package.padEnd(22)} found=${found.padEnd(3)} runs-to-find=${String(item.buggy.runsToFind).padStart(3)} buggy=${(item.buggy.wallMs / 1000).toFixed(1)}s fixedFP=${item.fixed.falsePositives} qualified=${qualified} minOps=${item.buggy.primaryMinimizedEvents}`);
  }
  for (const item of healthyPackages) {
    log(`${item.package.padEnd(22)} healthy FP=${item.falsePositives} (${(item.wallMs / 1000).toFixed(1)}s)`);
  }
  log(JSON.stringify(results.summary, null, 2));
  log(`\nWrote ${join(here, "results.json")}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
