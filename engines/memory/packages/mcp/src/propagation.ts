import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { detectFamilies, detectLanguages, detectTechnologies } from "@catizen/engine/preemptive";
import { buildFailureFingerprint } from "./fix-applicability.ts";
import type { SavedFix } from "./fix-store.ts";
import { detectRepoLanguage } from "./repo-immunity.ts";

/**
 * NET-01/02: propagation. Opted-in repositories automatically match newly synced fixes and vaccines
 * against a profile of their own code, record advisories, and schedule the checks and explorations
 * those advisories touch — no developer search required.
 */

export type PropagationConfig = { enabled: boolean; autoRun?: boolean; maxAdvisories?: number };
export type RepoProfile = {
  language?: string;
  name?: string;
  dependencies: string[];
  technologies: string[];
  families: string[];
  vocabulary: string[];
  filesScanned: number;
};
export type Advisory = {
  fixId: string;
  title: string;
  catizen_ops: "LIKELY_APPLICABLE" | "POSSIBLE";
  score: number;
  reasons: string[];
  families: string[];
  matchedAt: string;
};
export type PropagationState = { schema: "catizen.propagation/v1"; lastFixCreatedAt: string | null; advisories: Advisory[] };

const CONFIG = join(".catizen", "config.json");
const STATE = join(".catizen", "advisories.json");
const SOURCE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs)$/;
const MAX_FILES = 400;
const MAX_BYTES = 64 * 1024;

// Exact package-name aliases for concrete products. Matching whole package names (rather than running
// cue regexes over a dependency list) stops transitive names like "@fastify/busboy" from turning an
// undici repository into a Fastify repository.
const DEPENDENCY_TECHNOLOGIES: Record<string, string> = {
  axios: "axios", zod: "zod", express: "express", fastify: "fastify", hono: "hono", undici: "undici",
  "p-queue": "p-queue", "@trpc/server": "trpc", "@trpc/client": "trpc", trpc: "trpc",
  "@tanstack/react-query": "tanstack-query", "@tanstack/query-core": "tanstack-query", swr: "swr",
  zustand: "zustand", react: "react", "react-dom": "react", next: "nextjs", vite: "vite",
  "react-router": "react-router", "@remix-run/react": "react-router", tailwindcss: "tailwindcss",
  ioredis: "ioredis", pg: "node-postgres", "pg-native": "node-postgres", postgres: "postgres-js",
  prisma: "prisma", "@prisma/client": "prisma", drizzle: "drizzle", "drizzle-orm": "drizzle",
  typeorm: "typeorm", knex: "knex",
};
// Product anchors that are too common to prove applicability on their own.
const GENERIC_ANCHORS = new Set(["react", "postgres", "redis"]);

function namedTechnologies(names: Iterable<string>): string[] {
  const technologies = new Set<string>();
  for (const name of names) {
    const key = name.trim().toLowerCase();
    const mapped = DEPENDENCY_TECHNOLOGIES[key];
    if (mapped) technologies.add(mapped);
  }
  return [...technologies];
}

function manifestName(root: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name?: unknown; repository?: unknown };
    if (typeof pkg.name === "string" && pkg.name.trim()) return pkg.name.trim();
    const repository = typeof pkg.repository === "string" ? pkg.repository : (pkg.repository as { url?: unknown } | undefined)?.url;
    if (typeof repository === "string") {
      const match = repository.match(/([^/]+?)(?:\.git)?$/);
      if (match) return match[1];
    }
  } catch { /* not Node */ }
  try {
    const pyproject = readFileSync(join(root, "pyproject.toml"), "utf8");
    const match = pyproject.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
    if (match) return match[1];
  } catch { /* not pyproject */ }
  try {
    const setup = readFileSync(join(root, "setup.cfg"), "utf8");
    const match = setup.match(/^\s*name\s*=\s*(\S+)/m);
    if (match) return match[1];
  } catch { /* not setup.cfg */ }
  try {
    const cargo = readFileSync(join(root, "Cargo.toml"), "utf8");
    const match = cargo.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
    if (match) return match[1];
  } catch { /* not Cargo */ }
  try {
    const gomod = readFileSync(join(root, "go.mod"), "utf8");
    const match = gomod.match(/^module\s+(\S+)/m);
    const moduleName = match?.[1];
    if (moduleName) return moduleName.split("/").at(-1);
  } catch { /* not Go */ }
  return undefined;
}

export function readPropagationConfig(repo: string): PropagationConfig {
  try {
    const config = JSON.parse(readFileSync(join(resolve(repo), CONFIG), "utf8")) as { propagation?: Partial<PropagationConfig> };
    return { enabled: config.propagation?.enabled === true, ...(config.propagation?.autoRun ? { autoRun: true } : {}),
      ...(typeof config.propagation?.maxAdvisories === "number" ? { maxAdvisories: config.propagation.maxAdvisories } : {}) };
  } catch {
    return { enabled: false };
  }
}

export function writePropagationConfig(repo: string, config: PropagationConfig) {
  const path = join(resolve(repo), CONFIG);
  let current: Record<string, unknown> = {};
  try { current = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>; } catch { /* new file */ }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ ...current, propagation: config }, null, 2)}\n`);
}

function trackedFiles(repo: string): string[] {
  try {
    return execFileSync("git", ["ls-files"], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 32 * 1024 * 1024 })
      .split("\n").filter(path => SOURCE.test(path) && !/(^|\/)(node_modules|dist|build|vendor|\.catizen)\//.test(path));
  } catch {
    return [];
  }
}

const COMMON = new Set(["const", "return", "function", "async", "await", "export", "import", "from", "this", "that", "with", "value",
  "values", "new", "true", "false", "null", "undefined", "let", "var", "else", "for", "while", "error", "string", "number", "object",
  "type", "default", "class", "public", "private", "static", "self", "def", "none", "then", "catch", "finally", "throw", "data",
  "result", "key", "keys", "get", "set", "has", "map", "length", "the", "and", "not", "when", "after", "before", "test", "through",
  "into", "only", "also", "each", "every", "should", "would", "could", "there", "their", "which", "while", "until", "other"]);

/** Identifier tokens split on camelCase/snake_case, used to require concrete overlap with the repo's code. */
export function identifierTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const word of text.match(/[A-Za-z][A-Za-z0-9]{2,40}/g) ?? []) {
    for (const part of word.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[\s_]+/)) {
      if (part.length >= 4 && !COMMON.has(part)) tokens.add(part);
    }
  }
  return tokens;
}

export function profileRepository(repo: string): RepoProfile {
  const root = resolve(repo);
  const dependencies = new Set<string>();
  const runtimeDependencies = new Set<string>();
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
    for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
      for (const name of Object.keys(pkg[field] ?? {})) {
        dependencies.add(name.toLowerCase());
        // Dev-only packages are test/build tooling, not evidence that the repository ships this behavior.
        if (field !== "devDependencies") runtimeDependencies.add(name.toLowerCase());
      }
    }
  } catch { /* not a Node project */ }
  try {
    for (const line of readFileSync(join(root, "requirements.txt"), "utf8").split("\n")) {
      const name = line.trim().split(/[<>=!~\s\[;]/, 1)[0];
      if (name && !name.startsWith("#")) { dependencies.add(name.toLowerCase()); runtimeDependencies.add(name.toLowerCase()); }
    }
  } catch { /* not a pip project */ }
  const families = new Set<string>();
  const counts = new Map<string, number>();
  // Tests mention every behavior (timers, retries) incidentally; product code defines what the repo does.
  const files = trackedFiles(root).filter(path => !/(^|\/)(test|tests|__tests__|spec)\/|\.(test|spec)\./.test(path)).slice(0, MAX_FILES);
  for (const file of files) {
    try {
      const text = readFileSync(join(root, file), "utf8").slice(0, MAX_BYTES);
      for (const family of detectFamilies(text)) families.add(family);
      for (const token of identifierTokens(text)) counts.set(token, (counts.get(token) ?? 0) + 1);
    } catch { /* unreadable */ }
  }
  const vocabulary = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 400).map(([token]) => token);
  const language = detectRepoLanguage(root);
  const name = manifestName(root);
  const selfTechnologies = name ? [...detectTechnologies(name), ...namedTechnologies([name])] : [];
  const technologies = [...new Set([...selfTechnologies, ...namedTechnologies(runtimeDependencies)])].sort();
  return {
    ...(language ? { language } : {}), ...(name ? { name } : {}), dependencies: [...dependencies].sort(), technologies,
    families: [...families].sort(), vocabulary, filesScanned: files.length,
  };
}

export function matchFixToRepository(fix: SavedFix, profile: RepoProfile): Omit<Advisory, "matchedAt"> | undefined {
  if (fix.retiredReason) return undefined;
  const text = [fix.title, fix.symptom, fix.context, fix.rootCause ?? "", fix.resolution].join("\n");
  const fingerprint = buildFailureFingerprint({ symptom: fix.symptom, context: fix.context, resolution: fix.resolution, ...(fix.rootCause ? { rootCause: fix.rootCause } : {}) });
  const reasons: string[] = [];
  const languages = detectLanguages(text);
  if (profile.language && languages.size && !languages.has(profile.language)) return undefined;

  const fixTechnologies = new Set(detectTechnologies(text));
  const selfTechnologies = new Set(profile.name ? [...detectTechnologies(profile.name), ...namedTechnologies([profile.name])] : []);
  const dependencyTechnologies = new Set(profile.technologies.filter(tech => !selfTechnologies.has(tech) && !GENERIC_ANCHORS.has(tech)));
  const selfAnchors = [...fixTechnologies].filter(tech => selfTechnologies.has(tech));
  const dependencyAnchors = [...fixTechnologies].filter(tech => dependencyTechnologies.has(tech));
  // Without a shared concrete product the family/vocabulary signals are far too broad: almost every
  // repository contains caching, retry and abort code. Require a real product anchor.
  if (selfAnchors.length === 0 && dependencyAnchors.length === 0) return undefined;

  let score = selfAnchors.length > 0 ? 6 : 3;
  reasons.push(selfAnchors.length > 0 ? `Repository implements ${selfAnchors.join(", ")}` : `Depends on ${dependencyAnchors.join(", ")}`);
  const deps = fingerprint.dependencies.filter(dep => profile.dependencies.includes(dep.toLowerCase()));
  if (deps.length) { score += 1; reasons.push(`Uses ${deps.join(", ")}`); }
  const families = [...detectFamilies(text)].filter(family => profile.families.includes(family));
  if (families.length) { score += 1.5 * Math.min(families.length, 2); reasons.push(`Code exhibits ${families.join(", ")} behavior`); }
  const vocabulary = new Set(profile.vocabulary);
  const shared = [...identifierTokens(text)].filter(token => vocabulary.has(token));
  if (shared.length >= 2) { score += Math.min(shared.length, 4) * 0.5; reasons.push(`Shares concepts: ${shared.slice(0, 4).join(", ")}`); }
  if (profile.language && languages.has(profile.language)) { score += 0.5; reasons.push(`Same language (${profile.language})`); }
  const rejected = Object.values(fix.transferRejections ?? {}).reduce((sum, count) => sum + count, 0);
  const helped = fix.helpedCount ?? 0;
  if (helped) { score += Math.min(helped, 3) * 0.25; reasons.push(`Verified helpful ${helped} time(s)`); }
  if (rejected > helped) score -= 0.5;
  // A consumer-dependency match still needs a shared mechanism; a library's own fixes are directly applicable.
  if (selfAnchors.length === 0 && families.length === 0 && shared.length < 2) return undefined;
  return {
    fixId: fix.id, title: fix.title,
    catizen_ops: selfAnchors.length > 0 || (dependencyAnchors.length > 0 && families.length > 0) ? "LIKELY_APPLICABLE" : "POSSIBLE",
    score: Number(score.toFixed(2)), reasons, families,
  };
}

export function readPropagationState(repo: string): PropagationState {
  try {
    const state = JSON.parse(readFileSync(join(resolve(repo), STATE), "utf8")) as PropagationState;
    if (state.schema === "catizen.propagation/v1" && Array.isArray(state.advisories)) return state;
  } catch { /* first run */ }
  return { schema: "catizen.propagation/v1", lastFixCreatedAt: null, advisories: [] };
}

/** Matches fixes newer than the last propagation cursor and merges new advisories (newest first, bounded). */
export function propagate(repo: string, fixes: readonly SavedFix[], options: { all?: boolean; maxAdvisories?: number; now?: Date } = {}) {
  const root = resolve(repo);
  const state = readPropagationState(root);
  const since = options.all ? null : state.lastFixCreatedAt;
  const fresh = fixes.filter(fix => !since || fix.createdAt > since);
  const profile = profileRepository(root);
  const known = new Set(state.advisories.map(item => item.fixId));
  const matchedAt = (options.now ?? new Date()).toISOString();
  const added: Advisory[] = [];
  for (const fix of fresh) {
    if (known.has(fix.id)) continue;
    const match = matchFixToRepository(fix, profile);
    if (match) added.push({ ...match, matchedAt });
  }
  added.sort((a, b) => b.score - a.score || a.fixId.localeCompare(b.fixId));
  const latest = fixes.reduce<string | null>((max, fix) => (!max || fix.createdAt > max ? fix.createdAt : max), state.lastFixCreatedAt);
  const next: PropagationState = {
    schema: "catizen.propagation/v1", lastFixCreatedAt: latest,
    advisories: [...added, ...state.advisories].slice(0, options.maxAdvisories ?? 200),
  };
  const path = join(root, STATE);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
  return { profile, scanned: fresh.length, added, total: next.advisories.length };
}

/** Maps advisory families to the discovery operators most likely to exercise them (NET-02 scheduling). */
export function operatorsForFamilies(families: readonly string[]) {
  const map: Record<string, string[]> = {
    concurrency: ["reorder", "timing", "duplicate", "latency_inversion"],
    caching: ["latency_inversion", "state_transition", "duplicate"],
    abort: ["cancel", "timing"],
    retry: ["reject", "retry_burst"],
    transaction: ["reject", "state_transition"],
    "connection-pool": ["reject", "duplicate", "cancel"],
    "listeners-timers": ["cancel", "state_transition"],
  };
  return [...new Set(families.flatMap(family => map[family] ?? []))];
}

export function hasScenarios(repo: string) {
  return existsSync(join(resolve(repo), ".catizen", "scenarios"));
}
