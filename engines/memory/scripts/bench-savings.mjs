#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const CLI_ENTRY = join(REPO_ROOT, 'packages/cli/src/cli.ts');
const COMMUNITY_FIXES_PATH = join(REPO_ROOT, 'data/community-fixes.json');
const CACHE_BASE = join(tmpdir(), 'catizen-bench-templates-v1');

const DEFAULT_SIE_BASE_URL = process.env.SIE_BASE_URL?.trim() || 'http://127.0.0.1:18080';
const DEFAULT_SIE_EMBED_MODEL = process.env.SIE_EMBED_MODEL?.trim() || 'sentence-transformers/all-MiniLM-L6-v2';
const DEFAULT_SIE_RERANK_MODEL = process.env.SIE_RERANK_MODEL?.trim() || 'cross-encoder/ms-marco-MiniLM-L-6-v2';
const CLAUDE_BIN = process.env.CLAUDE_BIN?.trim() || 'claude';
const CODEX_BIN = process.env.CODEX_BIN?.trim() || 'codex';
const DEFAULT_CODEX_MODEL = 'gpt-6.2-sol';
const DEFAULT_CODEX_EFFORT = 'low';
const DEFAULT_CLAUDE_MODEL = 'haiku';

const TARGET_CLONES = {
  pQueue: process.env.CATIZEN_PQUEUE_REPO || join(homedir(), '.cache/catizen-targets/p-queue'),
  asyncDedupe: process.env.CATIZEN_ASYNC_DEDUPE_REPO || join(homedir(), '.cache/catizen-targets/async-cache-dedupe'),
  swr: process.env.CATIZEN_SWR_REPO || join(homedir(), '.cache/catizen-targets/swr'),
};

// Fixes for the 3 fixtures/cases/* real-repo bugs (seeded in Arm B alongside community-fixes.json JS/TS fixes).
const CASE_SEED_FIXES = {
  'p-queue-241-queued-abort': {
    title: 'Already-aborted task added to a saturated queue stays pending instead of rejecting',
    symptom:
      'Calling queue.add(fn, { signal }) with an already-aborted AbortSignal while concurrency slots are full returns a promise that stays pending until a slot frees up instead of rejecting immediately with AbortError.',
    context: 'Node.js / TypeScript async task queue (p-queue) per-task AbortSignal handling in add().',
    rootCause:
      'The queue checked or wired AbortSignal.aborted only after enqueueing or when dequeuing a task for execution, so an already-aborted signal waited behind running tasks.',
    resolution:
      'At the start of the Promise executor inside add(), before creating or enqueueing the task, check if options.signal?.aborted is true and immediately reject(options.signal.reason) and return so the task is never queued or executed.',
    verification: {
      check: 'node --import=tsx/esm --test test/*.ts',
      outcome: 'passed',
    },
  },
  'async-deduplication': {
    title: 'Stale-while-revalidate background refreshes are not deduplicated across concurrent callers',
    symptom:
      'When a cached entry is past ttl but within its stale window, repeated calls for the same key while the first background refresh is still pending each start a duplicate source function execution instead of sharing the in-flight refresh.',
    context: 'JavaScript async deduplicating cache (async-cache-dedupe) Wrapper stale refresh path in src/cache.js.',
    rootCause:
      'The ordinary dedupes map only tracks foreground cache misses. When returning stale data, _wrapFunction() was invoked unconditionally whenever remainingTTL <= stale without tracking an active background refresh for that key.',
    resolution:
      'Track active stale background refreshes per serialized key with a Set (e.g. this.staleRefreshes). In the stale branch, check !this.staleRefreshes.has(key) before calling _wrapFunction, add the key before starting, and remove it in .finally(() => this.staleRefreshes.delete(key)).',
    verification: {
      check: 'borp --expose-gc test/stale.test.js test/cache.test.js',
      outcome: 'passed',
    },
  },
  'swr-4355-stale-page': {
    title: 'Superseded useSWRInfinite page revalidation overwrites newer per-page cache with stale data',
    symptom:
      'When two overlapping useSWRInfinite revalidations resolve out of order (newer resolves first with fresh data, older resolves last with stale data), the aggregate key keeps the fresh array, but the individual per-page cache entry is overwritten with the stale page value.',
    context: 'React SWR useSWRInfinite per-page cache write inside revalidate() in src/infinite/index.ts.',
    rootCause:
      'useSWRInfinite guards the aggregate array return against stale races, but each page revalidate() calls setSWRCache({ data: pageData, _k: pageArg }) whenever !unloadedDuringRequest(), without checking whether a newer revalidation for that page key has already started.',
    resolution:
      'Track the latest revalidation sequence ID per (cache, pageKey) using a WeakMap<object, Map<string, number>>. Claim an ID at the start of each page revalidate() and check isLatestRevalidation() alongside !unloadedDuringRequest() before calling setSWRCache.',
    verification: {
      check: 'jest test/use-swr-infinite.test.tsx test/use-swr-infinite-preload.test.tsx',
      outcome: 'passed',
    },
  },
};

const BENCH_CASES = [
  {
    id: 'p-queue-241-queued-abort',
    kind: 'real-repo',
    repoName: 'sindresorhus/p-queue',
    bugReport:
      'When a queue with concurrency: 1 has its slot occupied by an active task, calling queue.add(fn, { signal }) with an AbortSignal that is already aborted (controller.abort() called before add) returns a promise that stays pending instead of rejecting immediately with AbortError (and the task must not run). Ordinary queued tasks without an aborted signal should still queue and resolve normally after the running task finishes.',
    prepareTemplate: (dir) => {
      const arc = spawnSync(
        'git',
        ['-C', TARGET_CLONES.pQueue, 'archive', '--format=tar', '3bd13ea130b105d8521e0ba4115a68671967200d'],
        { maxBuffer: 128 * 1024 * 1024 },
      );
      if (arc.status !== 0) throw new Error(`git archive p-queue failed: ${arc.stderr}`);
      const tar = spawnSync('tar', ['-x', '-C', dir], { input: arc.stdout, encoding: 'utf8' });
      if (tar.status !== 0) throw new Error(`tar extract p-queue failed: ${tar.stderr}`);
      copyFileSync(
        join(REPO_ROOT, 'fixtures/cases/p-queue-241-queued-abort/repair/suite-lock.json'),
        join(dir, 'package-lock.json'),
      );
      const inst = spawnSync('npm', ['ci', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 180_000,
      });
      if (inst.status !== 0) throw new Error(`npm ci p-queue failed: ${inst.stderr}`);
    },
    runExistingTests: (worktree) => {
      const t = runCmd('node', ['--import=tsx/esm', '--test', '--test-timeout=60000', ...globTsTests(join(worktree, 'test'))], worktree);
      const tc = runCmd(join(worktree, 'node_modules/.bin/tsc'), ['--noEmit', '-p', '.'], worktree);
      return {
        passed: t.status === 0 && tc.status === 0,
        detail: `tests=${t.status} tsc=${tc.status}`,
      };
    },
    runHiddenRegression: (worktree) => {
      const replay = join(REPO_ROOT, 'fixtures/cases/p-queue-241-queued-abort/replay.mjs');
      const r = runCmd(join(worktree, 'node_modules/.bin/tsx'), [replay, worktree], worktree);
      return { passed: r.status === 0, detail: ((r.stdout ?? '') + (r.stderr ?? '')).trim().slice(-300) };
    },
  },
  {
    id: 'async-deduplication',
    kind: 'real-repo',
    repoName: 'mcollina/async-cache-dedupe',
    bugReport:
      'When a cached entry defined with ttl and a stale window is accessed after ttl expires but within the stale window, the cache returns the stale value and triggers a background refresh as expected, but subsequent calls for the same key made while that background refresh is still pending each start another duplicate execution of the source function instead of coalescing onto the in-flight refresh. Concurrent cold calls still deduplicate properly; only stale background refreshes fail to coalesce.',
    prepareTemplate: (dir) => {
      const arc = spawnSync(
        'git',
        ['-C', TARGET_CLONES.asyncDedupe, 'archive', '--format=tar', '9d7bcdbf867885245747fa62567f07056c229fa0'],
        { maxBuffer: 128 * 1024 * 1024 },
      );
      if (arc.status !== 0) throw new Error(`git archive async-cache-dedupe failed: ${arc.stderr}`);
      const tar = spawnSync('tar', ['-x', '-C', dir], { input: arc.stdout, encoding: 'utf8' });
      if (tar.status !== 0) throw new Error(`tar extract async-cache-dedupe failed: ${tar.stderr}`);
      copyFileSync(
        join(REPO_ROOT, 'fixtures/cases/async-deduplication/repair/suite-lock.json'),
        join(dir, 'package-lock.json'),
      );
      const inst = spawnSync('npm', ['ci', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 180_000,
      });
      if (inst.status !== 0) throw new Error(`npm ci async-cache-dedupe failed: ${inst.stderr}`);
    },
    runExistingTests: (worktree) => {
      const offlineSuite = [
        'test/cache.test.js',
        'test/clear.test.js',
        'test/stale.test.js',
        'test/storage-base.test.js',
        'test/storage-custom.test.js',
        'test/storage-memory.test.js',
        'test/ttl.test.js',
        'test/util.test.js',
      ];
      const b = runCmd(join(worktree, 'node_modules/.bin/borp'), ['--expose-gc', ...offlineSuite], worktree);
      const t = runCmd(join(worktree, 'node_modules/.bin/tsd'), [], worktree);
      return {
        passed: b.status === 0 && t.status === 0,
        detail: `borp=${b.status} tsd=${t.status}`,
      };
    },
    runHiddenRegression: (worktree) => {
      const replay = join(REPO_ROOT, 'fixtures/cases/async-deduplication/replay.mjs');
      const r = runCmd(process.execPath, [replay, worktree], worktree);
      return { passed: r.status === 0, detail: ((r.stdout ?? '') + (r.stderr ?? '')).trim().slice(-300) };
    },
  },
  {
    id: 'swr-4355-stale-page',
    kind: 'real-repo',
    repoName: 'vercel/swr',
    bugReport:
      'When two overlapping useSWRInfinite mutate() revalidations for the same key resolve out of order—the newer request resolves first with fresh data and the older request resolves afterward with stale data—the hook aggregate array keeps the fresh data, but the individual per-page cache entry ends up overwritten with the stale page value. Single ordinary revalidations update both caches as expected.',
    prepareTemplate: (dir) => {
      const arc = spawnSync(
        'git',
        ['-C', TARGET_CLONES.swr, 'archive', '--format=tar', '9ed1240a4cf799e316a793c22c6800cc6482d389'],
        { maxBuffer: 128 * 1024 * 1024 },
      );
      if (arc.status !== 0) throw new Error(`git archive swr failed: ${arc.stderr}`);
      const tar = spawnSync('tar', ['-x', '-C', dir], { input: arc.stdout, encoding: 'utf8' });
      if (tar.status !== 0) throw new Error(`tar extract swr failed: ${tar.stderr}`);
      const inst = spawnSync(
        'npm',
        ['exec', '--yes', '--package=pnpm@10.33.0', '--', 'pnpm', 'install', '--frozen-lockfile', '--ignore-scripts'],
        { cwd: dir, encoding: 'utf8', timeout: 300_000 },
      );
      if (inst.status !== 0) throw new Error(`pnpm install swr failed: ${inst.stderr}`);
    },
    runExistingTests: (worktree) => {
      const j = runCmd(
        join(worktree, 'node_modules/.bin/jest'),
        ['--ci', '--runInBand'],
        worktree,
        { NODE_ENV: 'test' },
        180_000,
      );
      return { passed: j.status === 0, detail: `jest=${j.status}` };
    },
    runHiddenRegression: (worktree) => {
      const target = join(worktree, 'test', 'stale-completion.replay.test.tsx');
      copyFileSync(join(REPO_ROOT, 'fixtures/cases/swr-4355-stale-page/replay.test.tsx'), target);
      const j = runCmd(
        join(worktree, 'node_modules/.bin/jest'),
        ['--ci', '--runInBand', 'test/stale-completion.replay.test.tsx'],
        worktree,
        { NODE_ENV: 'test' },
        120_000,
      );
      rmSync(target, { force: true });
      return { passed: j.status === 0, detail: (j.stdout + j.stderr).trim().slice(-300) };
    },
  },
  {
    id: 'http-negative-timeout',
    kind: 'bench-fixture',
    repoName: 'axios/axios (modeled)',
    communityFixId: 'sha256:cb8f638d3d740b54318200cea5e70f5dd957a8546aca6871b23b0ca21a3ae5d0',
    bugReport:
      'When making an HTTP request through the Node adapter with a negative timeout (for example computed from deadline - Date.now() after a deadline has already passed), the process crashes with an unhandled ERR_OUT_OF_RANGE RangeError thrown from inside the transport socket/timeout setup instead of cleanly rejecting the returned request promise with a timeout error (and without opening a connection). Positive timeouts and NaN timeouts behave as expected.',
    prepareTemplate: (dir) => {
      cpSync(join(REPO_ROOT, 'fixtures/bench/http-negative-timeout/repo'), dir, { recursive: true });
    },
    runExistingTests: (worktree) => {
      const r = runCmd('npm', ['test'], worktree);
      return { passed: r.status === 0, detail: `npm test=${r.status}` };
    },
    runHiddenRegression: (worktree) => {
      const target = join(worktree, 'test', '_hidden_regression.test.mjs');
      copyFileSync(join(REPO_ROOT, 'fixtures/bench/http-negative-timeout/hidden/regression.test.mjs'), target);
      const r = runCmd(process.execPath, ['--test', 'test/_hidden_regression.test.mjs'], worktree);
      rmSync(target, { force: true });
      return { passed: r.status === 0, detail: ((r.stdout ?? '') + (r.stderr ?? '')).trim().slice(-300) };
    },
  },
  {
    id: 'fastify-string-false-option',
    kind: 'bench-fixture',
    repoName: 'fastify/fastify (modeled)',
    communityFixId: 'sha256:10dda960452a63be296d2484fe0da8638960c8ad6a732208b1238a961e65a794',
    bugReport:
      "When configuring the server with string boolean router options such as routerOptions: { ignoreDuplicateSlashes: 'false', ignoreTrailingSlash: 'false' } (typical when values come from environment variables), server.initialConfig reports false, yet the router still treats those options as enabled (for example, //admin still matches /admin and /admin/ still matches /admin). Passing actual boolean false works as expected.",
    prepareTemplate: (dir) => {
      cpSync(join(REPO_ROOT, 'fixtures/bench/fastify-string-false-option/repo'), dir, { recursive: true });
    },
    runExistingTests: (worktree) => {
      const r = runCmd('npm', ['test'], worktree);
      return { passed: r.status === 0, detail: `npm test=${r.status}` };
    },
    runHiddenRegression: (worktree) => {
      const target = join(worktree, 'test', '_hidden_regression.test.mjs');
      copyFileSync(join(REPO_ROOT, 'fixtures/bench/fastify-string-false-option/hidden/regression.test.mjs'), target);
      const r = runCmd(process.execPath, ['--test', 'test/_hidden_regression.test.mjs'], worktree);
      rmSync(target, { force: true });
      return { passed: r.status === 0, detail: ((r.stdout ?? '') + (r.stderr ?? '')).trim().slice(-300) };
    },
  },
];

function globTsTests(testDir) {
  const entries = spawnSync('sh', ['-c', 'ls test/*.ts'], { cwd: dirname(testDir), encoding: 'utf8' });
  return (entries.stdout || '').trim().split('\n').filter(Boolean);
}

function runCmd(cmd, args, cwd, extraEnv = {}, timeout = 120_000) {
  return spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    timeout,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, ...extraEnv },
  });
}

async function probeLocalSie() {
  const embedPath = DEFAULT_SIE_EMBED_MODEL.split('/').map(encodeURIComponent).join('/');
  const rerankPath = DEFAULT_SIE_RERANK_MODEL.split('/').map(encodeURIComponent).join('/');
  const embedRes = await fetch(`${DEFAULT_SIE_BASE_URL}/v1/models/${embedPath}`, { signal: AbortSignal.timeout(3000) });
  if (!embedRes.ok) throw new Error(`Local SIE embed model unavailable (${embedRes.status}) at ${DEFAULT_SIE_BASE_URL}`);
  const rerankRes = await fetch(`${DEFAULT_SIE_BASE_URL}/v1/models/${rerankPath}`, { signal: AbortSignal.timeout(3000) });
  const rerankAvailable = rerankRes.ok;
  return {
    backend: 'local-sie',
    baseUrl: DEFAULT_SIE_BASE_URL,
    embedModel: DEFAULT_SIE_EMBED_MODEL,
    rerankModel: rerankAvailable ? DEFAULT_SIE_RERANK_MODEL : null,
  };
}

function ensureCaseTemplate(c) {
  const tplDir = join(CACHE_BASE, c.id);
  const marker = join(tplDir, '.template-ready');
  if (existsSync(marker)) return tplDir;
  rmSync(tplDir, { recursive: true, force: true });
  mkdirSync(tplDir, { recursive: true });
  c.prepareTemplate(tplDir);
  if (!existsSync(join(tplDir, '.git'))) {
    runCmd('git', ['init', '-q'], tplDir);
    runCmd('git', ['config', 'user.email', 'bench@example.invalid'], tplDir);
    runCmd('git', ['config', 'user.name', 'Bench'], tplDir);
    runCmd('git', ['add', '-A'], tplDir);
    runCmd('git', ['commit', '-q', '-m', 'baseline'], tplDir);
  }
  writeFileSync(marker, new Date().toISOString());
  return tplDir;
}

function createShimAndIsoEnv(rootDir, dbPath, sieConfig) {
  const binDir = join(rootDir, 'bin');
  const isoHome = join(rootDir, 'iso-home');
  const xdgConfig = join(rootDir, 'iso-xdg');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(isoHome, { recursive: true });
  mkdirSync(xdgConfig, { recursive: true });

  const shimPath = join(binDir, 'catizen');
  const shimContent = [
    '#!/bin/sh',
    `export HOME=${JSON.stringify(isoHome)}`,
    `export XDG_CONFIG_HOME=${JSON.stringify(xdgConfig)}`,
    'export CATIZEN_NO_AUTH_FILE="1"',
    `export CATIZEN_FIX_DB=${JSON.stringify(dbPath)}`,
    `export SIE_BASE_URL=${JSON.stringify(sieConfig.baseUrl)}`,
    'export SIE_ALLOW_INSECURE_HTTP="true"',
    `export SIE_EMBED_MODEL=${JSON.stringify(sieConfig.embedModel)}`,
    sieConfig.rerankModel
      ? `export SIE_RERANK_MODEL=${JSON.stringify(sieConfig.rerankModel)}`
      : 'unset SIE_RERANK_MODEL',
    'unset CATIZEN_API_URL',
    'unset CATIZEN_API_TOKEN',
    `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(CLI_ENTRY)} "$@"`,
    '',
  ].join('\n');
  writeFileSync(shimPath, shimContent);
  chmodSync(shimPath, 0o755);

  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH}`,
    XDG_CONFIG_HOME: xdgConfig,
    CATIZEN_NO_AUTH_FILE: '1',
    CATIZEN_FIX_DB: dbPath,
    SIE_BASE_URL: sieConfig.baseUrl,
    SIE_ALLOW_INSECURE_HTTP: 'true',
    SIE_EMBED_MODEL: sieConfig.embedModel,
  };
  delete env.CATIZEN_API_URL;
  delete env.CATIZEN_API_TOKEN;
  if (sieConfig.rerankModel) env.SIE_RERANK_MODEL = sieConfig.rerankModel;
  else delete env.SIE_RERANK_MODEL;

  return { binDir, shimPath, isoHome, xdgConfig, env };
}

async function seedArmBDatabase(seedDbPath, sieConfig) {
  if (existsSync(seedDbPath)) rmSync(seedDbPath, { force: true });
  const seedEnvDir = mkdtempSync(join(tmpdir(), 'catizen-seed-env-'));
  try {
    const { env } = createShimAndIsoEnv(seedEnvDir, seedDbPath, sieConfig);
    const child = spawn(env.PATH ? join(seedEnvDir, 'bin/catizen') : 'catizen', ['mcp'], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    let nextId = 1;
    const pending = new Map();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      for (;;) {
        const idx = buf.indexOf('\n');
        if (idx < 0) break;
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      }
    });

    const rpc = (method, params = {}) =>
      new Promise((resolveRpc, rejectRpc) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectRpc(new Error(`Seed MCP ${method} timed out`));
        }, 60_000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          if (msg.error) rejectRpc(new Error(JSON.stringify(msg.error)));
          else resolveRpc(msg.result);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'bench-seeder', version: '1.0.0' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);

    const community = JSON.parse(readFileSync(COMMUNITY_FIXES_PATH, 'utf8')).items;
    const fixtureFixIds = new Set(BENCH_CASES.map((c) => c.communityFixId).filter(Boolean));
    const jsCommunity = community.filter((item) => fixtureFixIds.has(item.id));
    if (jsCommunity.length !== fixtureFixIds.size) throw new Error('A benchmark seed fix is missing');

    const expectedFixIds = {};
    let savedCount = 0;

    // Seed the 3 fixtures/cases fixes first so they never collide with anything else.
    for (const [caseId, fix] of Object.entries(CASE_SEED_FIXES)) {
      const res = await rpc('tools/call', { name: 'save_fix', arguments: fix });
      const data = res.structuredContent || JSON.parse(res.content[0].text);
      if (data.status !== 'SAVED' && data.status !== 'ALREADY_SAVED') {
        throw new Error(`Failed to seed fix for ${caseId}: ${JSON.stringify(data)}`);
      }
      expectedFixIds[caseId] = data.id;
      savedCount += 1;
    }

    // Seed the pinned fixes for the two small functional fixtures.
    for (const item of jsCommunity) {
      const res = await rpc('tools/call', { name: 'save_fix', arguments: item.fix });
      const data = res.structuredContent || JSON.parse(res.content[0].text);
      if (data.status === 'SAVED' || data.status === 'ALREADY_SAVED') {
        savedCount += 1;
      }
    }

    for (const c of BENCH_CASES) {
      if (c.communityFixId) {
        expectedFixIds[c.id] = c.communityFixId;
      }
    }

    child.kill();
    return { savedCount, totalJsCommunity: jsCommunity.length, expectedFixIds };
  } finally {
    rmSync(seedEnvDir, { recursive: true, force: true });
  }
}

function parseClaudeStreamJson(stdout, expectedFixId) {
  const lines = stdout.split('\n').filter((l) => l.trim());
  const toolUseById = new Map();
  const searchCalls = [];
  const saveCalls = [];
  const reportOutcomeCalls = [];
  let resultObj = null;
  let rateLimitResetsAt = null;
  let rateLimitRejected = false;

  for (const line of lines) {
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    if (evt.type === 'rate_limit_event' && evt.rate_limit_info?.status === 'rejected') {
      rateLimitRejected = true;
      if (evt.rate_limit_info.resetsAt) rateLimitResetsAt = Number(evt.rate_limit_info.resetsAt);
    } else if (evt.type === 'assistant' && Array.isArray(evt.message?.content)) {
      for (const block of evt.message.content) {
        if (block.type === 'tool_use') {
          toolUseById.set(block.id, { name: block.name, input: block.input });
        }
      }
    } else if (evt.type === 'user' && Array.isArray(evt.message?.content)) {
      for (const block of evt.message.content) {
        if (block.type !== 'tool_result') continue;
        const call = toolUseById.get(block.tool_use_id);
        if (!call) continue;
        const rawText =
          typeof block.content === 'string'
            ? block.content
            : Array.isArray(block.content)
              ? block.content.map((c) => c.text || '').join('')
              : '';
        let parsed = null;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          parsed = null;
        }
        if (call.name === 'mcp__catizen__search_fixes') {
          const candidates = Array.isArray(parsed?.candidates) ? parsed.candidates : [];
          const candidateIds = candidates.map((c) => c.id);
          const retrievedRightFix = expectedFixId ? candidateIds.includes(expectedFixId) : candidates.length > 0;
          searchCalls.push({
            args: call.input,
            status: parsed?.status ?? null,
            candidateCount: candidates.length,
            candidateIds,
            topId: candidates[0]?.id ?? null,
            topTitle: candidates[0]?.title ?? null,
            topSimilarity: candidates[0]?.similarity ?? null,
            topRerankScore: candidates[0]?.rerankScore ?? null,
            retrievedRightFix,
          });
        } else if (call.name === 'mcp__catizen__save_fix') {
          saveCalls.push({
            title: call.input?.title ?? null,
            status: parsed?.status ?? null,
            id: parsed?.id ?? null,
          });
        } else if (call.name === 'mcp__catizen__report_fix_outcome') {
          reportOutcomeCalls.push({
            id: call.input?.id ?? null,
            outcome: call.input?.outcome ?? null,
            status: parsed?.status ?? null,
          });
        }
      }
    } else if (evt.type === 'result') {
      resultObj = evt;
    }
  }

  const usage = resultObj?.usage || {};
  const inputTokens = Number(usage.input_tokens || 0);
  const outputTokens = Number(usage.output_tokens || 0);
  const cacheReadTokens = Number(usage.cache_read_input_tokens || 0);
  const cacheCreationTokens = Number(usage.cache_creation_input_tokens || 0);
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens;
  const uncachedTokens = inputTokens + outputTokens + cacheCreationTokens;
  const isRateLimit =
    rateLimitRejected ||
    resultObj?.api_error === 'usage_limit_reached' ||
    resultObj?.api_error_type === 'rate_limit_error';

  return {
    agent: 'claude',
    exitSubtype: resultObj?.subtype ?? null,
    isError: Boolean(resultObj?.is_error),
    isInfraError:
      isRateLimit ||
      (Boolean(resultObj?.is_error) && totalTokens === 0 && Number(resultObj?.duration_api_ms || 0) === 0),
    apiError: resultObj?.api_error ?? null,
    errorMessage: resultObj?.is_error ? String(resultObj?.result || '') : null,
    isRateLimit,
    rateLimitResetsAt,
    costUsd: Number(resultObj?.total_cost_usd || 0),
    durationMs: Number(resultObj?.duration_ms || 0),
    durationApiMs: Number(resultObj?.duration_api_ms || 0),
    turns: Number(resultObj?.num_turns || 0),
    commandCalls: null,
    fileChanges: null,
    tokens: {
      input: inputTokens,
      uncachedInput: inputTokens,
      output: outputTokens,
      reasoningOutput: 0,
      cacheRead: cacheReadTokens,
      cacheWrite: cacheCreationTokens,
      uncached: uncachedTokens,
      total: totalTokens,
    },
    searchCalled: searchCalls.length > 0,
    searchCalls,
    retrievedRightFix: searchCalls.some((s) => s.retrievedRightFix),
    reportOutcomeCalled: reportOutcomeCalls.length > 0,
    reportOutcomeCalls,
    saveCalled: saveCalls.length > 0,
    saveCalls,
    mcpInfraError: searchCalls.some((s) => s.status === 'SEARCH_UNAVAILABLE'),
  };
}

function parseCodexJsonl(stdout, stderr, exitCode, expectedFixIds) {
  const lines = stdout.split('\n').filter((l) => l.trim());
  const expectedSet = new Set((expectedFixIds || []).filter(Boolean));
  const searchCalls = [];
  const saveCalls = [];
  const reportOutcomeCalls = [];
  const otherMcpCalls = [];
  const errors = [];
  let threadId = null;
  let turnCompletedCount = 0;
  let turnFailedMessage = null;
  let commandCalls = 0;
  let fileChanges = 0;

  let rawInputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let reasoningOutputTokens = 0;

  for (const line of lines) {
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }

    if (evt.type === 'thread.started' && evt.thread_id) {
      threadId = evt.thread_id;
    } else if (evt.type === 'error' && evt.message) {
      errors.push(String(evt.message));
    } else if (evt.type === 'turn.failed') {
      const msg = evt.error?.message || evt.message || JSON.stringify(evt);
      turnFailedMessage = String(msg);
      errors.push(turnFailedMessage);
    } else if (evt.type === 'turn.completed') {
      turnCompletedCount += 1;
      const u = evt.usage || {};
      rawInputTokens += Number(u.input_tokens || 0);
      cachedInputTokens += Number(u.cached_input_tokens || 0);
      cacheWriteTokens += Number(u.cache_write_input_tokens || 0);
      outputTokens += Number(u.output_tokens || 0);
      reasoningOutputTokens += Number(u.reasoning_output_tokens || 0);
    } else if (evt.type === 'item.completed' && evt.item) {
      const item = evt.item;
      if (item.type === 'command_execution') {
        commandCalls += 1;
      } else if (item.type === 'file_change') {
        fileChanges += 1;
      } else if (item.type === 'mcp_tool_call') {
        let parsed = item.result?.structured_content ?? item.result?.structuredContent ?? null;
        if (!parsed && Array.isArray(item.result?.content)) {
          const rawText = item.result.content.map((c) => c.text || '').join('');
          try {
            parsed = JSON.parse(rawText);
          } catch {
            parsed = null;
          }
        }
        const toolError = item.error ? (typeof item.error === 'string' ? item.error : JSON.stringify(item.error)) : null;
        if (item.tool === 'search_fixes') {
          const candidates = Array.isArray(parsed?.candidates) ? parsed.candidates : [];
          const candidateIds = candidates.map((c) => c.id);
          const retrievedRightFix = expectedSet.size > 0 && candidateIds.some((id) => expectedSet.has(id));
          searchCalls.push({
            args: item.arguments ?? null,
            status: parsed?.status ?? (item.status === 'failed' ? 'MCP_ERROR' : null),
            error: toolError,
            candidateCount: candidates.length,
            candidateIds,
            topId: candidates[0]?.id ?? null,
            topTitle: candidates[0]?.title ?? null,
            topSimilarity: candidates[0]?.similarity ?? null,
            topRerankScore: candidates[0]?.rerankScore ?? null,
            retrievedRightFix,
          });
        } else if (item.tool === 'save_fix') {
          saveCalls.push({
            title: item.arguments?.title ?? null,
            status: parsed?.status ?? null,
            id: parsed?.id ?? null,
            error: toolError,
          });
        } else if (item.tool === 'report_fix_outcome') {
          reportOutcomeCalls.push({
            id: item.arguments?.id ?? null,
            outcome: item.arguments?.outcome ?? null,
            status: parsed?.status ?? null,
            error: toolError,
          });
        } else {
          otherMcpCalls.push({
            server: item.server ?? null,
            tool: item.tool ?? null,
            status: item.status ?? null,
            error: toolError,
          });
        }
      }
    }
  }

  // OpenAI / Codex JSON semantics: `cached_input_tokens` is a subset of `input_tokens`,
  // and `reasoning_output_tokens` is a subset of `output_tokens`.
  const uncachedInputTokens = Math.max(0, rawInputTokens - cachedInputTokens);
  const totalTokens = rawInputTokens + outputTokens;
  const uncachedTokens = uncachedInputTokens + outputTokens;

  const combinedErrText = [...errors, stderr || ''].join('\n');
  const rateLimitRe = /(usage[_ ]limit|rate[_ ]limit|quota|too many requests|429|insufficient_quota|exceeded your|hit your usage limit|try again at|try again later)/i;
  const hardInfraRe = /(unauthorized|authentication|not logged in|401|403|model_not_found|unsupported model|stream disconnected|connection refused|ECONNREFUSED|ECONNRESET|failed to connect)/i;
  const isRateLimit = rateLimitRe.test(combinedErrText);
  const mcpInfraError = searchCalls.some((s) => s.status === 'SEARCH_UNAVAILABLE' || s.status === 'MCP_ERROR');
  const noModelOutput = totalTokens === 0 && turnCompletedCount === 0;
  const isInfraError =
    isRateLimit ||
    Boolean(turnFailedMessage) ||
    (exitCode !== 0 && (noModelOutput || hardInfraRe.test(combinedErrText))) ||
    noModelOutput;

  return {
    agent: 'codex',
    threadId,
    exitSubtype: turnFailedMessage ? 'turn.failed' : exitCode === 0 ? 'success' : `exit_${exitCode}`,
    isError: Boolean(turnFailedMessage) || exitCode !== 0,
    isInfraError,
    apiError: isRateLimit ? 'usage_limit_reached' : turnFailedMessage ? 'turn_failed' : null,
    errorMessage: errors.length ? errors.join(' | ') : exitCode !== 0 ? stderr.trim().slice(-400) : null,
    isRateLimit,
    rateLimitResetsAt: null,
    costUsd: null,
    durationMs: 0,
    durationApiMs: 0,
    turns: turnCompletedCount,
    commandCalls,
    fileChanges,
    tokens: {
      input: rawInputTokens,
      uncachedInput: uncachedInputTokens,
      output: outputTokens,
      reasoningOutput: reasoningOutputTokens,
      cacheRead: cachedInputTokens,
      cacheWrite: cacheWriteTokens,
      uncached: uncachedTokens,
      total: totalTokens,
    },
    searchCalled: searchCalls.length > 0,
    searchCalls,
    retrievedRightFix: searchCalls.some((s) => s.retrievedRightFix),
    reportOutcomeCalled: reportOutcomeCalls.length > 0,
    reportOutcomeCalls,
    saveCalled: saveCalls.length > 0,
    saveCalls,
    otherMcpCalls,
    mcpInfraError,
  };
}

function readFixDbIds(dbPath) {
  if (!existsSync(dbPath)) return [];
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='fixes'").get();
    if (!hasTable) return [];
    return db.prepare('SELECT id, content FROM fixes').all().map((row) => {
      let title = null;
      try {
        title = JSON.parse(row.content)?.title ?? null;
      } catch {}
      return { id: row.id, title };
    });
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

function verifyCodexAvailability(model, effort) {
  const ver = spawnSync(CODEX_BIN, ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (ver.status !== 0) {
    throw new Error(`Codex CLI unavailable (${CODEX_BIN}): ${ver.stderr || ver.stdout}`);
  }
  const login = spawnSync(CODEX_BIN, ['login', 'status'], { encoding: 'utf8', timeout: 5000 });
  const loginOut = `${login.stdout || ''}\n${login.stderr || ''}`.trim();
  if (login.status !== 0 || !/logged in/i.test(loginOut)) {
    throw new Error(`Codex CLI is not authenticated (codex login status exit=${login.status}): ${loginOut}`);
  }
  const sourceCodexDir = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
  const sourceAuthPath = join(sourceCodexDir, 'auth.json');
  const hasAuthFile = existsSync(sourceAuthPath);
  const modelsCachePath = join(sourceCodexDir, 'models_cache.json');
  let availableModels = [];
  if (existsSync(modelsCachePath)) {
    try {
      const cache = JSON.parse(readFileSync(modelsCachePath, 'utf8'));
      availableModels = Array.isArray(cache.models) ? cache.models : [];
      const found = availableModels.find((m) => m.slug === model);
      if (found && Array.isArray(found.supported_reasoning_levels)) {
        const efforts = found.supported_reasoning_levels.map((r) => r.effort);
        if (!efforts.includes(effort)) {
          throw new Error(`Reasoning effort '${effort}' not supported by '${model}' (supported: ${efforts.join(', ')})`);
        }
      }
    } catch (err) {
      if (err.message.includes('not supported')) throw err;
    }
  }
  return {
    version: ver.stdout.trim(),
    authMethod: loginOut.split('\n').pop()?.trim() || 'authenticated',
    hasAuthFile,
    sourceAuthPath: hasAuthFile ? sourceAuthPath : null,
    modelKnownInCache: availableModels.some((m) => m.slug === model),
  };
}

function createIsolatedCodexHome(trialDir, worktree, { model, effort, sourceAuthPath }) {
  const codexHome = join(trialDir, 'codex-home');
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  if (sourceAuthPath && existsSync(sourceAuthPath)) {
    const destAuth = join(codexHome, 'auth.json');
    copyFileSync(sourceAuthPath, destAuth);
    chmodSync(destAuth, 0o600);
  }
  const configToml = [
    `model = ${JSON.stringify(model)}`,
    `model_reasoning_effort = ${JSON.stringify(effort)}`,
    '',
    `[projects.${JSON.stringify(worktree)}]`,
    'trust_level = "trusted"',
    '',
  ].join('\n');
  writeFileSync(join(codexHome, 'config.toml'), configToml, { mode: 0o600 });
  return codexHome;
}

function checkHooksSupportedForClient(client) {
  // packages/cli/src/init-mcp.ts restricts --hooks to --client claude or all.
  return client === 'claude' || client === 'all';
}

async function runClaudeAsync(prompt, worktree, env, { model, maxBudgetUsd, timeoutMs }) {
  return new Promise((resolveRun) => {
    const t0 = Date.now();
    const args = [
      '-p',
      prompt,
      '--model',
      model,
      '--output-format',
      'stream-json',
      '--verbose',
      '--dangerously-skip-permissions',
      '--no-session-persistence',
      '--max-budget-usd',
      String(maxBudgetUsd),
    ];
    const child = spawn(CLAUDE_BIN, args, {
      cwd: worktree,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveRun({
        exitCode: code,
        timedOut,
        harnessWallMs: Date.now() - t0,
        stdout,
        stderr,
      });
    });
  });
}

async function runCodexAsync(prompt, worktree, env, { model, effort, timeoutMs }) {
  return new Promise((resolveRun) => {
    const t0 = Date.now();
    const args = [
      'exec',
      '--json',
      '--ephemeral',
      '--dangerously-bypass-approvals-and-sandbox',
      '--model',
      model,
      '-c',
      `model_reasoning_effort=${JSON.stringify(effort)}`,
      '-C',
      worktree,
      prompt,
    ];
    const child = spawn(CODEX_BIN, args, {
      cwd: worktree,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveRun({
        exitCode: code,
        timedOut,
        harnessWallMs: Date.now() - t0,
        stdout,
        stderr,
      });
    });
  });
}

async function executeTrial({
  agent,
  model,
  effort,
  codexAuthInfo,
  benchCase,
  arm,
  rep,
  templateDir,
  armBSeedDb,
  expectedFixId,
  armCResultDb,
  sieConfig,
  maxBudgetUsd,
  timeoutMs,
  scratchRoot,
}) {
  const trialDir = join(scratchRoot, `${benchCase.id}__${arm}__r${rep}`);
  const worktree = join(trialDir, 'repo');
  const dbPath = join(trialDir, 'fixes.sqlite3');
  mkdirSync(trialDir, { recursive: true });
  cpSync(templateDir, worktree, { recursive: true, verbatimSymlinks: true });

  // Prepare DB, isolated agent config, and Catizen init per arm
  let runEnv;
  let hooksApplied = false;
  if (arm === 'A') {
    runEnv = { ...process.env, CATIZEN_NO_AUTH_FILE: '1' };
    delete runEnv.CATIZEN_API_URL;
    delete runEnv.CATIZEN_API_TOKEN;
    delete runEnv.CATIZEN_FIX_DB;
    delete runEnv.SIE_BASE_URL;
    delete runEnv.SIE_API_KEY;
    if (agent === 'codex') {
      const codexHome = createIsolatedCodexHome(trialDir, worktree, {
        model,
        effort,
        sourceAuthPath: codexAuthInfo?.sourceAuthPath,
      });
      const isoXdg = join(trialDir, 'iso-xdg');
      mkdirSync(isoXdg, { recursive: true });
      runEnv.CODEX_HOME = codexHome;
      runEnv.XDG_CONFIG_HOME = isoXdg;
    }
    if (
      existsSync(join(worktree, '.codex')) ||
      existsSync(join(worktree, 'AGENTS.md')) ||
      existsSync(join(worktree, '.mcp.json')) ||
      existsSync(join(worktree, 'CLAUDE.md'))
    ) {
      throw new Error(`Arm A baseline leaked agent/Catizen config in ${worktree}`);
    }
  } else {
    if (arm === 'B') {
      copyFileSync(armBSeedDb, dbPath);
    } else if (arm === 'C2') {
      if (armCResultDb && existsSync(armCResultDb)) {
        copyFileSync(armCResultDb, dbPath);
      }
    }
    const iso = createShimAndIsoEnv(trialDir, dbPath, sieConfig);
    runEnv = iso.env;
    if (agent === 'codex') {
      runEnv.CODEX_HOME = createIsolatedCodexHome(trialDir, worktree, {
        model,
        effort,
        sourceAuthPath: codexAuthInfo?.sourceAuthPath,
      });
    }
    hooksApplied = checkHooksSupportedForClient(agent, runEnv);
    const initArgs = ['init', '--mcp', '--client', agent, ...(hooksApplied ? ['--hooks'] : []), '--repo', worktree];
    const init = runCmd('catizen', initArgs, worktree, runEnv);
    if (init.status !== 0) {
      throw new Error(`catizen init failed (${arm}): ${init.stderr || init.stdout}`);
    }
    if (agent === 'codex') {
      if (!existsSync(join(worktree, '.codex', 'config.toml')) || !existsSync(join(worktree, 'AGENTS.md'))) {
        throw new Error(`catizen init --client codex did not create .codex/config.toml and AGENTS.md in ${worktree}`);
      }
    }
  }

  const c2TargetIds = arm === 'C2' && existsSync(dbPath) ? readFixDbIds(dbPath).map((r) => r.id) : [];
  const checkExpectedIds = arm === 'B' ? (expectedFixId ? [expectedFixId] : []) : arm === 'C2' ? c2TargetIds : [];

  const prompt = `Fix this bug: ${benchCase.bugReport} Run the tests to confirm.`;
  const agentRun =
    agent === 'codex'
      ? await runCodexAsync(prompt, worktree, runEnv, { model, effort, timeoutMs })
      : await runClaudeAsync(prompt, worktree, runEnv, { model, maxBudgetUsd, timeoutMs });

  const parsed =
    agent === 'codex'
      ? parseCodexJsonl(agentRun.stdout, agentRun.stderr, agentRun.exitCode, checkExpectedIds)
      : parseClaudeStreamJson(agentRun.stdout, checkExpectedIds[0] || null);

  if (!agentRun.timedOut && parsed.isInfraError) {
    rmSync(trialDir, { recursive: true, force: true });
    const resetHint = parsed.rateLimitResetsAt
      ? ` resetsAt=${new Date(parsed.rateLimitResetsAt * 1000).toISOString()}`
      : '';
    const err = new Error(
      `${agent} infra/rate-limit error on ${benchCase.id} arm=${arm} rep=${rep}:${resetHint} ${parsed.errorMessage || agentRun.stderr.slice(-300)}`,
    );
    err.code = parsed.isRateLimit ? 'RATE_LIMIT' : 'INFRA_ERROR';
    err.resetsAt = parsed.rateLimitResetsAt;
    throw err;
  }

  // Score: run existing tests AND hidden regression test
  const existingCheck = benchCase.runExistingTests(worktree);
  const hiddenCheck = benchCase.runHiddenRegression(worktree);
  const pass = !agentRun.timedOut && existingCheck.passed && hiddenCheck.passed;
  const outcome = pass ? 'passed' : agentRun.timedOut ? 'timeout' : 'failed_fix';
  const dbFixesAfter = arm === 'A' ? [] : readFixDbIds(dbPath);

  const record = {
    agent,
    model,
    effort: agent === 'codex' ? effort : null,
    caseId: benchCase.id,
    caseKind: benchCase.kind,
    repoName: benchCase.repoName,
    arm,
    rep,
    pass,
    outcome,
    existingTestsPassed: existingCheck.passed,
    existingDetail: existingCheck.detail,
    hiddenRegressionPassed: hiddenCheck.passed,
    hiddenDetail: hiddenCheck.detail,
    timedOut: agentRun.timedOut,
    exitCode: agentRun.exitCode,
    exitSubtype: parsed.exitSubtype,
    isError: parsed.isError,
    apiError: parsed.apiError,
    mcpInfraError: Boolean(parsed.mcpInfraError),
    hooksApplied,
    wallMs: parsed.durationMs || agentRun.harnessWallMs,
    harnessWallMs: agentRun.harnessWallMs,
    durationApiMs: parsed.durationApiMs,
    turns: parsed.turns,
    commandCalls: parsed.commandCalls,
    fileChanges: parsed.fileChanges,
    costUsd: parsed.costUsd,
    tokens: parsed.tokens,
    searchCalled: parsed.searchCalled,
    retrievedRightFix: arm === 'B' || arm === 'C2' ? parsed.retrievedRightFix : false,
    searchCalls: parsed.searchCalls,
    reportOutcomeCalled: parsed.reportOutcomeCalled,
    reportOutcomeCalls: parsed.reportOutcomeCalls,
    saveCalled: parsed.saveCalled,
    saveCalls: parsed.saveCalls,
    c2SourceFixCount: arm === 'C2' ? c2TargetIds.length : null,
    dbFixCountAfter: dbFixesAfter.length,
    dbFixIdsAfter: dbFixesAfter.map((f) => f.id),
  };

  // Preserve Arm C's DB for Arm C2, clean up heavy repo copy
  const savedDbForC2 = arm === 'C' && existsSync(dbPath) ? join(scratchRoot, `${benchCase.id}__C_db_r${rep}.sqlite3`) : null;
  if (savedDbForC2) copyFileSync(dbPath, savedDbForC2);
  rmSync(trialDir, { recursive: true, force: true });

  return { record, savedDbForC2 };
}

function stats(values) {
  if (!values.length) return { n: 0, median: 0, min: 0, max: 0, mean: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    n: sorted.length,
    median,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    mean: sum / sorted.length,
  };
}

function pctSavings(baseline, treatment) {
  if (!baseline) return null;
  return ((baseline - treatment) / baseline) * 100;
}

function summarizeGroup(rows) {
  const passCount = rows.filter((r) => r.pass).length;
  const costValues = rows.map((r) => r.costUsd).filter((v) => typeof v === 'number' && Number.isFinite(v));
  const hasCosts = costValues.length === rows.length && rows.length > 0;
  const cmdValues = rows.map((r) => r.commandCalls).filter((v) => typeof v === 'number' && Number.isFinite(v));
  const searchCountValues = rows.map((r) => (Array.isArray(r.searchCalls) ? r.searchCalls.length : r.searchCalled ? 1 : 0));
  const saveCountValues = rows.map((r) => (Array.isArray(r.saveCalls) ? r.saveCalls.length : r.saveCalled ? 1 : 0));
  const outcomeCountValues = rows.map((r) =>
    Array.isArray(r.reportOutcomeCalls) ? r.reportOutcomeCalls.length : r.reportOutcomeCalled ? 1 : 0,
  );
  return {
    n: rows.length,
    passes: passCount,
    failedFixes: rows.filter((r) => !r.pass && !r.timedOut).length,
    timeouts: rows.filter((r) => r.timedOut).length,
    passRate: rows.length ? passCount / rows.length : 0,
    totalTokens: stats(rows.map((r) => r.tokens.total)),
    uncachedTokens: stats(rows.map((r) => r.tokens.uncached)),
    inputTokens: stats(rows.map((r) => r.tokens.input)),
    uncachedInputTokens: stats(rows.map((r) => r.tokens.uncachedInput ?? r.tokens.input)),
    outputTokens: stats(rows.map((r) => r.tokens.output)),
    cacheReadTokens: stats(rows.map((r) => r.tokens.cacheRead)),
    cacheWriteTokens: stats(rows.map((r) => r.tokens.cacheWrite)),
    costUsd: hasCosts ? stats(costValues) : null,
    wallMs: stats(rows.map((r) => r.wallMs)),
    turns: stats(rows.map((r) => r.turns)),
    commandCalls: cmdValues.length ? stats(cmdValues) : null,
    mcpCallsTotal: rows.reduce(
      (sum, r, i) => sum + searchCountValues[i] + saveCountValues[i] + outcomeCountValues[i],
      0,
    ),
    searchCallCount: searchCountValues.reduce((a, b) => a + b, 0),
    saveCallCount: saveCountValues.reduce((a, b) => a + b, 0),
    reportOutcomeCallCount: outcomeCountValues.reduce((a, b) => a + b, 0),
    searchCallRate: rows.length ? rows.filter((r) => r.searchCalled).length / rows.length : 0,
    retrievedRightRate: rows.length ? rows.filter((r) => r.retrievedRightFix).length / rows.length : 0,
    saveCallRate: rows.length ? rows.filter((r) => r.saveCalled).length / rows.length : 0,
    reportOutcomeRate: rows.length ? rows.filter((r) => r.reportOutcomeCalled).length / rows.length : 0,
  };
}

function fmtPct(v) {
  if (v === null || !Number.isFinite(v)) return 'n/a';
  const sign = v > 0 ? '+' : '';
  return `${sign}${v.toFixed(1)}%`;
}

function fmtUsd(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return 'n/a';
  return `$${v.toFixed(4)}`;
}

function fmtSec(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

function fmtInt(n) {
  return Math.round(n).toLocaleString('en-US');
}

function buildReportMarkdown(output) {
  const { meta, aggregate, aggregateByKind, perCase, infraErrors = [] } = output;
  const isCodex = meta.agent === 'codex';
  const lines = [];
  lines.push(`# Catizen A/B Savings Benchmark Report (${isCodex ? 'Codex CLI' : 'Claude Code CLI'})`);
  lines.push('');
  lines.push(`- **Measured at**: ${meta.measuredAt}`);
  if (isCodex) {
    lines.push(
      `- **Agent**: Codex CLI (\`codex exec --json --ephemeral --dangerously-bypass-approvals-and-sandbox --model ${meta.model} -c model_reasoning_effort=${JSON.stringify(meta.effort)}\`)`,
    );
    lines.push(`- **Codex version / auth**: ${meta.codexVersion || 'codex'} (${meta.codexAuthMethod || 'ChatGPT subscription'})`);
    lines.push('- **Billing / cost**: ChatGPT subscription quota (no per-run USD billing reported by `codex exec --json`; dollar cost omitted rather than estimated)');
  } else {
    lines.push(`- **Agent**: Claude Code CLI (\`claude -p --model ${meta.model} --dangerously-skip-permissions\`)`);
  }
  lines.push(
    `- **Retrieval backend**: ${meta.retrieval.backend} (\`${meta.retrieval.baseUrl}\`, embed: \`${meta.retrieval.embedModel}\`, rerank: \`${meta.retrieval.rerankModel || 'disabled'}\`)`,
  );
  lines.push(
    `- **Arm B seed corpus**: ${meta.seed.savedCount} fixes (${meta.seed.totalJsCommunity} JS/TS from \`data/community-fixes.json\` + ${Object.keys(CASE_SEED_FIXES).length} real-repo case fixes)`,
  );
  lines.push(
    `- **Coverage**: ${meta.totalRuns}/${meta.expectedRuns} valid runs (${((meta.coverageRate || 0) * 100).toFixed(1)}%; target ${meta.reps} reps × ${meta.caseCount} cases × ${meta.arms.length} arms; infra errors: ${meta.infraErrorCount || 0})`,
  );
  if (meta.quotaLimitReached) {
    lines.push(`- **Quota limit**: **REACHED** — ${meta.quotaLimitMessage}`);
  }
  if (!isCodex && meta.totalSpendUsd !== null) {
    lines.push(`- **Total billed spend**: **$${meta.totalSpendUsd.toFixed(4)}**`);
  }
  lines.push('');

  if (isCodex) {
    lines.push('> [!NOTE]');
    lines.push('> **Codex JSON token semantics**: In `codex exec --json`, `usage.cached_input_tokens` is a subset of `usage.input_tokens` (`cached_input_tokens <= input_tokens`). Accordingly, `Total Tokens = input_tokens + output_tokens`, `Uncached Input = input_tokens - cached_input_tokens`, and `Uncached Tokens = (input_tokens - cached_input_tokens) + output_tokens`.');
    lines.push('');
  }

  const pushSummarySection = (heading, agg) => {
    lines.push(heading);
    lines.push('');
    const costHeader = isCodex ? 'Cmds (med)' : 'Median Cost (min–max)';
    lines.push(
      `| Arm | n | Pass Rate (Fail / TO) | Median Total Tokens (min–max) | Median Cached Input | Median Uncached Tokens (min–max) | ${costHeader} | Median Wall Time (min–max) | \`search\` / Right / \`save\` / \`outcome\` (calls) |`,
    );
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
    for (const arm of meta.arms) {
      const s = agg.byArm[arm];
      if (!s) continue;
      const costOrCmd = isCodex
        ? s.commandCalls
          ? s.commandCalls.median.toFixed(1)
          : '0'
        : s.costUsd
          ? `${fmtUsd(s.costUsd.median)} (${fmtUsd(s.costUsd.min)}–${fmtUsd(s.costUsd.max)})`
          : 'n/a';
      const mcpStr =
        arm === 'A'
          ? 'n/a (0)'
          : `${(s.searchCallRate * 100).toFixed(0)}% / ${(s.retrievedRightRate * 100).toFixed(0)}% / ${(s.saveCallRate * 100).toFixed(0)}% / ${(s.reportOutcomeRate * 100).toFixed(0)}% (${s.mcpCallsTotal})`;
      lines.push(
        `| **${arm}** | ${s.n} | ${s.passes}/${s.n} (${(s.passRate * 100).toFixed(0)}%; ${s.failedFixes}F/${s.timeouts}T) | ${fmtInt(s.totalTokens.median)} (${fmtInt(s.totalTokens.min)}–${fmtInt(s.totalTokens.max)}) | ${fmtInt(s.cacheReadTokens.median)} | ${fmtInt(s.uncachedTokens.median)} (${fmtInt(s.uncachedTokens.min)}–${fmtInt(s.uncachedTokens.max)}) | ${costOrCmd} | ${fmtSec(s.wallMs.median)} (${fmtSec(s.wallMs.min)}–${fmtSec(s.wallMs.max)}) | ${mcpStr} |`,
      );
    }
    lines.push('');
    lines.push('#### Savings & Overhead (positive = savings vs Arm A; negative = overhead/cost increase)');
    lines.push('');
    lines.push('| Comparison | Total Tokens Savings | Uncached Tokens Savings | Cached Input Savings | Cost Savings | Wall Time Savings |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
    for (const [label, cmp] of Object.entries(agg.comparisons)) {
      lines.push(
        `| ${label} | ${fmtPct(cmp.totalTokensSavingsPct)} | ${fmtPct(cmp.uncachedTokensSavingsPct)} | ${fmtPct(cmp.cachedInputSavingsPct)} | ${fmtPct(cmp.costSavingsPct)} | ${fmtPct(cmp.wallMsSavingsPct)} |`,
      );
    }
    lines.push('');
  };

  pushSummarySection('## Aggregate Results (all cases)', aggregate);

  if (aggregateByKind?.['real-repo'] && Object.keys(aggregateByKind['real-repo'].byArm).length) {
    pushSummarySection('### Breakdown: Real Repositories (`fixtures/cases/*`)', aggregateByKind['real-repo']);
  }
  if (aggregateByKind?.['bench-fixture'] && Object.keys(aggregateByKind['bench-fixture'].byArm).length) {
    pushSummarySection('### Breakdown: Modeled Small Repros (`fixtures/bench/*`)', aggregateByKind['bench-fixture']);
  }

  lines.push('## Per-Case Results (Medians across reps)');
  lines.push('');
  lines.push(
    '| Case | Arm | n | Pass | Total Tokens (min–max) | Cached / Uncached Tokens | Wall Time (min–max) | `search` / Right / `save` / `outcome` | Savings vs A (Total / Uncached / Time) |',
  );
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |');
  for (const c of perCase) {
    const base = c.byArm.A;
    for (const arm of meta.arms) {
      const s = c.byArm[arm];
      if (!s) continue;
      let cmpStr = '—';
      if (arm !== 'A' && base && base.n > 0) {
        const dt = pctSavings(base.totalTokens.median, s.totalTokens.median);
        const du = pctSavings(base.uncachedTokens.median, s.uncachedTokens.median);
        const dw = pctSavings(base.wallMs.median, s.wallMs.median);
        cmpStr = `${fmtPct(dt)} / ${fmtPct(du)} / ${fmtPct(dw)}`;
      }
      const mcpStr =
        arm === 'A'
          ? 'n/a'
          : `${Math.round(s.searchCallRate * 100)}% / ${Math.round(s.retrievedRightRate * 100)}% / ${Math.round(s.saveCallRate * 100)}% / ${Math.round(s.reportOutcomeRate * 100)}% (${s.mcpCallsTotal})`;
      lines.push(
        `| \`${c.caseId}\` | ${arm} | ${s.n}/${meta.reps} | ${s.passes}/${s.n} | ${fmtInt(s.totalTokens.median)} (${fmtInt(s.totalTokens.min)}–${fmtInt(s.totalTokens.max)}) | ${fmtInt(s.cacheReadTokens.median)} / ${fmtInt(s.uncachedTokens.median)} | ${fmtSec(s.wallMs.median)} (${fmtSec(s.wallMs.min)}–${fmtSec(s.wallMs.max)}) | ${mcpStr} | ${cmpStr} |`,
      );
    }
  }
  lines.push('');

  if (infraErrors.length) {
    lines.push('## Infrastructure / Quota Errors (excluded from pass rates & medians)');
    lines.push('');
    lines.push('| Timestamp | Case | Arm | Rep | Code | Detail |');
    lines.push('| --- | --- | --- | ---: | --- | --- |');
    for (const e of infraErrors) {
      lines.push(`| ${e.timestamp} | \`${e.caseId}\` | ${e.arm} | ${e.rep} | ${e.code} | ${String(e.message || '').replace(/\|/g, '\\|').slice(0, 180)} |`);
    }
    lines.push('');
  }

  lines.push('## Methodology, Confounders & Honest Caveats');
  lines.push('');
  if (isCodex) {
    lines.push(
      `- **Arm A (Control)**: Fresh repo snapshot with no \`.codex/config.toml\`, no \`AGENTS.md\`, no Catizen MCP/shim, and an isolated \`CODEX_HOME\` (auth + fixed model/effort + trusted worktree only; no global user hooks, plugins, or \`~/.codex/AGENTS.md\`).`,
    );
    lines.push(
      `- **Arm B (Warm Memory)**: \`catizen init --mcp --client codex\` (note: \`--hooks\` is not supported for \`codex\` in \`packages/cli/src/init-mcp.ts\`), isolated \`HOME\`/\`XDG_CONFIG_HOME\`/\`CODEX_HOME\` + \`CATIZEN_NO_AUTH_FILE=1\` (no prod sync), backed by local SIE and pre-seeded with ${meta.seed.savedCount} fixes via MCP \`save_fix\`.`,
    );
  } else {
    lines.push('- **Arm A (Control)**: Fresh repo snapshot with no `.mcp.json`, no Catizen `CLAUDE.md` guidance, and no Claude hooks.');
    lines.push(
      `- **Arm B (Warm Memory)**: \`catizen init --mcp --client claude --hooks\` using the local CLI, isolated \`HOME\`/\`XDG_CONFIG_HOME\` + \`CATIZEN_NO_AUTH_FILE=1\` (no prod sync), backed by local SIE and pre-seeded with ${meta.seed.savedCount} fixes via MCP \`save_fix\`.`,
    );
  }
  lines.push('- **Arm C (Cold Memory)**: Same Catizen setup starting with an empty SQLite fix store; measures cold search overhead and whether the agent saves its passing resolution afterward.');
  lines.push('- **Arm C2 (Teammate Reuse)**: Fresh repo copy pointed at the exact SQLite store produced by the paired Arm C run.');
  lines.push('- **Confounders**:');
  lines.push(
    `  1. **Model variance & ceiling effect**: Small sample size (\`n=${meta.reps}\` per case × arm) with \`${meta.model}\` means turn-to-turn randomness in extra test/typecheck passes or file exploration can swing wall time and tokens significantly.`,
  );
  lines.push(
    '  2. **Tiny / medium repos understate real-world exploration savings**: The 2 `fixtures/bench/*` repos have 4–5 small source files. On a 5-file codebase, Arm A can read the entire repo in 1–2 turns, whereas MCP tool call + `search_fixes` + `report_fix_outcome`/`save_fix` adds fixed MCP turn overhead. Larger repos (`p-queue`, `async-cache-dedupe`, `swr`) give a fairer picture, though still smaller than multi-service monorepos.',
  );
  lines.push('  3. **Public repo contamination**: `p-queue`, `async-cache-dedupe`, and `swr` are open-source libraries that may appear in model pretraining data.');
  lines.push('  4. **Seeded memory is best-case**: Arm B has an expertly written verified fix summary already present in the seeded store; Arm C2 reflects realistic agent-authored fixes saved by the coding agent itself.');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function buildComparison(baseSummary, targetSummary) {
  if (!baseSummary || !targetSummary || !baseSummary.n || !targetSummary.n) return null;
  const costSavingsPct =
    baseSummary.costUsd && targetSummary.costUsd
      ? pctSavings(baseSummary.costUsd.median, targetSummary.costUsd.median)
      : null;
  return {
    totalTokensSavingsPct: pctSavings(baseSummary.totalTokens.median, targetSummary.totalTokens.median),
    uncachedTokensSavingsPct: pctSavings(baseSummary.uncachedTokens.median, targetSummary.uncachedTokens.median),
    cachedInputSavingsPct: pctSavings(baseSummary.cacheReadTokens.median, targetSummary.cacheReadTokens.median),
    costSavingsPct,
    wallMsSavingsPct: pctSavings(baseSummary.wallMs.median, targetSummary.wallMs.median),
  };
}

function buildAggregateSection(subsetRuns, allArms) {
  const byArm = {};
  for (const arm of allArms) {
    const subset = subsetRuns.filter((r) => r.arm === arm);
    if (subset.length) byArm[arm] = summarizeGroup(subset);
  }
  const comparisons = {};
  if (byArm.A && byArm.B) comparisons['B vs A (Warm Memory vs Control)'] = buildComparison(byArm.A, byArm.B);
  if (byArm.A && byArm.C2) comparisons['C2 vs A (Teammate Reuse vs Control)'] = buildComparison(byArm.A, byArm.C2);
  if (byArm.A && byArm.C) comparisons['C vs A (Cold Search+Save vs Control)'] = buildComparison(byArm.A, byArm.C);
  return { byArm, comparisons };
}

async function main() {
  const { values } = parseArgs({
    options: {
      agent: { type: 'string', default: 'codex' },
      model: { type: 'string' },
      effort: { type: 'string' },
      cases: { type: 'string' },
      arms: { type: 'string', default: 'A,B,C,C2' },
      reps: { type: 'string', default: '3' },
      concurrency: { type: 'string', default: '1' },
      output: { type: 'string', default: '.catizen/runs/savings' },
      'results-file': { type: 'string' },
      'report-file': { type: 'string' },
      'max-budget': { type: 'string', default: '1.0' },
      'timeout-ms': { type: 'string', default: String(15 * 60 * 1000) },
      'dry-run': { type: 'boolean', default: false },
      resume: { type: 'boolean', default: false },
    },
  });

  const agent = values.agent.trim().toLowerCase();
  if (agent !== 'codex' && agent !== 'claude') {
    throw new Error(`Unsupported --agent '${values.agent}'; expected 'codex' or 'claude'`);
  }
  const model = values.model?.trim() || (agent === 'codex' ? DEFAULT_CODEX_MODEL : DEFAULT_CLAUDE_MODEL);
  const effort = values.effort?.trim() || (agent === 'codex' ? DEFAULT_CODEX_EFFORT : null);

  const selectedCaseIds = values.cases ? values.cases.split(',').map((s) => s.trim()).filter(Boolean) : null;
  const cases = selectedCaseIds ? BENCH_CASES.filter((c) => selectedCaseIds.includes(c.id)) : BENCH_CASES;
  if (!cases.length) throw new Error('No matching benchmark cases selected');

  const arms = values.arms.split(',').map((s) => s.trim()).filter(Boolean);
  const reps = Number.parseInt(values.reps, 10);
  const concurrency = Math.max(1, Number.parseInt(values.concurrency, 10));
  const maxBudgetUsd = Number.parseFloat(values['max-budget']);
  const timeoutMs = Number.parseInt(values['timeout-ms'], 10);
  const outDir = resolve(REPO_ROOT, values.output);
  mkdirSync(outDir, { recursive: true });
  const resultsFile = values['results-file']?.trim() || (agent === 'codex' ? 'codex-results.json' : 'results.json');
  const reportFile = values['report-file']?.trim() || (agent === 'codex' ? 'CODEX_REPORT.md' : 'REPORT.md');
  const resultsPath = join(outDir, resultsFile);
  const reportPath = join(outDir, reportFile);

  const dbKey = `${agent}:${model}:${effort || ''}:${resultsPath}`;
  const armCDbDir = join(tmpdir(), 'catizen-bench-armc-dbs', createHash('sha256').update(dbKey).digest('hex').slice(0, 24));
  if (!values.resume && !values['dry-run']) rmSync(armCDbDir, { recursive: true, force: true });
  mkdirSync(armCDbDir, { recursive: true });

  let codexAuthInfo = null;
  if (agent === 'codex' && !values['dry-run']) {
    codexAuthInfo = verifyCodexAvailability(model, effort);
    console.error(
      `Codex ready: ${codexAuthInfo.version}, auth=${codexAuthInfo.authMethod}, model=${model}, effort=${effort}`,
    );
  }

  console.error(`Probing local SIE at ${DEFAULT_SIE_BASE_URL}...`);
  const sieConfig = await probeLocalSie();
  console.error(`SIE ready: embed=${sieConfig.embedModel}, rerank=${sieConfig.rerankModel || 'disabled'}`);

  console.error(`Preparing ${cases.length} repo template(s) in ${CACHE_BASE}...`);
  const templates = new Map();
  for (const c of cases) {
    const tpl = ensureCaseTemplate(c);
    templates.set(c.id, tpl);
    console.error(`  template ready: ${c.id}`);
  }

  const scratchRoot = mkdtempSync(join(tmpdir(), 'catizen-savings-run-'));
  const armBSeedDb = join(scratchRoot, 'armB-seed.sqlite3');
  console.error('Seeding Arm B local fix store via MCP save_fix...');
  const seedInfo = await seedArmBDatabase(armBSeedDb, sieConfig);
  console.error(`Seeded ${seedInfo.savedCount} fixes into ${armBSeedDb}`);

  if (values['dry-run']) {
    for (const c of cases) {
      const probeDir = join(scratchRoot, `dry-${c.id}`);
      cpSync(templates.get(c.id), probeDir, { recursive: true, verbatimSymlinks: true });
      const existing = c.runExistingTests(probeDir);
      const hidden = c.runHiddenRegression(probeDir);
      console.log(JSON.stringify({ caseId: c.id, existingPassed: existing.passed, hiddenPassedOnBuggy: hidden.passed }));
      if (!existing.passed || hidden.passed) {
        throw new Error(`Dry-run invariant failed for ${c.id}: existing=${existing.passed} hidden=${hidden.passed}`);
      }
      rmSync(probeDir, { recursive: true, force: true });
    }
    rmSync(scratchRoot, { recursive: true, force: true });
    console.error('Dry run passed all invariants.');
    return;
  }

  const runs = [];
  const infraErrors = [];
  let quotaLimitReached = false;
  let quotaLimitMessage = null;
  const completedKeys = new Set();

  if (values.resume && existsSync(resultsPath)) {
    try {
      const prev = JSON.parse(readFileSync(resultsPath, 'utf8'));
      if (Array.isArray(prev.infraErrors)) {
        infraErrors.push(...prev.infraErrors);
      }
      if (Array.isArray(prev.runs)) {
        let skippedInvalid = 0;
        for (const r of prev.runs) {
          if (r.isError && r.tokens?.total === 0 && (r.durationApiMs || 0) === 0) {
            skippedInvalid += 1;
            continue;
          }
          runs.push(r);
          completedKeys.add(`${r.caseId}::${r.arm}::${r.rep}`);
        }
        console.error(
          `Resumed ${runs.length} existing run(s) from ${resultsPath}${skippedInvalid ? ` (purged ${skippedInvalid} 0-token infra error run(s))` : ''}`,
        );
      }
    } catch {}
  }

  const writeIntermediate = () => {
    const allArms = ['A', 'B', 'C', 'C2'].filter((a) => arms.includes(a) || runs.some((r) => r.arm === a));
    const aggregate = buildAggregateSection(runs, allArms);
    const aggregateByKind = {
      'real-repo': buildAggregateSection(runs.filter((r) => r.caseKind === 'real-repo'), allArms),
      'bench-fixture': buildAggregateSection(runs.filter((r) => r.caseKind === 'bench-fixture'), allArms),
    };

    const caseOrder = BENCH_CASES.filter((c) => cases.some((sc) => sc.id === c.id) || runs.some((r) => r.caseId === c.id));
    const perCase = caseOrder.map((c) => {
      const cRuns = runs.filter((r) => r.caseId === c.id);
      const cByArm = {};
      for (const arm of allArms) {
        const subset = cRuns.filter((r) => r.arm === arm);
        if (subset.length) cByArm[arm] = summarizeGroup(subset);
      }
      return {
        caseId: c.id,
        caseKind: c.kind,
        repoName: c.repoName,
        byArm: cByArm,
      };
    });

    const expectedRuns = caseOrder.length * allArms.length * reps;
    const costRuns = runs.filter((r) => typeof r.costUsd === 'number' && Number.isFinite(r.costUsd));
    const totalSpendUsd = costRuns.length === runs.length && agent === 'claude' ? costRuns.reduce((s, r) => s + r.costUsd, 0) : null;

    const output = {
      schemaVersion: 2,
      meta: {
        measuredAt: new Date().toISOString(),
        agent,
        model,
        effort,
        codexVersion: codexAuthInfo?.version ?? null,
        codexAuthMethod: codexAuthInfo?.authMethod ?? null,
        hooksSupported: checkHooksSupportedForClient(agent, process.env),
        arms: allArms,
        caseCount: caseOrder.length,
        reps,
        concurrency,
        maxBudgetUsd: agent === 'claude' ? maxBudgetUsd : null,
        timeoutMs,
        retrieval: sieConfig,
        seed: { savedCount: seedInfo.savedCount, totalJsCommunity: seedInfo.totalJsCommunity },
        expectedRuns,
        totalRuns: runs.length,
        coverageRate: expectedRuns ? runs.length / expectedRuns : 0,
        infraErrorCount: infraErrors.length,
        quotaLimitReached,
        quotaLimitMessage,
        totalSpendUsd,
      },
      aggregate,
      aggregateByKind,
      perCase,
      infraErrors,
      runs,
    };

    writeFileSync(resultsPath, `${JSON.stringify(output, null, 2)}\n`);
    writeFileSync(reportPath, buildReportMarkdown(output));
    return output;
  };

  try {
    const orderedArms = ['A', 'B', 'C', 'C2'].filter((a) => arms.includes(a));

    async function runOneItem({ c, arm, rep }) {
      const armCDbFile = join(armCDbDir, `${c.id}__r${rep}.sqlite3`);
      const armCResultDb = arm === 'C2' && existsSync(armCDbFile) ? armCDbFile : null;
      const armCCompleted = completedKeys.has(`${c.id}::C::${rep}`);
      if (arm === 'C2' && !armCResultDb && !armCCompleted) {
        const msg = `Skipped Arm C2 for ${c.id} rep=${rep}: no Arm C result DB available (Arm C did not complete or failed before DB creation)`;
        infraErrors.push({
          timestamp: new Date().toISOString(),
          caseId: c.id,
          arm,
          rep,
          code: 'MISSING_ARMC_DB',
          message: msg,
        });
        writeIntermediate();
        console.error(`[skip]  ${msg}`);
        return;
      }
      if (arm === 'C2') {
        for (let i = infraErrors.length - 1; i >= 0; i -= 1) {
          const e = infraErrors[i];
          if (e.code === 'MISSING_ARMC_DB' && e.caseId === c.id && e.rep === rep) {
            infraErrors.splice(i, 1);
          }
        }
      }

      console.error(`[start] ${c.id} | arm=${arm} | rep=${rep}`);
      try {
        const { record, savedDbForC2 } = await executeTrial({
          agent,
          model,
          effort,
          codexAuthInfo,
          benchCase: c,
          arm,
          rep,
          templateDir: templates.get(c.id),
          armBSeedDb,
          expectedFixId: seedInfo.expectedFixIds[c.id],
          armCResultDb,
          sieConfig,
          maxBudgetUsd,
          timeoutMs,
          scratchRoot,
        });
        if (savedDbForC2) {
          copyFileSync(savedDbForC2, armCDbFile);
          rmSync(savedDbForC2, { force: true });
        }
        runs.push(record);
        completedKeys.add(`${c.id}::${arm}::${rep}`);
        writeIntermediate();
        const costNote = typeof record.costUsd === 'number' ? ` cost=$${record.costUsd.toFixed(4)}` : '';
        console.error(
          `[done]  ${c.id} | arm=${arm} | rep=${rep} | pass=${record.pass} | tok=${record.tokens.total} (uncached=${record.tokens.uncached}, cached=${record.tokens.cacheRead})${costNote} | wall=${(record.wallMs / 1000).toFixed(1)}s | search=${record.searchCalled} right=${record.retrievedRightFix} save=${record.saveCalled} outcome=${record.reportOutcomeCalled} db=${record.dbFixCountAfter}`,
        );
      } catch (err) {
        const code = err?.code || 'INFRA_ERROR';
        const message = err?.message || String(err);
        infraErrors.push({
          timestamp: new Date().toISOString(),
          caseId: c.id,
          arm,
          rep,
          code,
          message,
        });
        if (code === 'RATE_LIMIT') {
          quotaLimitReached = true;
          quotaLimitMessage = message;
        }
        writeIntermediate();
        console.error(`[infra] ${c.id} | arm=${arm} | rep=${rep} | code=${code} | ${message}`);
        if (code === 'RATE_LIMIT') {
          throw err;
        }
      }
    }

    if (concurrency === 1) {
      // Pair A, B, C, C2 per (rep, case) so partial runs due to quota still yield complete 4-arm pairings.
      for (let rep = 1; rep <= reps; rep += 1) {
        for (const c of cases) {
          for (const arm of orderedArms) {
            if (completedKeys.has(`${c.id}::${arm}::${rep}`)) continue;
            await runOneItem({ c, arm, rep });
          }
        }
      }
    } else {
      for (let rep = 1; rep <= reps; rep += 1) {
        const nonC2 = [];
        for (const c of cases) {
          for (const arm of orderedArms) {
            if (arm !== 'C2' && !completedKeys.has(`${c.id}::${arm}::${rep}`)) {
              nonC2.push({ c, arm, rep });
            }
          }
        }
        const runParallel = async (items) => {
          let idx = 0;
          const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
            while (idx < items.length) {
              const item = items[idx++];
              await runOneItem(item);
            }
          });
          await Promise.all(workers);
        };
        await runParallel(nonC2);
        if (orderedArms.includes('C2')) {
          const c2Items = [];
          for (const c of cases) {
            if (!completedKeys.has(`${c.id}::C2::${rep}`)) {
              c2Items.push({ c, arm: 'C2', rep });
            }
          }
          await runParallel(c2Items);
        }
      }
    }

    const finalOut = writeIntermediate();
    console.log(
      JSON.stringify(
        {
          agent: finalOut.meta.agent,
          model: finalOut.meta.model,
          effort: finalOut.meta.effort,
          totalRuns: finalOut.meta.totalRuns,
          expectedRuns: finalOut.meta.expectedRuns,
          coverageRate: finalOut.meta.coverageRate,
          infraErrorCount: finalOut.meta.infraErrorCount,
          quotaLimitReached: finalOut.meta.quotaLimitReached,
          totalSpendUsd: finalOut.meta.totalSpendUsd,
          resultsPath,
          reportPath,
        },
        null,
        2,
      ),
    );
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
}

await main();
