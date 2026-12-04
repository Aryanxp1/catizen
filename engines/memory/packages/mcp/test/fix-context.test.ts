import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  detectRepoEnvironment,
  extractFailureContext,
  normalizeStackFingerprint,
} from "../src/fix-context.ts";

test("extractFailureContext parses Node/V8 stack traces and strips internal/node_modules frames", () => {
  const rawError = [
    "TypeError: Cannot read properties of undefined (reading 'tenantId')",
    "    at exportReport (/home/alice/Catizen/packages/mcp/src/export.ts:42:17)",
    "    at async handleExport (/home/alice/Catizen/apps/api/src/routes.ts:108:5)",
    "    at Layer.handle (/home/alice/Catizen/node_modules/express/lib/router/layer.js:95:5)",
    "    at processTicksAndRejections (node:internal/process/task_queues:105:5)",
  ].join("\n");

  const ctx = extractFailureContext({ rawError });
  assert.equal(ctx.errorType, "TypeError");
  assert.equal(ctx.errorMessage, "Cannot read properties of undefined (reading 'tenantId')");
  assert.equal(ctx.frames.length, 4);
  assert.deepEqual(ctx.relevantFiles, [
    "/home/alice/Catizen/packages/mcp/src/export.ts",
    "/home/alice/Catizen/apps/api/src/routes.ts",
  ]);
  assert.deepEqual(ctx.relevantSymbols, ["exportReport", "handleExport"]);
  assert.match(ctx.normalizedFingerprint, /^sha256:[0-9a-f]{64}$/);
});

test("extractFailureContext parses Python tracebacks and strips stdlib/site-packages frames", () => {
  const rawError = [
    "Traceback (most recent call last):",
    '  File "/usr/lib/python3.12/asyncio/runners.py", line 194, in run',
    "    return runner.run(main)",
    '  File "/opt/venv/lib/python3.12/site-packages/fastapi/routing.py", line 278, in app',
    "    raw_response = await dependant.call(**values)",
    '  File "/home/alice/service/src/handlers/webhook.py", line 87, in process_event',
    "    payload = parse_event(body)",
    "KeyError: 'event_id'",
  ].join("\n");

  const ctx = extractFailureContext({ rawError });
  assert.equal(ctx.errorType, "KeyError");
  assert.equal(ctx.errorMessage, "'event_id'");
  assert.equal(ctx.frames.length, 3);
  assert.deepEqual(ctx.relevantFiles, ["/home/alice/service/src/handlers/webhook.py"]);
  assert.deepEqual(ctx.relevantSymbols, ["process_event"]);
});

test("extractFailureContext parses TypeScript diagnostics, Go panics, Rust panics, and test runner failures", () => {
  const tsError = "src/auth/callback.ts(19,12): error TS2345: Argument of type 'string | undefined' is not assignable to parameter of type 'string'.";
  const tsCtx = extractFailureContext({ rawError: tsError });
  assert.equal(tsCtx.errorType, "TS2345");
  assert.match(tsCtx.errorMessage ?? "", /Argument of type/);
  assert.deepEqual(tsCtx.relevantFiles, ["src/auth/callback.ts"]);
  assert.equal(tsCtx.frames[0]?.line, 19);

  const goError = [
    "panic: runtime error: invalid memory address or nil pointer dereference",
    "main.handleOrder(0xc000123400)",
    "\t/home/alice/repo/src/orders.go:54 +0x1a4",
    "net/http.serverHandler.ServeHTTP(0xc000012000)",
    "\t/usr/local/go/src/net/http/server.go:2936 +0x316",
  ].join("\n");
  const goCtx = extractFailureContext({ rawError: goError });
  assert.equal(goCtx.errorType, "panic");
  assert.match(goCtx.errorMessage ?? "", /nil pointer dereference/);
  assert.deepEqual(goCtx.relevantFiles, ["/home/alice/repo/src/orders.go"]);
  assert.deepEqual(goCtx.relevantSymbols, ["main.handleOrder"]);

  const rustError = [
    "thread 'worker::tests::rejects_empty' panicked at src/worker.rs:28:13:",
    "called `Option::unwrap()` on a `None` value",
  ].join("\n");
  const rustCtx = extractFailureContext({ rawError: rustError });
  assert.equal(rustCtx.errorType, "panic");
  assert.equal(rustCtx.errorMessage, "called `Option::unwrap()` on a `None` value");
  assert.deepEqual(rustCtx.relevantFiles, ["src/worker.rs"]);

  const jestFail = [
    "FAIL packages/mcp/test/sample.test.ts",
    "Expected: 200",
    "Received: 401",
  ].join("\n");
  const testCtx = extractFailureContext({ rawError: jestFail });
  assert.equal(testCtx.errorType, "AssertionError");
  assert.equal(testCtx.errorMessage, "Expected 200, Received 401");
});

test("normalizeStackFingerprint produces identical text and digest across two different machines", () => {
  const machineA = [
    "2026-12-01T10:15:30.123Z ERROR req=550e8400-e29b-41d4-a716-446655440000",
    "ECONNREFUSED 127.0.0.1:54321 ptr=0x7fff5fbff8c0",
    "TypeError: Cannot read property 'id' of undefined",
    "    at loadUser (/home/alice/workspace/my-app/src/auth/session.ts:42:17)",
    "    at runHandler (/home/alice/workspace/my-app/packages/api/handler.ts:108:5)",
  ].join("\n");

  const machineB = [
    "2026-12-05T21:48:00Z ERROR req=123e4567-e89b-12d3-a456-426614174999",
    "ECONNREFUSED 127.0.0.1:61904 ptr=0x000000010a2b4000",
    "TypeError: Cannot read property 'id' of undefined",
    "    at loadUser (C:\\Users\\bob\\code\\my-app\\src\\auth\\session.ts:99:3)",
    "    at runHandler (C:\\Users\\bob\\code\\my-app\\packages\\api\\handler.ts:210:11)",
  ].join("\n");

  const normA = normalizeStackFingerprint(machineA);
  const normB = normalizeStackFingerprint(machineB);

  assert.equal(normA.normalizedText, normB.normalizedText);
  assert.equal(normA.hash, normB.hash);
  assert.match(normA.hash, /^sha256:[0-9a-f]{64}$/);
  assert.ok(normA.normalizedText.includes("<TIMESTAMP>"));
  assert.ok(normA.normalizedText.includes("<UUID>"));
  assert.ok(normA.normalizedText.includes("<HEX>"));
  assert.ok(normA.normalizedText.includes("127.0.0.1:<PORT>"));
  assert.ok(normA.normalizedText.includes("<ROOT>/src/auth/session.ts:<LINE>:<COL>"));
});

test("detectRepoEnvironment detects TypeScript/Node environment on /home/adithyan/Catizen", () => {
  const repoRoot = resolve(import.meta.dirname, "../../..");
  const ctx = extractFailureContext({
    symptom: "TypeScript ESM build fails",
    repoPath: repoRoot,
  });

  assert.ok(ctx.env);
  assert.equal(ctx.env.language, "typescript");
  assert.equal(ctx.env.runtime, "node");
  assert.ok(ctx.env.dependencies["typescript"]);
  assert.ok(ctx.env.dependencies["@types/node"]);
});

test("detectRepoEnvironment handles Python, Rust, Go manifests and non-existent paths safely", () => {
  const base = mkdtempSync(join(tmpdir(), "catizen-ctx-"));
  try {
    const pyDir = mkdtempSync(join(base, "py-"));
    writeFileSync(
      join(pyDir, "pyproject.toml"),
      `[project]\nname = "svc"\ndependencies = [\n  "fastapi>=0.115.0",\n  "pytest==8.3.0",\n]\n`,
    );
    const pyEnv = detectRepoEnvironment(pyDir);
    assert.equal(pyEnv?.language, "python");
    assert.equal(pyEnv?.runtime, "python");
    assert.ok(pyEnv?.frameworks.includes("fastapi"));
    assert.ok(pyEnv?.frameworks.includes("pytest"));

    const rsDir = mkdtempSync(join(base, "rs-"));
    writeFileSync(
      join(rsDir, "Cargo.toml"),
      `[package]\nname = "worker"\n[dependencies]\ntokio = { version = "1.40", features = ["full"] }\nserde = "1.0"\n`,
    );
    const rsEnv = detectRepoEnvironment(rsDir);
    assert.equal(rsEnv?.language, "rust");
    assert.equal(rsEnv?.runtime, "rust");
    assert.ok(rsEnv?.frameworks.includes("tokio"));
    assert.equal(rsEnv?.dependencies["serde"], "1.0");

    const goDir = mkdtempSync(join(base, "go-"));
    writeFileSync(
      join(goDir, "go.mod"),
      `module example.com/app\n\ngo 1.23\n\nrequire (\n\tgithub.com/gin-gonic/gin v1.10.0\n)\n`,
    );
    const goEnv = detectRepoEnvironment(goDir);
    assert.equal(goEnv?.language, "go");
    assert.equal(goEnv?.runtime, "go");
    assert.ok(goEnv?.frameworks.includes("gin"));

    assert.equal(detectRepoEnvironment(join(base, "does-not-exist")), undefined);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
