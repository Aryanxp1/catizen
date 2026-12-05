#!/usr/bin/env node
// Validates data/community-fixes.json against the same rules the API applies to synced fix events.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { digestJson, fixEventIdPattern } from "@catizen/protocol";
import { parseFixEvent } from "../apps/api/src/fix-sync.ts";

const minimumItems = 250;
const stacks = ["TypeScript / Node", "React / Frontend", "Postgres / DB", "Python / Backend", "Systems / Infra"];
const difficulties = ["common-ai-trap", "niche"];
const licenses = ["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "Unlicense"];
const itemFields = ["eventId", "id", "createdAt", "stack", "difficulty", "repo", "license", "prNumber", "sourceUrl",
  "commitSha", "tags", "fix"];
const forbidden = [
  ["email address", /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/],
  ["GitHub handle", /(^|[\s(\[,;:])@[A-Za-z0-9][A-Za-z0-9-]*/],
  ["credential-like token", /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|npm_[A-Za-z0-9]{30,})\b/],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["URL with credentials", /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i],
];

function expectedEventId(id) {
  const hex = createHash("sha256").update(id).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const data = JSON.parse(readFileSync(new URL("../data/community-fixes.json", import.meta.url), "utf8"));
const errors = [];
if (data.schemaVersion !== 1) errors.push("schemaVersion must be 1");
if (!Number.isFinite(Date.parse(data.generatedAt))) errors.push("generatedAt must be an ISO timestamp");
const items = Array.isArray(data.items) ? data.items : [];
if (items.length < minimumItems) errors.push(`expected at least ${minimumItems} items, found ${items.length}`);

const seen = { id: new Set(), eventId: new Set(), sourceUrl: new Set() };
let valid = 0;
for (const [index, item] of items.entries()) {
  const problems = [];
  const check = (condition, message) => { if (!condition) problems.push(message); };
  try {
    check(Object.keys(item).sort().join() === [...itemFields].sort().join(), "unexpected or missing item fields");
    check(item.id === digestJson(item.fix), "id does not equal digestJson(fix)");
    check(fixEventIdPattern.test(item.eventId) && item.eventId === expectedEventId(item.id), "eventId is not derived from id");
    parseFixEvent({ eventId: item.eventId, type: "save", id: item.id, createdAt: item.createdAt, fix: item.fix });
    for (const key of Object.keys(seen)) {
      check(!seen[key].has(item[key]), `duplicate ${key}`);
      seen[key].add(item[key]);
    }
    check(licenses.includes(item.license), `license ${item.license} is not in the permissive allow-list`);
    check(stacks.includes(item.stack), `unknown stack ${item.stack}`);
    check(difficulties.includes(item.difficulty), `unknown difficulty ${item.difficulty}`);
    check(/^[\w.-]+\/[\w.-]+$/.test(item.repo), "repo must be owner/name");
    check(Number.isInteger(item.prNumber) && item.prNumber > 0, "prNumber must be a positive integer");
    // Renamed repositories keep their original repo name, so only the URL shape and PR number are compared.
    check(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(item.sourceUrl) &&
      item.sourceUrl.endsWith(`/pull/${item.prNumber}`), "sourceUrl must be the GitHub URL of prNumber");
    check(/^[a-f0-9]{40}$/.test(item.commitSha), "commitSha must be 40 hex characters");
    check(Array.isArray(item.tags) && item.tags.length > 0 && new Set(item.tags).size === item.tags.length &&
      item.tags.every((tag) => typeof tag === "string" && tag.length > 0 && tag === tag.trim().toLowerCase()),
      "tags must be unique non-empty lowercase strings");
    const strings = [...item.tags, ...Object.values(item.fix).flatMap((v) => typeof v === "string" ? [v] : Object.values(v))];
    for (const [label, pattern] of forbidden) check(!strings.some((s) => pattern.test(s)), `contains a ${label}`);
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }
  if (problems.length) errors.push(`item ${index} (${item?.sourceUrl ?? "unknown"}): ${problems.join("; ")}`);
  else valid += 1;
}

function breakdown(label, key) {
  const counts = new Map();
  for (const item of items) counts.set(item[key], (counts.get(item[key]) ?? 0) + 1);
  console.log(`\nBy ${label}:`);
  for (const [name, count] of [...counts].sort((a, b) => b[1] - a[1])) console.log(`  ${name}: ${count}`);
}

console.log(`Community fixes: ${valid}/${items.length} valid`);
breakdown("stack", "stack");
breakdown("difficulty", "difficulty");
breakdown("license", "license");
for (const stack of stacks) if (!items.some((item) => item.stack === stack)) errors.push(`no items for stack ${stack}`);

if (errors.length) {
  console.error(`\n${errors.length} validation error(s):`);
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}
console.log("\nAll community fixes passed validation.");
