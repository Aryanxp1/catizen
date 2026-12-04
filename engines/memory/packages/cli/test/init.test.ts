import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const executable = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function cli(...args: string[]) {
  return spawnSync(process.execPath, [executable, ...args], { encoding: "utf8" });
}

async function withRepository(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "catizen-init-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const onboardingPaths = [
  ".mcp.json",
  "CLAUDE.md",
  ".codex/config.toml",
  "AGENTS.md",
  ".cursor/mcp.json",
  ".cursor/rules/catizen-fix-memory.mdc",
  "opencode.json",
];

async function snapshot(directory: string) {
  const entries = await Promise.all(onboardingPaths.map(async (path) =>
    [path, await readFile(join(directory, path), "utf8").catch(() => null)] as const));
  return Object.fromEntries(entries);
}

const serverEntry = { command: "catizen", args: ["mcp", "--lean"] };

test("init creates an empty lock in the repository and reports its path", async () => {
  await withRepository(async (directory) => {
    const result = cli("init", "--repo", directory);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.created, join(directory, "catizen.lock.json"));
    assert.deepEqual(JSON.parse(await readFile(output.created, "utf8")), { schema_version: 1, vaccines: [] });
  });
});

test("init refuses to replace an existing lock and leaves it unchanged", async () => {
  await withRepository(async (directory) => {
    assert.equal(cli("init", "--repo", directory).status, 0);
    const lockPath = join(directory, "catizen.lock.json");
    await writeFile(lockPath, JSON.stringify({ schema_version: 1, vaccines: [], note: "approved" }));

    const second = cli("init", "--repo", directory);
    assert.equal(second.status, 3);
    assert.equal(second.stdout, "");
    assert.match(second.stderr, /--force/);
    assert.equal(JSON.parse(await readFile(lockPath, "utf8")).note, "approved");
  });
});

test("init --force replaces an existing lock", async () => {
  await withRepository(async (directory) => {
    const lockPath = join(directory, "catizen.lock.json");
    await writeFile(lockPath, "stale");
    const result = cli("init", "--repo", directory, "--force");
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(await readFile(lockPath, "utf8")), { schema_version: 1, vaccines: [] });
  });
});

test("init rejects a missing repository and unexpected positional arguments", async () => {
  await withRepository(async (directory) => {
    const missing = cli("init", "--repo", join(directory, "absent"));
    assert.equal(missing.status, 3);
    assert.equal(missing.stdout, "");

    const positional = cli("init", "extra", "--repo", directory);
    assert.equal(positional.status, 3);
    assert.equal(positional.stdout, "");
  });
});

test("init --mcp configures every client, leaves the lock alone, and is idempotent", async () => {
  await withRepository(async (directory) => {
    const lockPath = join(directory, "catizen.lock.json");
    await writeFile(lockPath, JSON.stringify({ schema_version: 1, vaccines: [], note: "approved" }));

    const first = cli("init", "--mcp", "--repo", directory);
    assert.equal(first.status, 0, first.stderr);
    const output = JSON.parse(first.stdout);
    assert.equal(output.client, "all");
    assert.deepEqual(output.files.map((file: { status: string }) => file.status), Array(7).fill("created"));
    assert.equal(JSON.parse(await readFile(lockPath, "utf8")).note, "approved");

    assert.deepEqual(JSON.parse(await readFile(join(directory, ".mcp.json"), "utf8")), { mcpServers: { catizen: serverEntry } });
    assert.deepEqual(JSON.parse(await readFile(join(directory, ".cursor/mcp.json"), "utf8")), { mcpServers: { catizen: serverEntry } });
    assert.equal(await readFile(join(directory, ".codex/config.toml"), "utf8"),
      '[mcp_servers.catizen]\ncommand = "catizen"\nargs = ["mcp", "--lean"]\n');
    for (const guidance of ["CLAUDE.md", "AGENTS.md"]) {
      const text = await readFile(join(directory, guidance), "utf8");
      assert.match(text, /<!-- catizen:fix-memory:begin -->/);
      assert.match(text, /`search_fixes`/);
      assert.match(text, /`save_fix`/);
      assert.match(text, /<!-- catizen:fix-memory:end -->\n$/);
    }
    const rule = await readFile(join(directory, ".cursor/rules/catizen-fix-memory.mdc"), "utf8");
    assert.match(rule, /^---\n[\s\S]*alwaysApply: true\n---\n/);
    assert.equal(existsSync(join(directory, "catizen.lock.json")), true);

    const before = await snapshot(directory);
    const second = cli("init", "--mcp", "--repo", directory);
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(JSON.parse(second.stdout).files.map((file: { status: string }) => file.status), Array(7).fill("unchanged"));
    assert.deepEqual(await snapshot(directory), before);
  });
});

test("init --mcp without a lock never creates catizen.lock.json", async () => {
  await withRepository(async (directory) => {
    assert.equal(cli("init", "--mcp", "--repo", directory, "--client", "codex").status, 0);
    assert.equal(existsSync(join(directory, "catizen.lock.json")), false);
  });
});

test("init --mcp --client limits the files it writes", async () => {
  await withRepository(async (directory) => {
    const result = cli("init", "--mcp", "--repo", directory, "--client", "codex");
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).files.map((file: { client: string }) => file.client), ["codex", "codex"]);
    assert.equal(existsSync(join(directory, ".mcp.json")), false);
    assert.equal(existsSync(join(directory, ".cursor")), false);
    assert.equal(existsSync(join(directory, "CLAUDE.md")), false);
    assert.match(await readFile(join(directory, "AGENTS.md"), "utf8"), /catizen:fix-memory:begin/);
  });
});

test("init --mcp preserves existing user configuration and guidance", async () => {
  await withRepository(async (directory) => {
    await mkdir(join(directory, ".codex"), { recursive: true });
    await writeFile(join(directory, ".mcp.json"), `${JSON.stringify({
      theme: "dark",
      mcpServers: { github: { command: "gh-mcp", args: ["serve"] } },
    }, null, 2)}\n`);
    await writeFile(join(directory, "CLAUDE.md"), "# Project rules\n\nUse npm test.\n");
    await writeFile(join(directory, "AGENTS.md"), "Keep commits small.");
    const codexConfig = 'model = "gpt-5"\n\n[profiles.review]\nmodel = "o4"\n';
    await writeFile(join(directory, ".codex/config.toml"), codexConfig);

    const result = cli("init", "--mcp", "--repo", directory);
    assert.equal(result.status, 0, result.stderr);
    const statuses = Object.fromEntries(JSON.parse(result.stdout).files.map((file: { path: string; status: string }) =>
      [file.path.slice(directory.length + 1), file.status]));
    assert.equal(statuses[".mcp.json"], "updated");
    assert.equal(statuses["CLAUDE.md"], "updated");
    assert.equal(statuses[".codex/config.toml"], "updated");
    assert.equal(statuses["AGENTS.md"], "updated");

    const merged = JSON.parse(await readFile(join(directory, ".mcp.json"), "utf8"));
    assert.deepEqual(merged, {
      theme: "dark",
      mcpServers: { github: { command: "gh-mcp", args: ["serve"] }, catizen: serverEntry },
    });
    assert.match(await readFile(join(directory, "CLAUDE.md"), "utf8"),
      /^# Project rules\n\nUse npm test\.\n\n<!-- catizen:fix-memory:begin -->/);
    assert.match(await readFile(join(directory, "AGENTS.md"), "utf8"), /^Keep commits small\.\n\n<!-- catizen:fix-memory:begin -->/);
    assert.equal((await readFile(join(directory, ".codex/config.toml"), "utf8")).startsWith(`${codexConfig}\n[mcp_servers.catizen]`), true);

    const before = await snapshot(directory);
    assert.equal(cli("init", "--mcp", "--repo", directory).status, 0);
    assert.deepEqual(await snapshot(directory), before);
  });
});

test("init --mcp reports conflicting settings and leaves them byte-for-byte unchanged", async () => {
  await withRepository(async (directory) => {
    const customMcp = `${JSON.stringify({
      mcpServers: { catizen: { command: "/opt/bin/catizen", args: ["mcp"], env: { SIE_BASE_URL: "http://127.0.0.1:18080" } } },
    }, null, 2)}\n`;
    const brokenCursor = '{"mcpServers": ';
    const codexCustom = '[mcp_servers.catizen]\ncommand = "/usr/local/bin/catizen"\nargs = ["mcp", "--lean"]\n';
    const partialMarkers = "# Notes\n\n<!-- catizen:fix-memory:begin -->\nno end marker\n";
    await writeFile(join(directory, ".mcp.json"), customMcp);
    await mkdir(join(directory, ".cursor"), { recursive: true });
    await writeFile(join(directory, ".cursor/mcp.json"), brokenCursor);
    await mkdir(join(directory, ".codex"), { recursive: true });
    await writeFile(join(directory, ".codex/config.toml"), codexCustom);
    await writeFile(join(directory, "CLAUDE.md"), partialMarkers);

    const before = await snapshot(directory);
    const result = cli("init", "--mcp", "--repo", directory);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /conflict/);
    const files = JSON.parse(result.stdout).files as { path: string; status: string }[];
    assert.equal(files.filter((file) => file.status === "conflict").length, 4);
    assert.equal(files.find((file) => file.path.endsWith("AGENTS.md"))?.status, "created");
    assert.equal(files.find((file) => file.path.endsWith(".mdc"))?.status, "created");

    // Conflicting files keep their exact bytes; the two non-conflicting files are created.
    const after = await snapshot(directory);
    for (const path of [".mcp.json", "CLAUDE.md", ".codex/config.toml", ".cursor/mcp.json"]) {
      assert.equal(after[path], before[path], path);
    }
    assert.match(after["AGENTS.md"] ?? "", /catizen:fix-memory:begin/);
    assert.match(after[".cursor/rules/catizen-fix-memory.mdc"] ?? "", /alwaysApply: true/);
  });
});

test("init --mcp leaves unrelated clients untouched when only they conflict", async () => {
  await withRepository(async (directory) => {
    const original = JSON.stringify({ mcpServers: { catizen: { command: "other" } } });
    await writeFile(join(directory, ".mcp.json"), original);
    const result = cli("init", "--mcp", "--repo", directory, "--client", "codex");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(join(directory, ".mcp.json"), "utf8"), original);
  });
});

test("init --mcp rejects invalid combinations, clients, and missing repositories", async () => {
  await withRepository(async (directory) => {
    const invalidClient = cli("init", "--mcp", "--repo", directory, "--client", "vscode");
    assert.equal(invalidClient.status, 3);
    assert.equal(invalidClient.stdout, "");
    assert.equal(existsSync(join(directory, ".mcp.json")), false);

    const clientWithoutMcp = cli("init", "--repo", directory, "--client", "codex");
    assert.equal(clientWithoutMcp.status, 3);
    assert.equal(clientWithoutMcp.stdout, "");
    assert.equal(existsSync(join(directory, "catizen.lock.json")), false);

    const forced = cli("init", "--mcp", "--repo", directory, "--force");
    assert.equal(forced.status, 3);
    assert.equal(forced.stdout, "");

    const missing = cli("init", "--mcp", "--repo", join(directory, "absent"));
    assert.equal(missing.status, 3);
    assert.equal(missing.stdout, "");
  });
});

const settingsPath = ".claude/settings.json";
const postToolUseEntry = (command: string) => ({ matcher: "Bash", hooks: [{ type: "command", command }] });

async function readSettings(directory: string) {
  return JSON.parse(await readFile(join(directory, settingsPath), "utf8")) as {
    hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]>;
  } & Record<string, unknown>;
}

function runHook(command: string, input: string) {
  const path = `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`;
  return spawnSync("sh", ["-c", command], { input, encoding: "utf8", env: { ...process.env, PATH: path } });
}

test("init --mcp --hooks creates Claude Code hooks and is idempotent", async () => {
  await withRepository(async (directory) => {
    const first = cli("init", "--mcp", "--repo", directory, "--client", "claude", "--hooks");
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(JSON.parse(first.stdout).files.map((file: { status: string }) => file.status), ["created", "created", "created"]);

    const settings = await readSettings(directory);
    assert.deepEqual(Object.keys(settings.hooks), ["PostToolUse", "UserPromptSubmit"]);
    assert.equal(settings.hooks.PostToolUse?.[0]?.matcher, "Bash");
    const postCommand = settings.hooks.PostToolUse![0]!.hooks[0]!.command;
    const promptCommand = settings.hooks.UserPromptSubmit![0]!.hooks[0]!.command;
    assert.match(postCommand, /catizen:fix-memory/);
    assert.match(postCommand, /search_fixes/);
    assert.match(promptCommand, /search_fixes/);

    const before = await readFile(join(directory, settingsPath), "utf8");
    const second = cli("init", "--mcp", "--repo", directory, "--client", "claude", "--hooks");
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(JSON.parse(second.stdout).files.map((file: { status: string }) => file.status), ["unchanged", "unchanged", "unchanged"]);
    assert.equal(await readFile(join(directory, settingsPath), "utf8"), before);
  });
});

test("init --mcp without --hooks never writes .claude/settings.json", async () => {
  await withRepository(async (directory) => {
    assert.equal(cli("init", "--mcp", "--repo", directory, "--client", "claude").status, 0);
    assert.equal(existsSync(join(directory, settingsPath)), false);
  });
});

test("init --mcp --hooks preserves unrelated settings and existing hooks", async () => {
  await withRepository(async (directory) => {
    await mkdir(join(directory, ".claude"), { recursive: true });
    const original = {
      permissions: { allow: ["Bash(npm test)"] },
      model: "opus",
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo guard" }] }],
        PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "echo edited" }] }],
      },
    };
    await writeFile(join(directory, settingsPath), `${JSON.stringify(original, null, 2)}\n`);

    const result = cli("init", "--mcp", "--repo", directory, "--client", "claude", "--hooks");
    assert.equal(result.status, 0, result.stderr);
    const statuses = Object.fromEntries(JSON.parse(result.stdout).files.map((file: { path: string; status: string }) =>
      [file.path.slice(directory.length + 1), file.status]));
    assert.equal(statuses[settingsPath], "updated");

    const merged = await readSettings(directory);
    assert.deepEqual(merged.permissions, original.permissions);
    assert.equal(merged.model, "opus");
    assert.deepEqual(merged.hooks.PreToolUse, original.hooks.PreToolUse);
    assert.equal(merged.hooks.PostToolUse?.length, 3);
    assert.deepEqual(merged.hooks.PostToolUse?.[0], original.hooks.PostToolUse[0]);
    assert.deepEqual(merged.hooks.PostToolUse?.[1], postToolUseEntry(merged.hooks.PostToolUse![1]!.hooks[0]!.command));
    assert.equal(merged.hooks.PostToolUse?.[2]?.matcher, "Edit|Write|MultiEdit");
    assert.match(merged.hooks.PostToolUse![2]!.hooks[0]!.command, /^catizen guard --hook/);
    assert.equal(merged.hooks.UserPromptSubmit?.length, 2);
    assert.match(merged.hooks.UserPromptSubmit![1]!.hooks[0]!.command, /^catizen preflight --hook/);

    const before = await readFile(join(directory, settingsPath), "utf8");
    assert.equal(cli("init", "--mcp", "--repo", directory, "--client", "claude", "--hooks").status, 0);
    assert.equal(await readFile(join(directory, settingsPath), "utf8"), before);
  });
});

test("init --mcp --hooks leaves settings byte-for-byte unchanged on conflicts and still updates other files", async () => {
  await withRepository(async (directory) => {
    await mkdir(join(directory, ".claude"), { recursive: true });
    const customHook = `${JSON.stringify({
      hooks: { PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node -e '/* catizen:fix-memory */ process.exit(1)'" }] }] },
    }, null, 2)}\n`;
    await writeFile(join(directory, settingsPath), customHook);

    const result = cli("init", "--mcp", "--repo", directory, "--client", "claude", "--hooks");
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /conflict/);
    const files = JSON.parse(result.stdout).files as { path: string; status: string; reason?: string }[];
    const settings = files.find((file) => file.path.endsWith(settingsPath));
    assert.equal(settings?.status, "conflict");
    assert.match(settings?.reason ?? "", /hooks\.PostToolUse already has an Catizen hook/);
    assert.equal(files.find((file) => file.path.endsWith(".mcp.json"))?.status, "created");
    assert.equal(await readFile(join(directory, settingsPath), "utf8"), customHook);
  });
});

test("init --mcp --hooks treats invalid or structurally unexpected settings as conflicts", async () => {
  await withRepository(async (directory) => {
    await mkdir(join(directory, ".claude"), { recursive: true });
    const cases = ['{"hooks": ', '{"hooks": {"PostToolUse": {"matcher": "Bash"}}}', '{"hooks": []}'];
    for (const content of cases) {
      await writeFile(join(directory, settingsPath), content);
      const result = cli("init", "--mcp", "--repo", directory, "--client", "claude", "--hooks");
      assert.equal(result.status, 2, `${content}: ${result.stderr}`);
      const settings = (JSON.parse(result.stdout).files as { path: string; status: string }[])
        .find((file) => file.path.endsWith(settingsPath));
      assert.equal(settings?.status, "conflict", content);
      assert.equal(await readFile(join(directory, settingsPath), "utf8"), content);
    }
  });
});

test("init --hooks requires --mcp and supports every provider client", async () => {
  await withRepository(async (directory) => {
    const withoutMcp = cli("init", "--repo", directory, "--hooks");
    assert.equal(withoutMcp.status, 3);
    assert.equal(withoutMcp.stdout, "");
    assert.equal(existsSync(join(directory, "catizen.lock.json")), false);

    const codexOnly = cli("init", "--mcp", "--repo", directory, "--client", "codex", "--hooks");
    assert.equal(codexOnly.status, 0, codexOnly.stderr);
    assert.match(await readFile(join(directory, ".codex/config.toml"), "utf8"), /notify = \["node", "\.catizen\/hooks\/codex-hook\.mjs"\]/);
    assert.equal(existsSync(join(directory, ".catizen/hooks/codex-hook.mjs")), true);
    assert.equal(existsSync(join(directory, settingsPath)), false);

    const cursorOnly = cli("init", "--mcp", "--repo", directory, "--client", "cursor", "--hooks");
    assert.equal(cursorOnly.status, 0, cursorOnly.stderr);
    assert.equal(existsSync(join(directory, ".cursor/hooks.json")), true);
    assert.equal(existsSync(join(directory, ".catizen/hooks/cursor-hook.mjs")), true);

    const opencodeOnly = cli("init", "--mcp", "--repo", directory, "--client", "opencode", "--hooks");
    assert.equal(opencodeOnly.status, 0, opencodeOnly.stderr);
    assert.equal(existsSync(join(directory, ".opencode/plugins/catizen-hooks.js")), true);
    assert.equal(existsSync(join(directory, ".catizen/hooks/opencode-hook.mjs")), true);
    assert.equal(JSON.parse(await readFile(join(directory, "opencode.json"), "utf8")).mcp.servers.catizen.command[0], "catizen");
  });
});

test("generated hooks nudge only for relevant events and never block or fail", async () => {
  await withRepository(async (directory) => {
    assert.equal(cli("init", "--mcp", "--repo", directory, "--client", "claude", "--hooks").status, 0);
    const settings = await readSettings(directory);
    const postCommand = settings.hooks.PostToolUse![0]!.hooks[0]!.command;
    const promptCommand = settings.hooks.UserPromptSubmit![0]!.hooks[0]!.command;

    const testRun = runHook(postCommand, JSON.stringify({ tool_input: { command: "node --test packages/cli/test/init.test.ts" } }));
    assert.equal(testRun.status, 0, testRun.stderr);
    const nudge = JSON.parse(testRun.stdout);
    assert.equal(nudge.hookSpecificOutput.hookEventName, "PostToolUse");
    assert.match(nudge.hookSpecificOutput.additionalContext, /search_fixes/);
    assert.match(nudge.hookSpecificOutput.additionalContext, /report_fix_outcome/);

    const listing = runHook(postCommand, JSON.stringify({ tool_input: { command: "ls -la" } }));
    assert.equal(listing.status, 0, listing.stderr);
    assert.equal(listing.stdout, "");

    const malformed = runHook(postCommand, "not json");
    assert.equal(malformed.status, 0, malformed.stderr);
    assert.equal(malformed.stdout, "");

    const failing = runHook(promptCommand, JSON.stringify({ prompt: "the login test is failing with a 500" }));
    assert.equal(failing.status, 0, failing.stderr);
    assert.equal(JSON.parse(failing.stdout).hookSpecificOutput.hookEventName, "UserPromptSubmit");

    const unrelated = runHook(promptCommand, JSON.stringify({ prompt: "add a dark theme to the settings page" }));
    assert.equal(unrelated.status, 0, unrelated.stderr);
    assert.equal(unrelated.stdout, "");
  });
});

test("preflight and guard CLI hooks inject constraints and report regressions without blocking", async () => {
  await withRepository(async (directory) => {
    const { execFileSync } = await import("node:child_process");
    await mkdir(join(directory, "src"), { recursive: true });
    await mkdir(join(directory, "test"), { recursive: true });
    await writeFile(join(directory, "src/value.mjs"), "export const value = 1;\n");
    await writeFile(join(directory, "test/value.test.mjs"), `import assert from "node:assert/strict";\nimport test from "node:test";\nimport { value } from "../src/value.mjs";\ntest("value", () => assert.equal(value, 1));\n`);
    await mkdir(join(directory, ".catizen"), { recursive: true });
    await writeFile(join(directory, ".catizen/immunity.lock.json"), JSON.stringify({
      schema_version: 2,
      vaccines: [{
        digest: "value-protection", title: "Retry cancellation keeps value stable", family: "retry", state: "applicable",
        environment: { runtime: "node", dependencyHash: "unknown" }, watchPaths: ["src/value.mjs"],
        check: { command: [process.execPath, "--test", "test/value.test.mjs"], testPaths: ["test/value.test.mjs"] },
      }],
    }));
    execFileSync("git", ["init", "-q"], { cwd: directory });

    const guard = cli("guard", "--repo", directory, "--json");
    assert.equal(guard.status, 0, guard.stderr);
    assert.equal(JSON.parse(guard.stdout).results[0].status, "PASS");
    assert.equal(JSON.parse(cli("guard", "--repo", directory, "--json").stdout).results[0].status, "CACHED_PASS");

    await writeFile(join(directory, "src/value.mjs"), "export const value = 2;\n");
    const hook = spawnSync(process.execPath, [executable, "guard", "--hook"], {
      input: JSON.stringify({ cwd: directory, tool_input: { file_path: join(directory, "src/value.mjs") } }), encoding: "utf8",
    });
    assert.equal(hook.status, 0, hook.stderr);
    assert.ok(hook.stdout, `guard hook printed nothing: ${hook.stderr}`);
    assert.match(JSON.parse(hook.stdout).hookSpecificOutput.additionalContext, /broke protected behavior/);
    assert.equal(cli("guard", "--repo", directory).status, 1);

    const preflight = spawnSync(process.execPath, [executable, "preflight", "--hook"], {
      input: JSON.stringify({ cwd: directory, prompt: "Add retry with backoff to the value loader" }), encoding: "utf8",
    });
    assert.equal(preflight.status, 0);
    assert.match(JSON.parse(preflight.stdout).hookSpecificOutput.additionalContext, /Preemptive immunity/);

    const ci = cli("init", "--ci", "--repo", directory);
    assert.equal(JSON.parse(ci.stdout).status, "created");
    assert.match(await readFile(join(directory, ".github/workflows/catizen-guard.yml"), "utf8"), /catizen@latest guard --json/);
  });
});

test("immunity pull holds teammate commands as unresolved until approved", async () => {
  const { createServer } = await import("node:http");
  const { execFileSync } = await import("node:child_process");
  const remoteEntry = {
    digest: "shared-check", title: "Shared check", state: "protected", watchPaths: ["src/a.mjs"],
    environment: { runtime: "node", dependencyHash: "x" },
    check: { command: ["node", "-e", "process.exit(0)"], testPaths: ["src/a.mjs"] },
    cachedEvidence: { sourceHash: "s", envHash: "x", artifactDigest: "shared-check", status: "PASS", verifiedAt: "2026-12-05T10:00:00.000Z", outputDigest: "o" },
  };
  let pushed: unknown;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    assert.equal(request.headers.authorization, "Bearer test-token");
    if (request.method === "POST") { pushed = JSON.parse(body); response.end(JSON.stringify({ accepted: 1 })); return; }
    response.end(JSON.stringify({ entries: [remoteEntry, { ...remoteEntry, digest: "escape", watchPaths: ["../../etc/passwd"] }] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    await withRepository(async (directory) => {
      execFileSync("git", ["init", "-q"], { cwd: directory });
      execFileSync("git", ["remote", "add", "origin", "git@github.com:example/app.git"], { cwd: directory });
      const env = { ...process.env, CATIZEN_API_URL: `http://127.0.0.1:${port}`, CATIZEN_API_TOKEN: "test-token" };
      const { spawn } = await import("node:child_process");
      const run = (...args: string[]) => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, [executable, ...args], { env });
        let stdout = ""; let stderr = "";
        child.stdout.on("data", (d) => { stdout += d; }); child.stderr.on("data", (d) => { stderr += d; });
        child.on("close", (status) => resolve({ status, stdout, stderr }));
      });
      const pull = await run("immunity", "pull", "--repo", directory, "--json");
      assert.equal(pull.status, 0, pull.stderr);
      assert.deepEqual(JSON.parse(pull.stdout), { pulled: 2, merged: 1, needsApproval: 1 });
      const lock = JSON.parse(await readFile(join(directory, ".catizen/immunity.lock.json"), "utf8"));
      assert.equal(lock.vaccines.length, 1);
      assert.equal(lock.vaccines[0].state, "unresolved");
      const guard = JSON.parse((await run("guard", "--repo", directory, "--json")).stdout);
      assert.equal(guard.results[0].status, "SKIPPED", "unapproved commands never run");
      assert.equal((await run("immunity", "approve", "shared-check", "--repo", directory)).status, 0);
      assert.equal(JSON.parse(await readFile(join(directory, ".catizen/immunity.lock.json"), "utf8")).vaccines[0].state, "applicable");
      assert.equal((await run("immunity", "push", "--repo", directory)).status, 0);
      assert.equal((pushed as { entries: unknown[] }).entries.length, 1);
    });
  } finally {
    server.close();
  }
});
