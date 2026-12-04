import { digestJson } from "@catizen/protocol";

export type UpstreamBugRecord = {
  repo: string;
  license: string;
  issueOrPrNumber: number;
  sourceUrl: string;
  buggySha?: string;
  fixedSha: string;
  title: string;
  body: string;
  diffSummary?: string;
  testName?: string;
  attribution: string;
};

export type CuratedFixRecord = {
  id: string;
  provenance: {
    repo: string;
    license: string;
    sourceUrl: string;
    buggySha?: string;
    fixedSha: string;
    attribution: string;
    importedAt: string;
  };
  mechanismKey: string;
  fix: {
    title: string;
    symptom: string;
    context: string;
    rootCause: string;
    resolution: string;
    verification: { check: string; outcome: "passed" };
  };
};

export class FixImportError extends Error {}

export type BuildCuratedFixOptions = {
  /** Extra licenses to accept beyond the permissive defaults (for example a reviewed copyleft license). */
  allowLicenses?: readonly string[];
  importedAt?: string;
};

const PERMISSIVE_LICENSES = ["0BSD", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "CC0-1.0", "ISC", "MIT", "Unlicense"] as const;
const SHA = /^(?!0{40}$)[0-9a-f]{40}$/i;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const CAUSE = /\b(?:root cause|caused by|because|due to|the bug is|the problem is|the issue is)\b/i;
const FIX_SENTENCE = /\b(?:fix(?:es|ed)?|resolves?|resolved|guards?|now (?:checks|handles|uses|retries|closes|awaits))\b/i;

// Coarse mechanism classes, ordered most specific first. The first match is the record's primary mechanism,
// so records only deduplicate across projects when they share a class and their token overlap is high.
const MECHANISMS: ReadonlyArray<readonly [string, RegExp]> = [
  ["null-handling", /\b(?:null|undefined|nullish|cannot read propert\w*|typeerror)\b/i],
  ["race-condition", /\b(?:race\w*|concurren\w*|interleav\w*|out[- ]of[- ]order|in-flight)\b/i],
  ["off-by-one", /\b(?:off[- ]by[- ]one|fencepost|boundary|inclusive|exclusive)\b/i],
  ["encoding", /\b(?:encod\w*|utf-?8|unicode|escap\w*|decod\w*|charset)\b/i],
  ["timeout-retry", /\b(?:timeouts?|timed out|retr(?:y|ies)|backoff)\b/i],
  ["input-validation", /\b(?:validat\w*|sanitiz\w*|unchecked|bounds check)\b/i],
  ["type-coercion", /\b(?:coerc\w*|typeof|parseint|string vs number)\b/i],
  ["resource-leak", /\b(?:leaks?|unclosed|not closed|dispos\w*|release[sd]?|finally)\b/i],
  ["cache-staleness", /\b(?:cache[sd]?|memo\w*|stale\w*)\b/i],
];

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "when", "then", "than", "into", "were", "was", "are",
  "not", "but", "its", "has", "have", "had", "can", "could", "should", "would", "will", "use", "used", "using",
  "fix", "fixes", "fixed", "bug", "issue", "upstream", "commit", "instead", "also", "after", "before",
]);

const clip = (value: string, max: number): string => value.replace(/\s+/g, " ").trim().slice(0, max).toWellFormed();

function validSha(value: unknown): value is string {
  return typeof value === "string" && SHA.test(value);
}

function canonicalLicense(license: unknown, extra: readonly string[]): string | undefined {
  if (typeof license !== "string") return undefined;
  const wanted = license.trim().toLowerCase();
  if (!wanted) return undefined;
  return [...PERMISSIVE_LICENSES, ...extra].find((candidate) => candidate.toLowerCase() === wanted);
}

function isGitHubIssueUrl(sourceUrl: unknown, repo: string, number: number): sourceUrl is string {
  if (typeof sourceUrl !== "string") return false;
  const base = `https://github.com/${repo.toLowerCase()}/`;
  const normalized = sourceUrl.toLowerCase();
  return normalized === `${base}issues/${number}` || normalized === `${base}pull/${number}`;
}

function bodyParagraphs(body: string): string[] {
  return body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/```[\s\S]*?```/g, "")
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter((block) => block && !block.startsWith("#") && !/^_?no response_?$/i.test(block))
    .map((block) => block
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "")
      .replace(/^>\s?/gm, "")
      .replace(/\s+/g, " ")
      .trim())
    .filter(Boolean);
}

function sentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+/).filter(Boolean);
}

function significantTokens(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length >= 3 && !STOPWORDS.has(token)));
}

export function mechanismKeyFor(fix: Pick<CuratedFixRecord["fix"], "rootCause" | "resolution">): string {
  const text = `${fix.rootCause} ${fix.resolution}`;
  return MECHANISMS.find(([, pattern]) => pattern.test(text))?.[0] ?? "unclassified";
}

export function buildCuratedFix(record: UpstreamBugRecord, options: BuildCuratedFixOptions = {}): CuratedFixRecord {
  const extra = options.allowLicenses ?? [];
  const repo = typeof record.repo === "string" ? record.repo.trim() : "";
  if (!REPO.test(repo)) throw new FixImportError("Upstream repo must be in owner/name form");
  const license = canonicalLicense(record.license, extra);
  if (!license) throw new FixImportError(`License ${JSON.stringify(record.license ?? null)} is missing, unknown, or not permissive`);
  const number = record.issueOrPrNumber;
  if (!Number.isSafeInteger(number) || number <= 0) throw new FixImportError("Issue or PR number must be a positive integer");
  if (!isGitHubIssueUrl(record.sourceUrl, repo, number)) {
    throw new FixImportError("sourceUrl must be the https://github.com/ issue or pull URL for the repository and number");
  }
  if (!validSha(record.fixedSha)) throw new FixImportError("fixedSha must be a 40-character commit SHA");
  if (record.buggySha !== undefined && !validSha(record.buggySha)) throw new FixImportError("buggySha must be a 40-character commit SHA");
  const attribution = clip(typeof record.attribution === "string" ? record.attribution : "", 300);
  if (!attribution) throw new FixImportError("attribution is required");
  const title = clip(typeof record.title === "string" ? record.title : "", 200);
  if (!title) throw new FixImportError("title is required");

  const fixedSha = record.fixedSha.toLowerCase();
  const short = fixedSha.slice(0, 12);
  const paragraphs = bodyParagraphs(typeof record.body === "string" ? record.body : "");
  const plain = paragraphs.join(" ");
  const diffSummary = clip(record.diffSummary ?? "", 1200);
  const testName = clip(record.testName ?? "", 500);
  const kind = record.sourceUrl.includes("/pull/") ? "pull request" : "issue";

  const fix: CuratedFixRecord["fix"] = {
    title,
    symptom: clip(paragraphs[0] ?? title, 600),
    context: clip(`Upstream ${repo} ${kind} #${number}${testName ? `; regression test ${testName}` : ""}`, 300),
    rootCause: clip(sentences(plain).find((sentence) => CAUSE.test(sentence)) ?? `Root cause not stated upstream; fixed at ${short}`, 1200),
    resolution: diffSummary || clip(sentences(plain).find((sentence) => FIX_SENTENCE.test(sentence)) ?? `Apply the upstream change in commit ${short}`, 1200),
    verification: { check: testName || `Upstream test suite at commit ${short}`, outcome: "passed" },
  };

  return {
    id: digestJson(fix),
    provenance: {
      repo,
      license,
      sourceUrl: record.sourceUrl,
      ...(record.buggySha ? { buggySha: record.buggySha.toLowerCase() } : {}),
      fixedSha,
      attribution,
      importedAt: options.importedAt ?? new Date().toISOString(),
    },
    mechanismKey: mechanismKeyFor(fix),
    fix,
  };
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let shared = 0;
  for (const token of a) if (b.has(token)) shared++;
  const union = a.size + b.size - shared;
  return union === 0 ? 0 : shared / union;
}

const DUPLICATE_THRESHOLD = 0.72;

export function deduplicateCuratedFixes(records: readonly CuratedFixRecord[]): {
  kept: CuratedFixRecord[];
  duplicates: Array<{ droppedId: string; keptId: string; reason: string }>;
} {
  // Full provenance (buggySha plus fixedSha) wins ties, so it is considered first and kept.
  const candidates = records
    .map((record, index) => ({ record, index, quality: record.provenance.buggySha ? 1 : 0, tokens: significantTokens(`${record.fix.rootCause} ${record.fix.resolution}`) }))
    .sort((a, b) => b.quality - a.quality || a.index - b.index);
  const keptIndexes = new Set<number>();
  const keptEntries: Array<(typeof candidates)[number]> = [];
  const duplicates: Array<{ droppedId: string; keptId: string; reason: string }> = [];

  for (const candidate of candidates) {
    let duplicate: { keptId: string; reason: string } | undefined;
    for (const kept of keptEntries) {
      if (kept.record.id === candidate.record.id) {
        duplicate = { keptId: kept.record.id, reason: "identical fix content" };
        break;
      }
      if (kept.record.mechanismKey === candidate.record.mechanismKey) {
        const similarity = jaccard(kept.tokens, candidate.tokens);
        if (similarity >= DUPLICATE_THRESHOLD) {
          duplicate = { keptId: kept.record.id, reason: `same mechanism ${candidate.record.mechanismKey} with token overlap ${similarity.toFixed(2)}` };
          break;
        }
      }
    }
    if (duplicate) {
      duplicates.push({ droppedId: candidate.record.id, ...duplicate });
    } else {
      keptIndexes.add(candidate.index);
      keptEntries.push(candidate);
    }
  }

  return { kept: records.filter((_, index) => keptIndexes.has(index)), duplicates };
}

export function identifyObsoleteFixes(
  records: ReadonlyArray<{ id: string; helpedCount?: number; failedCount?: number; supersededBy?: string }>,
  options: { minFailures?: number; maxHelpRatio?: number } = {},
): Array<{ id: string; reason: string }> {
  const minFailures = options.minFailures ?? 3;
  const maxHelpRatio = options.maxHelpRatio ?? 0.25;
  return records.flatMap((record) => {
    if (record.supersededBy) return [{ id: record.id, reason: `superseded by ${record.supersededBy}` }];
    const helped = record.helpedCount ?? 0;
    const failed = record.failedCount ?? 0;
    if (failed < minFailures) return [];
    const ratio = helped / (helped + failed);
    return ratio <= maxHelpRatio
      ? [{ id: record.id, reason: `helped ${helped} of ${helped + failed} attempts (${ratio.toFixed(2)}) with ${failed} failures` }]
      : [];
  });
}
