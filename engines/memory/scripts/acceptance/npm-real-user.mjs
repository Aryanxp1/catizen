#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, cp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const argValue = name => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const tarballArg = argValue('--tarball');
const tarball = tarballArg === undefined ? null : resolve(tarballArg);
const cliPackage = JSON.parse(await readFile(join(root, 'packages/cli/package.json'), 'utf8'));
const expectedVersion = argValue('--version') ?? cliPackage.version;
assert.match(expectedVersion, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, `invalid expected version: ${expectedVersion}`);
const packageLabel = tarball ? 'local tarball' : `catizen@${expectedVersion}`;
const label = tarball ? 'patched-tarball' : `npm-${expectedVersion}`;
const base = await mkdtemp(join(tmpdir(), 'catizen-real-user-'));
const home = join(base, 'home');
const prefix = join(base, 'global');
const repo = join(base, 'p-memoize');
await Promise.all([mkdir(home), mkdir(join(home, '.config'), { recursive: true })]);
const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), PATH: `${join(prefix, 'bin')}:${process.env.PATH}` };
delete env.NODE_TEST_CONTEXT;
const results = [];
const start = performance.now();
let client;
let cliCalls = 0;
let mcpCalls = 0;

function run(command, argv, cwd = base, timeout = 300000) {
  return new Promise((resolvePromise, reject) => {
    const t = performance.now();
    const child = spawn(command, argv, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', c => stdout += c);
    child.stderr.setEncoding('utf8').on('data', c => stderr += c);
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.on('error', reject);
    child.on('close', code => { clearTimeout(timer); resolvePromise({ code, stdout, stderr, ms: Math.round(performance.now() - t) }); });
  });
}
async function cli(name, argv, expected, check = () => {}) {
  const r = await run('catizen', argv);
  const record = { name, kind: 'cli', temperature: cliCalls++ === 0 ? 'cold' : 'warm', expectedExitCode: expected, actualExitCode: r.code, ms: r.ms, stdout: r.stdout.trim(), stderr: r.stderr.trim(), passed: r.code === expected };
  results.push(record);
  assert.equal(r.code, expected, `${name}: ${r.stderr}\n${r.stdout}`);
  check(r);
  return r;
}
async function tool(client, name, input, check = () => {}) {
  const t = performance.now();
  const r = await client.callTool({ name, arguments: input });
  const ms = Math.round(performance.now() - t);
  const body = (r.content ?? []).map(c => c.text ?? '').join('\n');
  results.push({ name, kind: 'mcp', temperature: mcpCalls++ === 0 ? 'cold' : 'warm', ms, output: body.slice(0, 1000), passed: r.isError !== true });
  assert.equal(r.isError, false, `${name}: ${body}`);
  check(body);
  return JSON.parse(body);
}
try {
  const install = await run('npm', ['install', '-g', '--prefix', prefix, '--no-audit', '--no-fund', '--cache', join(tmpdir(), 'catizen-npm-real-user-cache'), tarball ?? `catizen@${expectedVersion}`]);
  assert.equal(install.code, 0, install.stderr);
  results.push({ name: 'install', kind: 'setup', ms: install.ms, passed: true });
  const clone = await run('git', ['clone', '--quiet', 'https://github.com/sindresorhus/p-memoize.git', repo]);
  assert.equal(clone.code, 0, clone.stderr);
  const checkout = await run('git', ['checkout', '--quiet', '2822ff68ddecfef0abbddb8b52295f6d2f012fa4'], repo);
  assert.equal(checkout.code, 0, checkout.stderr);
  const deps = await run('npm', ['install', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund'], repo);
  assert.equal(deps.code, 0, deps.stderr);
  const sourceFile = 'index.ts';
  const original = await readFile(join(repo, sourceFile), 'utf8');
  await writeFile(join(repo, 'acceptance.test.mjs'), `import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport pMemoize from './index.ts';\ntest('memoizes a resolved async result', async () => { let calls = 0; const fn = pMemoize(async () => ++calls); assert.equal(await fn(), 1); assert.equal(await fn(), 1); assert.equal(calls, 1); });\n`);
  results.push({ name: 'clone and prepare pinned p-memoize', kind: 'setup', ms: clone.ms + checkout.ms + deps.ms, passed: true });

  await cli('version', ['--version'], 0, r => assert.equal(r.stdout.trim(), expectedVersion));
  await cli('doctor --mcp --json', ['doctor', '--mcp', '--json'], 0, r => assert.doesNotThrow(() => JSON.parse(r.stdout)));
  await cli('init --mcp --client codex', ['init', '--mcp', '--client', 'codex', '--repo', repo], 0, r => assert.match(r.stdout, /codex|\.mcp/i));
  await cli('init --ci', ['init', '--ci', '--repo', repo], 0, r => assert.match(r.stdout, /workflow|created|written/i));
  await cli('preflight', ['preflight', '--task', 'Preserve cached result on retry', '--repo', repo], 0, r => assert.ok(r.stdout.trim()));
  await cli('guard empty lock', ['guard', '--repo', repo], 0, r => assert.match(r.stdout, /no protection|no .*lock|pass|not initialized/i));

  const transport = new StdioClientTransport({ command: 'catizen', args: ['mcp'], env });
  client = new Client({ name: 'catizen-real-user-acceptance', version: '1.0.0' });
  await client.connect(transport);
  const fix = await tool(client, 'save_fix', {
    title: 'Preserve cached result on retry', symptom: 'A concurrent retry executes the async function twice',
    context: 'A cached promise is removed before the previous background refresh completes.',
    resolution: 'Keep the in-flight refresh promise in the cache until it settles.',
    verification: { check: 'node --test acceptance.test.mjs', outcome: 'passed' },
  });
  const fixId = fix.id ?? fix.fix?.id;
  assert.ok(fixId, JSON.stringify(fix));
  await tool(client, 'search_fixes', { symptom: 'A concurrent retry executes the async function twice', context: 'cached promise background refresh' }, b => assert.match(b, /cached|retry/i));
  // Seed the real regression before preparation so its reproduction check is meaningful.
  await writeFile(join(repo, sourceFile), `${original}\nthrow new Error('acceptance regression');\n`);
  const repair = await tool(client, 'prepare_repair', { fixId, repoPath: repo, targetFiles: [sourceFile], reproduce: { command: ['node', '--test', 'acceptance.test.mjs'], testPaths: ['acceptance.test.mjs'] } });
  assert.equal(repair.status, 'READY');
  assert.equal(repair.reproduction?.status, 'REPRODUCED');
  await writeFile(join(repo, sourceFile), original);
  const verifyGood = await tool(client, 'verify_repair', { repoPath: repo, repairId: repair.repairId, command: ['node', '--test', 'acceptance.test.mjs'], testPaths: ['acceptance.test.mjs'], protect: true });
  assert.equal(verifyGood.status, 'PASS');
  await writeFile(join(repo, sourceFile), `${original}\n// acceptance mutation: intentional failure\nthrow new Error('acceptance regression');\n`);
  await cli('guard broken', ['guard', '--repo', repo], 1, r => assert.ok(r.stdout));
  await writeFile(join(repo, sourceFile), original);
  await cli('guard fixed', ['guard', '--repo', repo], 0, r => assert.ok(r.stdout));
  await tool(client, 'check_protected_changes', { repoPath: repo, changedPaths: [sourceFile] });
  const rollbackStarted = performance.now();
  const rollbackResult = await client.callTool({ name: 'rollback_repair', arguments: { repoPath: repo, repairId: repair.repairId } });
  const rollbackBody = rollbackResult.structuredContent ?? {};
  results.push({ name: 'rollback_repair', kind: 'mcp', temperature: mcpCalls++ === 0 ? 'cold' : 'warm', ms: Math.round(performance.now() - rollbackStarted), output: JSON.stringify(rollbackBody), passed: rollbackBody.status === 'ROLLED_BACK' });
  await writeFile(join(repo, sourceFile), original);
  await tool(client, 'retire_fix', { id: fixId, reason: 'Acceptance replay complete', repoPath: repo });
  await client.close();
  client = undefined;

  const discovery = join(base, 'stale-cache');
  await cp(join(root, 'fixtures/discovery/stale-cache/target'), discovery, { recursive: true });
  await cli('discover stale-cache', ['discover', '--scenario', '.catizen/scenarios/cache.scenario.mjs', '--repo', discovery, '--max-runs', '5', '--budget-ms', '1000'], 1, r => assert.match(r.stdout, /DISCOVERED/));
  await cli('graph --json', ['graph', '--json'], 0, r => assert.doesNotThrow(() => JSON.parse(r.stdout)));
  await cli('propagate --enable', ['propagate', '--enable', '--repo', repo], 0, r => assert.ok(r.stdout));
  await cli('propagate --json', ['propagate', '--json', '--repo', repo], 0, r => assert.doesNotThrow(() => JSON.parse(r.stdout)));
  await cli('library stats', ['library', 'stats'], 0, r => assert.ok(r.stdout));

  const report = { package: packageLabel,generatedAt: new Date().toISOString(), totalMs: Math.round(performance.now() - start), passed: results.filter(r => r.passed).length, failed: results.filter(r => !r.passed).length, results };
  const outputDir = join(root, 'scripts/acceptance/results');
  await mkdir(outputDir, { recursive: true });
  await writeFile(join(outputDir, `${label}.json`), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(join(outputDir, `${label}.md`), `# ${report.package} acceptance\n\n${report.passed} passed, ${report.failed} failed; ${report.totalMs} ms total.\n\n| Step | Type | Temp | Time | Exit | Result |\n|---|---|---|---:|---:|---|\n${results.map(r => `| ${r.name} | ${r.kind} | ${r.temperature ?? '—'} | ${r.ms} ms | ${r.actualExitCode ?? '—'} | ${r.passed ? 'PASS' : 'FAIL'} |`).join('\n')}\n`);
  console.log(`${report.failed ? 'FAIL' : 'PASS'} ${report.passed} passed, ${report.failed} failed; ${report.totalMs} ms; report scripts/acceptance/results/${label}.json`);
  if (report.failed) process.exitCode = 1;
} catch (error) {
  const outputDir = join(root, 'scripts/acceptance/results');
  await mkdir(outputDir, { recursive: true });
  const passed = results.filter(r => r.passed).length;
  const failed = Math.max(1, results.filter(r => !r.passed).length);
  await writeFile(join(outputDir, `${label}.json`), `${JSON.stringify({ package: packageLabel,generatedAt: new Date().toISOString(), passed, failed, results, error: String(error) }, null, 2)}\n`);
  await writeFile(join(outputDir, `${label}.md`), `# ${packageLabel} acceptance\n\nStopped after ${passed} passed steps.\n\n| Step | Type | Temp | Time | Exit | Result |\n|---|---|---|---:|---:|---|\n${results.map(r => `| ${r.name} | ${r.kind} | ${r.temperature ?? '—'} | ${r.ms} ms | ${r.actualExitCode ?? '—'} | ${r.passed ? 'PASS' : 'FAIL'} |`).join('\n')}\n\nFailure: ${String(error).replaceAll('|', '\\|')}\n`);
  console.error(error);
  process.exitCode = 1;
} finally {
  if (client) await client.close().catch(() => {});
  await rm(base, { recursive: true, force: true });
}
