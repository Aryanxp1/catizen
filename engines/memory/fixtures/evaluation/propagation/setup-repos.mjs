#!/usr/bin/env node
// Reproducible clone of the pinned propagation evaluation repositories.
//
//   node fixtures/evaluation/propagation/setup-repos.mjs [--force]
//
// Repositories are fetched at the exact SHA recorded in cases.json into
// fixtures/evaluation/propagation/.repos/<id> (gitignored). Fetching a single
// commit keeps the checkout small and makes the evaluation reproducible offline
// once the clones exist.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const reposDir = join(here, ".repos");
const force = process.argv.includes("--force");

const { repos } = JSON.parse(readFileSync(join(here, "cases.json"), "utf8"));

const git = (cwd, args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });

mkdirSync(reposDir, { recursive: true });

for (const entry of repos) {
  const dir = join(reposDir, entry.id);
  if (force && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  if (existsSync(join(dir, "package.json")) || existsSync(join(dir, "go.mod")) || existsSync(join(dir, "Cargo.toml")) || existsSync(join(dir, "pyproject.toml"))) {
    try {
      const head = git(dir, ["rev-parse", "HEAD"]).trim();
      if (head === entry.sha) {
        console.log(`ok       ${entry.id} @ ${entry.sha.slice(0, 12)}`);
        continue;
      }
    } catch { /* re-clone */ }
    rmSync(dir, { recursive: true, force: true });
  }
  mkdirSync(dir, { recursive: true });
  console.log(`fetching ${entry.id} (${entry.repo}) @ ${entry.sha.slice(0, 12)}`);
  git(dir, ["init", "-q"]);
  git(dir, ["remote", "add", "origin", entry.remote]);
  git(dir, ["fetch", "-q", "--depth", "1", "origin", entry.sha]);
  git(dir, ["checkout", "-q", "FETCH_HEAD"]);
  const head = git(dir, ["rev-parse", "HEAD"]).trim();
  if (head !== entry.sha) throw new Error(`${entry.id}: checked out ${head}, expected ${entry.sha}`);
  console.log(`ok       ${entry.id} @ ${entry.sha.slice(0, 12)}`);
}

console.log(`\n${repos.length} repositories ready in ${resolve(reposDir)}`);
