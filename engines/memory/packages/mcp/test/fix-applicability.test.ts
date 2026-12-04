import assert from "node:assert/strict";
import test from "node:test";
import { generateCorpus } from "../../../fixtures/evaluation/fix-memory/corpus.ts";
import {
  assessApplicability,
  buildFailureFingerprint,
} from "../src/fix-applicability.ts";

test("detects general contradiction cases across domains", () => {
  // 1. Duplicate requests from concurrency vs retry termination
  const concurrencyQuery = {
    symptom: "Duplicate webhook requests run concurrently and charge twice.",
    context: "Retries are already stopped after the first attempt; the issue is concurrent caller races, not retry termination.",
  };
  const retryTerminationFix = {
    title: "Stop webhook retries on terminal 4xx",
    symptom: "Webhook delivery retries continue after terminal error.",
    rootCause: "Retry loop does not terminate on 4xx responses.",
    resolution: "Break out of the retry loop on 4xx status.",
  };
  const r1 = assessApplicability(concurrencyQuery, retryTerminationFix, { similarity: 0.78 });
  assert.equal(r1.catizen_ops, "NOT_APPLICABLE");
  assert.ok(r1.contradictions.length > 0);
  assert.equal(r1.adjustedScore, 0);

  // 2. Pool exhaustion from undersized pool vs connection leak
  const poolQuery = {
    symptom: "Postgres pool runs out of connections under burst load.",
    context: "Clients are released in finally; there is no connection leak.",
  };
  const poolLeakFix = {
    title: "Release DB clients on error",
    symptom: "Database connections leak until the pool is exhausted.",
    rootCause: "Checked-out client is not released on error paths.",
    resolution: "Wrap checkout in try/finally and release the client.",
  };
  const r2 = assessApplicability(poolQuery, poolLeakFix, { similarity: 0.85, rerankScore: 0.82 });
  assert.equal(r2.catizen_ops, "NOT_APPLICABLE");
  assert.ok(r2.contradictions.length > 0);

  // 3. Current response vs stale response candidate
  const currentRespQuery = {
    symptom: "View shows wrong tenant items after invalidation.",
    context: "The response is current, but the invalidation targeted the wrong key.",
  };
  const staleRespFix = {
    title: "Discard stale fetch responses",
    symptom: "Older fetch response overwrites view after invalidation.",
    rootCause: "Completion handler ignores query generation and applies stale data.",
    resolution: "Discard results whose generation is no longer current.",
  };
  const r3 = assessApplicability(currentRespQuery, staleRespFix, { similarity: 0.8 });
  assert.equal(r3.catizen_ops, "NOT_APPLICABLE");
  assert.ok(r3.contradictions.length > 0);

  // 4. Alternative asserted actual cause overrides symptom overlap
  const altCauseQuery = {
    symptom: "Browser rejects login cookie on OAuth redirect.",
    context: "The real cause is a broken TLS certificate chain, not SameSite cookie settings.",
  };
  const cookieFix = {
    title: "Set SameSite=None on OAuth cookie",
    symptom: "Browser rejects SameSite cookie during OAuth redirect.",
    rootCause: "Cookie policy uses SameSite=Strict.",
    resolution: "Set SameSite=None and Secure on the callback cookie.",
  };
  const r4 = assessApplicability(altCauseQuery, cookieFix, { similarity: 0.8 });
  assert.equal(r4.catizen_ops, "NOT_APPLICABLE");
  assert.ok(r4.contradictions.length > 0);
});

test("prerequisite compatibility detects language and datastore mismatches while allowing JS/TS compatibility", () => {
  const pyFp = buildFailureFingerprint({
    symptom: "Database query fails in FastAPI endpoint",
    context: "Using Python and PostgreSQL via psycopg",
  });
  assert.equal(pyFp.language, "python");
  assert.ok(pyFp.frameworks.includes("fastapi"));
  assert.ok(pyFp.dependencies.includes("postgres"));

  const tsCandidate = {
    symptom: "Database query fails in Express endpoint",
    context: "Using TypeScript and PostgreSQL",
    resolution: "Use parameterized queries.",
  };
  const langMismatch = assessApplicability(
    { symptom: "Query fails", context: "Python FastAPI app with Postgres" },
    tsCandidate,
    { similarity: 0.85 },
  );
  assert.equal(langMismatch.prerequisiteMatch, "MISMATCH");
  assert.equal(langMismatch.catizen_ops, "NOT_APPLICABLE");
  assert.equal(langMismatch.adjustedScore, 0);

  const dbMismatch = assessApplicability(
    { symptom: "Pool exhausted", context: "Service uses PostgreSQL" },
    { symptom: "Pool exhausted", context: "Service uses MongoDB", resolution: "Tune pool size." },
    { similarity: 0.85 },
  );
  assert.equal(dbMismatch.prerequisiteMatch, "MISMATCH");
  assert.equal(dbMismatch.catizen_ops, "NOT_APPLICABLE");

  const jsTsCompatible = assessApplicability(
    { symptom: "ESM import fails at runtime", context: "Running compiled JavaScript in Node" },
    {
      symptom: "ESM import fails at runtime",
      context: "TypeScript ESM package missing .js extensions",
      resolution: "Add .js extensions in imports.",
    },
    { similarity: 0.78 },
  );
  assert.equal(jsTsCompatible.prerequisiteMatch, "MATCH");
  assert.equal(jsTsCompatible.catizen_ops, "APPLICABLE");
});

test("RET-05 and RET-06 compute catizen_opss and blend semantic, mechanism, prerequisite, and outcome scores", () => {
  const query = {
    symptom: "Failed API requests leave checked-out SQL clients behind until the connection pool runs dry.",
    context: "PostgreSQL Express handler does not return clients on errors.",
  };
  const baseCandidate = {
    title: "Release DB clients in finally",
    symptom: "Database connections leak after request errors until the pool is exhausted.",
    context: "PostgreSQL Express API handler",
    rootCause: "Client released only on success.",
    resolution: "Release client in finally.",
  };

  const strong = assessApplicability(query, baseCandidate, { similarity: 0.78, rerankScore: 0.76, lexicalRank: 1 });
  assert.equal(strong.catizen_ops, "APPLICABLE");
  assert.equal(strong.prerequisiteMatch, "MATCH");
  assert.equal(strong.contradictions.length, 0);

  const weak = assessApplicability(query, baseCandidate, { similarity: 0.42 });
  assert.equal(weak.catizen_ops, "UNKNOWN");

  const helped = assessApplicability(query, { ...baseCandidate, helpedCount: 5, failedCount: 0 }, { similarity: 0.78, rerankScore: 0.76 });
  const failed = assessApplicability(query, { ...baseCandidate, helpedCount: 0, failedCount: 5 }, { similarity: 0.78, rerankScore: 0.76 });
  assert.ok(helped.adjustedScore > strong.adjustedScore);
  assert.ok(strong.adjustedScore > failed.adjustedScore);
});

test("corpus evaluation: all 6 hard near-misses (n-hard-1..n-hard-6) return NOT_APPLICABLE against same-family planted fixes", () => {
  const corpus = generateCorpus(24);
  assert.equal(corpus.fixes.length, 24);

  // Map each planted fix index to its family using the keys map and positive queries
  const familyByIndex = new Map<number, string>();
  for (const q of corpus.queries) {
    if (q.expected === "MATCH" && q.target) {
      const idx = corpus.keys.get(q.target);
      assert.notEqual(idx, undefined, `Missing target key ${q.target}`);
      familyByIndex.set(idx!, q.family);
    }
  }

  const hardNearMisses = corpus.queries.filter(q => q.id.startsWith("n-hard-"));
  assert.equal(hardNearMisses.length, 6);

  for (const query of hardNearMisses) {
    const sameFamilyFixes = corpus.fixes.filter((_, idx) => familyByIndex.get(idx) === query.family);
    assert.equal(sameFamilyFixes.length, 4, `Expected 4 same-family fixes for ${query.id}`);

    for (const candidate of sameFamilyFixes) {
      const assessment = assessApplicability(query, candidate, { similarity: 0.85, rerankScore: 0.85 });
      assert.equal(
        assessment.catizen_ops,
        "NOT_APPLICABLE",
        `${query.id} vs "${candidate.title}" should be NOT_APPLICABLE (reasons=${JSON.stringify(assessment.reasons)})`,
      );
      assert.ok(
        assessment.contradictions.length > 0,
        `${query.id} vs "${candidate.title}" must have non-empty contradictions`,
      );
      assert.equal(assessment.adjustedScore, 0);
    }
  }
});

test("corpus evaluation: all 24 positive queries (q-*) against target planted fixes never return NOT_APPLICABLE", () => {
  const corpus = generateCorpus(24);
  const positiveQueries = corpus.queries.filter(q => q.expected === "MATCH");
  assert.equal(positiveQueries.length, 24);

  for (const query of positiveQueries) {
    const idx = corpus.keys.get(query.target!);
    assert.notEqual(idx, undefined, `Missing target ${query.target}`);
    const candidate = corpus.fixes[idx!]!;

    const withoutScores = assessApplicability(query, candidate);
    assert.notEqual(
      withoutScores.catizen_ops,
      "NOT_APPLICABLE",
      `${query.id} vs "${candidate.title}" falsely returned NOT_APPLICABLE: ${JSON.stringify(withoutScores.contradictions)}`,
    );
    assert.equal(
      withoutScores.contradictions.length,
      0,
      `${query.id} vs "${candidate.title}" had unexpected contradictions: ${JSON.stringify(withoutScores.contradictions)}`,
    );

    const withScores = assessApplicability(query, candidate, { similarity: 0.8, rerankScore: 0.78 });
    assert.equal(
      withScores.catizen_ops,
      "APPLICABLE",
      `${query.id} vs "${candidate.title}" should be APPLICABLE with strong scores`,
    );
    assert.equal(withScores.contradictions.length, 0);
  }
});

test("expected-behavior phrasing with 'instead of' or 'rather than' does not falsely negate matching fixes", () => {
  const pQueueQuery = {
    symptom:
      "When an AbortSignal is aborted while a task is queued in PQueue, add() stays pending instead of immediately rejecting with AbortError.",
    context: "TypeScript async queue; queued task promise hangs rather than rejecting on abort.",
  };
  const pQueueFix = {
    title: "Reject queued PQueue tasks immediately when AbortSignal aborts",
    symptom: "PQueue.add() hangs when signal aborts before the task starts executing.",
    rootCause: "Abort listener is only checked once the task dequeues instead of removing and rejecting queued items.",
    resolution: "Attach an abort listener while enqueued that removes the item from the queue and rejects with signal.reason or AbortError.",
  };
  const r1 = assessApplicability(pQueueQuery, pQueueFix, { similarity: 0.82, rerankScore: 0.81 });
  assert.equal(r1.catizen_ops, "APPLICABLE");
  assert.equal(r1.contradictions.length, 0);

  const dedupeQuery = {
    symptom:
      "Concurrent calls for the same cache key invoke the loader multiple times instead of sharing one in-flight promise.",
    context: "Async cache executes duplicate backend fetches rather than deduplicating concurrent misses.",
  };
  const dedupeFix = {
    title: "Deduplicate concurrent async cache misses via in-flight map",
    symptom: "Multiple concurrent callers trigger duplicate loader calls on cache miss.",
    rootCause: "In-flight promise is not stored before awaiting the loader.",
    resolution: "Store the pending promise in an in-flight map before awaiting and clean it up in finally.",
  };
  const r2 = assessApplicability(dedupeQuery, dedupeFix, { similarity: 0.8, rerankScore: 0.79 });
  assert.equal(r2.catizen_ops, "APPLICABLE");
  assert.equal(r2.contradictions.length, 0);
});

