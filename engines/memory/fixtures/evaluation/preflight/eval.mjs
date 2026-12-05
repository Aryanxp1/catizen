#!/usr/bin/env node
// PRE-01..03 precision/recall evaluation.
//
//   node fixtures/evaluation/preflight/eval.mjs > fixtures/evaluation/preflight/results.json
//
// Every run scores all 270 fixes in data/community-fixes.json against each
// labeled request in cases.json. JSON goes to stdout; a human summary goes to
// stderr so it never pollutes the saved result.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeImplementationRequest } from "../../../packages/engine/src/preemptive.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const fixes = JSON.parse(readFileSync(join(root, "data", "community-fixes.json"), "utf8")).items;
const cases = JSON.parse(readFileSync(join(here, "cases.json"), "utf8")).cases;

const candidates = fixes.map((item) => ({
  id: item.id,
  title: item.fix.title,
  symptom: item.fix.symptom,
  context: item.fix.context,
  ...(item.fix.rootCause ? { rootCause: item.fix.rootCause } : {}),
  resolution: item.fix.resolution,
  verification: { check: item.fix.verification.check },
}));

const percentile = (sorted, p) => {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
};

const results = [];
const latencies = [];

for (const testCase of cases) {
  const expected = new Set(testCase.expectedFixIds);
  const started = process.hrtime.bigint();
  const analysis = analyzeImplementationRequest(testCase.request, candidates, { language: testCase.language });
  latencies.push(Number(process.hrtime.bigint() - started) / 1e6);
  const returned = analysis.matched.map((item) => item.id);
  const top1 = returned.slice(0, 1);
  const top3 = returned.slice(0, 3);
  const relevantTop1 = top1.filter((id) => expected.has(id)).length;
  const relevantTop3 = top3.filter((id) => expected.has(id)).length;
  results.push({
    id: testCase.id,
    isNegative: testCase.isNegative,
    expected: [...expected],
    returned,
    relevantTop1,
    relevantTop3,
    returnedTop3: top3.length,
    promptLength: analysis.promptInjection.length,
  });
}

const positives = results.filter((item) => !item.isNegative);
const negatives = results.filter((item) => item.isNegative);

const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
const precisionAt1 = mean(positives.map((item) => (item.returnedTop1 || item.returned.length ? item.relevantTop1 / 1 : 0)));
const precisionAt3 = mean(positives.map((item) => item.relevantTop3 / Math.max(1, Math.min(3, item.returned.length))));

const expectedTotal = positives.reduce((sum, item) => sum + item.expected.length, 0);
const returnedRelevant = positives.reduce((sum, item) => sum + item.relevantTop3, 0);
const recallMicro = expectedTotal ? returnedRelevant / expectedTotal : 0;
const caseRecall = positives.length ? positives.filter((item) => item.relevantTop3 > 0).length / positives.length : 0;

const allWarnings = results.reduce((sum, item) => sum + (item.isNegative ? item.returned.length : item.returnedTop3), 0);
const relevantWarnings = positives.reduce((sum, item) => sum + item.relevantTop3, 0);
const warningPrecision = allWarnings ? relevantWarnings / allWarnings : 1;

const falseInjectionCount = negatives.filter((item) => item.returned.length > 0).length;
const falseInjectionRate = negatives.length ? falseInjectionCount / negatives.length : 0;
const f1 = precisionAt3 + recallMicro > 0 ? (2 * precisionAt3 * recallMicro) / (precisionAt3 + recallMicro) : 0;

const sortedLatencies = [...latencies].sort((a, b) => a - b);

const report = {
  schema: "catizen.preflight-eval-result/v1",
  generatedAt: new Date().toISOString(),
  corpus: { fixes: fixes.length, positives: positives.length, negatives: negatives.length, cases: results.length },
  metrics: {
    precisionAt1: Number(precisionAt1.toFixed(4)),
    precisionAt3: Number(precisionAt3.toFixed(4)),
    warningPrecision: Number(warningPrecision.toFixed(4)),
    recall: Number(recallMicro.toFixed(4)),
    caseRecall: Number(caseRecall.toFixed(4)),
    f1: Number(f1.toFixed(4)),
    falseInjectionRate: Number(falseInjectionRate.toFixed(4)),
    falseInjectionCount,
  },
  latencyMs: {
    p50: Number(percentile(sortedLatencies, 50).toFixed(3)),
    p95: Number(percentile(sortedLatencies, 95).toFixed(3)),
    mean: Number(mean(latencies).toFixed(3)),
    max: Number(sortedLatencies.at(-1)?.toFixed(3) ?? 0),
    samples: latencies.length,
    fixesPerCall: fixes.length,
  },
  failures: results
    .filter((item) =>
      item.isNegative
        ? item.returned.length > 0
        : item.relevantTop3 === 0 || item.returnedTop3 > item.expected.length,
    )
    .map((item) => ({
      id: item.id,
      isNegative: item.isNegative,
      expected: item.expected,
      returned: item.returned,
    })),
  cases: results,
};

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
process.stderr.write(
  [
    `preflight: ${positives.length} positive / ${negatives.length} negative over ${fixes.length} fixes`,
    `  precision@1 ${report.metrics.precisionAt1}  precision@3 ${report.metrics.precisionAt3}  warning-precision ${report.metrics.warningPrecision}`,
    `  recall ${report.metrics.recall}  case-recall ${report.metrics.caseRecall}  F1 ${report.metrics.f1}`,
    `  false-injection ${(falseInjectionRate * 100).toFixed(1)}% (${falseInjectionCount}/${negatives.length})`,
    `  latency p50 ${report.latencyMs.p50}ms  p95 ${report.latencyMs.p95}ms  max ${report.latencyMs.max}ms`,
    "",
  ].join("\n"),
);
