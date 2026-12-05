#!/usr/bin/env node
/**
 * Harvests real, merged bug-fix pull requests with regression tests from
 * permissively licensed (MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC,
 * Unlicense) open-source GitHub repositories via the official GitHub REST API.
 *
 * Uses `gh auth token` (or GITHUB_TOKEN) for authenticated 5,000 req/hr quota.
 * Outputs verified candidates (repo, SPDX license, PR URL, merge commit SHA,
 * linked issue, touched source & test files, and truncated body/diff summary)
 * so they can be curated into data/community-fixes.json with full attribution.
 *
 * Usage:
 *   node scripts/scrape-oss-bugs.mjs [outPath] [perRepo=8] [--exclude=data/community-fixes.json] [--pages=2]
 */

import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const ALLOWED_LICENSES = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "Unlicense",
]);

const REPOS = [
  // TypeScript / Node
  { repo: "sindresorhus/p-queue", stack: "TypeScript / Node" },
  { repo: "nodejs/undici", stack: "TypeScript / Node" },
  { repo: "fastify/fastify", stack: "TypeScript / Node" },
  { repo: "expressjs/express", stack: "TypeScript / Node" },
  { repo: "colinhacks/zod", stack: "TypeScript / Node" },
  { repo: "honojs/hono", stack: "TypeScript / Node" },
  { repo: "trpc/trpc", stack: "TypeScript / Node" },
  { repo: "vitest-dev/vitest", stack: "TypeScript / Node" },
  { repo: "nestjs/nest", stack: "TypeScript / Node" },
  { repo: "axios/axios", stack: "TypeScript / Node" },
  { repo: "date-fns/date-fns", stack: "TypeScript / Node" },
  { repo: "eslint/eslint", stack: "TypeScript / Node" },
  // React / Frontend
  { repo: "facebook/react", stack: "React / Frontend" },
  { repo: "vercel/next.js", stack: "React / Frontend" },
  { repo: "vitejs/vite", stack: "React / Frontend" },
  { repo: "TanStack/query", stack: "React / Frontend" },
  { repo: "vercel/swr", stack: "React / Frontend" },
  { repo: "remix-run/react-router", stack: "React / Frontend" },
  { repo: "sveltejs/svelte", stack: "React / Frontend" },
  { repo: "vuejs/core", stack: "React / Frontend" },
  { repo: "pmndrs/zustand", stack: "React / Frontend" },
  { repo: "tailwindlabs/tailwindcss", stack: "React / Frontend" },
  { repo: "radix-ui/primitives", stack: "React / Frontend" },
  // Postgres / DB
  { repo: "brianc/node-postgres", stack: "Postgres / DB" },
  { repo: "porsager/postgres", stack: "Postgres / DB" },
  { repo: "redis/ioredis", stack: "Postgres / DB" },
  { repo: "drizzle-team/drizzle-orm", stack: "Postgres / DB" },
  { repo: "prisma/prisma", stack: "Postgres / DB" },
  { repo: "typeorm/typeorm", stack: "Postgres / DB" },
  { repo: "knex/knex", stack: "Postgres / DB" },
  { repo: "MagicStack/asyncpg", stack: "Postgres / DB" },
  { repo: "jackc/pgx", stack: "Postgres / DB" },
  { repo: "duckdb/duckdb", stack: "Postgres / DB" },
  { repo: "valkey-io/valkey", stack: "Postgres / DB" },
  // Python / Backend
  { repo: "fastapi/fastapi", stack: "Python / Backend" },
  { repo: "pydantic/pydantic", stack: "Python / Backend" },
  { repo: "encode/httpx", stack: "Python / Backend" },
  { repo: "sqlalchemy/sqlalchemy", stack: "Python / Backend" },
  { repo: "pytest-dev/pytest", stack: "Python / Backend" },
  { repo: "django/django", stack: "Python / Backend" },
  { repo: "pallets/flask", stack: "Python / Backend" },
  { repo: "encode/starlette", stack: "Python / Backend" },
  { repo: "celery/celery", stack: "Python / Backend" },
  { repo: "aio-libs/aiohttp", stack: "Python / Backend" },
  { repo: "astral-sh/ruff", stack: "Python / Backend" },
  // Systems / Infra
  { repo: "tokio-rs/tokio", stack: "Systems / Infra" },
  { repo: "gin-gonic/gin", stack: "Systems / Infra" },
  { repo: "docker/compose", stack: "Systems / Infra" },
  { repo: "oven-sh/bun", stack: "Systems / Infra" },
  { repo: "hyperium/hyper", stack: "Systems / Infra" },
  { repo: "labstack/echo", stack: "Systems / Infra" },
  { repo: "caddyserver/caddy", stack: "Systems / Infra" },
  { repo: "prometheus/prometheus", stack: "Systems / Infra" },
  { repo: "traefik/traefik", stack: "Systems / Infra" },
  { repo: "denoland/deno", stack: "Systems / Infra" },
  { repo: "grpc/grpc-go", stack: "Systems / Infra" },
  { repo: "etcd-io/etcd", stack: "Systems / Infra" },
];

function getToken() {
  if (process.env.GITHUB_TOKEN?.trim()) return process.env.GITHUB_TOKEN.trim();
  try {
    return execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

const token = getToken();
const headers = {
  Accept: "application/vnd.github+json",
  "User-Agent": "Catizen-OSS-Harvester/0.2",
  "X-GitHub-Api-Version": "2022-11-28",
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
};

async function ghJson(url) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} for ${url}: ${text.slice(0, 160)}`);
  }
  return res.json();
}

const BUG_TITLE_RE = /\b(fix|fixes|fixed|bug|race|leak|deadlock|stale|crash|hang|abort|cancel|timeout|memory|hydration|infinite|duplicate|corrupt|overflow|regression|panic|retry|pool|ssl|tls|cors|cookie|csrf|stream|backpressure|flush|reconnect|unhandled|reject|prevent|avoid|handle|resolve|incorrect|wrong|broken|fail|error|nil|null|empty|missing)\b/i;
const NOISE_TITLE_RE = /\b(typo|docs?|readme|chore|bump|deps?|dependabot|renovate|release|version|ci:|workflow|lint|format|prettier|eslint-config|translation|i18n|changelog|benchmark|refactor\(test\)|revert\s+")\b/i;
const TEST_FILE_RE = /(test|spec|__tests__)/i;
const SOURCE_FILE_RE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|zig|c|cpp|cc|h|hpp)$/i;

function cleanText(raw, maxLen) {
  if (!raw) return "";
  return String(raw)
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/```[\s\S]*?```/g, (block) => (block.length > 350 ? block.slice(0, 350) + "\n```" : block))
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, maxLen);
}

function extractIssueNumber(body, repo) {
  if (!body) return null;
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const sameRepo = new RegExp(`(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?)\\s+(?:https://github\\.com/${escaped}/issues/|#)(\\d+)`, "i");
  const m = sameRepo.exec(body);
  return m ? Number(m[1]) : null;
}

const args = process.argv.slice(2);
const positional = args.filter((a) => !a.startsWith("--"));
const outPath = resolve(positional[0] ?? "/tmp/catizen-oss-harvest.json");
const perRepo = Number(positional[1] ?? 8);
const excludeArg = args.find((a) => a.startsWith("--exclude="))?.slice("--exclude=".length);
const pagesArg = Number(args.find((a) => a.startsWith("--pages="))?.slice("--pages=".length) ?? 2);
const fetchIssues = !args.includes("--no-issues");

const excludedUrls = new Set();
if (excludeArg) {
  try {
    const existing = JSON.parse(await readFile(resolve(excludeArg), "utf8"));
    for (const item of existing.items ?? []) {
      if (item.sourceUrl) excludedUrls.add(item.sourceUrl);
    }
    console.error(`[init] Excluding ${excludedUrls.size} already-curated PR URLs from ${excludeArg}`);
  } catch (err) {
    console.error(`[warn] Could not read exclude file ${excludeArg}: ${err.message}`);
  }
}

async function harvestRepo({ repo, stack }, targetPerRepo) {
  const meta = await ghJson(`https://api.github.com/repos/${repo}`);
  const spdx = meta.license?.spdx_id ?? "UNKNOWN";
  if (!ALLOWED_LICENSES.has(spdx)) {
    console.error(`[skip] ${repo}: license ${spdx} not in allow-list`);
    return [];
  }

  const candidates = [];
  for (let page = 1; page <= pagesArg && candidates.length < targetPerRepo; page++) {
    const prs = await ghJson(`https://api.github.com/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`);
    if (!Array.isArray(prs) || prs.length === 0) break;

    for (const pr of prs) {
      if (candidates.length >= targetPerRepo) break;
      if (!pr.merged_at || !pr.merge_commit_sha) continue;
      if (excludedUrls.has(pr.html_url)) continue;
      const title = String(pr.title ?? "").trim();
      if (!BUG_TITLE_RE.test(title) || NOISE_TITLE_RE.test(title)) continue;
      const body = cleanText(pr.body, 1600);
      if (body.length < 70) continue;

      let files;
      try {
        files = await ghJson(`https://api.github.com/repos/${repo}/pulls/${pr.number}/files?per_page=25`);
      } catch {
        continue;
      }
      if (!Array.isArray(files) || files.length === 0 || files.length > 22) continue;

      const testFiles = files.filter((f) => TEST_FILE_RE.test(f.filename)).map((f) => f.filename);
      const srcFiles = files.filter((f) => !TEST_FILE_RE.test(f.filename) && SOURCE_FILE_RE.test(f.filename)).map((f) => f.filename);
      if (testFiles.length === 0 || srcFiles.length === 0) continue;

      let issueTitle = null;
      let issueBody = null;
      const issueNum = extractIssueNumber(pr.body, repo);
      if (fetchIssues && issueNum) {
        try {
          const issue = await ghJson(`https://api.github.com/repos/${repo}/issues/${issueNum}`);
          issueTitle = cleanText(issue.title, 180);
          issueBody = cleanText(issue.body, 900);
        } catch {
          // Optional linked issue
        }
      }

      const patchSummary = files
        .filter((f) => !TEST_FILE_RE.test(f.filename) && f.patch)
        .slice(0, 3)
        .map((f) => `--- ${f.filename}\n${String(f.patch).slice(0, 750)}`)
        .join("\n");

      candidates.push({
        repo,
        stack,
        license: spdx,
        prNumber: pr.number,
        prUrl: pr.html_url,
        mergedAt: pr.merged_at,
        commitSha: pr.merge_commit_sha,
        title,
        body,
        issueNumber: issueNum,
        issueTitle,
        issueBody,
        srcFiles: srcFiles.slice(0, 6),
        testFiles: testFiles.slice(0, 4),
        patchSummary: patchSummary.slice(0, 1800),
      });
    }
  }

  console.error(`[ok] ${repo} (${spdx}): harvested ${candidates.length} new bug-fix PRs with tests`);
  return candidates;
}

const results = [];
// Process 6 repos concurrently to keep harvest fast while staying well within GitHub rate limits
for (let i = 0; i < REPOS.length; i += 6) {
  const batch = REPOS.slice(i, i + 6);
  const settled = await Promise.allSettled(batch.map((entry) => harvestRepo(entry, perRepo)));
  for (const outcome of settled) {
    if (outcome.status === "fulfilled") results.push(...outcome.value);
    else console.error(`[err] ${outcome.reason?.message ?? outcome.reason}`);
  }
}

await mkdir(dirname(outPath), { recursive: true });
await writeFile(outPath, JSON.stringify({ harvestedAt: new Date().toISOString(), count: results.length, items: results }, null, 2));
console.log(`Wrote ${results.length} verified permissive-license bug-fix PRs to ${outPath}`);
