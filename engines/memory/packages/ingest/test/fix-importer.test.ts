import assert from "node:assert/strict";
import { test } from "node:test";
import { digestJson } from "@catizen/protocol";
import {
  buildCuratedFix,
  deduplicateCuratedFixes,
  identifyObsoleteFixes,
  type CuratedFixRecord,
  type UpstreamBugRecord,
} from "../src/index.ts";

const fixedSha = "b".repeat(40);
const buggySha = "a".repeat(40);

const upstream = (overrides: Partial<UpstreamBugRecord> = {}): UpstreamBugRecord => {
  const repo = overrides.repo ?? "Owner/Widget";
  const number = overrides.issueOrPrNumber ?? 42;
  return {
  repo,
  license: "MIT",
  issueOrPrNumber: number,
  sourceUrl: `https://github.com/${repo}/pull/${number}`,
  buggySha,
  fixedSha,
  title: "Fix null cache entry crash",
  body: [
    "### Describe the bug",
    "",
    "Requests crash with a TypeError when the cache entry is undefined.",
    "",
    "Root cause: the cache lookup returns undefined after eviction and the caller dereferences it.",
    "",
    "<!-- maintainers: keep this comment -->",
    "",
    "```ts\nconst x = cache.get(k).value;\n```",
  ].join("\n"),
  diffSummary: "Guard undefined cache entry before dereferencing",
  testName: "cache.test.ts > evicted entry",
  attribution: "Owner contributors (PR #42)",
  ...overrides,
  };
};

const curated = (overrides: Partial<UpstreamBugRecord> = {}, importedAt = "2026-12-05T00:00:00.000Z") =>
  buildCuratedFix(upstream(overrides), { importedAt });

test("upstream provenance rejects bad SHAs, missing or unknown licenses, and foreign URLs", () => {
  assert.throws(() => buildCuratedFix(upstream({ fixedSha: "xyz" })), /fixedSha/);
  assert.throws(() => buildCuratedFix(upstream({ fixedSha: "0".repeat(40) })), /fixedSha/);
  assert.throws(() => buildCuratedFix(upstream({ buggySha: "g".repeat(40) })), /buggySha/);
  assert.throws(() => buildCuratedFix(upstream({ license: "" })), /License/);
  assert.throws(() => buildCuratedFix(upstream({ license: "NOASSERTION" })), /License/);
  assert.throws(() => buildCuratedFix(upstream({ license: "Proprietary" })), /License/);
  assert.throws(() => buildCuratedFix(upstream({ sourceUrl: "http://github.com/Owner/Widget/pull/42" })), /sourceUrl/);
  assert.throws(() => buildCuratedFix(upstream({ sourceUrl: "https://gitlab.com/Owner/Widget/pull/42" })), /sourceUrl/);
  assert.throws(() => buildCuratedFix(upstream({ sourceUrl: "https://github.com/Owner/Widget/pull/43" })), /sourceUrl/);
  assert.throws(() => buildCuratedFix(upstream({ repo: "Owner/Widget/../x" })), /owner\/name/);
});

test("explicitly allowed licenses are accepted and canonicalized", () => {
  assert.throws(() => buildCuratedFix(upstream({ license: "MPL-2.0" })), /License/);
  const record = buildCuratedFix(upstream({ license: "mpl-2.0" }), { allowLicenses: ["MPL-2.0"] });
  assert.equal(record.provenance.license, "MPL-2.0");
});

test("curated fix extracts structured fields, provenance, and a content-addressed id", () => {
  const record = curated();
  assert.deepEqual(record.fix, {
    title: "Fix null cache entry crash",
    symptom: "Requests crash with a TypeError when the cache entry is undefined.",
    context: "Upstream Owner/Widget pull request #42; regression test cache.test.ts > evicted entry",
    rootCause: "Root cause: the cache lookup returns undefined after eviction and the caller dereferences it.",
    resolution: "Guard undefined cache entry before dereferencing",
    verification: { check: "cache.test.ts > evicted entry", outcome: "passed" },
  });
  assert.equal(record.id, digestJson(record.fix));
  assert.deepEqual(record.provenance, {
    repo: "Owner/Widget",
    license: "MIT",
    sourceUrl: "https://github.com/Owner/Widget/pull/42",
    buggySha,
    fixedSha,
    attribution: "Owner contributors (PR #42)",
    importedAt: "2026-12-05T00:00:00.000Z",
  });
  assert.equal(record.mechanismKey, "null-handling");
});

test("curated fix falls back to safe defaults and omits absent buggySha", () => {
  const record = buildCuratedFix(upstream({ body: "", diffSummary: undefined, testName: undefined, buggySha: undefined }));
  assert.equal(record.fix.symptom, "Fix null cache entry crash");
  assert.equal(record.fix.verification.check, `Upstream test suite at commit ${fixedSha.slice(0, 12)}`);
  assert.equal(record.fix.resolution, `Apply the upstream change in commit ${fixedSha.slice(0, 12)}`);
  assert.equal("buggySha" in record.provenance, false);
});

test("cross-repo deduplication drops exact and mechanism-equivalent copies, preferring full provenance", () => {
  const withProvenance = curated({ repo: "owner/alpha" });
  const withoutBuggySha = curated({ repo: "other/beta", buggySha: undefined, issueOrPrNumber: 7, sourceUrl: "https://github.com/other/beta/issues/7" });
  const nearCopy = curated({
    repo: "third/gamma",
    buggySha: undefined,
    issueOrPrNumber: 9,
    sourceUrl: "https://github.com/third/gamma/pull/9",
    body: "Root cause: the cache lookup returns undefined after eviction and the caller dereferences it quickly.",
  });
  const unrelated = curated({
    repo: "race/delta",
    issueOrPrNumber: 11,
    sourceUrl: "https://github.com/race/delta/issues/11",
    title: "Serialize concurrent writers",
    body: "Root cause: two writers interleave because the lock is released before the commit completes.",
    diffSummary: "Hold the lock until commit finishes",
    testName: undefined,
  });

  // The copy without buggySha is listed first, but the record with full provenance must win.
  const result = deduplicateCuratedFixes([withoutBuggySha, withProvenance, nearCopy, unrelated]);
  assert.deepEqual(result.kept.map((record) => record.provenance.repo), ["owner/alpha", "race/delta"]);
  assert.equal(result.duplicates.length, 2);
  assert.equal(result.duplicates[0]?.droppedId, withoutBuggySha.id);
  assert.equal(result.duplicates[0]?.keptId, withProvenance.id);
  assert.equal(result.duplicates[0]?.reason, "same mechanism null-handling with token overlap 1.00");
  assert.notEqual(withoutBuggySha.id, withProvenance.id);
  assert.equal(result.duplicates[1]?.droppedId, nearCopy.id);
  assert.equal(result.duplicates[1]?.keptId, withProvenance.id);
  assert.match(result.duplicates[1]?.reason ?? "", /^same mechanism null-handling with token overlap 0\.\d+$/);
});

test("deduplication keeps distinct mechanisms even when wording is similar", () => {
  const nullFix: CuratedFixRecord = curated({ repo: "a/one" });
  const raceFix: CuratedFixRecord = curated({
    repo: "b/two",
    issueOrPrNumber: 5,
    sourceUrl: "https://github.com/b/two/issues/5",
    body: "Root cause: the cache lookup races with eviction because the writer is not serialized.",
    diffSummary: "Serialize the writer before eviction",
    testName: undefined,
  });
  const result = deduplicateCuratedFixes([nullFix, raceFix]);
  assert.deepEqual(result.kept.map((record) => record.mechanismKey), ["null-handling", "race-condition"]);
  assert.deepEqual(result.duplicates, []);
});

test("obsolete fixes are retired when superseded or repeatedly unhelpful", () => {
  const result = identifyObsoleteFixes([
    { id: "mostly-failing", helpedCount: 1, failedCount: 5 },
    { id: "helpful", helpedCount: 5, failedCount: 1 },
    { id: "too-few-samples", failedCount: 2 },
    { id: "replaced", helpedCount: 9, failedCount: 0, supersededBy: "v2-fix" },
    { id: "never-helped", failedCount: 3 },
  ]);
  assert.deepEqual(result, [
    { id: "mostly-failing", reason: "helped 1 of 6 attempts (0.17) with 5 failures" },
    { id: "replaced", reason: "superseded by v2-fix" },
    { id: "never-helped", reason: "helped 0 of 3 attempts (0.00) with 3 failures" },
  ]);
  assert.deepEqual(identifyObsoleteFixes([{ id: "x", helpedCount: 0, failedCount: 2 }], { minFailures: 2, maxHelpRatio: 0 }).map((item) => item.id), ["x"]);
});

test("exact content collisions keep the record with full provenance", () => {
  const partial = curated({ buggySha: undefined });
  const full = curated();
  assert.equal(partial.id, full.id);
  const result = deduplicateCuratedFixes([partial, full]);
  assert.deepEqual(result.kept, [full]);
  assert.deepEqual(result.duplicates, [{ droppedId: partial.id, keptId: full.id, reason: "identical fix content" }]);
});
