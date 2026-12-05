#!/usr/bin/env node
// Reproducibly fetch the pinned upstream revisions used by the discovery evaluation.
//
// The checkouts and their node_modules live in a gitignored cache directory; nothing large is vendored
// into this repository. Run directly to populate the cache, or import `prepareRepos` from eval.mjs.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = join(here, "..", "..", "..");
const tsc = join(workspaceRoot, "node_modules", ".bin", "tsc");
const typesRoot = join(workspaceRoot, "node_modules", "@types");

export const specs = [
  {
    id: "async-cache-dedupe",
    package: "async-cache-dedupe",
    repo: "https://github.com/mcollina/async-cache-dedupe.git",
    issueUrl: "https://github.com/mcollina/async-cache-dedupe/issues/164",
    prUrl: "https://github.com/mcollina/async-cache-dedupe/pull/197",
    buggy: "9d7bcdbf867885245747fa62567f07056c229fa0",
    fixed: "a469e2a944823bfddcb5d211eff58100141c8aa0",
    scenario: "async-cache-dedupe.scenario.mjs",
    install: "runtime",
  },
  {
    id: "p-queue",
    package: "p-queue",
    repo: "https://github.com/sindresorhus/p-queue.git",
    issueUrl: "https://github.com/sindresorhus/p-queue/issues/241",
    prUrl: "https://github.com/sindresorhus/p-queue/pull/241",
    buggy: "3bd13ea130b105d8521e0ba4115a68671967200d",
    fixed: "a64b31663680f975571b6d7003b4dec86012c536",
    scenario: "p-queue.scenario.mjs",
    install: "runtime",
    build: "p-queue",
  },
  {
    id: "fastq",
    package: "fastq",
    repo: "https://github.com/mcollina/fastq.git",
    issueUrl: "https://github.com/mcollina/fastq/issues/107",
    prUrl: "https://github.com/mcollina/fastq/pull/107",
    buggy: "be305967511b91f80453a095b7b6d95b895f1d00",
    fixed: "87b02edd259aa411a6851010e1f2f2441e26ce21",
    scenario: "fastq.scenario.mjs",
    install: "runtime",
  },
  {
    id: "quick-lru",
    package: "quick-lru",
    repo: "https://github.com/sindresorhus/quick-lru.git",
    issueUrl: "https://github.com/sindresorhus/quick-lru/issues/36",
    prUrl: "https://github.com/sindresorhus/quick-lru/pull/36",
    buggy: "6ee4b6e9a7391f4536324ea1df909839d5d2734d",
    fixed: "6a9c875c93ae7e149f0e39c14690e41fd26a1129",
    scenario: "quick-lru.scenario.mjs",
    install: "none",
  },
  {
    id: "p-limit",
    package: "p-limit",
    repo: "https://github.com/sindresorhus/p-limit.git",
    healthy: "a8a6fbec4e0e866d6d779b10889bb4f5567e70eb",
    scenario: "p-limit.scenario.mjs",
    install: "runtime",
  },
  {
    id: "p-timeout",
    package: "p-timeout",
    repo: "https://github.com/sindresorhus/p-timeout.git",
    healthy: "4a2445f4e9b7cc5b1902cbc54ef55e210acafd45",
    scenario: "p-timeout.scenario.mjs",
    install: "none",
  },
];

const run = (command, args, options = {}) => execFileSync(command, args, { stdio: "pipe", encoding: "utf8", ...options });

function ensureMirror(spec, mirrorDir, log) {
  if (!existsSync(join(mirrorDir, "HEAD"))) {
    rmSync(mirrorDir, { recursive: true, force: true });
    mkdirSync(dirname(mirrorDir), { recursive: true });
    log(`cloning ${spec.repo}`);
    run("git", ["clone", "--quiet", "--bare", spec.repo, mirrorDir]);
  }
  for (const revision of [spec.buggy, spec.fixed, spec.healthy].filter(Boolean)) {
    try {
      run("git", ["--git-dir", mirrorDir, "cat-file", "-e", `${revision}^{commit}`]);
    } catch {
      log(`fetching ${revision.slice(0, 12)} for ${spec.id}`);
      try {
        run("git", ["--git-dir", mirrorDir, "fetch", "--quiet", "origin", revision]);
      } catch {
        run("git", ["--git-dir", mirrorDir, "fetch", "--quiet", "origin", "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"]);
      }
      run("git", ["--git-dir", mirrorDir, "cat-file", "-e", `${revision}^{commit}`]);
    }
  }
}

function extract(mirrorDir, revision, destination, log) {
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(destination, { recursive: true });
  const archive = `${destination}.tar`;
  log(`extracting ${revision.slice(0, 12)} -> ${destination}`);
  run("git", ["--git-dir", mirrorDir, "archive", "--format=tar", "-o", archive, revision]);
  run("tar", ["-xf", archive, "-C", destination]);
  rmSync(archive, { force: true });
}

function installDependencies(directory, mode, log) {
  const packageJson = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
  const hasDependencies = Object.keys(packageJson.dependencies ?? {}).length > 0;
  if (mode === "runtime" && hasDependencies) {
    log(`installing runtime dependencies in ${directory}`);
    run("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: directory, timeout: 300_000 });
  }
}

function build(directory, recipe, log) {
  if (recipe !== "p-queue") return;
  log(`compiling ${directory}`);
  run(tsc, [
    "--ignoreConfig",
    "--module", "nodenext",
    "--moduleResolution", "nodenext",
    "--target", "es2022",
    "--lib", "es2022,dom",
    "--skipLibCheck",
    "--declaration", "false",
    "--types", "node",
    "--typeRoots", typesRoot,
    "--outDir", "dist",
    "--rootDir", "source",
    "source/index.ts",
  ], { cwd: directory, timeout: 300_000 });
}

/**
 * Fetch every pinned revision and stage its scenario module inside the checkout. Returns the cache
 * manifest: `{ [id]: { buggy?, fixed?, healthy? } }` with absolute checkout directories.
 */
export function prepareRepos({ cacheDir = join(here, ".cache"), log = () => {} } = {}) {
  mkdirSync(cacheDir, { recursive: true });
  const manifest = {};
  for (const spec of specs) {
    const mirrorDir = join(cacheDir, "mirrors", `${spec.id}.git`);
    ensureMirror(spec, mirrorDir, log);
    const entry = {};
    for (const label of ["buggy", "fixed", "healthy"]) {
      const revision = spec[label];
      if (!revision) continue;
      const directory = join(cacheDir, spec.id, label);
      const marker = join(directory, ".catizen", "revision");
      const reusable = existsSync(marker) && readFileSync(marker, "utf8").trim() === revision && existsSync(join(directory, "package.json"));
      if (!reusable) {
        extract(mirrorDir, revision, directory, log);
        installDependencies(directory, spec.install, log);
        if (spec.build) build(directory, spec.build, log);
        mkdirSync(join(directory, ".catizen"), { recursive: true });
        writeFileSync(marker, `${revision}\n`);
      }
      const scenarioDir = join(directory, ".catizen", "scenarios");
      mkdirSync(scenarioDir, { recursive: true });
      const scenario = readFileSync(join(here, "scenarios", spec.scenario), "utf8");
      writeFileSync(join(scenarioDir, spec.scenario), scenario);
      entry[label] = directory;
    }
    manifest[spec.id] = entry;
  }
  writeFileSync(join(cacheDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const manifest = prepareRepos({ log: (message) => console.log(message) });
  console.log(JSON.stringify(manifest, null, 2));
}
