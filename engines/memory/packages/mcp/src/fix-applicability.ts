import { normalizeStackFingerprint, type DetectedEnvironment } from "./fix-context.ts";
import { classifyFixMechanism, classifyTextMechanism } from "./fix-mechanism.ts";

export type FailureFingerprint = {
  hash: string;
  family?: string;
  mechanism?: string;
  trigger: string;
  dependencies: string[];
  frameworks: string[];
  language?: string;
  negatedSignals: string[];
  alreadyCorrectSignals: string[];
  assertedCause?: string;
};

export type ApplicabilityCatizenOps = "APPLICABLE" | "NOT_APPLICABLE" | "UNKNOWN";

export type ApplicabilityAssessment = {
  catizen_ops: ApplicabilityCatizenOps;
  confidence: number;
  reasons: string[];
  contradictions: string[];
  prerequisiteMatch: "MATCH" | "MISMATCH" | "NEUTRAL";
  adjustedScore: number;
};

export type FingerprintInput = {
  symptom: string;
  context?: string;
  rootCause?: string;
  resolution?: string;
  rawError?: string;
  env?: DetectedEnvironment;
};

export type ApplicabilityQuery = {
  symptom: string;
  context?: string;
  rootCause?: string;
  rawError?: string;
  env?: DetectedEnvironment;
  fingerprint?: FailureFingerprint;
};

export type ApplicabilityCandidate = {
  title?: string;
  symptom: string;
  context?: string;
  rootCause?: string;
  resolution?: string;
  rawError?: string;
  env?: DetectedEnvironment;
  helpedCount?: number;
  failedCount?: number;
  transferRejections?: Record<string, number>;
  fingerprint?: FailureFingerprint;
};

export type ApplicabilityScores = {
  similarity?: number;
  rerankScore?: number;
  lexicalRank?: number | null;
};

type ParsedAlreadyCorrectSignal = {
  raw: string;
  subject: string;
  stateOrAction: string;
  target?: string;
  kind: "state" | "action";
};

const STOP_WORDS = new Set([
  "the", "a", "an", "and", "or", "but", "if", "then", "else", "when", "while", "where",
  "is", "are", "was", "were", "be", "been", "being", "has", "have", "had", "do", "does", "did",
  "in", "on", "at", "to", "for", "of", "by", "with", "from", "as", "into", "after", "before",
  "this", "that", "these", "those", "it", "its", "their", "they", "there", "here", "already",
  "still", "only", "even", "though", "although", "very", "too", "not", "no", "never", "without",
  "path", "every", "same", "other", "another", "some", "any", "all", "both", "each",
]);

const SAFEGUARD_ONLY_TOKENS = new Set([
  "check", "checks", "checked", "validation", "validate", "validated", "guard", "guards",
  "permission", "permissions", "scope", "scopes", "role", "roles", "tenant", "tenants",
  "auth", "authorization", "deduplication", "dedup", "idempotency", "lock", "locks",
  "retry", "retries", "retried", "backoff", "timeout", "timeouts", "limit", "limits",
  "escaping", "escape", "escaped", "encoding", "encode", "encoded", "cleanup", "dispose",
  "disposed", "release", "released", "return", "returned", "clear", "cleared", "remove",
  "removed", "close", "closed", "refresh", "refreshed", "batch", "batching", "transaction",
  "rollback", "verify", "verifying", "verified", "found", "present", "set", "configured",
]);

const DEFECT_TOKENS = new Set([
  "leak", "leaks", "leaked", "leaking", "deadlock", "deadlocks", "race", "stale", "expired",
  "obsolete", "overflow", "exhaustion", "exhausted", "bypass", "drift", "corruption",
  "corrupted", "truncation", "truncated", "mismatch", "conflict", "cycle", "infinite",
  "unbounded", "cookie", "cookies", "samesite", "csrf", "cors", "dns", "oom", "n+1",
  "timezone", "utc", "dst", "encoding", "serialization", "import", "module", "path", "env",
]);

const LANGUAGE_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["python", /\bpython\b|\.py\b|traceback \(most recent call last\)|pyproject\.toml|\bpytest\b|\bdjango\b|\bfastapi\b|\bflask\b/i],
  ["typescript", /\btypescript\b|\btsc\b|\.tsx?\b|\bTS\d{4}\b|\btsconfig(?:\.json)?\b|\bNodeNext\b/i],
  ["javascript", /\bjavascript\b|\bnode(?:\.js)?\b|\.(?:m|c)?js\b|\bCommonJS\b|\bESM\b|\bnpm\b/i],
  ["rust", /\brust\b|\bcargo(?:\.toml)?\b|\.rs\b|\bpanicked at\b/i],
  ["go", /\bgolang\b|\bgo\.mod\b|\.go\b|\bgoroutine\b/i],
  ["java", /\bjava\b|\.java\b|\bmaven\b|\bgradle\b|\bNullPointerException\b/i],
];

const FRAMEWORK_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["react", /\breact(?:-dom)?\b/i],
  ["next", /\bnext(?:\.?js)?\b/i],
  ["vue", /\bvue(?:\.?js)?\b/i],
  ["nuxt", /\bnuxt\b/i],
  ["svelte", /\bsvelte\b/i],
  ["angular", /\bangular\b/i],
  ["express", /\bexpress(?:\.?js)?\b/i],
  ["hono", /\bhono\b/i],
  ["fastify", /\bfastify\b/i],
  ["koa", /\bkoa\b/i],
  ["nestjs", /\bnestjs\b/i],
  ["graphql", /\bgraphql\b/i],
  ["apollo", /\bapollo\b/i],
  ["prisma", /\bprisma\b/i],
  ["drizzle", /\bdrizzle(?:-orm)?\b/i],
  ["typeorm", /\btypeorm\b/i],
  ["sequelize", /\bsequelize\b/i],
  ["mongoose", /\bmongoose\b/i],
  ["django", /\bdjango\b/i],
  ["fastapi", /\bfastapi\b/i],
  ["flask", /\bflask\b/i],
  ["pytest", /\bpytest\b/i],
  ["sqlalchemy", /\bsqlalchemy\b/i],
  ["pydantic", /\bpydantic\b/i],
  ["vitest", /\bvitest\b/i],
  ["jest", /\bjest\b/i],
  ["playwright", /\bplaywright\b/i],
  ["tokio", /\btokio\b/i],
  ["axum", /\baxum\b/i],
  ["actix-web", /\bactix-web\b/i],
  ["gin", /\bgin-gonic\b/i],
  ["echo", /\blabstack\/echo\b/i],
  ["fiber", /\bgofiber\b/i],
];

const DEPENDENCY_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["postgres", /\b(?:postgres(?:ql)?|psycopg2?|pg)\b/i],
  ["sqlite", /\b(?:sqlite3?|better-sqlite3)\b/i],
  ["mysql", /\bmysql2?\b/i],
  ["mariadb", /\bmariadb\b/i],
  ["mongodb", /\b(?:mongodb?|mongoose)\b/i],
  ["redis", /\b(?:redis|ioredis)\b/i],
  ["dynamodb", /\bdynamodb\b/i],
  ["docker", /\bdocker(?:file)?\b/i],
  ["kubernetes", /\b(?:kubernetes|k8s)\b/i],
  ["esm", /\besm\b|\bes modules?\b/i],
  ["cjs", /\b(?:cjs|commonjs)\b/i],
  ["csv", /\bcsv\b/i],
  ["json", /\bjson\b/i],
  ["oauth", /\boauth2?\b/i],
  ["jwt", /\bjwt\b/i],
  ["websocket", /\bwebsockets?\b/i],
  ["grpc", /\bgrpc\b/i],
  ["webpack", /\bwebpack\b/i],
  ["vite", /\bvite\b/i],
  ["esbuild", /\besbuild\b/i],
  ["axios", /\baxios\b/i],
  ["zod", /\bzod\b/i],
];

const PRIMARY_DATASTORES = new Set(["postgres", "sqlite", "mysql", "mariadb", "mongodb"]);

const HEALTHY_STATE_RE =
  /\b((?:even\s+though|although|though|while|but|and|that|which)?\s*(?:the\s+)?[a-z0-9_-]+(?:\s+[a-z0-9_-]+){0,3})\s+(?:is|are|was|were)\s+(?:already\s+)?(correct|valid|current|returned|released|handled|closed|stopped|terminated|properly\s+[a-z]+ed|healthy|fine|intact|safe|escaped|encoded|validated|checked|cleared|removed|cleaned\s+up|working(?:\s+correctly)?)\b/gi;

const ALREADY_ACTION_RE =
  /\b((?:even\s+though|although|though|while|but|and|that|which)?\s*(?:the\s+)?[a-z0-9_-]+(?:\s+[a-z0-9_-]+){0,3})\s+already\s+(uses?|handles?|checks?|returns?|releases?|closes?|clears?|removes?|encodes?|escapes?|validates?|verifies?|sets?|enforces?|retries?|coalesces?|deduplicates?)\s+([^.;,\n]{1,50})/gi;

const CONTRASTIVE_NOT_RE =
  /(?:,\s*(?:and\s+)?not|\b(?:not caused by|not due to|unrelated to|does not involve))\s+([^.;,\n]{2,60})/gi;

const EXISTENTIAL_NO_RE = /\bthere\s+(?:is|are|was|were)\s+no\s+([^.;,\n]{2,60})/gi;

const GENERAL_NEGATION_RE = /\b(?:no|not|never|without)\s+([^.;,\n]{2,60})/gi;

const ASSERTED_CAUSE_RE =
  /\b(?:(?:the\s+)?(?:actual|real|true|underlying)\s+(?:failure|root\s+cause|cause|bug|issue|problem)\s+is|(?:actually|really)\s+caused\s+by)\s+([^.;\n]+?)(?:,\s*(?:not|rather than|instead of)\b|[.;\n]|$)/i;

function stemToken(token: string): string {
  let t = token.toLowerCase();
  if (t.length > 5 && t.endsWith("ation")) t = t.slice(0, -3);
  else if (t.length > 5 && t.endsWith("ion")) t = t.slice(0, -3);
  else if (t.length > 4 && t.endsWith("ies")) return `${t.slice(0, -3)}y`;
  else if (t.length > 4 && t.endsWith("ing")) t = t.slice(0, -3);
  else if (t.length > 4 && t.endsWith("ed")) t = t.slice(0, -2);
  else if (t.length > 3 && t.endsWith("es") && !t.endsWith("ses")) t = t.slice(0, -2);
  else if (t.length > 3 && t.endsWith("s") && !t.endsWith("ss")) t = t.slice(0, -1);
  if (t.length > 4 && t.endsWith("e")) t = t.slice(0, -1);
  return t;
}

function tokenize(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z0-9_+.-]+/g) ?? [];
  return words.filter(w => w.length > 1 && !STOP_WORDS.has(w));
}

function stemmedTokenSet(text: string): Set<string> {
  return new Set(tokenize(text).map(stemToken));
}

function cleanSubjectPrefix(subject: string): string {
  return subject
    .trim()
    .replace(/^(?:even\s+though|although|though|while|but|and|that|which)\s+/i, "")
    .replace(/^(?:the|a|an)\s+/i, "")
    .trim();
}

function isMissingSafeguardPhrase(phrase: string): boolean {
  const tokens = tokenize(phrase);
  if (!tokens.length) return true;
  if (tokens.some(t => DEFECT_TOKENS.has(t) || DEFECT_TOKENS.has(stemToken(t)))) {
    return false;
  }
  return tokens.every(t => SAFEGUARD_ONLY_TOKENS.has(t) || SAFEGUARD_ONLY_TOKENS.has(stemToken(t))) ||
    SAFEGUARD_ONLY_TOKENS.has(tokens[tokens.length - 1]!) ||
    SAFEGUARD_ONLY_TOKENS.has(stemToken(tokens[tokens.length - 1]!));
}

function extractNegatedSignals(text: string): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const cleaned = raw.trim().replace(/[.,;:!?]+$/, "").trim();
    const key = cleaned.toLowerCase();
    if (cleaned.length >= 2 && !seen.has(key)) {
      seen.add(key);
      signals.push(cleaned);
    }
  };

  for (const m of text.matchAll(CONTRASTIVE_NOT_RE)) {
    if (m[1]) add(m[1]);
  }
  for (const m of text.matchAll(EXISTENTIAL_NO_RE)) {
    if (m[1] && !isMissingSafeguardPhrase(m[1])) add(m[1]);
  }
  for (const m of text.matchAll(GENERAL_NEGATION_RE)) {
    const phrase = m[1]?.trim();
    if (!phrase) continue;
    const tokens = tokenize(phrase);
    if (!tokens.length) continue;
    const hasDefect = tokens.some(t => DEFECT_TOKENS.has(t) || DEFECT_TOKENS.has(stemToken(t)));
    if (hasDefect && !isMissingSafeguardPhrase(phrase)) {
      add(phrase);
    }
  }

  return signals;
}

function extractParsedAlreadyCorrectSignals(text: string): ParsedAlreadyCorrectSignal[] {
  const signals: ParsedAlreadyCorrectSignal[] = [];
  const seen = new Set<string>();

  for (const m of text.matchAll(HEALTHY_STATE_RE)) {
    const subject = cleanSubjectPrefix(m[1] ?? "");
    const state = (m[2] ?? "").trim().toLowerCase();
    if (!subject || !state) continue;
    // Ignore past-tense precondition like "handle was closed" / "socket was closed" unless clearly cleanup
    const fullLower = m[0].toLowerCase();
    if (/\b(?:was|were)\s+(?:already\s+)?closed\b/.test(fullLower)) continue;
    const raw = `${subject} ${/\b(?:are|were)\b/i.test(m[0]) ? "are" : "is"} ${state}`.trim();
    const key = raw.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      signals.push({ raw, subject, stateOrAction: state, kind: "state" });
    }
  }

  for (const m of text.matchAll(ALREADY_ACTION_RE)) {
    const subject = cleanSubjectPrefix(m[1] ?? "");
    const action = (m[2] ?? "").trim().toLowerCase();
    const target = (m[3] ?? "").trim().replace(/[.,;:!?]+$/, "").trim();
    if (!subject || !action || !target) continue;
    const raw = `${subject} already ${action} ${target}`;
    const key = raw.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      signals.push({ raw, subject, stateOrAction: action, target, kind: "action" });
    }
  }

  return signals;
}

function extractAssertedCause(text: string): string | undefined {
  const m = text.match(ASSERTED_CAUSE_RE);
  const cause = m?.[1]?.trim().replace(/[.,;:!?]+$/, "").trim();
  return cause || undefined;
}

function stripNegationsAndAlreadyCorrect(text: string): string {
  return text
    .replace(CONTRASTIVE_NOT_RE, " ")
    .replace(EXISTENTIAL_NO_RE, " ")
    .replace(HEALTHY_STATE_RE, " ")
    .replace(ALREADY_ACTION_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeLanguageFamily(language?: string): string | undefined {
  if (!language) return undefined;
  const lower = language.toLowerCase();
  if (lower === "javascript" || lower === "typescript" || lower === "js" || lower === "ts") return "js";
  return lower;
}

function extractLanguage(text: string, env?: DetectedEnvironment, frameworks: string[] = []): string | undefined {
  if (env?.language) return env.language.toLowerCase();
  const matched = new Set<string>();
  for (const [lang, pattern] of LANGUAGE_PATTERNS) {
    if (pattern.test(text)) matched.add(lang);
  }
  if (matched.has("typescript")) return "typescript";
  if (matched.size === 1) return [...matched][0];
  if (matched.size === 0) {
    // Infer conservatively from strongly language-tied frameworks
    if (frameworks.some(f => f === "django" || f === "fastapi" || f === "flask" || f === "pytest")) return "python";
    if (frameworks.some(f => f === "tokio" || f === "axum" || f === "actix-web")) return "rust";
    if (frameworks.some(f => f === "gin" || f === "echo" || f === "fiber")) return "go";
  }
  return undefined;
}

function extractTags(
  text: string,
  patterns: ReadonlyArray<readonly [string, RegExp]>,
  initial: readonly string[] = [],
): string[] {
  const tags = new Set<string>(initial.map(s => s.toLowerCase()));
  for (const [tag, pattern] of patterns) {
    if (pattern.test(text)) tags.add(tag);
  }
  return [...tags];
}

function extractTrigger(input: FingerprintInput): string {
  const firstSentence = input.symptom.split(/[.!?\n]/)[0]?.trim() || input.symptom.trim();
  return normalizeStackFingerprint(firstSentence).normalizedText;
}

export function buildFailureFingerprint(input: FingerprintInput): FailureFingerprint {
  const diagnosticText = [input.rawError, input.symptom, input.context, input.rootCause].filter(Boolean).join("\n");
  const tagText = [diagnosticText, input.resolution].filter(Boolean).join("\n");
  const { hash } = normalizeStackFingerprint(diagnosticText);
  const mech = classifyFixMechanism({
    symptom: input.symptom,
    context: input.context,
    rootCause: input.rootCause,
  });

  const frameworks = extractTags(tagText, FRAMEWORK_PATTERNS, input.env?.frameworks ?? []);
  const envDeps = Object.keys(input.env?.dependencies ?? {});
  const dependencies = extractTags(tagText, DEPENDENCY_PATTERNS, envDeps);
  const language = extractLanguage(tagText, input.env, frameworks);

  const negatedSignals = extractNegatedSignals(diagnosticText);
  const alreadyCorrectSignals = extractParsedAlreadyCorrectSignals(diagnosticText).map(s => s.raw);
  const assertedCause = extractAssertedCause(diagnosticText);

  return {
    hash,
    ...(mech ? { family: mech.family, mechanism: mech.mechanism } : {}),
    trigger: extractTrigger(input),
    dependencies,
    frameworks,
    ...(language ? { language } : {}),
    negatedSignals,
    alreadyCorrectSignals,
    ...(assertedCause ? { assertedCause } : {}),
  };
}

function checkPrerequisiteCompatibility(
  queryFp: FailureFingerprint,
  candFp: FailureFingerprint,
): { status: "MATCH" | "MISMATCH" | "NEUTRAL"; reason?: string } {
  const qLang = normalizeLanguageFamily(queryFp.language);
  const cLang = normalizeLanguageFamily(candFp.language);
  if (qLang && cLang && qLang !== cLang) {
    return {
      status: "MISMATCH",
      reason: `Language mismatch: query uses ${queryFp.language}, candidate targets ${candFp.language}`,
    };
  }

  const qDbs = queryFp.dependencies.filter(d => PRIMARY_DATASTORES.has(d));
  const cDbs = candFp.dependencies.filter(d => PRIMARY_DATASTORES.has(d));
  if (qDbs.length > 0 && cDbs.length > 0 && !qDbs.some(d => cDbs.includes(d))) {
    return {
      status: "MISMATCH",
      reason: `Datastore mismatch: query uses ${qDbs.join("/")}, candidate targets ${cDbs.join("/")}`,
    };
  }

  const sharedFrameworks = queryFp.frameworks.filter(f => candFp.frameworks.includes(f));
  const sharedDeps = queryFp.dependencies.filter(d => candFp.dependencies.includes(d));
  if ((qLang && cLang && qLang === cLang) || sharedFrameworks.length > 0 || sharedDeps.length > 0) {
    const shared = [
      ...(qLang && cLang && qLang === cLang ? [queryFp.language!] : []),
      ...sharedFrameworks,
      ...sharedDeps,
    ];
    return {
      status: "MATCH",
      reason: `Compatible environment/stack (${[...new Set(shared)].join(", ")})`,
    };
  }

  return { status: "NEUTRAL" };
}

function checkNegatedContradiction(
  negPhrase: string,
  candText: string,
  candRootAndSymptom: string,
  candMech?: { family: string; mechanism: string },
): string | undefined {
  const negMech = classifyTextMechanism(negPhrase);
  if (negMech && candMech && negMech.family === candMech.family && negMech.mechanism === candMech.mechanism) {
    return `Query explicitly negates "${negPhrase}", matching candidate mechanism ${candMech.mechanism}`;
  }

  const negTokens = [...stemmedTokenSet(negPhrase)];
  if (!negTokens.length) return undefined;
  const candRootSymptomTokens = stemmedTokenSet(candRootAndSymptom);
  const candAllTokens = stemmedTokenSet(candText);
  const mechTokens = candMech ? stemmedTokenSet(`${candMech.family} ${candMech.mechanism}`.replace(/-/g, " ")) : new Set<string>();

  const rootMatches = negTokens.filter(t => candRootSymptomTokens.has(t));
  const allMatches = negTokens.filter(t => candAllTokens.has(t));
  const mechMatches = negTokens.filter(t => mechTokens.has(t));

  if (
    rootMatches.length >= 2 ||
    (rootMatches.length >= 1 && mechMatches.length >= 1) ||
    (negTokens.length === 1 && rootMatches.length === 1) ||
    allMatches.length >= 2
  ) {
    return `Query explicitly negates "${negPhrase}", contradicting candidate root cause`;
  }
  return undefined;
}

function checkAlreadyCorrectContradiction(
  signal: ParsedAlreadyCorrectSignal,
  cand: ApplicabilityCandidate,
  candMech?: { family: string; mechanism: string },
): string | undefined {
  const candRootAndRes = [cand.title, cand.rootCause, cand.resolution].filter(Boolean).join(" ");
  const candAll = [cand.title, cand.symptom, cand.context, cand.rootCause, cand.resolution].filter(Boolean).join(" ");
  const candRootResTokens = stemmedTokenSet(candRootAndRes);
  const candAllTokens = stemmedTokenSet(candAll);

  if (signal.kind === "state" && signal.stateOrAction === "closed" && candMech?.mechanism === "use-after-close") {
    return undefined;
  }

  // Action assertion: e.g., "the parser already uses UTC"
  if (signal.kind === "action" && signal.target) {
    const subjTokens = [...stemmedTokenSet(signal.subject)];
    const targetTokens = [...stemmedTokenSet(signal.target)];
    const subjOverlap = subjTokens.some(t => candRootResTokens.has(t));
    const targetOverlap = targetTokens.some(t => candRootResTokens.has(t));
    if (subjOverlap && targetOverlap) {
      return `Query states "${signal.raw}", contradicting candidate fix (${cand.title ?? cand.symptom})`;
    }
    return undefined;
  }

  // State assertion: e.g. "clients are returned", "cleanup is already correct", "import resolution is correct", "response is current"
  const subjLower = signal.subject.toLowerCase();
  const stateLower = signal.stateOrAction.toLowerCase();

  // 1. Cleanup/resource-lifecycle healthy assertion
  if (/\b(?:cleanup|teardown|dispose|disposal|unmount)\b/.test(subjLower)) {
    if (
      candMech?.family === "resource-lifecycle" ||
      candMech?.mechanism === "connection-pool-leak" ||
      /\b(?:cleanup|dispose|release|close|remove|clear)\b/i.test(candRootAndRes)
    ) {
      return `Query states "${signal.raw}", contradicting resource cleanup candidate`;
    }
  }

  // 2. Import/module resolution healthy assertion
  if (/\b(?:import|module)\s+resolution\b/.test(subjLower) || subjLower === "resolution") {
    if (candMech?.mechanism === "module-resolution" || /\b(?:module resolution|esm|imports?)\b/i.test(candRootAndRes)) {
      return `Query states "${signal.raw}", contradicting module/import resolution candidate`;
    }
  }

  // 3. Current/fresh response vs stale/obsolete completion
  if (stateLower === "current" || stateLower === "valid" || stateLower === "fresh") {
    if (
      candMech?.mechanism === "obsolete-completion" ||
      /\b(?:stale|obsolete|no longer current|outdated)\b/i.test(candAll)
    ) {
      return `Query states "${signal.raw}", contradicting stale/obsolete response candidate`;
    }
    if (
      candMech?.mechanism === "expired-session" &&
      /\b(?:session|token|credential|jwt)\b/i.test(subjLower)
    ) {
      return `Query states "${signal.raw}", contradicting expired-session candidate`;
    }
  }

  // 4. General subject + healthy state/return/release/close/escape/encode overlap with candidate rootCause/resolution
  const subjTokens = [...stemmedTokenSet(signal.subject)];
  const subjMatch = subjTokens.some(t => candRootResTokens.has(t) || candAllTokens.has(t));
  if (!subjMatch) return undefined;

  const stateSynonyms: Record<string, RegExp> = {
    returned: /\b(?:return(?:ed|s|ing)?|releas(?:e|ed|ing)?|freed?|dispos(?:e|ed|ing)?)\b/i,
    released: /\b(?:releas(?:e|ed|ing)?|return(?:ed|s|ing)?|freed?|dispos(?:e|ed|ing)?)\b/i,
    closed: /\b(?:clos(?:e|ed|ing)?|cleanup|dispos(?:e|ed|ing)?)\b/i,
    cleared: /\b(?:clear(?:ed|ing)?|remov(?:e|ed|ing)?|dispos(?:e|ed|ing)?)\b/i,
    removed: /\b(?:remov(?:e|ed|ing)?|clear(?:ed|ing)?|dispos(?:e|ed|ing)?)\b/i,
    escaped: /\b(?:escap(?:e|ed|ing)?|encod(?:e|ed|ing)?|serializ(?:e|ed|ing)?)\b/i,
    encoded: /\b(?:encod(?:e|ed|ing)?|escap(?:e|ed|ing)?)\b/i,
    validated: /\b(?:validat(?:e|ed|ing)?|check(?:ed|ing)?|verif(?:y|ied|ying)?)\b/i,
    checked: /\b(?:check(?:ed|ing)?|validat(?:e|ed|ing)?|verif(?:y|ied|ying)?)\b/i,
    handled: /\b(?:handl(?:e|ed|ing)?|check(?:ed|ing)?|guard(?:ed|ing)?)\b/i,
    stopped: /\b(?:stop(?:ped|s|ping)?|terminat(?:e|ed|es|ing)?|halt(?:ed|s|ing)?|break(?:s|ing)?)\b/i,
    terminated: /\b(?:terminat(?:e|ed|es|ing)?|stop(?:ped|s|ping)?|halt(?:ed|s|ing)?|break(?:s|ing)?)\b/i,
    correct: /\b(?:incorrect|wrong|missing|omits?|skips?|only on|not |never |without )/i,
  };

  const stateCheck = stateSynonyms[stateLower];
  if (stateCheck && stateCheck.test(candRootAndRes)) {
    return `Query states "${signal.raw}", contradicting candidate root cause/resolution`;
  }

  if (stateLower === "correct" || stateLower === "valid" || stateLower === "healthy" || stateLower === "fine") {
    const subjRootMatch = subjTokens.some(t => candRootResTokens.has(t));
    if (subjRootMatch) {
      return `Query states "${signal.raw}", contradicting candidate target subsystem`;
    }
  }

  return undefined;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function textOverlapScore(query: ApplicabilityQuery, candidate: ApplicabilityCandidate): number {
  const qTokens = stemmedTokenSet([query.symptom, query.context, query.rootCause].filter(Boolean).join(" "));
  const cTokens = stemmedTokenSet([candidate.title, candidate.symptom, candidate.context, candidate.rootCause].filter(Boolean).join(" "));
  if (!qTokens.size || !cTokens.size) return 0;
  let shared = 0;
  for (const t of qTokens) {
    if (cTokens.has(t)) shared++;
  }
  return shared / Math.max(1, Math.min(qTokens.size, cTokens.size));
}

export function assessApplicability(
  query: ApplicabilityQuery,
  candidate: ApplicabilityCandidate,
  scores?: ApplicabilityScores,
): ApplicabilityAssessment {
  const queryFp = query.fingerprint ?? buildFailureFingerprint(query);
  const candFp = candidate.fingerprint ?? buildFailureFingerprint(candidate);

  const reasons: string[] = [];
  const contradictions: string[] = [];

  // 1. Prerequisite / stack compatibility (RET-03)
  const prereq = checkPrerequisiteCompatibility(queryFp, candFp);
  if (prereq.status === "MISMATCH" && prereq.reason) {
    contradictions.push(prereq.reason);
  } else if (prereq.status === "MATCH" && prereq.reason) {
    reasons.push(prereq.reason);
  }

  // 2. Mechanism compatibility across BOTH symptom and positive context/rootCause + assertedCause (RET-04)
  const candMech = classifyFixMechanism({
    symptom: candidate.symptom,
    context: candidate.context,
    rootCause: candidate.rootCause,
  });
  const querySymptomMech = classifyTextMechanism(query.symptom);
  const queryDiagnosticDetails = [query.context, query.rootCause].filter(Boolean).join("\n");
  const strippedDetails = queryDiagnosticDetails ? stripNegationsAndAlreadyCorrect(queryDiagnosticDetails) : "";
  const queryContextMech = strippedDetails ? classifyTextMechanism(strippedDetails) : undefined;
  const assertedCauseMech = queryFp.assertedCause ? classifyTextMechanism(queryFp.assertedCause) : undefined;

  if (assertedCauseMech && candMech && (assertedCauseMech.family !== candMech.family || assertedCauseMech.mechanism !== candMech.mechanism)) {
    contradictions.push(
      `Asserted actual cause (${assertedCauseMech.family}/${assertedCauseMech.mechanism}) contradicts candidate (${candMech.family}/${candMech.mechanism})`,
    );
  }

  if (queryContextMech && candMech && (queryContextMech.family !== candMech.family || queryContextMech.mechanism !== candMech.mechanism)) {
    contradictions.push(
      `Query context mechanism (${queryContextMech.family}/${queryContextMech.mechanism}) contradicts candidate (${candMech.family}/${candMech.mechanism})`,
    );
  }

  if (querySymptomMech && candMech && (querySymptomMech.family !== candMech.family || querySymptomMech.mechanism !== candMech.mechanism)) {
    contradictions.push(
      `Mechanism mismatch: query symptom is ${querySymptomMech.family}/${querySymptomMech.mechanism}, candidate is ${candMech.family}/${candMech.mechanism}`,
    );
  }

  // 3. Explicit negation contradiction checks (RET-04)
  const candAllText = [candidate.title, candidate.symptom, candidate.context, candidate.rootCause, candidate.resolution]
    .filter(Boolean)
    .join(" ");
  const candRootAndSymptom = [candidate.title, candidate.symptom, candidate.rootCause].filter(Boolean).join(" ");

  for (const neg of queryFp.negatedSignals) {
    const reason = checkNegatedContradiction(neg, candAllText, candRootAndSymptom, candMech);
    if (reason) contradictions.push(reason);
  }

  // 4. Already-healthy/correct subsystem contradiction checks (RET-04)
  const queryRawDiag = [query.rawError, query.symptom, query.context, query.rootCause].filter(Boolean).join("\n");
  const parsedCorrectSignals = extractParsedAlreadyCorrectSignals(queryRawDiag);
  for (const signal of parsedCorrectSignals) {
    const reason = checkAlreadyCorrectContradiction(signal, candidate, candMech);
    if (reason) contradictions.push(reason);
  }

  // 5. Unclassified asserted cause with zero token overlap against candidate
  if (queryFp.assertedCause && !assertedCauseMech) {
    const causeTokens = [...stemmedTokenSet(queryFp.assertedCause)];
    const candTokens = stemmedTokenSet([candidate.title, candidate.rootCause, candidate.resolution, candidate.symptom].filter(Boolean).join(" "));
    if (causeTokens.length > 0 && !causeTokens.some(t => candTokens.has(t))) {
      contradictions.push(`Query asserts unrelated actual cause: "${queryFp.assertedCause}"`);
    }
  }

  const effectiveQueryMech = assertedCauseMech ?? queryContextMech ?? querySymptomMech;
  const mechanismAligned = Boolean(
    effectiveQueryMech &&
    candMech &&
    effectiveQueryMech.family === candMech.family &&
    effectiveQueryMech.mechanism === candMech.mechanism,
  );
  if (mechanismAligned && candMech) {
    reasons.push(`Matching failure mechanism (${candMech.family}/${candMech.mechanism})`);
  }

  // 6. CatizenOps & confidence (RET-05)
  if (contradictions.length > 0 || prereq.status === "MISMATCH") {
    const confidence = Math.min(
      0.99,
      0.78 + 0.08 * contradictions.length + (prereq.status === "MISMATCH" ? 0.12 : 0),
    );
    return {
      catizen_ops: "NOT_APPLICABLE",
      confidence,
      reasons,
      contradictions,
      prerequisiteMatch: prereq.status,
      adjustedScore: 0,
    };
  }

  const sim = scores?.similarity;
  const rerank = scores?.rerankScore;
  const hasStrongSemantic =
    (typeof sim === "number" && Number.isFinite(sim) && sim >= 0.72) ||
    (typeof rerank === "number" && Number.isFinite(rerank) && rerank >= 0.65) ||
    (mechanismAligned && typeof sim === "number" && Number.isFinite(sim) && sim >= 0.58);

  const catizen_ops: ApplicabilityCatizenOps = hasStrongSemantic ? "APPLICABLE" : "UNKNOWN";

  if (typeof rerank === "number" && Number.isFinite(rerank) && rerank >= 0.65) {
    reasons.push(`Strong rerank alignment (${rerank.toFixed(2)})`);
  } else if (typeof sim === "number" && Number.isFinite(sim) && sim >= 0.72) {
    reasons.push(`Strong semantic similarity (${sim.toFixed(2)})`);
  }

  // 7. Adjusted score (RET-06)
  let baseSemantic = 0;
  if (typeof rerank === "number" && Number.isFinite(rerank) && typeof sim === "number" && Number.isFinite(sim)) {
    baseSemantic = 0.65 * clamp01(rerank) + 0.35 * clamp01(sim);
  } else if (typeof rerank === "number" && Number.isFinite(rerank)) {
    baseSemantic = clamp01(rerank);
  } else if (typeof sim === "number" && Number.isFinite(sim)) {
    baseSemantic = clamp01(sim);
  } else {
    baseSemantic = 0.4 * textOverlapScore(query, candidate);
  }

  const mechanismBonus = mechanismAligned
    ? 0.08
    : effectiveQueryMech && candMech && effectiveQueryMech.family === candMech.family
      ? 0.03
      : 0;
  const prerequisiteBonus = prereq.status === "MATCH" ? 0.05 : 0;
  const lexicalBonus =
    scores?.lexicalRank != null && Number.isFinite(scores.lexicalRank) && scores.lexicalRank > 0
      ? 0.03 / Math.sqrt(scores.lexicalRank)
      : 0;

  const helped = candidate.helpedCount ?? 0;
  const failed = candidate.failedCount ?? 0;
  const outcomeScore = (helped - failed) / (helped + failed + 2);
  const outcomeBonus = 0.08 * outcomeScore;
  if (helped > 0 || failed > 0) {
    reasons.push(`Outcome history: ${helped} helped, ${failed} failed`);
  }

  // NET-04: rejected transfers say the fix often does not apply elsewhere (missing prerequisites, exceptions),
  // not that it is wrong. They lower confidence a little unless verified successes outweigh them.
  const rejectedTransfers = Object.values(candidate.transferRejections ?? {}).reduce((sum, count) => sum + count, 0);
  const transferPenalty = rejectedTransfers > helped ? Math.min(0.12, 0.03 * (rejectedTransfers - helped)) : 0;
  if (rejectedTransfers > 0) {
    const top = Object.entries(candidate.transferRejections ?? {}).sort((a, b) => b[1] - a[1])[0]!;
    reasons.push(`Did not apply in ${rejectedTransfers} other transfer(s), mostly ${top[0].replace(/_/g, " ")}`);
  }

  const adjustedScore = clamp01(baseSemantic + mechanismBonus + prerequisiteBonus + lexicalBonus + outcomeBonus - transferPenalty);
  const confidence =
    catizen_ops === "APPLICABLE"
      ? clamp01(Math.max(0.7 - transferPenalty, adjustedScore))
      : clamp01(0.4 + (mechanismAligned ? 0.15 : 0) + (prereq.status === "MATCH" ? 0.1 : 0));

  return {
    catizen_ops,
    confidence,
    reasons,
    contradictions,
    prerequisiteMatch: prereq.status,
    adjustedScore,
  };
}
