import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  BUG_FIX_MESSAGE,
  classifyHookPayload,
  evaluateHook,
  FAILURE_MESSAGE,
  HOOK_MARKER,
  PROTECTED_EDIT_MESSAGE,
} from "../src/hooks.ts";
import { initMcpOnboarding } from "../src/init-mcp.ts";

async function withRepository(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "catizen-hooks-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function runScript(script: string, input: string, cwd: string, args: string[] = []) {
  return spawnSync(process.execPath, [script, ...args], { input, encoding: "utf8", cwd });
}

function parseCursor(stdout: string) {
  return JSON.parse(stdout) as { continue: boolean; additional_context: string };
}

test("classifyHookPayload understands every provider's bug, failure, and edit events", () => {
  const claude = evaluateHook("claude", { hook_event_name: "UserPromptSubmit", prompt: "the login test is failing with a 500" });
  assert.equal(JSON.parse(claude).hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.match(JSON.parse(claude).hookSpecificOutput.additionalContext, /search_fixes/);

  const claudeFailure = evaluateHook("claude", { hook_event_name: "PostToolUse", tool_input: { command: "npm test" } });
  assert.equal(JSON.parse(claudeFailure).hookSpecificOutput.hookEventName, "PostToolUse");
  assert.match(JSON.parse(claudeFailure).hookSpecificOutput.additionalContext, /preflight_change/);

  const cursor = evaluateHook("cursor", { hook_event_name: "afterShellExecution", command: "npm run build", output: "error TS2322: bad type" });
  assert.deepEqual(parseCursor(cursor), { continue: true, additional_context: FAILURE_MESSAGE });

  const cursorPrompt = evaluateHook("cursor", { hook_event_name: "beforeSubmitPrompt", prompt: "fix the broken retry logic" });
  assert.equal(parseCursor(cursorPrompt).additional_context, BUG_FIX_MESSAGE);

  const codex = evaluateHook("codex", { type: "agent-turn-complete", "input-messages": ["debug the crashing importer"] });
  assert.equal(codex, `${BUG_FIX_MESSAGE}\n`);

  const opencode = evaluateHook("opencode", {
    type: "tool.execute.after",
    properties: { input: { command: "npm test" }, output: "FAIL test/a.test.ts" },
  });
  assert.equal(opencode, `${FAILURE_MESSAGE}\n`);

  const edit = evaluateHook("cursor", { hook_event_name: "afterFileEdit", file_path: "src/retry.test.ts" });
  assert.equal(parseCursor(edit).additional_context, PROTECTED_EDIT_MESSAGE);
});

test("classifyHookPayload stays silent on benign and malformed events", () => {
  const benign = [
    ["claude", { hook_event_name: "PostToolUse", tool_input: { command: "ls -la" } }],
    ["claude", { hook_event_name: "UserPromptSubmit", prompt: "add a dark theme to the settings page" }],
    ["cursor", { hook_event_name: "afterShellExecution", command: "npm test", output: "All tests passed: 12 passing" }],
    ["cursor", { hook_event_name: "beforeSubmitPrompt", prompt: "add error handling to the form" }],
    ["cursor", { hook_event_name: "afterFileEdit", file_path: "README.md" }],
    ["codex", { type: "agent-turn-complete", "input-messages": ["summarize the README"] }],
    ["opencode", { type: "session.idle", properties: { status: "completed" } }],
  ] as const;
  for (const [provider, payload] of benign) assert.equal(evaluateHook(provider, payload), "", provider);
  assert.equal(evaluateHook("cursor", null), "");
  assert.equal(evaluateHook("cursor", { hook_event_name: "afterShellExecution" }), "");
});

test("classifyHookPayload reports protected files watched by the immunity lock", async () => {
  await withRepository(async (directory) => {
    await mkdir(join(directory, ".catizen"), { recursive: true });
    await writeFile(join(directory, ".catizen/immunity.lock.json"), JSON.stringify({
      schema_version: 2,
      vaccines: [{ watchPaths: ["src/value.ts"] }],
    }));
    await initMcpOnboarding(directory, "cursor", { hooks: true });
    const result = runScript(join(directory, ".catizen/hooks/cursor-hook.mjs"), JSON.stringify({
      hook_event_name: "afterFileEdit",
      file_path: join(directory, "src/value.ts"),
    }), directory);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(parseCursor(result.stdout).additional_context, PROTECTED_EDIT_MESSAGE);
  });
});

test("generated Cursor hook fires only for failures, bug prompts, and protected edits", async () => {
  await withRepository(async (directory) => {
    assert.equal((await initMcpOnboarding(directory, "cursor", { hooks: true })).exitCode, 0);
    const script = join(directory, ".catizen/hooks/cursor-hook.mjs");
    assert.equal(existsSync(script), true);
    assert.match(await readFile(script, "utf8"), new RegExp(HOOK_MARKER));

    const settings = JSON.parse(await readFile(join(directory, ".cursor/hooks.json"), "utf8")) as {
      hooks: Record<string, { command: string }[]>;
    };
    const commands = Object.values(settings.hooks).flatMap((entries) => entries.map((entry) => entry.command));
    assert.ok(commands.length >= 4);
    assert.ok(commands.every((command) => String(command).includes("cursor-hook.mjs")));

    const failure = runScript(script, JSON.stringify({
      hook_event_name: "afterShellExecution", command: "npm test", output: "AssertionError: expected 1 to be 2",
    }), directory);
    assert.equal(failure.status, 0, failure.stderr);
    assert.equal(parseCursor(failure.stdout).additional_context, FAILURE_MESSAGE);

    const postFailure = runScript(script, JSON.stringify({
      hook_event_name: "postToolUseFailure", tool_name: "Shell",
      tool_input: { command: "npm run build" }, error_message: "Command failed with exit code 1",
    }), directory);
    assert.equal(postFailure.status, 0, postFailure.stderr);
    assert.equal(parseCursor(postFailure.stdout).additional_context, FAILURE_MESSAGE);

    const bug = runScript(script, JSON.stringify({ hook_event_name: "beforeSubmitPrompt", prompt: "fix the failing retry test" }), directory);
    assert.equal(bug.status, 0, bug.stderr);
    assert.equal(parseCursor(bug.stdout).additional_context, BUG_FIX_MESSAGE);

    const edit = runScript(script, JSON.stringify({ hook_event_name: "afterFileEdit", file_path: "/repo/package-lock.json" }), directory);
    assert.equal(edit.status, 0, edit.stderr);
    assert.equal(parseCursor(edit.stdout).additional_context, PROTECTED_EDIT_MESSAGE);

    for (const payload of [
      { hook_event_name: "afterShellExecution", command: "npm test", output: "All tests passed (12)" },
      { hook_event_name: "afterShellExecution", command: "ls -la", output: "total 8" },
      { hook_event_name: "beforeSubmitPrompt", prompt: "add a dark theme to the settings page" },
      { hook_event_name: "afterFileEdit", file_path: "/repo/README.md" },
      { hook_event_name: "afterShellExecution", command: "npm test", exitCode: 0, output: "ok" },
    ]) {
      const result = runScript(script, JSON.stringify(payload), directory);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "", JSON.stringify(payload));
    }

    for (const malformed of ["", "not json", "{"] ) {
      const result = runScript(script, malformed, directory);
      assert.equal(result.status, 0, malformed);
      assert.equal(result.stdout, "", malformed);
    }
  });
});

test("generated Codex hook reads stdin and argv payloads and stays silent otherwise", async () => {
  await withRepository(async (directory) => {
    assert.equal((await initMcpOnboarding(directory, "codex", { hooks: true })).exitCode, 0);
    const script = join(directory, ".catizen/hooks/codex-hook.mjs");
    assert.equal(existsSync(script), true);

    const bug = runScript(script, JSON.stringify({ type: "agent-turn-complete", "input-messages": ["fix the failing regression test"] }), directory);
    assert.equal(bug.status, 0, bug.stderr);
    assert.equal(bug.stdout, `${BUG_FIX_MESSAGE}\n`);

    const argvPayload = JSON.stringify({ type: "agent-turn-complete", "input-messages": ["debug this crash"] });
    const argv = runScript(script, "", directory, [argvPayload]);
    assert.equal(argv.status, 0, argv.stderr);
    assert.equal(argv.stdout, `${BUG_FIX_MESSAGE}\n`);

    const benign = runScript(script, JSON.stringify({ type: "agent-turn-complete", "input-messages": ["write a changelog"] }), directory);
    assert.equal(benign.status, 0, benign.stderr);
    assert.equal(benign.stdout, "");

    const failure = runScript(script, JSON.stringify({ type: "agent-turn-complete", error: "npm test failed with exit code 1" }), directory);
    assert.equal(failure.status, 0, failure.stderr);
    assert.equal(failure.stdout, `${FAILURE_MESSAGE}\n`);

    const malformed = runScript(script, "not json", directory);
    assert.equal(malformed.status, 0, malformed.stderr);
    assert.equal(malformed.stdout, "");
  });
});

test("generated OpenCode hook and plugin fire on failures, session errors, and protected edits", async () => {
  await withRepository(async (directory) => {
    assert.equal((await initMcpOnboarding(directory, "opencode", { hooks: true })).exitCode, 0);
    const script = join(directory, ".catizen/hooks/opencode-hook.mjs");
    assert.equal(existsSync(script), true);
    const pluginText = await readFile(join(directory, ".opencode/plugins/catizen-hooks.js"), "utf8");
    assert.match(pluginText, new RegExp(HOOK_MARKER));
    assert.match(pluginText, /export default plugin/);
    assert.match(pluginText, /tool\.hook\("execute\.after"/);

    await writeFile(join(directory, "package.json"), '{"type":"module"}\n');
    const plugin = (await import(`${pathToFileURL(join(directory, ".opencode/plugins/catizen-hooks.js")).href}?t=${Date.now()}`)).default;
    const callbacks: Record<string, (event: any) => void> = {};
    const ctx = {
      tool: { hook: async (name: string, callback: (event: any) => void) => { callbacks[name] = callback; } },
      session: { hook: async (name: string, callback: (event: any) => void) => { callbacks[`session:${name}`] = callback; } },
      event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
    };
    const cleanup = await plugin.setup(ctx);
    assert.equal(typeof cleanup, "function");
    assert.equal(typeof callbacks["execute.after"], "function");
    assert.equal(typeof callbacks["session:prompt"], "function");

    const completed = { tool: "bash", input: { command: "npm test" }, status: "completed", result: { content: "FAIL test/a.test.ts" } };
    callbacks["execute.after"]!(completed);
    assert.equal(completed.result.content, `FAIL test/a.test.ts\n\n${FAILURE_MESSAGE}`);

    const benignCompleted = { tool: "bash", input: { command: "npm test" }, status: "completed", result: { content: "All tests passed (12)" } };
    callbacks["execute.after"]!(benignCompleted);
    assert.equal(benignCompleted.result.content, "All tests passed (12)");

    const failed = { tool: "bash", input: { command: "npm run build" }, status: "error", error: { message: "error TS2322: bad type" } };
    callbacks["execute.after"]!(failed);
    assert.equal(failed.error.message, `error TS2322: bad type\n\n${FAILURE_MESSAGE}`);

    const prompt = { prompt: { text: "the login test is failing" } };
    callbacks["session:prompt"]!(prompt);
    assert.match(prompt.prompt.text, /search_fixes/);

    const benignPrompt = { prompt: { text: "add a dark theme" } };
    callbacks["session:prompt"]!(benignPrompt);
    assert.equal(benignPrompt.prompt.text, "add a dark theme");
    cleanup();

    const failure = runScript(script, JSON.stringify({
      type: "tool.execute.after",
      properties: { tool: "bash", input: { command: "npm run build" }, output: "error TS2322: bad type" },
    }), directory);
    assert.equal(failure.status, 0, failure.stderr);
    assert.equal(failure.stdout, `${FAILURE_MESSAGE}\n`);

    const sessionError = runScript(script, JSON.stringify({
      type: "session.error",
      properties: { error: "unhandled exception in the retry test" },
    }), directory);
    assert.equal(sessionError.status, 0, sessionError.stderr);
    assert.equal(sessionError.stdout, `${FAILURE_MESSAGE}\n`);

    const edit = runScript(script, JSON.stringify({
      type: "file.edited",
      properties: { file: ".catizen/immunity.lock.json" },
    }), directory);
    assert.equal(edit.status, 0, edit.stderr);
    assert.equal(edit.stdout, `${PROTECTED_EDIT_MESSAGE}\n`);

    const bug = runScript(script, JSON.stringify({
      type: "session.prompt",
      properties: { prompt: { text: "the checkout test is failing" } },
    }), directory);
    assert.equal(bug.status, 0, bug.stderr);
    assert.equal(bug.stdout, `${BUG_FIX_MESSAGE}\n`);

    for (const payload of [
      { type: "session.idle", properties: {} },
      { type: "file.edited", properties: { file: "README.md" } },
      { type: "tool.execute.after", properties: { input: { command: "ls" }, output: "src" } },
    ]) {
      const result = runScript(script, JSON.stringify(payload), directory);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "", JSON.stringify(payload));
    }

    const malformed = runScript(script, "{not json", directory);
    assert.equal(malformed.status, 0, malformed.stderr);
    assert.equal(malformed.stdout, "");
  });
});
