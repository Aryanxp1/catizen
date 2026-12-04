import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  initMcpOnboarding,
  inspectAgentConfig,
  MCP_CLIENTS,
  parseMcpClient,
} from "../src/init-mcp.ts";
import { HOOK_MARKER } from "../src/hooks.ts";

async function withRepository(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "catizen-init-mcp-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const relative = (directory: string, path: string) => path.slice(directory.length + 1);

async function snapshot(directory: string, paths: string[]) {
  return Object.fromEntries(await Promise.all(paths.map(async (path) =>
    [path, await readFile(join(directory, path), "utf8").catch(() => null)] as const)));
}

const allHooksFiles = [
  ".mcp.json",
  "CLAUDE.md",
  ".claude/settings.json",
  ".codex/config.toml",
  "AGENTS.md",
  ".catizen/hooks/codex-hook.mjs",
  ".cursor/mcp.json",
  ".cursor/rules/catizen-fix-memory.mdc",
  ".cursor/hooks.json",
  ".catizen/hooks/cursor-hook.mjs",
  "opencode.json",
  ".opencode/plugins/catizen-hooks.js",
  ".catizen/hooks/opencode-hook.mjs",
];

const toolAvailable = (command: string) => spawnSync("sh", ["-c", `command -v ${command}`]).status === 0;

test("MCP_CLIENTS includes OpenCode and parseMcpClient accepts it", () => {
  assert.deepEqual([...MCP_CLIENTS], ["claude", "codex", "cursor", "opencode", "all"]);
  for (const client of ["claude", "codex", "cursor", "opencode", "all"] as const) {
    assert.equal(parseMcpClient(client), client);
  }
  assert.equal(parseMcpClient(undefined), "all");
  assert.throws(() => parseMcpClient("vscode"), /claude, codex, cursor, opencode, or all/);
});

test("init --mcp --client writes the provider's MCP config and guidance", async () => {
  await withRepository(async (directory) => {
    const expected: Record<string, string[]> = {
      claude: [".mcp.json", "CLAUDE.md"],
      codex: [".codex/config.toml", "AGENTS.md"],
      cursor: [".cursor/mcp.json", ".cursor/rules/catizen-fix-memory.mdc"],
      opencode: ["opencode.json", "AGENTS.md"],
    };
    for (const [client, paths] of Object.entries(expected)) {
      const outcome = await initMcpOnboarding(directory, client as "claude" | "codex" | "cursor" | "opencode");
      assert.equal(outcome.exitCode, 0);
      assert.deepEqual(outcome.output.files.map((file) => relative(directory, file.path)), paths);
      assert.ok(outcome.output.files.every((file) => file.status === "created" || file.status === "unchanged"));
    }

    assert.deepEqual(JSON.parse(await readFile(join(directory, ".mcp.json"), "utf8")), {
      mcpServers: { catizen: { command: "catizen", args: ["mcp", "--lean"] } },
    });
    assert.deepEqual(JSON.parse(await readFile(join(directory, ".cursor/mcp.json"), "utf8")), {
      mcpServers: { catizen: { command: "catizen", args: ["mcp", "--lean"] } },
    });
    assert.match(await readFile(join(directory, ".codex/config.toml"), "utf8"), /\[mcp_servers\.catizen\]/);
    assert.deepEqual(JSON.parse(await readFile(join(directory, "opencode.json"), "utf8")), {
      mcp: { servers: { catizen: { type: "local", command: ["catizen", "mcp", "--lean"], enabled: true } } },
    });
  });
});

test("init --mcp --client all --hooks creates every provider file and is byte-for-byte idempotent", async () => {
  await withRepository(async (directory) => {
    const first = await initMcpOnboarding(directory, "all", { hooks: true });
    assert.equal(first.exitCode, 0);
    assert.deepEqual(first.output.files.map((file) => relative(directory, file.path)), allHooksFiles);
    assert.ok(first.output.files.every((file) => file.status === "created"));

    assert.match(await readFile(join(directory, ".codex/config.toml"), "utf8"),
      /^notify = \["node", "\.catizen\/hooks\/codex-hook\.mjs"\]\n\n\[mcp_servers\.catizen\]/);
    assert.match(await readFile(join(directory, ".cursor/hooks.json"), "utf8"), new RegExp(HOOK_MARKER));
    assert.match(await readFile(join(directory, ".opencode/plugins/catizen-hooks.js"), "utf8"), new RegExp(HOOK_MARKER));
    assert.equal(existsSync(join(directory, ".catizen/hooks/codex-hook.mjs")), true);
    assert.equal(existsSync(join(directory, ".catizen/hooks/cursor-hook.mjs")), true);
    assert.equal(existsSync(join(directory, ".catizen/hooks/opencode-hook.mjs")), true);

    const before = await snapshot(directory, allHooksFiles);
    const second = await initMcpOnboarding(directory, "all", { hooks: true });
    assert.equal(second.exitCode, 0);
    assert.ok(second.output.files.every((file) => file.status === "unchanged"));
    assert.deepEqual(await snapshot(directory, allHooksFiles), before);
  });
});

test("OpenCode config merges unrelated keys without clobbering them", async () => {
  await withRepository(async (directory) => {
    const original = {
      theme: "dark",
      mcp: { servers: { github: { type: "remote", url: "https://example.test/mcp" } } },
      plugin: ["opencode-example"],
    };
    await writeFile(join(directory, "opencode.json"), `${JSON.stringify(original, null, 2)}\n`);

    const first = await initMcpOnboarding(directory, "opencode");
    assert.equal(first.exitCode, 0);
    assert.equal(first.output.files.find((file) => file.path.endsWith("opencode.json"))?.status, "updated");
    const merged = JSON.parse(await readFile(join(directory, "opencode.json"), "utf8"));
    assert.equal(merged.theme, "dark");
    assert.deepEqual(merged.plugin, ["opencode-example"]);
    assert.deepEqual(merged.mcp.servers.github, original.mcp.servers.github);
    assert.deepEqual(merged.mcp.servers.catizen, { type: "local", command: ["catizen", "mcp", "--lean"], enabled: true });

    const before = await readFile(join(directory, "opencode.json"), "utf8");
    assert.equal((await initMcpOnboarding(directory, "opencode")).output.files[0]?.status, "unchanged");
    assert.equal(await readFile(join(directory, "opencode.json"), "utf8"), before);
  });
});

test("OpenCode conflicting server entries are reported and preserved", async () => {
  await withRepository(async (directory) => {
    const original = `${JSON.stringify({
      mcp: { servers: { catizen: { type: "local", command: ["/opt/bin/catizen", "mcp"] } } },
    }, null, 2)}\n`;
    await writeFile(join(directory, "opencode.json"), original);

    const outcome = await initMcpOnboarding(directory, "opencode");
    assert.equal(outcome.exitCode, 2);
    const file = outcome.output.files.find((item) => item.path.endsWith("opencode.json"));
    assert.equal(file?.status, "conflict");
    assert.match(file?.reason ?? "", /mcp\.servers\.catizen already exists with different settings/);
    assert.equal(await readFile(join(directory, "opencode.json"), "utf8"), original);
  });
});

test("Cursor hook config preserves unrelated hooks and detects marker conflicts", async () => {
  await withRepository(async (directory) => {
    await mkdir(join(directory, ".cursor"), { recursive: true });
    const original = {
      version: 1,
      hooks: {
        sessionStart: [{ command: "echo hello" }],
        afterShellExecution: [{ command: "echo audit" }],
      },
    };
    await writeFile(join(directory, ".cursor/hooks.json"), `${JSON.stringify(original, null, 2)}\n`);

    const outcome = await initMcpOnboarding(directory, "cursor", { hooks: true });
    assert.equal(outcome.exitCode, 0);
    const merged = JSON.parse(await readFile(join(directory, ".cursor/hooks.json"), "utf8"));
    assert.deepEqual(merged.hooks.sessionStart, original.hooks.sessionStart);
    assert.deepEqual(merged.hooks.afterShellExecution[0], original.hooks.afterShellExecution[0]);
    assert.equal(merged.hooks.afterShellExecution.length, 2);
    assert.match(merged.hooks.afterShellExecution[1].command, /cursor-hook\.mjs/);
    for (const event of ["postToolUseFailure", "afterFileEdit", "beforeSubmitPrompt"]) {
      assert.equal(merged.hooks[event].length, 1, event);
    }

    const before = await readFile(join(directory, ".cursor/hooks.json"), "utf8");
    assert.equal((await initMcpOnboarding(directory, "cursor", { hooks: true })).exitCode, 0);
    assert.equal(await readFile(join(directory, ".cursor/hooks.json"), "utf8"), before);

    const custom = `${JSON.stringify({
      version: 1,
      hooks: { afterShellExecution: [{ command: `node custom.js --marker=${HOOK_MARKER}` }] },
    }, null, 2)}\n`;
    await writeFile(join(directory, ".cursor/hooks.json"), custom);
    const conflict = await initMcpOnboarding(directory, "cursor", { hooks: true });
    assert.equal(conflict.exitCode, 2);
    assert.match(conflict.output.files.find((file) => file.path.endsWith(".cursor/hooks.json"))?.reason ?? "",
      /already has an Catizen hook with different settings/);
    assert.equal(await readFile(join(directory, ".cursor/hooks.json"), "utf8"), custom);
  });
});

test("Codex config inserts notify before existing tables and preserves other settings", async () => {
  await withRepository(async (directory) => {
    await mkdir(join(directory, ".codex"), { recursive: true });
    const original = 'model = "gpt-5"\n\n[profiles.review]\nmodel = "o4"\n';
    await writeFile(join(directory, ".codex/config.toml"), original);

    const outcome = await initMcpOnboarding(directory, "codex", { hooks: true });
    assert.equal(outcome.exitCode, 0);
    const text = await readFile(join(directory, ".codex/config.toml"), "utf8");
    assert.equal(text, 'model = "gpt-5"\nnotify = ["node", ".catizen/hooks/codex-hook.mjs"]\n\n[profiles.review]\nmodel = "o4"\n\n[mcp_servers.catizen]\ncommand = "catizen"\nargs = ["mcp", "--lean"]\n');

    const before = text;
    assert.equal((await initMcpOnboarding(directory, "codex", { hooks: true })).exitCode, 0);
    assert.equal(await readFile(join(directory, ".codex/config.toml"), "utf8"), before);

    await writeFile(join(directory, ".codex/config.toml"), 'notify = ["python3", "custom.py"]\n');
    const conflict = await initMcpOnboarding(directory, "codex", { hooks: true });
    assert.equal(conflict.exitCode, 2);
    assert.match(conflict.output.files.find((file) => file.path.endsWith(".codex/config.toml"))?.reason ?? "",
      /notify already exists with different settings/);
  });
});

test("Codex accepts the generated config.toml under --strict-config", { skip: !toolAvailable("codex") }, async () => {
  await withRepository(async (directory) => {
    const outcome = await initMcpOnboarding(directory, "codex", { hooks: true });
    assert.equal(outcome.exitCode, 0);
    const codexHome = join(directory, "codex-home");
    await mkdir(codexHome, { recursive: true });
    await writeFile(join(codexHome, "config.toml"), await readFile(join(directory, ".codex/config.toml"), "utf8"));

    const result = spawnSync("codex", ["--strict-config", "exec", "--skip-git-repo-check", "hi"], {
      cwd: directory,
      encoding: "utf8",
      timeout: 8_000,
      env: { ...process.env, CODEX_HOME: codexHome },
    });
    const combined = `${result.stdout}\n${result.stderr}`;
    assert.doesNotMatch(combined, /unknown configuration field/i);
    assert.doesNotMatch(combined, /Error loading config\.toml/i);
  });
});

test("OpenCode accepts the generated opencode.json and exposes the server", { skip: !toolAvailable("opencode") }, async () => {
  await withRepository(async (directory) => {
    const outcome = await initMcpOnboarding(directory, "opencode");
    assert.equal(outcome.exitCode, 0);
    const result = spawnSync("opencode", ["debug", "config"], { cwd: directory, encoding: "utf8", timeout: 20_000 });
    assert.equal(result.status, 0, result.stderr);
    const config = JSON.parse(result.stdout) as {
      mcp?: { catizen?: { type?: string; command?: string[]; enabled?: boolean } };
    };
    assert.equal(config.mcp?.catizen?.type, "local");
    assert.deepEqual(config.mcp?.catizen?.command, ["catizen", "mcp", "--lean"]);
    assert.equal(config.mcp?.catizen?.enabled, true);
  });
});

test("inspectAgentConfig reports missing, configured, and hook-installed files", async () => {
  await withRepository(async (directory) => {
    const missing = await inspectAgentConfig(directory);
    assert.ok(missing.every((report) => report.state.kind === "missing"));
    assert.equal(missing.filter((report) => report.optional).length, 6);
    assert.equal(missing.filter((report) => report.path.endsWith("opencode.json")).length, 1);
    assert.equal(missing.filter((report) => report.path.endsWith("AGENTS.md")).length, 1);

    assert.equal((await initMcpOnboarding(directory, "all", { hooks: true })).exitCode, 0);
    const installed = await inspectAgentConfig(directory);
    assert.ok(installed.every((report) => report.state.kind === "ok"), JSON.stringify(installed));
  });
});

test("init --mcp upgrades entries written before the lean profile without reporting a conflict", async () => {
  await withRepository(async (directory) => {
    await writeFile(join(directory, ".mcp.json"), `${JSON.stringify({
      mcpServers: { github: { command: "gh-mcp" }, catizen: { command: "catizen", args: ["mcp"] } },
    }, null, 2)}\n`);
    await mkdir(join(directory, ".codex"), { recursive: true });
    await writeFile(join(directory, ".codex/config.toml"), 'model = "gpt-5"\n\n[mcp_servers.catizen]\ncommand = "catizen"\nargs = ["mcp"]\n');
    await writeFile(join(directory, "opencode.json"), `${JSON.stringify({
      mcp: { servers: { catizen: { type: "local", command: ["catizen", "mcp"], enabled: true } } },
    }, null, 2)}\n`);

    const legacy = await inspectAgentConfig(directory);
    for (const report of legacy.filter((item) => !item.optional && /\.mcp\.json|config\.toml|opencode\.json/.test(item.path))) {
      assert.equal(report.state.kind, "incomplete", report.path);
    }

    const outcome = await initMcpOnboarding(directory, "all");
    assert.equal(outcome.exitCode, 0, JSON.stringify(outcome.output.files));
    const statusOf = (suffix: string) => outcome.output.files.find((file) => file.path.endsWith(suffix))?.status;
    assert.equal(statusOf(".mcp.json"), "updated");
    assert.equal(statusOf("config.toml"), "updated");
    assert.equal(statusOf("opencode.json"), "updated");

    const mcp = JSON.parse(await readFile(join(directory, ".mcp.json"), "utf8"));
    assert.deepEqual(mcp.mcpServers.catizen, { command: "catizen", args: ["mcp", "--lean"] });
    assert.deepEqual(mcp.mcpServers.github, { command: "gh-mcp" });
    const toml = await readFile(join(directory, ".codex/config.toml"), "utf8");
    assert.equal(toml, 'model = "gpt-5"\n\n[mcp_servers.catizen]\ncommand = "catizen"\nargs = ["mcp", "--lean"]\n');
    const opencode = JSON.parse(await readFile(join(directory, "opencode.json"), "utf8"));
    assert.deepEqual(opencode.mcp.servers.catizen, { type: "local", command: ["catizen", "mcp", "--lean"], enabled: true });

    const upgraded = await inspectAgentConfig(directory);
    assert.ok(upgraded.filter((report) => !report.optional).every((report) => report.state.kind === "ok"), JSON.stringify(upgraded));
    assert.equal((await initMcpOnboarding(directory, "all")).exitCode, 0);
  });
});
