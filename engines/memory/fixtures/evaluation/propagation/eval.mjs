#!/usr/bin/env node
// NET-01 propagation precision/recall evaluation.
//
//   node fixtures/evaluation/propagation/setup-repos.mjs
//   node fixtures/evaluation/propagation/eval.mjs > fixtures/evaluation/propagation/results.json
//
// Each pinned repository is profiled with profileRepository() and then every
// fix in data/community-fixes.json is scored with matchFixToRepository().
// JSON goes to stdout; a human summary goes to stderr.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { matchFixToRepository, profileRepository } from "../../../packages/mcp/src/propagation.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const items = JSON.parse(readFileSync(join(root, "data", "community-fixes.json"), "utf8")).items;
const { repos } = JSON.parse(readFileSync(join(here, "cases.json"), "utf8"));

const fixes = items.map((item) => ({
  id: item.id,
  createdAt: item.createdAt,
  title: item.fix.title,
  symptom: item.fix.symptom,
  context: item.fix.context,
  ...(item.fix.rootCause ? { rootCause: item.fix.rootCause } : {}),
  resolution: item.fix.resolution,
  verification: { check: item.fix.verification.check, outcome: "passed" },
}));

const percentile = (sorted, p) => {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
};

const report = [];
const latencies = [];
let missing = 0;

for (const entry of repos) {
  const dir = join(here, ".repos", entry.id);
  if (!existsSync(dir)) {
    missing++;
    report.push({ id: entry.id, status: "MISSING", rationale: entry.rationale });
    continue;
  }
  const profile = profileRepository(dir);
  const expected = new Set(entry.expectedApplicable);
  const matched = [];
  let elapsed = 0;
  for (const fix of fixes) {
    const started = process.hrtime.bigint();
    const advice = matchFixToRepository(fix, profile);
    elapsed += Number(process.hrtime.bigint() - started) / 1e6;
    if (advice) matched.push(advice.fixId);
  }
  latencies.push(elapsed);
  const tp = matched.filter((id) => expected.has(id)).length;
  const fp = matched.filter((id) => !expected.has(id)).length;
  const fn = [...expected].filter((id) => !matched.includes(id)).length;
  const nonExpected = fixes.length - expected.size;
  report.push({
    id: entry.id,
    status: "OK",
    kind: entry.kind,
    profile: { language: profile.language, name: profile.name, dependencies: profile.dependencies.length, families: profile.families, filesScanned: profile.filesScanned },
    expected: [...expected],
    matched,
    truePositives: tp,
    falsePositives: fp,
    falseNegatives: fn,
    precision: tp + fp > 0 ? Number((tp / (tp + fp)).toFixed(4)) : 1,
    recall: expected.size > 0 ? Number((tp / expected.size).toFixed(4)) : 1,
    falsePositiveRate: nonExpected > 0 ? Number((fp / nonExpected).toFixed(4)) : 0,
    latencyMs: Number(elapsed.toFixed(3)),
  });
}

const measured = report.filter((item) => item.status === "OK");
const positives = measured.filter((item) => item.expected.length > 0);
const unrelated = measured.filter((item) => item.expected.length === 0);
const sum = (key) => measured.reduce((total, item) => total + item[key], 0);
const tp = sum("truePositives");
const fp = sum("falsePositives");
const fn = sum("falseNegatives");
const aggregatePrecision = tp + fp > 0 ? tp / (tp + fp) : 1;
const aggregateRecall = tp + fn > 0 ? tp / (tp + fn) : 1;
const unrelatedWarnings = unrelated.reduce((total, item) => total + item.matched.length, 0);
const unrelatedSlots = unrelated.reduce((total, item) => total + fixes.length, 0);
const unrelatedFalsePositiveRate = unrelatedSlots > 0 ? unrelatedWarnings / unrelatedSlots : 0;
const f1 = aggregatePrecision + aggregateRecall > 0 ? (2 * aggregatePrecision * aggregateRecall) / (aggregatePrecision + aggregateRecall) : 0;
const sorted = [...latencies].sort((a, b) => a - b);

const output = {
  schema: "catizen.propagation-eval-result/v1",
  generatedAt: new Date().toISOString(),
  corpus: { fixes: fixes.length, repos: repos.length, measured: measured.length, missing, positives: positives.length, unrelated: unrelated.length },
  metrics: {
    precision: Number(aggregatePrecision.toFixed(4)),
    recall: Number(aggregateRecall.toFixed(4)),
    f1: Number(f1.toFixed(4)),
    truePositives: tp,
    falsePositives: fp,
    falseNegatives: fn,
    matchingPrecisionOnPositives: Number((positives.reduce((total, item) => total + item.precision, 0) / Math.max(1, positives.length)).toFixed(4)),
    unrelatedFalsePositiveRate: Number(unrelatedFalsePositiveRate.toFixed(4)),
    unrelatedWarnings,
  },
  latencyMs: {
    p50: Number(percentile(sorted, 50).toFixed(3)),
    p95: Number(percentile(sorted, 95).toFixed(3)),
    max: Number(sorted.at(-1)?.toFixed(3) ?? 0),
    perRepoMs: Object.fromEntries(report.filter((item) => item.status === "OK").map((item) => [item.id, item.latencyMs])),
  },
  repos: report,
};

process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
process.stderr.write(
  [
    `propagation: ${measured.length}/${repos.length} repos, ${fixes.length} fixes`,
    missing ? `  WARNING: ${missing} repositories are missing; run setup-repos.mjs` : "",
    `  precision ${output.metrics.precision}  recall ${output.metrics.recall}  F1 ${output.metrics.f1}`,
    `  unrelated false-positive rate ${(unrelatedFalsePositiveRate * 100).toFixed(2)}% (${unrelatedWarnings} warnings across ${unrelated.length} repos)`,
    `  latency p50 ${output.latencyMs.p50}ms  p95 ${output.latencyMs.p95}ms per repo over ${fixes.length} fixes`,
    "",
  ].filter(Boolean).join("\n"),
);
if (missing > 0) process.exitCode = 1;
