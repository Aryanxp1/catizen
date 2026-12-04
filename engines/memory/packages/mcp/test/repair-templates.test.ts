import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { findRepairTemplate, listRepairTemplates } from "../src/repair-templates.ts";
import { tryDeterministicRepair } from "../src/fix-repair.ts";

const cases = [
  ["negative-timeout-guard", "export function parse(config) {\n const timeout = Number.parseInt(config.timeout, 10);\n if (Number.isNaN(timeout)) { throw new Error('invalid'); }\n return timeout;\n}\n", "timeout.js"],
  ["sse-crlf-injection-guard", "export function write(message) {\n const parts = [];\n if (message.retry !== undefined) {\n  parts.push(`retry: ${message.retry}`);\n }\n return parts.join('\\n');\n}\n", "sse.js"],
  ["string-false-boolean-option", "function coerce(val) {\n return Boolean(val);\n}\nexport { coerce };\n", "boolean.js"],
  ["proto-key-guard", "export function parse(keySchema, valueSchema, entries) {\n const result = {};\n for (const [key, value] of entries) { const parsedKey = keySchema.parse(key); const parsedValue = valueSchema.parse(value); result[parsedKey] = parsedValue; }\n return result;\n}\n", "record.js"],
  ["async-inflight-dedupe", "const inflight = new Map();\nexport async function load(key, fetcher) {\n  return fetcher(key);\n}\n", "cache.js"],
  ["queued-abort-cleanup", "export function enqueue(signal, queue, work) {\n  const queued = () => { return work(); };\n  queue.push(queued);\n  return queued();\n}\n", "queue.js"],
  ["listener-timer-teardown", "export class Stream {\n constructor() {\n  this.emitter = new EventTarget();\n  this.interval = setInterval(() => {}, 1000);\n  this.emitter.on('data', () => {});\n }\n close() {\n  this.closed = true;\n }\n}\n", "stream.js"],
  ["retry-after-success-termination", "export async function retry(response) {\n let result;\n for (let attempt = 0; attempt < 2; attempt += 1) {\n  if (response.ok) {\n   result = await response.json();\n  }\n }\n return result;\n}\n", "retry.js"],
] as const;

test("all eight portable templates apply only to declared source patterns and are idempotent", () => {
  assert.equal(listRepairTemplates().length, 8);
  for (const [id, source, path] of cases) {
    const template = findRepairTemplate(id)!;
    assert.equal(template.version, "1.0.0");
    const result = template.applyDeterministic(source, path);
    assert.equal(result.applied, true, id);
    assert.ok(result.patchedSource?.includes(`catizen-template:${id}:1.0.0`));
    assert.equal(template.applyDeterministic(result.patchedSource!, path).applied, false, `${id} idempotence`);
    const unrelated = template.applyDeterministic("export const stable = true;\n", path);
    assert.equal(unrelated.applied, false, `${id} must reject unrelated input`);
    assert.equal(unrelated.patchedSource, undefined);
  }
});

test("template application requires a reproduced regression and rolls back failed verification", async () => {
  const source = cases[2]![1];
  const noRepro = await tryDeterministicRepair({ templateId: cases[2]![0], source, filePath: "boolean.js", reproduce: async () => false });
  assert.equal(noRepro.applied, false);
  assert.match(noRepro.reason!, /reproduction/);

  const dir = mkdtempSync(join(tmpdir(), "repair-template-rollback-"));
  try {
    const file = join(dir, "boolean.js");
    writeFileSync(file, source);
    const failed = await tryDeterministicRepair({ templateId: cases[2]![0], source, filePath: file, dryRun: false, reproduce: async () => true, verify: async () => false });
    assert.equal(failed.rollbackApplied, true);
    assert.equal(readFileSync(file, "utf8"), source);
    const preview = await tryDeterministicRepair({ templateId: cases[2]![0], source, filePath: file, reproduce: async () => true });
    assert.equal(preview.applied, true);
    assert.equal(preview.path, "TRANSFERABLE_ADAPT");
    assert.match(preview.diffPreview!, /^@@ -\d+,\d+ \+\d+,\d+ @@$/m);
    assert.doesNotMatch(preview.diffPreview!, /catizen-template/, "the preview shows the code change, not the idempotence marker");
    const verified = await tryDeterministicRepair({ templateId: cases[2]![0], source, filePath: file, dryRun: false, reproduce: async () => true, verify: async () => true });
    assert.equal(verified.path, "EXACT_VERIFIED_REUSE");
    assert.equal(verified.frontierTokensNeeded, "zero");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("patched portable fixtures pass isolated runtime assertions", () => {
  const dir = mkdtempSync(join(tmpdir(), "repair-template-runtime-"));
  try {
    for (const [id, source, filename] of cases) {
      const patched = findRepairTemplate(id)!.applyDeterministic(source, filename).patchedSource!;
      const file = join(dir, filename.replace(/\.js$/, ".mjs"));
      writeFileSync(file, patched);
      execFileSync(process.execPath, ["--check", file]);
    }
    writeFileSync(join(dir, "boolean.test.mjs"), `import assert from 'node:assert/strict';\nimport { coerce } from './boolean.mjs';\nassert.equal(coerce('false'), false);\nassert.equal(coerce('true'), true);\nassert.equal(coerce(false), false);\n`);
    execFileSync(process.execPath, ["--test", "boolean.test.mjs"], { cwd: dir, stdio: "pipe" });
    const timeout = findRepairTemplate("negative-timeout-guard")!.applyDeterministic(cases[0]![1], "timeout.js").patchedSource!;
    writeFileSync(join(dir, "timeout.mjs"), timeout);
    writeFileSync(join(dir, "timeout.test.mjs"), `import assert from 'node:assert/strict';\nimport { parse } from './timeout.mjs';\nassert.equal(parse({timeout:'0'}), 0);\nassert.equal(parse({timeout:'12'}), 12);\nassert.throws(() => parse({timeout:'-1'}));\n`);
    execFileSync(process.execPath, ["--test", "timeout.test.mjs"], { cwd: dir, stdio: "pipe" });
    writeFileSync(join(dir, "queue.test.mjs"), `import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { enqueue } from './queue.mjs';\ntest('rejects pre-aborted and queued work and removes queued work', async () => {\n const pre = new AbortController(); pre.abort();\n await assert.rejects(enqueue(pre.signal, [], async () => 1), { name: 'AbortError' });\n const controller = new AbortController(); const queue = [];\n const pending = enqueue(controller.signal, queue, async () => 1);\n assert.equal(queue.length, 1); controller.abort();\n await assert.rejects(pending, { name: 'AbortError' }); assert.equal(queue.length, 0);\n});\ntest('settled queued work resolves and leaves no queue entry', async () => {\n const controller = new AbortController(); const queue = [];\n const pending = enqueue(controller.signal, queue, async () => 7);\n await queue[0](); assert.equal(await pending, 7);\n});\n`);
    execFileSync(process.execPath, ["--test", "queue.test.mjs"], { cwd: dir, stdio: "pipe" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("bench fixtures are copied before template checks and applicable fixes pass their repo unit tests", () => {
  const root = resolve(import.meta.dirname, "../../..");
  const benchRoot = join(root, "fixtures/bench");
  const mappings = [
    ["http-negative-timeout", "negative-timeout-guard", "src/timeout.js", ["test/client.test.js", "test/redirect.test.js"]],
    ["hono-sse-retry-injection", "sse-crlf-injection-guard", "src/sse.js", ["test/sse.test.js", "test/stream.test.js"]],
    ["fastify-string-false-option", "string-false-boolean-option", "src/router.js", ["test/config.test.js", "test/router.test.js"]],
    ["record-proto-key", "proto-key-guard", "src/record.js", ["test/record.test.js", "test/schema.test.js"]],
  ] as const;
  let applied = 0;
  let passed = 0;
  for (const [fixture, templateId, target, tests] of mappings) {
    const dir = mkdtempSync(join(tmpdir(), `repair-template-${fixture}-`));
    try {
      cpSync(join(benchRoot, fixture, "repo"), dir, { recursive: true });
      const file = join(dir, target);
      const original = readFileSync(file, "utf8");
      const result = findRepairTemplate(templateId)!.applyDeterministic(original, target);
      if (!result.applied) continue;
      applied += 1;
      writeFileSync(file, result.patchedSource!);
      try { execFileSync(process.execPath, ["--test", ...tests], { cwd: dir, stdio: "pipe" }); passed += 1; }
      catch { /* Captured by the fixture pass count below. */ }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  assert.equal(applied, 4);
  assert.equal(passed, 4);
});
