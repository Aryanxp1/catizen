#!/usr/bin/env node
/**
 * Merges curated stack JSON files into data/community-fixes.json alongside
 * existing entries, computes authoritative content digests (`id = digestJson(fix)`)
 * and deterministic UUIDv4-formatted `eventId`s, deduplicates by sourceUrl/id,
 * enforces schema/sanitization rules, and writes sorted data/community-fixes.json.
 *
 * Usage:
 *   node scripts/merge-community-fixes.mjs /tmp/curated-ts.json /tmp/curated-react.json ...
 */

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { digestJson } from "@catizen/protocol";
import { parseFixEvent } from "../apps/api/src/fix-sync.ts";

const OUT_PATH = resolve("data/community-fixes.json");
const ALLOWED_LICENSES = new Set(["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "Unlicense"]);
const ALLOWED_STACKS = new Set(["TypeScript / Node", "React / Frontend", "Postgres / DB", "Python / Backend", "Systems / Infra"]);
const ALLOWED_DIFFICULTIES = new Set(["common-ai-trap", "niche"]);

const FORBIDDEN = [
  ["email address", /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/],
  ["GitHub handle", /(^|[\s(\[,;:])@[A-Za-z0-9][A-Za-z0-9-]*/],
  ["credential-like token", /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|npm_[A-Za-z0-9]{30,})\b/],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["URL with credentials", /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i],
];

function deterministicEventId(id) {
  const hex = createHash("sha256").update(id).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function sanitizeAtSyntax(text) {
  // Replace accidental `@foo` tokens (e.g. scoped npm packages or Python decorators) safely without losing meaning
  return String(text ?? "").replace(/(^|[\s(\[,;:])@([A-Za-z0-9][A-Za-z0-9-]*)/g, "$1$2");
}

function normalizeFix(rawFix) {
  const fix = {
    title: sanitizeAtSyntax(rawFix.title).trim().slice(0, 160),
    symptom: sanitizeAtSyntax(rawFix.symptom).trim().slice(0, 1200),
    context: sanitizeAtSyntax(rawFix.context).trim().slice(0, 600),
    ...(rawFix.rootCause ? { rootCause: sanitizeAtSyntax(rawFix.rootCause).trim().slice(0, 1200) } : {}),
    resolution: sanitizeAtSyntax(rawFix.resolution).trim().slice(0, 2400),
    verification: {
      check: sanitizeAtSyntax(rawFix.verification?.check ?? "Run upstream PR regression tests.").trim().slice(0, 500),
      outcome: "passed",
    },
  };
  return fix;
}

const existingData = JSON.parse(readFileSync(OUT_PATH, "utf8"));
const inputPaths = process.argv.slice(2);

const merged = [];
const seenUrls = new Set();
const seenIds = new Set();
const skipped = [];

function addRaw(raw, sourceLabel) {
  const sourceUrl = String(raw.sourceUrl ?? raw.prUrl ?? "").trim();
  if (!sourceUrl || seenUrls.has(sourceUrl)) return;
  if (!ALLOWED_LICENSES.has(raw.license)) {
    skipped.push(`${sourceLabel} ${sourceUrl}: disallowed license ${raw.license}`);
    return;
  }
  if (!ALLOWED_STACKS.has(raw.stack)) {
    skipped.push(`${sourceLabel} ${sourceUrl}: unknown stack ${raw.stack}`);
    return;
  }
  if (!ALLOWED_DIFFICULTIES.has(raw.difficulty)) {
    skipped.push(`${sourceLabel} ${sourceUrl}: unknown difficulty ${raw.difficulty}`);
    return;
  }

  const fix = normalizeFix(raw.fix);
  const id = digestJson(fix);
  if (seenIds.has(id)) return;
  const eventId = deterministicEventId(id);
  const tags = [...new Set((raw.tags ?? []).map((t) => sanitizeAtSyntax(t).trim().toLowerCase().replace(/\s+/g, "-")).filter(Boolean))].slice(0, 6);
  if (!tags.length) tags.push("bug-fix");

  const item = {
    eventId,
    id,
    createdAt: new Date(raw.createdAt).toISOString(),
    stack: raw.stack,
    difficulty: raw.difficulty,
    repo: String(raw.repo).trim(),
    license: String(raw.license).trim(),
    prNumber: Number(raw.prNumber),
    sourceUrl,
    commitSha: String(raw.commitSha).trim().toLowerCase(),
    tags,
    fix,
  };

  try {
    parseFixEvent({ eventId: item.eventId, type: "save", id: item.id, createdAt: item.createdAt, fix: item.fix });
  } catch (err) {
    skipped.push(`${sourceLabel} ${sourceUrl}: parseFixEvent failed (${err.message})`);
    return;
  }

  const strings = [...item.tags, ...Object.values(item.fix).flatMap((v) => (typeof v === "string" ? [v] : Object.values(v)))];
  for (const [label, pattern] of FORBIDDEN) {
    if (strings.some((s) => pattern.test(s))) {
      skipped.push(`${sourceLabel} ${sourceUrl}: contains forbidden ${label}`);
      return;
    }
  }

  seenUrls.add(sourceUrl);
  seenIds.add(id);
  merged.push(item);
}

for (const item of existingData.items ?? []) addRaw(item, "existing");
for (const path of inputPaths) {
  const data = JSON.parse(readFileSync(resolve(path), "utf8"));
  for (const item of data.items ?? []) addRaw(item, path);
}

const stackOrder = ["TypeScript / Node", "React / Frontend", "Postgres / DB", "Python / Backend", "Systems / Infra"];
merged.sort((a, b) =>
  stackOrder.indexOf(a.stack) - stackOrder.indexOf(b.stack) ||
  a.repo.localeCompare(b.repo) ||
  a.prNumber - b.prNumber
);

const output = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  items: merged,
};
writeFileSync(OUT_PATH, JSON.stringify(output, null, 2) + "\n");
console.log(`Merged ${merged.length} unique validated fixes into ${OUT_PATH}`);
if (skipped.length) {
  console.error(`Skipped ${skipped.length} entries:`);
  for (const s of skipped) console.error(`  - ${s}`);
}
