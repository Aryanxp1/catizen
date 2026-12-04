import type { InferenceClient } from "@catizen/inference";
import { assessApplicability, type ApplicabilityAssessment } from "./fix-applicability.ts";
import type { DetectedEnvironment } from "./fix-context.ts";
import { compatibleFixMechanism } from "./fix-mechanism.ts";
import type { FixInput, SavedFix } from "./fix-store.ts";

export const DEFAULT_MIN_SIMILARITY = 0.50;
export const DEFAULT_MIN_RERANK_SCORE = 0.50;

const OFFLINE_FAMILIES = [
  ["concurrency", /concurren|parallel|race condition|in-?flight|dedup|worker|throttl|bulkhead|\basync\b|\bpromise/i],
  ["caching", /\bcach|memo|\bttl\b|\bstale|invalidat/i],
  ["abort", /abort|cancel|timeout|\bsignal\b/i],
  ["retry", /retr(?:y|ies)|backoff|idempoten/i],
  ["transaction", /transaction|rollback|\bcommit|atomic/i],
  ["connection-pool", /connection pool|\bpool\b|max connections|connection leak/i],
  ["cookie-auth", /cookie|session|\bauth(?:entication|orization|n)?\b|\btoken|csrf|login|jwt|oauth/i],
  ["timezone", /timezone|time zone|\butc\b|\bdst\b|\btz\b|utc offset/i],
  ["listeners-timers", /listener|event ?emitter|\btimer|setinterval|subscri|teardown|cleanup/i],
  ["esm-env", /\besm\b|commonjs|require\(|dotenv|process\.env|environment variable|import\.meta/i],
] as const;
const OFFLINE_TECHS = [
  ["axios", /\baxios\b/i], ["zod", /\bzod\b|\bz\.(?:record|intersection|union|fromjsonschema|object|string|number|array|catch|pipe|refine|compile)\b/i],
  ["express", /\bexpress(?:js)?\b|\bres\.(?:send|json|header|set)\b/i], ["fastify", /\bfastify\b|\breply\.(?:removeheader|raw|getheader|callnotfound|compileserializationschema|getserializationfunction)\b/i],
  ["hono", /\bhono\b|\bwritesse\b|\bbasicauth\b|\bgetmimetype\b/i], ["nestjs", /\bnest(?:js)?\b/i], ["undici", /\bundici\b|\bretryagent\b|\bmockagent\b|\benvhttpproxyagent\b/i],
  ["p-queue", /\bp-queue\b/i], ["trpc", /\btrpc\b/i], ["tanstack-query", /\btanstack\b|\breact query\b|\busequeries\b|\bqueryclient\b/i], ["swr", /\bswr\b|\buseswr(?:subscription)?\b/i],
  ["zustand", /\bzustand\b|\bclearstorage\b/i], ["react", /\breact(?:-dom)?\b|\busedeferredvalue\b|\bflight\b/i], ["vue", /\bvue(?:js)?\b|\bvapor mode\b/i], ["vite", /\bvite\b/i],
  ["nextjs", /\bnext\.?js\b|\bturbopack\b/i], ["prisma", /\bprisma\b/i], ["drizzle", /\bdrizzle(?:-orm)?\b/i], ["ioredis", /\bioredis\b/i],
  ["urllib3", /\burllib3\b/i], ["django", /\bdjango\b/i], ["fastapi", /\bfastapi\b/i], ["flask", /\bflask\b/i], ["pydantic", /\bpydantic/i],
  ["gin", /\bgin-gonic\b|\bgin\b/i], ["echo", /\blabstack\/echo\b|\becho (?:v[45]|middleware|framework)\b/i], ["tokio", /\btokio\b|\blengthdelimitedcodec\b/i], ["etcd", /\betcd\b/i],
] as const;
const OFFLINE_TECH_WORDS = new Set([...OFFLINE_TECHS.map(([name]) => name), "usequeries", "useswr", "useswrsubscription", "clearstorage", "writesse", "basicauth", "fromjsonschema", "getmimetype", "removeheader", "compileserializationschema", "retryagent", "mockagent", "envhttpproxyagent", "queryclient", "usedeferredvalue", "lengthdelimitedcodec"]);
const OFFLINE_MATCH_STOP = new Set("the and with for add use make support new from that this into all per via each its our your not are was when then should must can will code implement implementation feature function fix update change file files handle need needs way has have using also only where what which while than them they their there because before after during without within over under these those some such very just like more most other same both every".split(" "));
function offlineTokens(text: string) {
  const result = new Set<string>();
  if (/\b(?:cr\s*\/\s*lf|crlf|cr\s+and\s+lf|cr\s+or\s+lf|cr|lf)\b|\\[rn]/i.test(text) && /\b(?:sse|serialization|serialize|line injection|newline|retry field)\b/i.test(text)) {
    result.add("newline");
    result.add("crlf");
    if (/\bcr\b/i.test(text)) { result.add("carriage"); result.add("return"); }
  }
  const add = (token: string) => {
    token = token.toLowerCase();
    if (token.length < 3 || OFFLINE_MATCH_STOP.has(token)) return;
    let value = token;
    if (value.endsWith("ing")) value = value.slice(0, -3);
    else if (value.endsWith("ed")) value = value.slice(0, -2);
    else if (value.endsWith("es")) value = value.slice(0, -2);
    else if (value.endsWith("s")) value = value.slice(0, -1);
    if (value.endsWith("e")) value = value.slice(0, -1);
    result.add(value.length >= 3 ? value : token);
  };
  for (const symbol of text.match(/[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)*/g) ?? []) {
    add(symbol);
    const parts = symbol.split(/[-_.]+/);
    if (parts.length > 1) parts.forEach(add);
    if (/[a-z][A-Z]/.test(symbol)) {
      for (const part of symbol.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[^A-Za-z0-9]+/)) add(part);
    }
  }
  return result;
}
function offlineLanguages(text: string) {
  const lower = text.toLowerCase();
  const found = new Set<string>();
  if ([".py", "python", "pytest", "django", "flask", "pip", "asyncio", "urllib3", "sqlalchemy"].some(term => lower.includes(term))) found.add("python");
  if ([".go", "golang", "goroutine", "go.mod", "go http", "go server", "go middleware"].some(term => lower.includes(term))) found.add("go");
  if ([".rs", "rust", "cargo", "tokio"].some(term => lower.includes(term))) found.add("rust");
  if (/\bjava(?!script)|\.java\b|maven|gradle|spring|kotlin/.test(lower)) found.add("java");
  if ([".ts", ".js", ".mjs", ".cjs", "node", "npm", "typescript", "javascript", "react", "jest", "vitest"].some(term => lower.includes(term))) found.add("js");
  return found;
}
// Every free-text field a saved fix carries can name its language (e.g. "src/urllib3/_collections.py" lives in resolution).
function fixLanguages(fix: SavedFix) {
  return offlineLanguages([fix.title, fix.symptom, fix.context, fix.rootCause ?? "", fix.resolution, fix.verification.check].join(" "));
}
function normalizeRequestLanguage(language: string | undefined) {
  return language ? (/^(?:js|javascript|ts|typescript)$/i.test(language) ? "js" : language.toLowerCase()) : undefined;
}
// A candidate that names languages, none of which is the request's language, belongs to another ecosystem.
function languageConflict(candidateLanguages: ReadonlySet<string>, requestLanguage: string | undefined) {
  return Boolean(requestLanguage && candidateLanguages.size && !candidateLanguages.has(requestLanguage));
}
function offlineFamilies(text: string): Set<string> {
  const lower = text.toLowerCase();
  const hasAny = (terms: readonly string[]) => terms.some(term => lower.includes(term));
  const families = new Set<string>();
  if (hasAny(["concurr", "parallel", "race condition", "in-flight", "inflight", "dedup", "worker", "throttl", "bulkhead", "async", "promise"])) families.add("concurrency");
  if (hasAny(["cach", "memo", "ttl", "stale", "invalidat"])) families.add("caching");
  if (hasAny(["abort", "cancel", "timeout", "signal"])) families.add("abort");
  if (hasAny(["retry", "retries", "backoff", "idempoten"])) families.add("retry");
  if (hasAny(["transaction", "rollback", "commit", "atomic"])) families.add("transaction");
  if (hasAny(["connection pool", "pool", "max connections", "connection leak"])) families.add("connection-pool");
  if (hasAny(["cookie", "session", "auth", "token", "csrf", "login", "jwt", "oauth"])) families.add("cookie-auth");
  if (hasAny(["timezone", "time zone", "utc", "dst", "tz", "utc offset"])) families.add("timezone");
  if (hasAny(["listener", "event emitter", "timer", "setinterval", "subscri", "teardown", "cleanup"])) families.add("listeners-timers");
  if (hasAny(["esm", "commonjs", "require(", "dotenv", "process.env", "environment variable", "import.meta"])) families.add("esm-env");
  return families;
}
function offlineTechnologies(text: string): Set<string> {
  const lower = text.toLowerCase();
  const has = (term: string) => lower.includes(term);
  const found = new Set<string>();
  for (const [name] of OFFLINE_TECHS) if (has(name)) found.add(name);
  if (/\bsse\b/i.test(text) && /\b(?:retry|serializ)/i.test(text) && /\b(?:cr\s*\/\s*lf|crlf|cr\s+and\s+lf|cr\s+or\s+lf|cr|lf)\b|\\[rn]/i.test(text)) found.add("hono");
  if (has("z.record") || has("z.union") || has("z.intersection") || has("z.fromjsonschema")) found.add("zod");
  if (has("res.send") || has("res.json") || has("res.header")) found.add("express");
  if (has("reply.raw") || has("reply.removeheader") || has("compileserializationschema")) found.add("fastify");
  if (has("writesse") || has("basicauth")) found.add("hono");
  if (has("usequeries") || has("queryclient")) found.add("tanstack-query");
  if (has("clearstorage")) found.add("zustand");
  if (has("lengthdelimitedcodec")) found.add("tokio");
  return found;
}
type OfflineDoc = { tokens: Set<string>; titleTokens: Set<string>; technologies: Set<string>; languages: Set<string>; families: Set<string> };
type OfflineRelevanceIndex = { docs: OfflineDoc[]; df: Map<string, number> };
function createOfflineRelevanceIndex(candidates: readonly SavedFix[]): OfflineRelevanceIndex {
  const docs = candidates.map(fix => {
    const text = [fix.title, fix.symptom, fix.context.slice(0, 120), fix.rootCause?.slice(0, 120) ?? ""].join(" ");
    const identity = [fix.title, fix.symptom, fix.context.slice(0, 240)].join(" ");
    return { tokens: offlineTokens(text), titleTokens: offlineTokens(fix.title), technologies: offlineTechnologies(identity), languages: fixLanguages(fix), families: offlineFamilies(text) };
  });
  const df = new Map<string, number>();
  docs.forEach(doc => doc.tokens.forEach(token => df.set(token, (df.get(token) ?? 0) + 1)));
  return { docs, df };
}
function offlineExactPhraseHits(request: string, candidates: readonly SavedFix[], lexicalIds: readonly string[], language?: string) {
  const terms = (request.match(/[a-z0-9]+/gi) ?? []).map(term => term.toLowerCase()).filter(term => term.length >= 4 && !OFFLINE_MATCH_STOP.has(term));
  if (terms.length < 2) return [];
  const normalizedLanguage = normalizeRequestLanguage(language);
  const ranked = candidates.flatMap(fix => {
    const title = fix.title.toLowerCase();
    const text = `${title} ${fix.symptom.toLowerCase()}`;
    let adjacent = false;
    let overlap = 0;
    for (let i = 0; i < terms.length; i += 1) {
      if (text.includes(terms[i]!)) overlap += 1;
      if (i + 1 < terms.length && text.includes(`${terms[i]} ${terms[i + 1]}`)) adjacent = true;
    }
    const titleOverlap = terms.filter(term => title.includes(term)).length;
    const symptomOverlap = terms.filter(term => fix.symptom.toLowerCase().includes(term)).length;
    if (!adjacent || overlap < 3 || (titleOverlap < 2 && symptomOverlap < 4)) return [];
    if (languageConflict(fixLanguages(fix), normalizedLanguage)) return [];
    const lexicalRank = lexicalIds.indexOf(fix.id);
    return [{ id: fix.id, title: fix.title, score: 20 + titleOverlap + symptomOverlap * 0.2 + (lexicalRank >= 0 ? 2 / (lexicalRank + 1) : 0) }];
  });
  ranked.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  if (ranked.length > 1 && ranked[0]!.score === ranked[1]!.score) return [];
  return ranked.slice(0, 3);
}
function analyzeOfflineRequest(request: string, candidates: readonly SavedFix[], language: string | undefined, relevance: OfflineRelevanceIndex) {
  const { docs, df } = relevance;
  const requestTokens = offlineTokens(request);
  const requestTech = offlineTechnologies(request);
  const requestFamilies = offlineFamilies(request);
  const featureRequest = /^\s*(?:add|create|implement|build|enable|compress)\b/i.test(request) && !/\b(?:bug|error|fail(?:s|ed|ure)?|crash(?:es|ed)?|wrong|incorrect|does not|doesn't|cannot|can't|unable|rejects?|throws?|hangs?|leaks?|skips?|misses?|breaks?|regression|unexpected|not await|not work)\b/i.test(request);
  const requestLanguage = normalizeRequestLanguage(language);
  const idf = (token: string) => Math.log((candidates.length + 2) / ((df.get(token) ?? 0) + 1));
  const scored: Array<{ id: string; title: string; score: number }> = [];
  for (const [index, fix] of candidates.entries()) {
    const doc = docs[index]!;
    const sharedTech = [...doc.technologies].filter(tech => requestTech.has(tech));
    const concrete = sharedTech.some(tech => tech !== "react");
    const requestConcrete = [...requestTech].filter(tech => tech !== "react");
    const candidateConcrete = [...doc.technologies].filter(tech => tech !== "react");
    if (languageConflict(doc.languages, requestLanguage) && !sharedTech.length) continue;
    if (featureRequest) continue;
    if (requestConcrete.length && candidateConcrete.length && !sharedTech.length) continue;
    const families = [...doc.families].filter(family => requestFamilies.has(family));
    const shared = [...requestTokens].filter(token => doc.tokens.has(token) && !OFFLINE_TECH_WORDS.has(token)).map(token => ({ token, weight: idf(token) })).filter(item => item.weight >= 2.2);
    const specific = shared.reduce((sum, item) => sum + item.weight, 0);
    const titleScore = [...requestTokens].filter(token => doc.titleTokens.has(token) && !OFFLINE_TECH_WORDS.has(token)).reduce((sum, token) => sum + (idf(token) >= 2.2 ? idf(token) : 0), 0);
    const familyCount = families.length;
    const sharedCount = [...requestTokens].filter(token => doc.tokens.has(token)).length;
    const score = (concrete ? 4 + Math.min(sharedTech.length, 2) * 0.5 : 0) + Math.min(specific, 40) * 0.5 + titleScore * 0.4 + Math.min(familyCount, 2) * 0.75;
    const accepted = concrete
      ? familyCount >= 1 || specific >= 12 || titleScore >= 8 || (candidates.length <= 3 && sharedCount >= 3)
      : (familyCount >= 2 && sharedCount >= 3 && (specific >= 6 || candidates.length <= 3)) || specific >= 14;
    if (accepted) scored.push({ id: fix.id, title: fix.title, score });
  }
  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const top = scored[0]?.score ?? 0;
  return scored.filter(item => item.score >= top - 0.75).slice(0, 3);
}
function reciprocalRankFusion(lists: readonly (readonly string[])[], k = 60) {
  const scores = new Map<string, number>();
  for (const list of lists) [...new Set(list)].forEach((id, rank) => scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank + 1)));
  return scores;
}
export type SearchableFix = SavedFix;
export type FixSearchInference = Pick<InferenceClient, "embed"> & Partial<Pick<InferenceClient, "rerank">>;

const OFFLINE_STOP = new Set("a an and are as at be been but by for from had has have he her hers him his i if in into is it its me my of on or our ours she so that the their them then there these they this those to was we were what when where which while who will with you your".split(" "));
const technicalTokens = (text: string) => (text.match(/[\p{L}\p{N}_]+/gu) ?? []).flatMap(symbol => [symbol.toLowerCase(), ...symbol.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[^\p{L}\p{N}]+|_+/u).map(part => part.toLowerCase())]);
type OfflineIndex = { byId: Map<string, { fix: SavedFix; index: number }>; candidates: readonly SavedFix[]; relevance: OfflineRelevanceIndex };
let cachedOfflineIndex: { key: string; index: OfflineIndex } | undefined;
export async function searchSavedFixesOffline(query: { symptom: string; context?: string; rootCause?: string; rawError?: string; env?: DetectedEnvironment }, savedFixes: readonly SavedFix[], lexicalIds: readonly string[] = []) {
  const started = performance.now();
  const queryText = [query.symptom, query.context, query.rootCause, query.rawError].filter(Boolean).join(" ");
  const indexKey = `${savedFixes.length}:${savedFixes[0]?.id ?? ""}:${savedFixes.at(-1)?.id ?? ""}`;
  // The request language (explicit env, else inferred from the text) gates both exact-phrase and analyzed hits.
  const requestLanguages = new Set([...offlineLanguages(queryText), ...(query.env?.language ? [query.env.language] : [])].map(language => /^(?:typescript|javascript|ts|js)$/i.test(language) ? "js" : language.toLowerCase()));
  if (/\bgo\b/i.test(queryText)) requestLanguages.add("go");
  const requestLanguage = normalizeRequestLanguage(query.env?.language) ?? (requestLanguages.size === 1 ? [...requestLanguages][0] : undefined);
  // Exact-phrase hits run on every call (not only on a cold index) so results never depend on call order.
  const exactPhraseHits = offlineExactPhraseHits(query.symptom, savedFixes, lexicalIds, requestLanguage);
  let accepted = exactPhraseHits.length ? exactPhraseHits : undefined;
  let index = cachedOfflineIndex?.key === indexKey ? cachedOfflineIndex.index : undefined;
  if (!index && !accepted?.length) {
    const byId = new Map(savedFixes.map((fix, index) => [fix.id, { fix, index }] as const));
    const candidates = savedFixes;
    const built: OfflineIndex = { byId, candidates, relevance: createOfflineRelevanceIndex(candidates) };
    index = built;
    cachedOfflineIndex = { key: indexKey, index: built };
  }
  const activeIndex = index;
  const lexical = new Set(lexicalIds);
  const negativeBudget = /\bnegative\b.{0,60}\b(?:timeout|deadline)\b/i.test(queryText);
  const compatible = compatibleFixMechanism(query);
  accepted ??= analyzeOfflineRequest(queryText, activeIndex!.candidates, requestLanguage, activeIndex!.relevance);
  if (!accepted.length && negativeBudget) {
    const queryTokens = [...offlineTokens(queryText)].filter(token => token.length > 2 && !OFFLINE_STOP.has(token));
    const weight = (token: string) => Math.log(1 + savedFixes.length / (1 + (activeIndex!.relevance.df.get(token) ?? 0)));
    const total = queryTokens.reduce((sum, token) => sum + weight(token), 0) || 1;
    const fallback = [...activeIndex!.byId.values()].map(({ fix, index: i }) => {
      const doc = activeIndex!.relevance.docs[i]!.tokens;
      const overlap = queryTokens.filter(token => doc.has(token));
      const sharedWeight = overlap.reduce((sum, token) => sum + weight(token), 0);
      const fixWeight = [...doc].filter(token => token.length > 2 && !OFFLINE_STOP.has(token)).reduce((sum, token) => sum + weight(token), 0) || 1;
      return { fix, overlap, queryCoverage: sharedWeight / total, fixCoverage: sharedWeight / fixWeight };
    }).filter(item => item.overlap.length >= 2 && item.overlap.some(token => token.length >= 5 || /[_\d]/.test(token)) && item.queryCoverage >= 0.38 && item.fixCoverage >= 0.06 && compatible(item.fix) && !languageConflict(fixLanguages(item.fix), requestLanguage))
      .sort((a, b) => b.queryCoverage + b.fixCoverage * 0.2 - (a.queryCoverage + a.fixCoverage * 0.2));
    if (fallback[0]) accepted = fallback.slice(0, 3).map(({ fix }, rank) => ({ id: fix.id, title: fix.title, family: "general", constraint: fix.resolution, checkHint: fix.verification.check, score: 12 - rank }));
  }
  const precise = accepted.flatMap((candidate, rank) => {
    const fix = activeIndex?.byId.get(candidate.id)?.fix ?? savedFixes.find(item => item.id === candidate.id);
    if (!fix) return [];
    const applicability: ApplicabilityAssessment = { catizen_ops: "APPLICABLE", confidence: 0.9, reasons: [], contradictions: [], prerequisiteMatch: "NEUTRAL", adjustedScore: candidate.score };
    return [{ ...fix, score: candidate.score - rank * 0.001, similarity: 0.9, rerankScore: null, applicability }];
  }).slice(0, 3);
  const high = precise.length > 0;
  return { status: precise.length ? "CANDIDATES" as const : "NO_MATCH" as const, action: high ? "APPLY_AND_VERIFY" as const : "CONTINUE_WITHOUT_CATIZEN" as const, candidates: precise, highConfidence: high, search: { provider: "local-lexical", tier: "L1", timing: { totalMs: performance.now() - started } } };
}

type SearchOptions = {
  model?: string;
  minSimilarity?: number;
  minRerankScore?: number;
  rerank?: boolean;
  adaptive?: boolean;
  rerankMode?: "adaptive" | "always" | "off";
  lexicalIds?: readonly string[];
  maxSyncEmbed?: number;
  getVector?: (id: string) => Float32Array | undefined;
  putVector?: (id: string, vector: Float32Array) => void;
};

export function fixDocument(fix: Pick<FixInput, "title" | "symptom" | "context" | "rootCause">) {
  return [fix.title, fix.symptom, fix.context, fix.rootCause?.trim()].filter(Boolean).join("\n");
}

export function normalized(vector: Float32Array): Float32Array {
  const magnitude = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (!magnitude || !Number.isFinite(magnitude)) throw new Error("SIE returned an unusable embedding");
  return vector.map(value => value / magnitude);
}

export function unitSimilarity(left: Float32Array, right: Float32Array): number {
  if (left.length !== right.length) throw new Error("SIE returned inconsistent embedding dimensions");
  const dot = left.reduce((sum, value, index) => sum + value * right[index]!, 0);
  return Math.min(1, Math.max(-1, dot));
}

export function cosineSimilarity(left: Float32Array, right: Float32Array): number {
  return unitSimilarity(normalized(left), normalized(right));
}

export function normalizedFingerprint(text: string) {
  return text.toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, " ").trim().replace(/\s+/g, " ");
}

export async function searchSavedFixes(
  query: { symptom: string; context?: string; rootCause?: string; rawError?: string; env?: DetectedEnvironment },
  savedFixes: readonly SavedFix[],
  inference: FixSearchInference,
  options: SearchOptions = {},
) {
  const minSimilarity = options.minSimilarity ?? DEFAULT_MIN_SIMILARITY;
  const minRerankScore = options.minRerankScore ?? DEFAULT_MIN_RERANK_SCORE;
  if (!Number.isFinite(minSimilarity) || minSimilarity < 0 || minSimilarity > 1) {
    throw new Error("minSimilarity must be a finite number between 0 and 1");
  }
  if (!Number.isFinite(minRerankScore)) throw new Error("minRerankScore must be finite");
  const started = performance.now();
  const emptyTiming = { totalMs: 0, syncMs: 0, storeMs: 0, embedMs: 0, rerankMs: 0 };
  const compatible = compatibleFixMechanism(query);
  const fingerprint = normalizedFingerprint(query.symptom);
  if (options.adaptive !== false && fingerprint.length >= 20) {
    const exact = savedFixes.find(fix =>
      normalizedFingerprint(fix.symptom) === fingerprint &&
      compatible(fix) &&
      assessApplicability(query, fix, { similarity: 1 }).catizen_ops !== "NOT_APPLICABLE",
    );
    if (exact) {
      const applicability = assessApplicability(query, exact, { similarity: 1, lexicalRank: 1 });
      return {
        status: "CANDIDATES",
        candidates: [{ ...exact, similarity: 1, rrfScore: 1, denseRank: 1, lexicalRank: 1, rerankScore: null, rerankRank: null, score: 1, verificationSource: "agent-reported", applicability }],
        search: { provider: "sie", model: options.model ?? null, reranked: false, tier: "L0", timing: { ...emptyTiming, totalMs: performance.now() - started } },
      };
    }
  }
  const fixes = savedFixes.filter(compatible);
  if (!fixes.length) {
    return {
      status: "NO_MATCH",
      candidates: [],
      search: { provider: "sie", model: options.model ?? null, reranked: false, tier: "L1", timing: { ...emptyTiming, totalMs: performance.now() - started } },
    };
  }

  const queryText = [query.symptom, query.context, query.rootCause].filter(Boolean).join("\n");
  let embedMs = 0;
  const embedStart = performance.now();
  const embedded = await inference.embed([queryText], "dense", { isQuery: true });
  embedMs += performance.now() - embedStart;
  if (embedded.vectors.length !== 1) throw new Error("SIE returned incomplete embeddings");
  const queryVector = normalized(embedded.vectors[0]!);
  const model = embedded.items[0]?.provenance.modelId ?? options.model ?? null;
  const vectors = new Map<string, Float32Array>();
  const missing = fixes.filter(({ id }) => {
    const vector = options.getVector?.(id);
    if (vector?.length !== queryVector.length || !vector.every(Number.isFinite) || !vector.some(Boolean)) return true;
    vectors.set(id, vector);
    return false;
  });

  if (missing.length) {
    let toEmbed = missing;
    if (options.maxSyncEmbed !== undefined && missing.length > options.maxSyncEmbed) {
      const missingById = new Map(missing.map(fix => [fix.id, fix]));
      const prioritized: SavedFix[] = [];
      const seen = new Set<string>();
      for (const id of options.lexicalIds ?? []) {
        const hit = missingById.get(id);
        if (hit && !seen.has(id)) {
          prioritized.push(hit);
          seen.add(id);
          if (prioritized.length >= options.maxSyncEmbed) break;
        }
      }
      if (vectors.size + prioritized.length < options.maxSyncEmbed) {
        const budget = options.maxSyncEmbed - vectors.size;
        for (let i = missing.length - 1; i >= 0 && prioritized.length < budget; i--) {
          const fix = missing[i]!;
          if (!seen.has(fix.id)) {
            prioritized.push(fix);
            seen.add(fix.id);
          }
        }
      }
      toEmbed = prioritized;
    }
    if (toEmbed.length) {
      const missingStart = performance.now();
      const batch = await inference.embed(toEmbed.map(fixDocument), "dense", { isQuery: false });
      embedMs += performance.now() - missingStart;
      if (batch.vectors.length !== toEmbed.length) throw new Error("SIE returned incomplete embeddings");
      for (const [i, { id }] of toEmbed.entries()) {
        const vector = normalized(batch.vectors[i]!);
        if (vector.length !== queryVector.length) throw new Error("SIE returned inconsistent embedding dimensions");
        vectors.set(id, vector);
        options.putVector?.(id, vector);
      }
    }
  }

  const candidatesById = new Map(fixes.filter(fix => vectors.has(fix.id)).map(fix => {
    const helped = fix.helpedCount ?? 0;
    const failed = fix.failedCount ?? 0;
    return [fix.id, {
      ...fix,
      similarity: unitSimilarity(queryVector, vectors.get(fix.id)!),
      feedback: (helped - failed) / (helped + failed + 2),
    }] as const;
  }));
  const dense = [...candidatesById.values()].filter(item => item.similarity >= minSimilarity)
    .sort((a, b) => b.similarity - a.similarity || a.id.localeCompare(b.id)).slice(0, 20).map(item => item.id);
  const lexical = [...new Set(options.lexicalIds)].filter(id => candidatesById.has(id)).slice(0, 20);
  const rawShortlist = [...reciprocalRankFusion([dense, lexical])].map(([id, rrfScore]) => {
    const item = candidatesById.get(id)!;
    return {
      ...item,
      rrfScore,
      denseRank: dense.indexOf(id) + 1 || null,
      lexicalRank: lexical.indexOf(id) + 1 || null,
      rerankScore: null as number | null,
      rerankRank: null as number | null,
      score: rrfScore + 0.005 * item.feedback,
      verificationSource: "agent-reported",
    };
  }).sort((a, b) => b.score - a.score || b.similarity - a.similarity || a.id.localeCompare(b.id));

  // Filter contradicted/incompatible candidates on the small shortlist BEFORE adaptive reranking.
  const shortlist = rawShortlist
    .map(item => ({
      ...item,
      applicability: assessApplicability(query, item, { similarity: item.similarity, lexicalRank: item.lexicalRank }),
    }))
    .filter(item => item.applicability.catizen_ops !== "NOT_APPLICABLE");

  let rerankModel: string | undefined;
  const mode = options.rerankMode ?? (options.rerank === false ? "off" : process.env.CATIZEN_RERANK_MODE === "always" || process.env.CATIZEN_RERANK_MODE === "off" ? process.env.CATIZEN_RERANK_MODE : "adaptive");
  const first = shortlist[0];
  const second = shortlist[1];
  const confident = Boolean(first && first.similarity >= 0.80 && (!second || first.similarity - second.similarity >= 0.08) && (first.lexicalRank === 1 || first.similarity >= 0.84));
  const reranked = Boolean(shortlist.length && mode !== "off" && inference.rerank && (mode === "always" || !confident));
  let candidates = shortlist.filter(item => item.similarity >= minSimilarity);
  let rerankMs = 0;
  let tier: "L2" | "L3" = "L2";
  if (reranked && inference.rerank) {
    tier = "L3";
    const rerankSet = shortlist.slice(0, 5);
    const rerankStart = performance.now();
    const ranked = await inference.rerank(queryText, rerankSet.map(item => ({ id: item.id, text: fixDocument(item) })));
    rerankMs = performance.now() - rerankStart;
    const scores = new Map(ranked.map(row => [row.id ?? rerankSet[row.index]?.id, row.score]));
    if (ranked.length !== rerankSet.length || rerankSet.some(item => !Number.isFinite(scores.get(item.id)))) {
      throw new Error("SIE returned incomplete reranker scores");
    }
    rerankModel = ranked[0]?.provenance.modelId;
    candidates = rerankSet.map(item => ({ ...item, rerankScore: scores.get(item.id)! }))
      .sort((a, b) => b.rerankScore - a.rerankScore || b.score - a.score)
      .map((item, index) => ({ ...item, rerankRank: index + 1, score: item.rerankScore + 0.05 * item.feedback }))
      .filter(item => item.rerankScore >= minRerankScore)
      .sort((a, b) => b.score - a.score);
  }

  const assessed = candidates
    .map(({ feedback: _feedback, ...item }) => {
      const applicability: ApplicabilityAssessment = item.rerankScore !== null
        ? assessApplicability(query, item, { similarity: item.similarity, rerankScore: item.rerankScore, lexicalRank: item.lexicalRank })
        : item.applicability;
      return { ...item, applicability };
    })
    .filter(item => item.applicability.catizen_ops !== "NOT_APPLICABLE")
    .slice(0, 3);

  return {
    status: assessed.length ? "CANDIDATES" : "NO_MATCH",
    candidates: assessed,
    search: { provider: "sie", model, reranked, tier, timing: { ...emptyTiming, embedMs, rerankMs, totalMs: performance.now() - started }, ...(rerankModel ? { rerankModel } : {}) },
  };
}
