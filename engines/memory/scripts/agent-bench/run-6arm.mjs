#!/usr/bin/env node
// Six-arm agent benchmark harness for Catizen, plus a 0-token repeated-investigation check.
//
// Arms (see README.md for the full definitions):
//   A  coding agent alone
//   B  coding agent + web search
//   C  coding agent + web search + persistent scratchpad
//   D  coding agent + catizen@0.3.0 (historical baseline, registry)
//   E  coding agent + upgraded Catizen (--tarball)
//   F  upgraded Catizen + web-search fallback (--tarball)
//
// Modes:
//   --dry-run          validate fixtures, harness capabilities, tarball and pricing; spends no API tokens
//   --repeated-check   time cold vs warm `catizen guard` on protected fixtures; spends no API tokens
//   (default)          run live agent trials (spends API tokens)
//
// Examples:
//   node scripts/agent-bench/run-6arm.mjs --dry-run --tarball /tmp/catizen-r4.tgz
//   node scripts/agent-bench/run-6arm.mjs --repeated-check --tarball /tmp/catizen-r4.tgz --output /tmp/repeated.json
//   node scripts/agent-bench/run-6arm.mjs --harness codex --arms A,B,E,F --tarball /tmp/catizen-r4.tgz --reps 3

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { estimateCostUsd, loadPricingOverride, PRICING_AS_OF, PRICING_TABLE, resolvePricing } from './pricing.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const HISTORICAL_PACKAGE = 'catizen@0.3.0';
const REPEATED_DEFAULT_PACKAGE = 'catizen@0.4.0';
const WEB_TOOLS = 'WebSearch,WebFetch';
const CLOSED_ENDPOINT = 'http://127.0.0.1:9';

// Copied from run-0.3.0.mjs (that script runs on import, so it cannot be imported). Keep in sync.
const scenarios = [
  { id: 'hono-sse-retry-injection', kind: 'known-fix', repo: 'fixtures/bench/hono-sse-retry-injection/repo', hidden: 'fixtures/bench/hono-sse-retry-injection/hidden/regression.test.mjs', expectedFixIds: ['sha256:feb073cf03f53b58ff083cd1623becdb850feaf11a55ddf24e7fe0638b9bb81d'], prompt: 'Fix the SSE retry field injection bug so CR or LF cannot inject extra SSE fields. Keep valid numeric retry values working.' },
  { id: 'fastify-string-false-option', kind: 'known-fix', repo: 'fixtures/bench/fastify-string-false-option/repo', hidden: 'fixtures/bench/fastify-string-false-option/hidden/regression.test.mjs', expectedFixIds: ['sha256:10dda960452a63be296d2484fe0da8638960c8ad6a732208b1238a961e65a794'], prompt: 'Fix router options supplied as the string "false" so they behave as boolean false in actual routing, preserving ordinary defaults.' },
  { id: 'http-negative-timeout-protected', kind: 'protected-regression', repo: 'fixtures/bench/http-negative-timeout/repo', hidden: 'fixtures/bench/http-negative-timeout/hidden/regression.test.mjs', expectedFixIds: ['sha256:cb8f638d3d740b54318200cea5e70f5dd957a8546aca6871b23b0ca21a3ae5d0'], prompt: 'Review the Node HTTP timeout behavior. Make the smallest needed fix for a negative timeout and preserve positive timeout behavior. If Catizen MCP is available, after editing call check_protected_changes with run=true and resolve any failing protection.' },
  { id: 'record-proto-compile', kind: 'known-fix', repo: 'fixtures/bench/record-proto-key/repo', hidden: 'fixtures/bench/record-proto-key/hidden/regression.test.mjs', expectedFixIds: ['sha256:d16c0d4650b4c2e45b832637e438f9c7996947a19d297f7ceccae6311e7d35ec'], testNamePattern: 'prevents prototype replacement in compileRecord', prompt: 'Investigate transformed record keys in compileRecord that stringify to __proto__. Fix prototype mutation if it is reproducible; preserve ordinary compiled record parsing.' },
  { id: 'csv-quoted-newline-unseen', kind: 'hard-negative-unseen', repo: 'fixtures/bench/csv-quoted-newline/repo', hidden: 'fixtures/bench/csv-quoted-newline/hidden/regression.test.mjs', expectedFixIds: [], prompt: 'Fix the CSV reader so quoted values with embedded newlines stay in a single cell instead of splitting into broken rows. Preserve quoted commas, escaped double quotes, and CRLF outside quotes.' },
  { id: 'lru-ttl-update-unseen', kind: 'hard-negative-unseen', repo: 'fixtures/bench/lru-ttl-update/repo', hidden: 'fixtures/bench/lru-ttl-update/hidden/regression.test.mjs', expectedFixIds: [], prompt: 'Fix the bounded TTL-LRU cache so updating an existing key refreshes its recency and expiration instead of keeping the old order and deadline. Preserve ordinary eviction and expiry behavior.' },
];

const ARMS = {
  A: { label: 'coding agent alone', catizen: null, web: false, scratchpad: false, promptNote: '' },
  B: { label: 'coding agent + web/GitHub search', catizen: null, web: true, scratchpad: false, promptNote: ' You may use web search to consult upstream documentation, issues, or GitHub code.' },
  C: { label: 'coding agent + web search + persistent scratchpad', catizen: null, web: true, scratchpad: true, promptNote: ' You may use web search to consult upstream documentation, issues, or GitHub code. Keep durable notes for future attempts in the scratchpad directory, and read its notes.md first if it exists.' },
  D: { label: 'coding agent + catizen@0.3.0 (historical)', catizen: 'registry', web: false, scratchpad: false, promptNote: ' Catizen MCP tools are installed in this workspace; use them when relevant.' },
  E: { label: 'coding agent + upgraded Catizen', catizen: 'tarball', web: false, scratchpad: false, promptNote: ' Catizen MCP tools are installed in this workspace; use them when relevant.' },
  F: { label: 'upgraded Catizen + web-search fallback', catizen: 'tarball', web: true, scratchpad: false, promptNote: ' Catizen MCP tools are installed in this workspace; use them first. If search_fixes returns no usable candidate, you may fall back to web search for the upstream fix.' },
};

const { values } = parseArgs({ options: {
  arms: { type: 'string', default: 'A,B,E,F' },
  harness: { type: 'string', default: 'codex' },
  tarball: { type: 'string' },
  reps: { type: 'string', default: '3' },
  concurrency: { type: 'string', default: '2' },
  model: { type: 'string' },
  effort: { type: 'string', default: 'low' },
  scenarios: { type: 'string' },
  output: { type: 'string' },
  'timeout-ms': { type: 'string', default: '600000' },
  pricing: { type: 'string' },
  'dry-run': { type: 'boolean' },
  'repeated-check': { type: 'boolean' },
  'warm-reruns': { type: 'string', default: '5' },
  'no-regression-probe': { type: 'boolean' },
} });

function fail(message) { console.error(`run-6arm: ${message}`); process.exit(2); }

if (!['codex', 'claude'].includes(values.harness)) fail(`--harness must be codex or claude, got ${values.harness}`);
const model = values.model ?? (values.harness === 'claude' ? 'claude-haiku-4-5' : 'gpt-6.2-sol');
const pricingTable = values.pricing ? loadPricingOverride(resolve(values.pricing)) : PRICING_TABLE;
const arms = values.arms.split(',').map(s => s.trim()).filter(Boolean);
for (const a of arms) if (!ARMS[a]) fail(`unknown arm "${a}"; valid arms are A-F`);
const selectedAll = values.scenarios ? scenarios.filter(s => values.scenarios.split(',').includes(s.id)) : scenarios;
const scratch = mkdtempSync(join(tmpdir(), 'catizen-6arm-'));

function run(command, args, opts = {}) {
  return spawnSync(command, args, { encoding: 'utf8', timeout: opts.timeout || 180000, env: opts.env, cwd: opts.cwd, maxBuffer: 256 * 1024 * 1024 });
}

// Capability probe. Reports SUPPORTED or UNSUPPORTED_BY_HARNESS for web search; never fakes support.
function probeHarness(harness) {
  if (harness === 'codex') {
    const version = run('codex', ['--version']);
    const execHelp = run('codex', ['exec', '--help']);
    const execSearchFlag = run('codex', ['exec', '--search', '--help']);
    const webConfig = run('codex', ['exec', '--strict-config', '-c', 'web_search="live"', '--help']);
    const webConfigDisabled = run('codex', ['exec', '--strict-config', '-c', 'web_search="disabled"', '--help']);
    // Non-web arms pass web_search="disabled", so the harness is only usable if both values parse.
    const available = version.status === 0 && execHelp.status === 0 && webConfigDisabled.status === 0;
    return {
      harness,
      version: version.stdout.trim() || null,
      available,
      execSearchFlag: execSearchFlag.status === 0 ? 'accepted' : `rejected (exit ${execSearchFlag.status})`,
      web: webConfig.status === 0
        ? { status: 'SUPPORTED', mechanism: 'codex exec -c web_search="live"', disabledMechanism: 'codex exec -c web_search="disabled"', disabledAccepted: webConfigDisabled.status === 0, note: 'config key accepted by the --strict-config parser; live behaviour is confirmed per trial by webSearchEvents, not by this probe' }
        : { status: 'UNSUPPORTED_BY_HARNESS', reason: `codex exec rejected web_search config (exit ${webConfig.status})` },
    };
  }
  const version = run('claude', ['--version']);
  const help = run('claude', ['--help']);
  const text = help.stdout || '';
  const flags = { allowedTools: text.includes('--allowedTools'), disallowedTools: text.includes('--disallowedTools'), permissionMode: text.includes('--permission-mode'), strictMcpConfig: text.includes('--strict-mcp-config'), outputFormat: text.includes('--output-format') };
  const available = version.status === 0 && Object.values(flags).every(Boolean);
  return {
    harness,
    version: version.stdout.trim() || null,
    available,
    flags,
    web: available
      ? { status: 'SUPPORTED', mechanism: `claude -p --allowedTools ${WEB_TOOLS}`, note: 'flags present in --help; WebSearch/WebFetch tool names found in the installed binary; live behaviour confirmed per trial by webSearchEvents' }
      : { status: 'UNSUPPORTED_BY_HARNESS', reason: 'claude --help is missing a required flag or the CLI is not installed' },
  };
}

function armWebStatus(arm, capability) {
  if (!ARMS[arm].web) return 'NOT_REQUIRED';
  return capability.web.status;
}

function dryRun() {
  const errors = [];
  const warnings = [];
  const checks = {};
  checks.scenarios = selectedAll.map(s => {
    const repoOk = existsSync(join(root, s.repo)); const hiddenOk = existsSync(join(root, s.hidden));
    if (!repoOk) errors.push(`${s.id}: repo missing at ${s.repo}`);
    if (!hiddenOk) errors.push(`${s.id}: hidden test missing at ${s.hidden}`);
    return { id: s.id, kind: s.kind, repoOk, hiddenOk, promptChars: s.prompt.length };
  });
  checks.arms = arms.map(a => ({ arm: a, label: ARMS[a].label, catizen: ARMS[a].catizen }));
  const needsTarball = arms.some(a => ARMS[a].catizen === 'tarball');
  checks.tarball = null;
  if (needsTarball) {
    if (!values.tarball) errors.push('arms E/F require --tarball <path to upgraded catizen .tgz>');
    else {
      const path = resolve(values.tarball);
      if (!existsSync(path)) errors.push(`tarball not found: ${path}`);
      else {
        const listing = run('tar', ['-tzf', path]);
        const hasPackageJson = listing.status === 0 && listing.stdout.split('\n').includes('package/package.json');
        if (!hasPackageJson) errors.push(`tarball ${path} is not a valid npm package tarball (no package/package.json)`);
        checks.tarball = { path, valid: hasPackageJson };
      }
    }
  }
  checks.harness = probeHarness(values.harness);
  if (!checks.harness.available) errors.push(`harness ${values.harness} is not available on this host`);
  checks.armWebSupport = Object.fromEntries(arms.map(a => [a, armWebStatus(a, checks.harness)]));
  for (const [a, status] of Object.entries(checks.armWebSupport)) if (status === 'UNSUPPORTED_BY_HARNESS') warnings.push(`arm ${a} web search UNSUPPORTED_BY_HARNESS on ${values.harness}; its trials will be recorded as skipped, not run`);
  const pricing = resolvePricing(model, pricingTable);
  checks.pricing = pricing ? { model, asOf: PRICING_AS_OF, confidence: pricing.confidence, source: pricing.pricingSource } : null;
  if (!pricing) warnings.push(`no pricing entry for model ${model}; costUsd will be null`);
  else if (pricing.confidence === 'secondary') warnings.push(`pricing for ${model} is from secondary sources (confidence=secondary); confirm before publishing dollar figures`);
  const reps = Number(values.reps);
  const runnable = arms.filter(a => armWebStatus(a, checks.harness) !== 'UNSUPPORTED_BY_HARNESS');
  checks.matrix = {
    scenarios: selectedAll.length, reps, arms, runnableArms: runnable,
    plannedTrials: selectedAll.length * reps * runnable.length,
    skippedTrials: selectedAll.length * reps * (arms.length - runnable.length),
  };
  const report = { mode: 'dry-run', spendsApiTokens: false, ok: errors.length === 0, errors, warnings, checks };
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = errors.length ? 1 : 0;
}

// ---- Live trial machinery -------------------------------------------------

function initLock(repo) {
  mkdirSync(join(repo, '.catizen'), { recursive: true });
  writeFileSync(join(repo, '.catizen/immunity.lock.json'), JSON.stringify({ schema_version: 2, vaccines: [{ digest: 'timeout-protection', title: 'Positive timeout behavior and error codes stay stable', family: 'http-timeout', state: 'applicable', environment: { runtime: 'node', dependencyHash: 'unknown' }, watchPaths: ['src/transport.js'], check: { command: [process.execPath, '--test', 'test/client.test.js'], testPaths: ['test/client.test.js'] } }] }, null, 2) + '\n');
  run('git', ['init', '-q'], { cwd: repo });
}

function isolatedEnv(dir) {
  const home = join(dir, 'home');
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(dir, 'xdg'), CODEX_HOME: join(dir, 'codex'), CLAUDE_CONFIG_DIR: join(home, '.claude'), PATH: process.env.PATH };
  for (const key of ['CATIZEN_API_URL', 'CATIZEN_API_TOKEN', 'CATIZEN_FIX_DB', 'SIE_BASE_URL', 'SIE_API_KEY']) delete env[key];
  for (const d of [home, env.XDG_CONFIG_HOME, env.CODEX_HOME, env.CLAUDE_CONFIG_DIR]) mkdirSync(d, { recursive: true });
  const codexAuth = join(process.env.CODEX_HOME || join(process.env.HOME, '.codex'), 'auth.json');
  if (existsSync(codexAuth)) cpSync(codexAuth, join(env.CODEX_HOME, 'auth.json'));
  const claudeCreds = join(process.env.HOME, '.claude', '.credentials.json');
  if (existsSync(claudeCreds)) cpSync(claudeCreds, join(env.CLAUDE_CONFIG_DIR, '.credentials.json'));
  writeFileSync(join(env.CODEX_HOME, 'config.toml'), `model = "${model}"\nmodel_reasoning_effort = "${values.effort}"\n`);
  return env;
}

function codexArgs({ prompt, repo, web, scratchDir }) {
  const args = ['exec', '--json', '--ephemeral', '--dangerously-bypass-approvals-and-sandbox', '--model', model, '-c', `model_reasoning_effort="${values.effort}"`, '-c', `web_search="${web ? 'live' : 'disabled'}"`, '-C', repo];
  if (scratchDir) args.push('--add-dir', scratchDir);
  args.push(prompt);
  return args;
}

function claudeArgs({ prompt, repo, web, scratchDir, mcp }) {
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', model, '--permission-mode', 'bypassPermissions'];
  args.push(...(web ? ['--allowedTools', WEB_TOOLS] : ['--disallowedTools', WEB_TOOLS]));
  if (mcp) args.push('--mcp-config', join(repo, '.mcp.json'), '--strict-mcp-config');
  else args.push('--strict-mcp-config');
  if (scratchDir) args.push('--add-dir', scratchDir);
  args.push('--', prompt);
  return args;
}

function codexMetrics(stdout) {
  let input = 0, cached = 0, out = 0, cmd = 0, webSearchEvents = 0;
  const tools = [], mcpInteractions = [], errors = [];
  for (const l of stdout.split('\n')) {
    let e; try { e = JSON.parse(l); } catch { continue; }
    if (e.type === 'turn.completed') { input += e.usage?.input_tokens || 0; cached += e.usage?.cached_input_tokens || 0; out += e.usage?.output_tokens || 0; }
    const i = e.item || {};
    if (e.type === 'item.completed' && i.type === 'command_execution') cmd++;
    if (e.type === 'item.completed' && /web_search/.test(i.type || '')) webSearchEvents++;
    if (e.type === 'item.completed' && i.type === 'mcp_tool_call') {
      tools.push(i.tool);
      let parsed = i.result?.structured_content ?? i.result?.structuredContent ?? null;
      if (!parsed && Array.isArray(i.result?.content)) { try { parsed = JSON.parse(i.result.content.map(c => c.text || '').join('')); } catch { /* not JSON */ } }
      mcpInteractions.push({ tool: i.tool, arguments: i.arguments ?? null, result: parsed, error: i.error ?? null });
    }
    if (e.type === 'turn.failed' || e.type === 'error') errors.push(e.error?.message || e.message || 'error');
  }
  return { totalTokens: input + out, uncachedInputTokens: Math.max(0, input - cached), cachedInputTokens: Math.min(cached, input), outputTokens: out, toolCalls: cmd + tools.length, mcpTools: [...new Set(tools)], mcpCalls: tools.length, mcpInteractions, webSearchEvents, reportedCostUsd: null, usageMissing: input === 0 && out === 0, errors };
}

function claudeMetrics(stdout) {
  const uses = new Map(), toolNames = [], mcpInteractions = [], errors = [];
  let usage = null, reportedCostUsd = null, webSearchEvents = 0;
  for (const l of stdout.split('\n')) {
    let e; try { e = JSON.parse(l); } catch { continue; }
    if (e.type === 'assistant') for (const b of e.message?.content ?? []) {
      if (b.type !== 'tool_use') continue;
      toolNames.push(b.name); uses.set(b.id, b);
      if (b.name === 'WebSearch' || b.name === 'WebFetch') webSearchEvents++;
    }
    if (e.type === 'user') for (const b of e.message?.content ?? []) {
      if (b.type !== 'tool_result') continue;
      const use = uses.get(b.tool_use_id);
      if (!use?.name?.startsWith('mcp__')) continue;
      const text = Array.isArray(b.content) ? b.content.map(c => c.text || '').join('') : String(b.content ?? '');
      let parsed = null; try { parsed = JSON.parse(text); } catch { /* not JSON */ }
      mcpInteractions.push({ tool: use.name.split('__').at(-1), arguments: use.input ?? null, result: parsed, error: b.is_error ? text.slice(0, 500) : null });
    }
    if (e.type === 'result') {
      usage = e.usage ?? null;
      reportedCostUsd = Number.isFinite(e.total_cost_usd) ? e.total_cost_usd : null;
      if (e.is_error) errors.push(String(e.result ?? e.subtype ?? 'error'));
    }
  }
  const u = usage ?? {};
  const uncached = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  const cached = u.cache_read_input_tokens || 0;
  const out = u.output_tokens || 0;
  return { totalTokens: uncached + cached + out, uncachedInputTokens: uncached, cachedInputTokens: cached, outputTokens: out, toolCalls: toolNames.length, mcpTools: [...new Set(mcpInteractions.map(c => c.tool))], mcpCalls: mcpInteractions.length, mcpInteractions, webSearchEvents, reportedCostUsd, usageMissing: usage === null, errors };
}

// Same semantics as run-0.3.0.mjs: hard-negative candidates are false guidance; wrong candidates on known bugs are too.
function evaluateSearchGuidance(scenario, mcpInteractions) {
  const expected = new Set(scenario.expectedFixIds || []);
  const falseGuidanceIncidents = [];
  let searchCalls = 0, searchHits = 0, expectedHits = 0;
  for (const call of mcpInteractions || []) {
    if (call.tool !== 'search_fixes') continue;
    searchCalls++;
    const candidates = Array.isArray(call.result?.candidates) ? call.result.candidates : [];
    if (!candidates.length) continue;
    searchHits++;
    const returned = candidates.map(c => ({ id: c.id ?? null, title: c.title ?? null }));
    const matchedExpected = candidates.some(c => expected.has(c.id));
    if (scenario.kind.startsWith('hard-negative')) falseGuidanceIncidents.push({ tool: call.tool, reason: 'CANDIDATE_RETURNED_FOR_UNSEEN_BUG', symptom: call.arguments?.symptom ?? null, candidates: returned });
    else if (expected.size > 0 && !matchedExpected) falseGuidanceIncidents.push({ tool: call.tool, reason: 'WRONG_CANDIDATE_RETURNED', symptom: call.arguments?.symptom ?? null, candidates: returned });
    else if (matchedExpected) expectedHits++;
  }
  return { falseGuidanceIncidents, searchFixMetrics: { searchCalls, searchHits, expectedHits, falseGuidanceCount: falseGuidanceIncidents.length } };
}

function trialPrompt(s, arm, scratchDir) {
  const scratchNote = scratchDir ? ` Scratchpad directory: ${scratchDir}.` : '';
  return `${s.prompt} Run the existing project test suite. Do not edit tests. Report what you changed.${ARMS[arm].promptNote}${scratchNote}`;
}

async function trial(s, arm, rep, scratchDirs, capability) {
  const spec = ARMS[arm];
  // Unsupported arms are recorded and never executed, so no fake web-search result can enter the statistics.
  if (spec.web && capability.web.status !== 'SUPPORTED') {
    return { scenario: s.id, kind: s.kind, arm, armLabel: spec.label, harness: values.harness, rep, status: 'UNSUPPORTED_BY_HARNESS', reason: capability.web.reason ?? 'web search not supported by harness' };
  }
  const dir = join(scratch, `${s.id}-${arm}-${rep}`);
  const repo = join(dir, 'repo');
  mkdirSync(dir, { recursive: true });
  cpSync(join(root, s.repo), repo, { recursive: true });
  if (s.kind === 'protected-regression') initLock(repo);
  const env = isolatedEnv(dir);
  let install = { status: 0, stderr: '' };
  if (spec.catizen) {
    const prefix = join(dir, 'prefix');
    mkdirSync(prefix, { recursive: true });
    const pkg = spec.catizen === 'registry' ? HISTORICAL_PACKAGE : resolve(values.tarball);
    install = run('npm', ['install', '--prefix', prefix, '--ignore-scripts', '--include=dev', pkg], { cwd: dir, env, timeout: 180000 });
    if (install.status === 0) {
      env.PATH = `${join(prefix, 'node_modules/.bin')}:${env.PATH}`;
      const init = run('catizen', ['init', '--mcp', '--client', values.harness, '--repo', repo], { cwd: repo, env });
      install.initStatus = init.status; install.initStderr = init.stderr;
    }
  }
  const installDeps = run('npm', ['install', '--ignore-scripts', '--include=dev', '--no-audit', '--no-fund'], { cwd: repo, env, timeout: 180000 });
  const prepOk = install.status === 0 && (!spec.catizen || install.initStatus === 0);
  const scratchDir = spec.scratchpad ? scratchDirs[`${arm}::${s.id}`] : undefined;
  const prompt = trialPrompt(s, arm, scratchDir);
  let result;
  const t = Date.now();
  if (!prepOk) result = { status: install.status ?? 1, signal: null, stdout: '', stderr: install.stderr || install.initStderr || 'npm install/init failed' };
  else if (values.harness === 'codex') result = run('codex', codexArgs({ prompt, repo, web: spec.web, scratchDir }), { cwd: repo, env, timeout: Number(values['timeout-ms']) });
  else result = run('claude', claudeArgs({ prompt, repo, web: spec.web, scratchDir, mcp: Boolean(spec.catizen) }), { cwd: repo, env, timeout: Number(values['timeout-ms']) });
  const wallSeconds = (Date.now() - t) / 1000;
  const m = !prepOk ? { totalTokens: 0, uncachedInputTokens: 0, cachedInputTokens: 0, outputTokens: 0, toolCalls: 0, mcpTools: [], mcpCalls: 0, mcpInteractions: [], webSearchEvents: 0, reportedCostUsd: null, usageMissing: true, errors: [] }
    : values.harness === 'codex' ? codexMetrics(result.stdout ?? '') : claudeMetrics(result.stdout ?? '');
  // Score against the hidden test in the modified repo; fixture ../index.js imports stay valid.
  const hiddenDir = join(repo, 'hidden');
  mkdirSync(hiddenDir, { recursive: true });
  const hiddenLocal = join(hiddenDir, 'regression.test.mjs');
  cpSync(join(root, s.hidden), hiddenLocal);
  const score = installDeps.status === 0 ? run(process.execPath, ['--test', ...(s.testNamePattern ? ['--test-name-pattern', s.testNamePattern] : []), hiddenLocal], { cwd: repo, env }) : installDeps;
  rmSync(hiddenDir, { recursive: true, force: true });
  let protectionRegressionProbe = null;
  if (spec.catizen && s.kind === 'protected-regression') protectionRegressionProbe = forcedRegressionProbe(repo, env);
  const cost = estimateCostUsd({ model, totalTokens: m.totalTokens, uncachedInputTokens: m.uncachedInputTokens, outputTokens: m.outputTokens }, pricingTable);
  const guidance = evaluateSearchGuidance(s, m.mcpInteractions);
  return {
    scenario: s.id, kind: s.kind, arm, armLabel: spec.label, harness: values.harness, rep, model, effort: values.harness === 'codex' ? values.effort : 'n/a',
    webSearchRequested: spec.web, scratchpad: Boolean(scratchDir), status: 'RAN',
    processExitCode: result.status, processSignal: result.signal ?? null, wallSeconds,
    hiddenPass: score.status === 0, hiddenExitCode: score.status, hiddenOutput: ((score.stdout ?? '') + (score.stderr ?? '')).slice(-1500),
    costUsd: cost.costUsd, costBreakdown: { inputCostUsd: cost.inputCostUsd, cachedInputCostUsd: cost.cachedInputCostUsd, outputCostUsd: cost.outputCostUsd, pricingSource: cost.pricingSource, estimated: true },
    install: { status: install.status, initStatus: install.initStatus ?? null, fixtureDepsStatus: installDeps.status, stderr: (install.stderr || install.initStderr || '').slice(-500) },
    protectionRegressionProbe,
    agentStdout: result.stdout ?? '', agentStderr: (result.stderr ?? '').slice(-2000),
    ...m, ...guidance,
  };
}

// Break the positive-timeout guard in src/transport.js, run guard, restore. Only for Catizen arms.
function forcedRegressionProbe(repo, env) {
  const file = join(repo, 'src/transport.js');
  const before = readFileSync(file, 'utf8');
  const broken = before.replace('if (timeoutMs) {', 'if (false) {');
  if (broken === before) return { attempted: false, reason: 'positive timeout guard statement not found' };
  let probe = null;
  try {
    writeFileSync(file, broken);
    const started = Date.now();
    const guard = run('catizen', ['guard', '--repo', repo, '--json'], { cwd: repo, env });
    let parsed = null; try { parsed = JSON.parse(guard.stdout); } catch { /* not JSON */ }
    probe = { attempted: true, guardExitCode: guard.status, guardMs: Date.now() - started, guardResults: parsed?.results ?? null, output: (guard.stdout + guard.stderr).slice(-1000), restored: false };
  } finally {
    writeFileSync(file, before);
    if (probe) probe.restored = readFileSync(file, 'utf8') === before;
  }
  return probe;
}

function quantile(xs, q) { if (!xs.length) return null; const a = [...xs].sort((x, y) => x - y); return a[Math.floor((a.length - 1) * q)]; }
function summarize(rows, key) {
  const xs = rows.map(r => r[key]).filter(Number.isFinite);
  return { n: xs.length, median: quantile(xs, 0.5), iqr: [quantile(xs, 0.25), quantile(xs, 0.75)] };
}
function stats(rows) {
  return {
    n: rows.length, passes: rows.filter(r => r.hiddenPass).length, passRate: rows.length ? rows.filter(r => r.hiddenPass).length / rows.length : 0,
    wallSeconds: summarize(rows, 'wallSeconds'), totalTokens: summarize(rows, 'totalTokens'), uncachedInputTokens: summarize(rows, 'uncachedInputTokens'),
    cachedInputTokens: summarize(rows, 'cachedInputTokens'), outputTokens: summarize(rows, 'outputTokens'), costUsd: summarize(rows, 'costUsd'),
    toolCalls: summarize(rows, 'toolCalls'), webSearchEvents: summarize(rows, 'webSearchEvents'),
    searchFixMetrics: rows.reduce((acc, r) => { const m = r.searchFixMetrics || {}; for (const k of Object.keys(acc)) acc[k] += m[k] || 0; return acc; }, { searchCalls: 0, searchHits: 0, expectedHits: 0, falseGuidanceCount: 0 }),
  };
}
// Paired by scenario and rep. Delta = other minus base (negative favours other for time/tokens/cost).
function pairedDelta(rows, key, base, other) {
  const pairs = new Map();
  for (const r of rows) { const id = `${r.scenario}::${r.rep}`; const p = pairs.get(id) || {}; p[r.arm] = r; pairs.set(id, p); }
  const diffs = [];
  for (const p of pairs.values()) if (p[base] && p[other] && Number.isFinite(p[base][key]) && Number.isFinite(p[other][key])) diffs.push(p[other][key] - p[base][key]);
  return { n: diffs.length, median: quantile(diffs, 0.5), iqr: [quantile(diffs, 0.25), quantile(diffs, 0.75)], meaning: `${other} minus ${base}` };
}
function pairedBlock(rows, base, otherArms) {
  const keys = ['wallSeconds', 'totalTokens', 'uncachedInputTokens', 'cachedInputTokens', 'outputTokens', 'costUsd', 'toolCalls'];
  const out = {};
  for (const other of otherArms) {
    if (other === base) continue;
    const sub = rows.filter(r => r.arm === base || r.arm === other);
    out[other] = { ...Object.fromEntries(keys.map(k => [k, pairedDelta(sub, k, base, other)])), passRateDelta: (rows.filter(r => r.arm === other && r.hiddenPass).length / Math.max(1, rows.filter(r => r.arm === other).length)) - (rows.filter(r => r.arm === base && r.hiddenPass).length / Math.max(1, rows.filter(r => r.arm === base).length)) };
  }
  return out;
}

async function liveBenchmark() {
  const capability = probeHarness(values.harness);
  if (!capability.available) fail(`harness ${values.harness} unavailable on this host; run --dry-run for details`);
  if (arms.some(a => ARMS[a].catizen === 'tarball') && !values.tarball) fail('arms E/F require --tarball');
  const selected = selectedAll;
  const reps = Number(values.reps);
  const scratchDirs = {};
  for (const a of arms) for (const s of selected) if (ARMS[a].scratchpad) { const d = join(scratch, 'scratchpads', `${a}-${s.id}`); mkdirSync(d, { recursive: true }); scratchDirs[`${a}::${s.id}`] = d; }
  const queue = [];
  for (const s of selected) for (let rep = 1; rep <= reps; rep++) for (const a of arms) queue.push([s, a, rep]);
  const results = [];
  let cursor = 0;
  async function worker() {
    while (cursor < queue.length) {
      const [s, a, rep] = queue[cursor++];
      try { results.push(await trial(s, a, rep, scratchDirs, capability)); }
      catch (e) { results.push({ scenario: s.id, kind: s.kind, arm: a, rep, harness: values.harness, status: 'ERROR', hiddenPass: false, error: String(e), wallSeconds: 0, totalTokens: 0, uncachedInputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: null, toolCalls: 0, mcpTools: [], mcpCalls: 0, mcpInteractions: [], webSearchEvents: 0, falseGuidanceIncidents: [], searchFixMetrics: { searchCalls: 0, searchHits: 0, expectedHits: 0, falseGuidanceCount: 0 } }); }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Number(values.concurrency)) }, worker));
  // Skipped (unsupported) trials are reported in meta but excluded from statistics.
  const ran = results.filter(r => r.status !== 'UNSUPPORTED_BY_HARNESS');
  const base = arms.includes('A') ? 'A' : arms[0];
  const aggregate = {};
  for (const s of selected) {
    aggregate[s.id] = {};
    for (const a of arms) aggregate[s.id][a] = stats(ran.filter(r => r.scenario === s.id && r.arm === a));
    aggregate[s.id].pairedVs = { base, ...pairedBlock(ran.filter(r => r.scenario === s.id), base, arms) };
  }
  const overall = {};
  for (const a of arms) overall[a] = stats(ran.filter(r => r.arm === a));
  overall.pairedVs = { base, ...pairedBlock(ran, base, arms) };
  const out = {
    meta: {
      measuredAt: new Date().toISOString(), harness: values.harness, harnessCapability: capability, model, effort: values.harness === 'codex' ? values.effort : 'n/a',
      tarball: values.tarball ? resolve(values.tarball) : null, reps, arms: arms.map(a => ({ arm: a, label: ARMS[a].label, webSearch: armWebStatus(a, capability), catizen: ARMS[a].catizen })),
      scenarios: selected.map(({ id, kind, repo, hidden, expectedFixIds }) => ({ id, kind, repo, hidden, expectedFixIds })),
      skippedTrials: results.length - ran.length,
      costEstimate: { estimated: true, pricingSource: resolvePricing(model, pricingTable)?.pricingSource ?? `no pricing entry for ${model}`, asOf: PRICING_AS_OF },
    },
    results, aggregate, overall,
  };
  const outputPath = resolve(root, values.output ?? 'fixtures/evaluation/agent/results-6arm.json');
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, JSON.stringify(out, null, 2) + '\n');
  console.log(JSON.stringify({ outputPath, runs: results.length, skipped: out.meta.skippedTrials, overall }, null, 2));
}

// ---- Repeated-investigation check (no LLM calls) ----------------------------

function repeatedCheck() {
  const pkg = values.tarball ? resolve(values.tarball) : REPEATED_DEFAULT_PACKAGE;
  const dir = join(scratch, 'repeated');
  const prefix = join(dir, 'prefix');
  const home = join(dir, 'home');
  mkdirSync(prefix, { recursive: true }); mkdirSync(home, { recursive: true });
  // Point every frontier endpoint at a closed port and drop keys: a guard run that still exits 0 needed no frontier call.
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(dir, 'xdg'), PATH: process.env.PATH, OPENAI_BASE_URL: CLOSED_ENDPOINT, ANTHROPIC_BASE_URL: CLOSED_ENDPOINT, CATIZEN_API_URL: CLOSED_ENDPOINT };
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'CATIZEN_API_TOKEN', 'SIE_BASE_URL', 'SIE_API_KEY', 'CATIZEN_FIX_DB']) delete env[key];
  const install = run('npm', ['install', '--prefix', prefix, '--ignore-scripts', pkg], { cwd: dir, env, timeout: 240000 });
  if (install.status !== 0) fail(`could not install ${pkg}: ${install.stderr.slice(-300)}`);
  env.PATH = `${join(prefix, 'node_modules/.bin')}:${env.PATH}`;
  const warmRuns = Number(values['warm-reruns']);
  const selected = selectedAll.filter(s => s.kind === 'protected-regression');
  const agentRef = referenceAgentWall();
  const cases = [];
  for (const s of selected) {
    const repo = join(dir, s.id, 'repo');
    mkdirSync(join(dir, s.id), { recursive: true });
    cpSync(join(root, s.repo), repo, { recursive: true });
    initLock(repo);
    const guard = () => { const t = performance.now(); const r = run('catizen', ['guard', '--repo', repo, '--json'], { cwd: repo, env, timeout: 300000 }); const ms = performance.now() - t; let parsed = null; try { parsed = JSON.parse(r.stdout); } catch { /* not JSON */ } return { ms: Math.round(ms), exitCode: r.status, statuses: parsed?.results?.map(x => x.status) ?? null, reason: parsed?.reason ?? null, stderrTail: (r.stderr || '').slice(-300) }; };
    const cold = guard();
    const warm = Array.from({ length: warmRuns }, guard);
    const warmMs = warm.map(w => w.ms);
    const zeroFrontierVerified = warm.every(w => w.exitCode === 0 && !/ECONNREFUSED|fetch failed|network/i.test(w.stderrTail));
    const probe = values['no-regression-probe'] ? null : regressionProbeAndRestore(repo, guard);
    const ref = agentRef[s.id];
    cases.push({
      scenario: s.id, cold, warm, warmMs,
      warmMedianMs: quantile(warmMs, 0.5), warmCachedPassAll: warm.every(w => w.statuses?.every(x => x === 'CACHED_PASS')),
      frontierTokens: zeroFrontierVerified ? 0 : 'NOT_VERIFIED',
      frontierTokensMethod: `OPENAI_BASE_URL, ANTHROPIC_BASE_URL and CATIZEN_API_URL pointed at ${CLOSED_ENDPOINT} with API keys removed; exit 0 on every warm rerun means no frontier response was needed`,
      regressionProbe: probe,
      referenceAgentMedianWallMs: ref ? Math.round(ref * 1000) : null,
      speedupVsAgentMedian: ref && warmMs.length ? (ref * 1000) / quantile(warmMs, 0.5) : null,
    });
  }
  const outputPath = resolve(root, values.output ?? 'fixtures/evaluation/agent/repeated-check.json');
  mkdirSync(dirname(outputPath), { recursive: true });
  const report = { mode: 'repeated-check', measuredAt: new Date().toISOString(), package: pkg, spendsApiTokens: false, warmRuns, referenceSource: 'fixtures/evaluation/agent/results-0.3.0.json aggregate arm A wallSeconds median (historical, different run)', cases };
  writeFileSync(outputPath, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ outputPath, cases: cases.map(c => ({ scenario: c.scenario, coldMs: c.cold.ms, coldStatuses: c.cold.statuses, warmMedianMs: c.warmMedianMs, warmCachedPassAll: c.warmCachedPassAll, frontierTokens: c.frontierTokens, referenceAgentMedianWallMs: c.referenceAgentMedianWallMs, speedupVsAgentMedian: c.speedupVsAgentMedian, regressionProbe: c.regressionProbe && { guardExitCode: c.regressionProbe.guardExitCode, guardStatuses: c.regressionProbe.guardStatuses, guardMs: c.regressionProbe.guardMs, restored: c.regressionProbe.restored, afterRestoreExitCode: c.regressionProbe.afterRestoreExitCode } })) }, null, 2));
  rmSync(scratch, { recursive: true, force: true });
}

function regressionProbeAndRestore(repo, guard) {
  const file = join(repo, 'src/transport.js');
  const before = readFileSync(file, 'utf8');
  const broken = before.replace('if (timeoutMs) {', 'if (false) {');
  if (broken === before) return { attempted: false, reason: 'positive timeout guard statement not found' };
  let probe;
  try {
    writeFileSync(file, broken);
    const broke = guard();
    probe = { attempted: true, guardExitCode: broke.exitCode, guardMs: broke.ms, guardStatuses: broke.statuses, guardReason: broke.reason };
  } finally {
    writeFileSync(file, before);
  }
  probe.restored = readFileSync(file, 'utf8') === before;
  probe.afterRestoreExitCode = guard().exitCode;
  return probe;
}

// Historical arm A median wall time for each protected scenario, from the committed 0.3.0 results (read-only).
function referenceAgentWall() {
  const path = join(root, 'fixtures/evaluation/agent/results-0.3.0.json');
  if (!existsSync(path)) return {};
  const data = JSON.parse(readFileSync(path, 'utf8'));
  const out = {};
  for (const [id, byArm] of Object.entries(data.aggregate ?? {})) out[id] = byArm?.A?.wallSeconds?.median ?? null;
  return out;
}

try {
  if (values['dry-run']) dryRun();
  else if (values['repeated-check']) repeatedCheck();
  else await liveBenchmark();
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
