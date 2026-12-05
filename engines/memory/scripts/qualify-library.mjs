// Batch replay qualification for fixes in data/community-fixes.json.
//
//   node scripts/qualify-library.mjs [--repos=axios,undici] [--limit=n] [--test-timeout=ms]
//        [--cache-dir=path] [--repeats=n] [--retry] [--all-stacks] [--languages=node,python,go]
//
// Results are written to data/library-qualification.json after every replay so a long run is resumable.
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { qualifyByReplay } from "../dist/packages/ingest/src/replay-qualify.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = Object.fromEntries(process.argv.slice(2).map(arg => {
  const [key, value] = arg.replace(/^--/, "").split("=");
  return [key, value ?? "true"];
}));

const libraryPath = resolve(repoRoot, "data/community-fixes.json");
const outPath = resolve(repoRoot, "data/library-qualification.json");
const library = JSON.parse(readFileSync(libraryPath, "utf8"));
const qualifications = JSON.parse(readFileSync(outPath, "utf8"));
const repos = args.repos ? new Set(args.repos.split(",").map(value => value.trim().toLowerCase())) : undefined;
const ids = args.ids ? new Set(args.ids.split(",")) : undefined;
const limit = args.limit ? Number(args.limit) : Infinity;
const testTimeoutMs = args["test-timeout"] ? Number(args["test-timeout"]) : 300_000;
const repeats = args.repeats ? Number(args.repeats) : 1;
const cacheDir = resolve(args["cache-dir"] ?? `${process.env.HOME}/.cache/catizen-replay`);
const retry = args.retry === "true";
const includeAll = args["all-stacks"] === "true";
const languages = args.languages ? new Set(args.languages.split(",").map(value => value.trim().toLowerCase())) : undefined;

// Go repositories live in the Systems / Infra stack alongside Rust projects, so they are named explicitly.
const GO_REPOS = new Set([
  "caddyserver/caddy", "docker/compose", "etcd-io/etcd", "gin-gonic/gin", "grpc/grpc-go", "jackc/pgx",
  "labstack/echo", "prometheus/prometheus", "traefik/traefik",
]);

function languageOf(item) {
  const repo = item.repo.toLowerCase();
  if (GO_REPOS.has(repo)) return "go";
  if (/python/i.test(item.stack ?? "")) return "python";
  if (/typescript|react|postgres/i.test(item.stack ?? "")) return "node";
  return "other";
}

const selected = library.items.filter(item => {
  const language = languageOf(item);
  if (languages) {
    if (!languages.has(language)) return false;
  } else if (!includeAll && !/node/i.test(item.stack ?? "")) {
    return false;
  }
  if (!item.commitSha) return false;
  if (repos && !repos.has(item.repo.toLowerCase()) && !repos.has(item.repo.split("/")[1]?.toLowerCase())) return false;
  if (ids && !ids.has(item.id)) return false;
  if (!retry && qualifications.records[item.id]) return false;
  return true;
}).slice(0, Number.isFinite(limit) ? limit : undefined);

const described = languages ? [...languages].join("+") : includeAll ? "all" : "Node";
console.log(`Qualifying ${selected.length} ${described} fixes (cache ${cacheDir}, test timeout ${testTimeoutMs}ms)`);

function persist() {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(`${outPath}.tmp`, `${JSON.stringify(qualifications, null, 2)}\n`);
  renameSync(`${outPath}.tmp`, outPath);
}

let index = 0;
for (const item of selected) {
  index++;
  const started = Date.now();
  const record = await qualifyByReplay({
    repository: `https://github.com/${item.repo}.git`,
    fixedSha: item.commitSha,
    fixId: item.id,
    sandbox: "docker",
    repeats,
    cacheDir,
    testTimeoutMs,
    installTimeoutMs: 600_000,
  });
  // Early inconclusive results (for example NO_REGRESSION_TEST) return before the language is detected,
  // so stamp the language the batch selected the fix under; otherwise stats misattribute them to Node.
  record.language ??= languageOf(item);
  qualifications.records[item.id] = record;
  persist();
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`[${index}/${selected.length}] ${record.status.padEnd(15)} ${(record.language ?? languageOf(item)).padEnd(6)} ${item.repo}@${item.commitSha.slice(0, 10)} ${seconds}s${record.reason ? ` (${record.reason})` : ""}${record.image ? ` [${record.image}]` : ""} ${record.command ? JSON.stringify(record.command).slice(0, 90) : ""}`);
}

const counts = {};
const byLanguage = {};
for (const record of Object.values(qualifications.records)) {
  const key = record.status === "INCONCLUSIVE" ? `INCONCLUSIVE:${record.reason ?? "?"}` : record.status;
  counts[key] = (counts[key] ?? 0) + 1;
  const language = record.language ?? "node";
  byLanguage[language] ??= {};
  byLanguage[language][key] = (byLanguage[language][key] ?? 0) + 1;
}
console.log("Totals:", JSON.stringify(counts));
console.log("By language:", JSON.stringify(byLanguage));
