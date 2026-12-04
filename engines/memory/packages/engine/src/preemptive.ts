import type { ImmunityLockV2, ImmunityState } from "./immunity-memory.ts";

export interface PreemptiveConstraint {
  id: string;
  title: string;
  family: string;
  constraint: string;
  checkHint: string;
  score: number;
}

export interface PreemptiveCandidate {
  id: string;
  title: string;
  symptom: string;
  context: string;
  rootCause?: string;
  resolution: string;
  verification: { check: string };
}

const PROMPT_LIMIT = 500;
const LINE_LIMIT = 220;
const HEADER = "Preemptive immunity (satisfy before coding):";

// Behavioral cues that tie a request and a remembered failure to the same bug family.
const FAMILIES: ReadonlyArray<{ family: string; cue: RegExp }> = [
  { family: "concurrency", cue: /concurren|parallel|race condition|in-?flight|dedup|worker|throttl|bulkhead|\basync\b|\bpromise/ },
  { family: "caching", cue: /\bcach|memo|\bttl\b|\bstale|invalidat/ },
  { family: "abort", cue: /abort|cancel|timeout|\bsignal\b/ },
  { family: "retry", cue: /retr(?:y|ies)|backoff|idempoten/ },
  { family: "transaction", cue: /transaction|rollback|\bcommit|atomic/ },
  { family: "connection-pool", cue: /connection pool|\bpool\b|max connections|connection leak/ },
  { family: "cookie-auth", cue: /cookie|session|\bauth(?:entication|orization|n)?\b|\btoken|csrf|login|jwt|oauth/ },
  { family: "timezone", cue: /timezone|time zone|\butc\b|\bdst\b|\btz\b|utc offset/ },
  { family: "listeners-timers", cue: /listener|event ?emitter|\btimer|setinterval|subscri|teardown|cleanup/ },
  { family: "esm-env", cue: /\besm\b|commonjs|require\(|dotenv|process\.env|environment variable|import\.meta/ },
];

// Language cues so a JavaScript request is not handed constraints learned from, say, a Python library.
const LANGUAGES: ReadonlyArray<{ language: string; cue: RegExp }> = [
  { language: "python", cue: /\.py\b|\bpython|\bpytest\b|\bdjango\b|\bflask\b|\bpip\b|asyncio|urllib3|\bsqlalchemy\b/ },
  { language: "go", cue: /\.go\b|\bgolang\b|\bgoroutine|\bgo\.mod\b/ },
  { language: "rust", cue: /\.rs\b|\brust\b|\bcargo\b|\btokio\b/ },
  { language: "java", cue: /\.java\b|\bjava\b|\bmaven\b|\bgradle\b|\bspring\b|\bkotlin\b/ },
  { language: "ruby", cue: /\.rb\b|\bruby\b|\brails\b|\bgem\b/ },
  { language: "javascript", cue: /\.(?:m|c)?[jt]sx?\b|\bnode(?:\.js)?\b|\bnpm\b|\btypescript\b|\bjavascript\b|\breact\b|\bpromise|\bjest\b|\bvitest\b|\bdeno\b/ },
];

export function detectLanguages(text: string): Set<string> {
  const lower = text.toLowerCase();
  return new Set(LANGUAGES.filter(({ cue }) => cue.test(lower)).map(({ language }) => language));
}

/** JavaScript and TypeScript are the same runtime ecosystem for applicability purposes. */
function normalizeLanguage(language: string | undefined): string | undefined {
  if (!language) return undefined;
  const lower = language.toLowerCase();
  return lower === "ts" || lower === "typescript" || lower === "js" || lower === "javascript" ? "js" : lower;
}

type Technology = { tech: string; language?: string; cue: RegExp };

/**
 * Concrete products and APIs. Request matching requires at least one shared concrete technology, so a
 * generic word such as "cache" or "timeout" cannot pull in a constraint from a different library.
 */
const TECHNOLOGIES: ReadonlyArray<Technology> = [
  // JavaScript / TypeScript libraries and frameworks.
  { tech: "axios", language: "js", cue: /\baxios\b/i },
  { tech: "zod", language: "js", cue: /\bzod\b|\bz\.(?:record|intersection|union|fromjsonschema|object|string|number|array|catch|pipe|refine|compile)\b|\bzod\/v[34]\b/i },
  { tech: "express", language: "js", cue: /\bexpress(?:js)?\b|\bres\.(?:send|json|header|set)\b/i },
  { tech: "fastify", language: "js", cue: /\bfastify\b|\breply\.(?:removeheader|raw|getheader|callnotfound|compileserializationschema|getserializationfunction)\b/i },
  { tech: "hono", language: "js", cue: /\bhono\b|\bwritesse\b|\bbasicauth\b|\bgetmimetype\b/i },
  { tech: "nestjs", language: "js", cue: /\bnest(?:js)?\b/i },
  { tech: "undici", language: "js", cue: /\bundici\b|\bretryagent\b|\bmockagent\b|\benvhttpproxyagent\b/i },
  { tech: "p-queue", language: "js", cue: /\bp-queue\b/i },
  { tech: "trpc", language: "js", cue: /\btrpc\b/i },
  { tech: "vitest", language: "js", cue: /\bvitest\b/i },
  { tech: "tanstack-query", language: "js", cue: /\btanstack\b|\breact query\b|\busequeries\b|\bqueryclient\b/i },
  { tech: "swr", language: "js", cue: /\bswr\b|\buseswr(?:subscription)?\b/i },
  { tech: "zustand", language: "js", cue: /\bzustand\b|\bclearstorage\b/i },
  { tech: "react", language: "js", cue: /\breact(?:-dom)?\b|\busedeferredvalue\b|\bflight\b/i },
  { tech: "svelte", language: "js", cue: /\bsvelte\b/i },
  { tech: "vue", language: "js", cue: /\bvue(?:js)?\b|\bvapor mode\b/i },
  { tech: "vite", language: "js", cue: /\bvite\b/i },
  { tech: "nextjs", language: "js", cue: /\bnext\.?js\b|\bturbopack\b/i },
  { tech: "react-router", language: "js", cue: /\breact-router\b|\bremix\b/i },
  { tech: "radix", language: "js", cue: /\bradix\b/i },
  { tech: "tailwindcss", language: "js", cue: /\btailwind(?:css)?\b/i },
  { tech: "deno", language: "js", cue: /\bdeno\b/i },
  { tech: "eslint", language: "js", cue: /\beslint\b/i },
  // JavaScript database drivers and ORMs.
  { tech: "node-postgres", language: "js", cue: /\bnode-postgres\b|\bpg-native\b/i },
  { tech: "postgres-js", language: "js", cue: /\bpostgres-js\b|\bporsager\b/i },
  { tech: "prisma", language: "js", cue: /\bprisma\b/i },
  { tech: "drizzle", language: "js", cue: /\bdrizzle(?:-orm)?\b/i },
  { tech: "typeorm", language: "js", cue: /\btypeorm\b/i },
  { tech: "knex", language: "js", cue: /\bknex\b/i },
  { tech: "ioredis", language: "js", cue: /\bioredis\b/i },
  // Generic data stores are useful evidence but never sufficient on their own.
  { tech: "postgres", cue: /\bpostgres(?:ql)?\b|\bpostgres\b/i },
  { tech: "redis", cue: /\bredis\b/i },
  // Python.
  { tech: "aiohttp", language: "python", cue: /\baiohttp\b/i },
  { tech: "urllib3", language: "python", cue: /\burllib3\b/i },
  { tech: "requests", language: "python", cue: /\bpython requests\b|\brequests\.(?:get|post|session|request)\b|\bpsf\/requests\b/i },
  { tech: "django", language: "python", cue: /\bdjango\b/i },
  { tech: "flask", language: "python", cue: /\bflask\b/i },
  { tech: "fastapi", language: "python", cue: /\bfastapi\b/i },
  { tech: "starlette", language: "python", cue: /\bstarlette\b/i },
  { tech: "uvicorn", language: "python", cue: /\buvicorn\b/i },
  { tech: "pydantic", language: "python", cue: /\bpydantic(?:-settings)?\b/i },
  { tech: "sqlmodel", language: "python", cue: /\bsqlmodel\b/i },
  { tech: "litestar", language: "python", cue: /\blitestar\b/i },
  { tech: "werkzeug", language: "python", cue: /\bwerkzeug\b/i },
  { tech: "httpx", language: "python", cue: /\bhttpx\b/i },
  { tech: "asyncpg", language: "python", cue: /\basyncpg\b/i },
  { tech: "ruff", language: "python", cue: /\bruff\b|\bastral-sh\b/i },
  // Go / systems.
  { tech: "caddy", language: "go", cue: /\bcaddy\b/i },
  { tech: "traefik", language: "go", cue: /\btraefik\b/i },
  { tech: "etcd", language: "go", cue: /\betcd\b/i },
  { tech: "gin", language: "go", cue: /\bgin-gonic\b|\bgin\b/i },
  { tech: "echo", language: "go", cue: /\blabstack\/echo\b|\becho (?:v[45]|middleware|framework)\b/i },
  { tech: "grpc-go", language: "go", cue: /\bgrpc-go\b|\bgrpc\b/i },
  { tech: "prometheus", language: "go", cue: /\bprometheus\b/i },
  { tech: "pgx", language: "go", cue: /\bpgx\b/i },
  { tech: "docker-compose", language: "go", cue: /\bdocker[- ]?compose\b/i },
  { tech: "hyper", language: "rust", cue: /\bhyper(?:ium)?\b/i },
  { tech: "tokio", language: "rust", cue: /\btokio\b|\blengthdelimitedcodec\b/i },
  { tech: "valkey", language: "c", cue: /\bvalkey\b/i },
  { tech: "duckdb", language: "c", cue: /\bduckdb\b/i },
];

const GENERIC_TECHS = new Set(["postgres", "redis", "react"]);

const TECH_WORDS = new Set([
  ...TECHNOLOGIES.map(({ tech }) => tech),
  "usequeries", "useswr", "useswrsubscription", "clearstorage", "writesse", "basicauth",
  "fromjsonschema", "getmimetype", "removeheader", "compileserializationschema", "retryagent",
  "mockagent", "envhttpproxyagent", "queryclient", "usedeferredvalue", "lengthdelimitedcodec",
]);

/** Extracts canonical product/API names from free text. */
export function detectTechnologies(text: string): Set<string> {
  const techs = new Set<string>();
  for (const { tech, cue } of TECHNOLOGIES) if (cue.test(text)) techs.add(tech);
  return techs;
}

function languagesForTechnologies(techs: Iterable<string>): Set<string> {
  const set = techs instanceof Set ? techs : new Set(techs);
  const languages = new Set<string>();
  for (const { tech, language } of TECHNOLOGIES) {
    if (language && set.has(tech)) languages.add(language);
  }
  return languages;
}

const STOP = new Set([
  "the", "and", "with", "for", "add", "use", "make", "support", "new", "from", "that", "this", "into",
  "all", "per", "via", "each", "its", "our", "your", "not", "are", "was", "when", "then", "should", "must",
  "can", "will", "code", "implement", "implementation", "feature", "function", "fix", "update", "change",
  "file", "files", "handle", "need", "needs", "make", "way", "has", "have", "using", "also", "only",
  "when", "where", "what", "which", "while", "then", "than", "them", "they", "their", "there",
  "because", "before", "after", "during", "without", "within", "over", "under", "these", "those",
  "some", "such", "very", "just", "like", "more", "most", "other", "same", "both", "each", "every",
]);

function stem(word: string): string {
  let stripped = word;
  if (stripped.endsWith("ing")) stripped = stripped.slice(0, -3);
  else if (stripped.endsWith("ed")) stripped = stripped.slice(0, -2);
  else if (stripped.endsWith("es")) stripped = stripped.slice(0, -2);
  else if (stripped.endsWith("s")) stripped = stripped.slice(0, -1);
  if (stripped.endsWith("e")) stripped = stripped.slice(0, -1);
  return stripped.length >= 3 ? stripped : word;
}

const COMPOUND_RE = /[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)*/g;
const WORD_RE = /[a-z][a-z0-9]*/g;

/** Lowercase technical tokens, preserving compounds such as Content-Length and splitting camelCase. */
function rawTokens(text: string): string[] {
  const tokens: string[] = [];
  const lower = text.toLowerCase();
  for (const match of lower.match(COMPOUND_RE) ?? []) {
    tokens.push(match);
    if (match.includes("-") || match.includes("_") || match.includes(".")) {
      for (const part of match.split(/[-_.]+/)) if (part) tokens.push(part);
    }
  }
  const camelSplit = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  for (const match of camelSplit.match(WORD_RE) ?? []) tokens.push(match);
  return tokens;
}

function tokenize(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const token of rawTokens(text)) {
    if (token.length >= 3 && !STOP.has(token)) tokens.add(stem(token));
  }
  return tokens;
}

export function detectFamilies(text: string): Set<string> {
  const lower = text.toLowerCase();
  return new Set(FAMILIES.filter(({ cue }) => cue.test(lower)).map(({ family }) => family));
}

function oneLine(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`;
}

function firstSentence(text: string): string {
  return text.trim().split(/(?<=[.!?])\s/)[0] ?? "";
}

function formatPromptInjection(matched: readonly PreemptiveConstraint[]): string {
  const lines: string[] = [];
  for (const item of matched) {
    const line = oneLine(`- [${item.family}] ${item.constraint} Check: ${item.checkHint}`, LINE_LIMIT);
    const next = [HEADER, ...lines, line].join("\n");
    if (next.length > PROMPT_LIMIT) break;
    lines.push(line);
  }
  return lines.length === 0 ? "" : [HEADER, ...lines].join("\n");
}

type CandidateIndex = {
  tokens: Set<string>;
  titleTokens: Set<string>;
  technologies: Set<string>;
  languages: Set<string>;
  families: Set<string>;
};

const INDEX_CACHE = new WeakMap<ReadonlyArray<PreemptiveCandidate>, Map<string, CandidateIndex>>();
const DF_CACHE = new WeakMap<ReadonlyArray<PreemptiveCandidate>, Map<string, number>>();

function candidateText(candidate: PreemptiveCandidate): string {
  return [candidate.title, candidate.symptom, candidate.context, candidate.rootCause ?? "", candidate.resolution, candidate.verification.check].join(" ");
}

function indexCandidates(candidates: ReadonlyArray<PreemptiveCandidate>): Map<string, CandidateIndex> {
  let index = INDEX_CACHE.get(candidates);
  if (!index) {
    index = new Map();
    for (const candidate of candidates) {
      const text = candidateText(candidate);
      const technologies = detectTechnologies(text);
      const explicit = detectLanguages(text);
      const languages = explicit.size ? new Set([...explicit].map((language) => normalizeLanguage(language)!)) : languagesForTechnologies(technologies);
      index.set(candidate.id, {
        tokens: tokenize(text), titleTokens: tokenize(candidate.title), technologies, languages, families: detectFamilies(text),
      });
    }
    INDEX_CACHE.set(candidates, index);
  }
  return index;
}

function documentFrequency(candidates: ReadonlyArray<PreemptiveCandidate>, index: Map<string, CandidateIndex>): Map<string, number> {
  const cached = DF_CACHE.get(candidates);
  if (cached) return cached;
  const df = new Map<string, number>();
  for (const candidate of candidates) {
    const entry = index.get(candidate.id);
    if (!entry) continue;
    for (const token of entry.tokens) df.set(token, (df.get(token) ?? 0) + 1);
  }
  DF_CACHE.set(candidates, df);
  return df;
}

/**
 * Scores remembered candidates against a coding-agent implementation request and returns the
 * strongest behavioral constraints, plus a compact (<= 500 chars) block to inject before code generation.
 *
 * Precision guards: strict language gating, a shared concrete technology (product/API) plus a shared
 * defect or several rare technical tokens, IDF weighting so ubiquitous words carry little weight, and a
 * calibrated minimum score. A single generic word such as "cache", "timeout" or "header" is never enough.
 */
export function analyzeImplementationRequest(
  request: string,
  candidates: ReadonlyArray<PreemptiveCandidate>,
  options: { maxConstraints?: number; language?: string; boostIds?: ReadonlySet<string> } = {},
): { matched: PreemptiveConstraint[]; promptInjection: string } {
  if (candidates.length === 0) return { matched: [], promptInjection: "" };
  const maxConstraints = options.maxConstraints ?? 3;
  const requestLanguages = detectLanguages(request);
  const requestedLanguage = normalizeLanguage(options.language ?? (requestLanguages.size === 1 ? [...requestLanguages][0] : undefined));
  const requestFamilies = detectFamilies(request);
  const requestTokens = tokenize(request);
  const requestTechnologies = detectTechnologies(request);

  const index = indexCandidates(candidates);
  const df = documentFrequency(candidates, index);
  const documentCount = candidates.length;
  // Smoothed IDF stays positive even for a corpus with one saved fix, where every token would
  // otherwise have zero weight and nothing could ever match.
  const idf = (token: string) => Math.log((documentCount + 2) / ((df.get(token) ?? 0) + 1));

  const scored: Array<PreemptiveConstraint & { technicalScore: number; familyCount: number }> = [];

  for (const candidate of candidates) {
    const entry = index.get(candidate.id);
    if (!entry) continue;
    const boosted = options.boostIds?.has(candidate.id) ?? false;

    const sharedTechnologies = [...entry.technologies].filter((tech) => requestTechnologies.has(tech));
    const concreteEntity = sharedTechnologies.some((tech) => !GENERIC_TECHS.has(tech));

    if (!boosted) {
      if (requestedLanguage && entry.languages.size > 0 && !entry.languages.has(requestedLanguage)) continue;
      // When both sides name concrete products, they must overlap. This blocks cross-library matches
      // (axios request vs undici fix, ajv vs zod) before scoring.
      const requestConcrete = [...requestTechnologies].filter((tech) => !GENERIC_TECHS.has(tech));
      const candidateConcrete = [...entry.technologies].filter((tech) => !GENERIC_TECHS.has(tech));
      if (requestConcrete.length > 0 && candidateConcrete.length > 0 && sharedTechnologies.length === 0) continue;
    }

    const sharedFamilies = [...entry.families].filter((family) => requestFamilies.has(family));
    const sharedSpecific: Array<{ token: string; weight: number }> = [];
    let sharedTokenCount = 0;
    for (const token of requestTokens) {
      if (!entry.tokens.has(token)) continue;
      sharedTokenCount++;
      if (TECH_WORDS.has(token)) continue;
      const weight = idf(token);
      if (weight >= 2.2) sharedSpecific.push({ token, weight });
    }
    const specificScore = sharedSpecific.reduce((sum, item) => sum + item.weight, 0);
    const familyCount = sharedFamilies.length;
    // Title overlap breaks ties between sibling fixes from the same library: the fix whose headline
    // describes the request's concrete mechanism wins over a neighbour that only shares the product.
    let titleScore = 0;
    for (const token of requestTokens) {
      if (!entry.titleTokens.has(token) || TECH_WORDS.has(token)) continue;
      const weight = idf(token);
      if (weight >= 2.2) titleScore += weight;
    }

    const entityScore = concreteEntity ? 4 + Math.min(sharedTechnologies.length, 2) * 0.5 : 0;
    const technicalScore = entityScore + Math.min(specificScore, 40) * 0.5 + titleScore * 0.4 + Math.min(familyCount, 2) * 0.75;

    let accepted = false;
    if (boosted) {
      accepted = concreteEntity || familyCount >= 1 || sharedSpecific.length >= 1;
    } else if (concreteEntity) {
      // A concrete product/API match still needs an independent behavioral signal: a shared failure
      // family, a headline that describes the request's mechanism, or enough uniquely shared technical
      // vocabulary that generic words cannot supply.
      accepted = familyCount >= 1 || specificScore >= 12 || titleScore >= 8 ||
        (documentCount <= 3 && sharedTokenCount >= 3);
    } else {
      // No product anchor: require two shared behavior families and real token overlap (saved fixes and
      // local protections), or an overwhelming amount of uniquely shared vocabulary.
      accepted = (familyCount >= 2 && sharedTokenCount >= 3 && (specificScore >= 6 || documentCount <= 3)) ||
        specificScore >= 14;
    }
    if (!accepted) continue;

    scored.push({
      id: candidate.id,
      title: candidate.title,
      family: sharedFamilies[0] ?? [...entry.families][0] ?? "general",
      constraint: firstSentence(candidate.resolution),
      checkHint: candidate.verification.check,
      score: Number(technicalScore.toFixed(2)),
      technicalScore,
      familyCount,
    });
  }

  scored.sort((a, b) => b.technicalScore - a.technicalScore || a.id.localeCompare(b.id));
  // Only return constraints of comparable confidence to the best one. This keeps duplicate/backport
  // fixes for one defect while dropping sibling fixes that merely share a library or family.
  const topScore = scored[0]?.technicalScore ?? 0;
  const matched = scored
    .filter((item) => item.technicalScore >= topScore - 0.75)
    .slice(0, Math.max(0, maxConstraints))
    .map(({ technicalScore: _technicalScore, familyCount: _familyCount, ...item }) => item);
  return { matched, promptInjection: formatPromptInjection(matched) };
}

/** Lists non-rejected, non-unresolved lock entries whose watched paths were changed. */
export function detectProtectedCapabilityChanges(
  changedPaths: readonly string[],
  lock: ImmunityLockV2,
): Array<{ digest: string; matchedPaths: string[]; state: ImmunityState }> {
  const changed = new Set(changedPaths);
  if (changed.size === 0) return [];
  return lock.vaccines.flatMap((entry) => {
    if (entry.state === "rejected" || entry.state === "unresolved") return [];
    const matchedPaths = entry.watchPaths.filter((path) => changed.has(path));
    return matchedPaths.length > 0 ? [{ digest: entry.digest, matchedPaths, state: entry.state }] : [];
  });
}
