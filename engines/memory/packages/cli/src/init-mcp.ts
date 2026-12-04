import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { hookScript, openCodePluginScript } from "./hooks.ts";

export const MCP_CLIENTS = ["claude", "codex", "cursor", "opencode", "all"] as const;
export type McpClient = (typeof MCP_CLIENTS)[number];
type AgentClient = Exclude<McpClient, "all">;
type FileStatus = "created" | "updated" | "unchanged" | "conflict";

export interface OnboardingFile {
  path: string;
  client: AgentClient;
  status: FileStatus;
  reason?: string;
}

export interface OnboardingOutcome {
  output: { repo: string; client: McpClient; files: OnboardingFile[] };
  exitCode: 0 | 2;
}

export interface OnboardingOptions {
  /** Adds provider hooks for the selected client(s): Claude Code, Cursor, Codex, or OpenCode. */
  hooks?: boolean;
}

const SERVER = "catizen";
// `--lean` registers only the coding-agent tools and returns text-only results. Entries written by earlier
// versions (plain `mcp`) still work, so init upgrades them in place rather than reporting a conflict.
const SERVER_ENTRY = { command: "catizen", args: ["mcp", "--lean"] };
const LEGACY_SERVER_ENTRY = { command: "catizen", args: ["mcp"] };
const OPENCODE_SERVER_ENTRY = { type: "local", command: ["catizen", "mcp", "--lean"], enabled: true };
const LEGACY_OPENCODE_SERVER_ENTRY = { type: "local", command: ["catizen", "mcp"], enabled: true };

const TOML_HEADER = `[mcp_servers.${SERVER}]`;
const TOML_BODY = [`command = "catizen"`, `args = ["mcp", "--lean"]`];
const TOML_LEGACY_BODY = [`command = "catizen"`, `args = ["mcp"]`];
const TOML_SECTION = `${[TOML_HEADER, ...TOML_BODY].join("\n")}\n`;
// Matches any line that names the Catizen server entry in TOML, whether as a table, subtable, or key.
const TOML_REFERENCE = /^\s*(\[\s*mcp_servers\s*\.\s*"?catizen"?\s*[.\]]|mcp_servers\s*\.\s*"?catizen"?\s*[.=]|"?catizen"?\s*=)/;

const BEGIN = "<!-- catizen:fix-memory:begin -->";
const END = "<!-- catizen:fix-memory:end -->";
// Turn-disciplined: each rule saves a tool call or a re-read that costs the agent a model turn.
const GUIDANCE = [
  "## Catizen fix memory",
  "- Bug: call `search_fixes` once first (`symptom`, `repoPath`). Skip ls, rg, and git status.",
  "- `complete: true` targetFiles are whole files: edit directly, no re-read.",
  "- `APPLY_AND_VERIFY`: patch the local target (`deterministicPatch.diffPreview`), ignore upstream paths, run `testCommand` once. No `save_fix` or `report_fix_outcome` on success.",
  "- `NO_MATCH`: patch from targetFiles, verify once. `save_fix` only for novel reusable root causes.",
  "- `check_protected_changes` only if `repoContext.protectedPaths` exists.",
].join("\n");
// Guidance written by earlier versions; an existing rule file with exactly this text is upgraded, not a conflict.
const LEGACY_GUIDANCE = [
  "## Catizen fix memory",
  "",
  "On a bug task, call `search_fixes` once with a crisp symptom and `repoPath`.",
  "`search_fixes` also returns matching `repoContext.targetFiles` and `testCommand` from this repo—edit those local files directly and ignore upstream file paths mentioned in a fix.",
  "For `APPLY_AND_VERIFY`, apply the resolution directly to the local files and run the test suite; skip extra exploration and do not call `save_fix` or `report_fix_outcome` on success.",
  "For `NO_MATCH`, use `repoContext.targetFiles` to solve normally. Call `save_fix` only for novel reusable root causes, not trivial or local fixes.",
  "Omit secrets, credentials, raw logs, and unrelated work. If search is unavailable, continue normally and say so.",
].join("\n");
const MARKDOWN_BLOCK = [BEGIN, GUIDANCE, END].join("\n");
const cursorRule = (guidance: string) => [
  "---",
  "description: Catizen fix memory for ordinary functional bugs",
  "alwaysApply: true",
  "---",
  "",
  guidance,
  "",
].join("\n");
const CURSOR_RULE = cursorRule(GUIDANCE);
const LEGACY_CURSOR_RULE = cursorRule(LEGACY_GUIDANCE);

// Optional Claude Code hooks. Each is a shell command that reads the hook payload from stdin, prints a
// nudge as additionalContext only when the event looks relevant, and always exits 0 so it never blocks work.
// The marker identifies Catizen's hooks; a different command carrying it is treated as a conflict.
export const HOOK_MARKER = "catizen:fix-memory";
const POST_TOOL_MESSAGE = "Catizen fix memory: this looks like a test or regression check. If it failed, call search_fixes with the observed symptom before changing code. After a passing check, save a new resolution when appropriate; call report_fix_outcome for a reused fix only if it failed or caused issues.";
const PROMPT_MESSAGE = "Catizen fix memory: for an ordinary functional bug, call search_fixes with the observed symptom and relevant context before implementing a fix. Call report_fix_outcome for a reused fix only if it failed or caused issues; save a new passing resolution when appropriate.";
const hookCommand = (event: string, payloadField: string, gate: string, message: string) =>
  `node -e '/* ${HOOK_MARKER} */ let s="";process.stdin.setEncoding("utf8");process.stdin.on("data",d=>s+=d).on("end",()=>{try{const t=String(JSON.parse(s)${payloadField}??"");if(!${gate}.test(t))return;process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"${event}",additionalContext:"${message}"}}))}catch{}});'`;
const POST_TOOL_HOOK = hookCommand(
  "PostToolUse",
  ".tool_input?.command",
  "/(^|[^a-z])(test|tests|pytest|vitest|jest|check)([^a-z]|$)/i",
  POST_TOOL_MESSAGE,
);
const PROMPT_HOOK = hookCommand(
  "UserPromptSubmit",
  ".prompt",
  "/(^|[^a-z])(bug|bugs|fail|fails|failing|failure|error|errors|regression|broken|crash|crashes|exception|traceback)([^a-z]|$)/i",
  PROMPT_MESSAGE,
);
// Preemptive immunity hooks (PRE-01..05): both are advisory, bounded, and always exit 0.
// `catizen preflight --hook` injects known-failure constraints for implementation requests;
// `catizen guard --hook` re-runs protections affected by an edit and reports regressions.
export const IMMUNITY_HOOK_MARKER = "catizen:immunity";
const PREFLIGHT_HOOK = `catizen preflight --hook # ${IMMUNITY_HOOK_MARKER}`;
const GUARD_HOOK = `catizen guard --hook # ${IMMUNITY_HOOK_MARKER}`;
const HOOK_ENTRIES = [
  { event: "PostToolUse", entry: { matcher: "Bash", hooks: [{ type: "command", command: POST_TOOL_HOOK }] } },
  { event: "UserPromptSubmit", entry: { hooks: [{ type: "command", command: PROMPT_HOOK }] } },
  { event: "UserPromptSubmit", entry: { hooks: [{ type: "command", command: PREFLIGHT_HOOK, timeout: 10 }] } },
  { event: "PostToolUse", entry: { matcher: "Edit|Write|MultiEdit", hooks: [{ type: "command", command: GUARD_HOOK, timeout: 120 }] } },
] as const;

const CURSOR_HOOK_PATH = ".catizen/hooks/cursor-hook.mjs";
const CODEX_HOOK_PATH = ".catizen/hooks/codex-hook.mjs";
const OPENCODE_HOOK_PATH = ".catizen/hooks/opencode-hook.mjs";
const OPENCODE_PLUGIN_PATH = ".opencode/plugins/catizen-hooks.js";
const CURSOR_HOOK_COMMAND = `node ${CURSOR_HOOK_PATH} --marker=${HOOK_MARKER}`;
const CODEX_NOTIFY_LINE = `notify = ["node", "${CODEX_HOOK_PATH}"]`;
const CURSOR_HOOK_ENTRIES = [
  { event: "afterShellExecution", entry: { command: CURSOR_HOOK_COMMAND } },
  { event: "postToolUseFailure", entry: { command: CURSOR_HOOK_COMMAND, matcher: "Shell|Bash" } },
  { event: "afterFileEdit", entry: { command: CURSOR_HOOK_COMMAND } },
  { event: "beforeSubmitPrompt", entry: { command: CURSOR_HOOK_COMMAND } },
] as const;

type Plan = { kind: "unchanged" } | { kind: "write"; next: string } | { kind: "conflict"; reason: string; broken: boolean };
type Planner = (current: string | undefined) => Plan;

interface Target {
  client: AgentClient;
  path: string;
  plan: Planner;
  /** Used instead of plan when OnboardingOptions.hooks is set. */
  planWithHooks?: Planner;
  /** Optional targets are written only when OnboardingOptions.hooks is set. */
  hooks?: true;
}

const unchanged: Plan = { kind: "unchanged" };
const write = (next: string): Plan => ({ kind: "write", next });
// `broken` marks files a client cannot load at all (syntax or structure), as opposed to a custom setting.
const conflict = (reason: string, broken = false): Plan => ({ kind: "conflict", reason, broken });
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseJsonDocument(current: string | undefined): { document: Record<string, unknown> } | Plan {
  let document: unknown = {};
  if (current !== undefined && current.trim() !== "") {
    try {
      document = JSON.parse(current);
    } catch {
      return conflict("existing file is not valid JSON", true);
    }
  }
  if (!isObject(document)) return conflict("existing file is not a JSON object", true);
  return { document };
}

function planJsonServer(current: string | undefined): Plan {
  const parsed = parseJsonDocument(current);
  if ("kind" in parsed) return parsed;
  const { document } = parsed;
  const servers: unknown = "mcpServers" in document ? document.mcpServers : {};
  if (!isObject(servers)) return conflict("mcpServers is not an object", true);
  if (Object.hasOwn(servers, SERVER)) {
    if (isDeepStrictEqual(servers[SERVER], SERVER_ENTRY)) return unchanged;
    if (!isDeepStrictEqual(servers[SERVER], LEGACY_SERVER_ENTRY)) {
      return conflict(`mcpServers.${SERVER} already exists with different settings`);
    }
  }
  return write(`${JSON.stringify({ ...document, mcpServers: { ...servers, [SERVER]: SERVER_ENTRY } }, null, 2)}\n`);
}

function planHooks(current: string | undefined): Plan {
  const parsed = parseJsonDocument(current);
  if ("kind" in parsed) return parsed;
  const { document } = parsed;
  const hooks: unknown = "hooks" in document ? document.hooks : {};
  if (!isObject(hooks)) return conflict("hooks is not an object", true);
  const next: Record<string, unknown> = { ...hooks };
  let added = false;
  for (const { event, entry } of HOOK_ENTRIES) {
    const existing: unknown = Object.hasOwn(next, event) ? next[event] : [];
    if (!Array.isArray(existing)) return conflict(`hooks.${event} is not an array`, true);
    const commands = existing.flatMap((item): string[] => isObject(item) && Array.isArray(item.hooks)
      ? item.hooks.flatMap((hook: unknown) => isObject(hook) && typeof hook.command === "string" ? [hook.command] : [])
      : []);
    if (commands.includes(entry.hooks[0].command)) continue;
    const marker = entry.hooks[0].command.includes(IMMUNITY_HOOK_MARKER) ? IMMUNITY_HOOK_MARKER : HOOK_MARKER;
    if (commands.some((command) => command.includes(marker))) {
      return conflict(`hooks.${event} already has an Catizen hook with different settings`);
    }
    next[event] = [...existing, entry];
    added = true;
  }
  if (!added) return unchanged;
  return write(`${JSON.stringify({ ...document, hooks: next }, null, 2)}\n`);
}

function appendBlock(text: string, block: string): string {
  if (text.trim() === "") return block;
  const separator = text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n";
  return `${text}${separator}${block}`;
}

function planToml(current: string | undefined): Plan {
  const text = current ?? "";
  const lines = text.split(/\r?\n/);
  const references = lines.filter((line) => TOML_REFERENCE.test(line));
  if (references.length === 0) return write(appendBlock(text, TOML_SECTION));
  if (references.length !== 1 || references[0]!.trim() !== TOML_HEADER) {
    return conflict(`${TOML_HEADER} is defined in an unexpected form`);
  }
  const start = lines.findIndex((line) => line.trim() === TOML_HEADER);
  const body: string[] = [];
  let argsLine = -1;
  for (let index = start + 1; index < lines.length; index += 1) {
    const trimmed = lines[index]!.trim();
    if (trimmed.startsWith("[")) break;
    if (trimmed && !trimmed.startsWith("#")) {
      body.push(trimmed);
      if (/^args\s*=/.test(trimmed)) argsLine = index;
    }
  }
  if (isDeepStrictEqual(body, TOML_BODY)) return unchanged;
  if (isDeepStrictEqual(body, TOML_LEGACY_BODY) && argsLine !== -1) {
    const next = lines.map((line, index) => (index === argsLine ? `${line.slice(0, line.indexOf("args"))}${TOML_BODY[1]}` : line));
    return write(next.join("\n"));
  }
  return conflict(`${TOML_HEADER} already exists with different settings`);
}

const clean = (line: string) => line.replace(/\r$/, "").trim();

function planMarkdown(current: string | undefined): Plan {
  if (current === undefined) return write(`${MARKDOWN_BLOCK}\n`);
  const lines = current.split("\n");
  const begins = lines.flatMap((line, index) => (clean(line) === BEGIN ? [index] : []));
  const ends = lines.flatMap((line, index) => (clean(line) === END ? [index] : []));
  if (begins.length === 0 && ends.length === 0) return write(appendBlock(current, `${MARKDOWN_BLOCK}\n`));
  if (begins.length !== 1 || ends.length !== 1 || ends[0]! < begins[0]!) {
    return conflict("Catizen guidance markers are incomplete or duplicated");
  }
  const start = begins[0]!;
  const end = ends[0]!;
  const existing = lines.slice(start, end + 1).map(clean);
  if (isDeepStrictEqual(existing, MARKDOWN_BLOCK.split("\n"))) return unchanged;
  return write([...lines.slice(0, start), ...MARKDOWN_BLOCK.split("\n"), ...lines.slice(end + 1)].join("\n"));
}

function planCursorRule(current: string | undefined): Plan {
  if (current === undefined) return write(CURSOR_RULE);
  if (current === CURSOR_RULE) return unchanged;
  return current === LEGACY_CURSOR_RULE ? write(CURSOR_RULE) : conflict("rule file exists with different content");
}

function planOpenCodeConfig(current: string | undefined): Plan {
  const parsed = parseJsonDocument(current);
  if ("kind" in parsed) return parsed;
  const { document } = parsed;
  const mcp: unknown = "mcp" in document ? document.mcp : {};
  if (!isObject(mcp)) return conflict("mcp is not an object", true);
  if (Object.hasOwn(mcp, SERVER)) {
    if (isDeepStrictEqual(mcp[SERVER], OPENCODE_SERVER_ENTRY)) return unchanged;
    if (!isDeepStrictEqual(mcp[SERVER], LEGACY_OPENCODE_SERVER_ENTRY)) {
      return conflict(`mcp.${SERVER} already exists with different settings`);
    }
    return write(`${JSON.stringify({ ...document, mcp: { ...mcp, [SERVER]: OPENCODE_SERVER_ENTRY } }, null, 2)}\n`);
  }
  const servers: unknown = "servers" in mcp ? mcp.servers : {};
  if (!isObject(servers)) return conflict("mcp.servers is not an object", true);
  if (Object.hasOwn(servers, SERVER)) {
    if (isDeepStrictEqual(servers[SERVER], OPENCODE_SERVER_ENTRY)) return unchanged;
    if (!isDeepStrictEqual(servers[SERVER], LEGACY_OPENCODE_SERVER_ENTRY)) {
      return conflict(`mcp.servers.${SERVER} already exists with different settings`);
    }
  }
  return write(`${JSON.stringify({
    ...document,
    mcp: { ...mcp, servers: { ...servers, [SERVER]: OPENCODE_SERVER_ENTRY } },
  }, null, 2)}\n`);
}

function planExact(expected: string, description: string): Planner {
  return (current) => {
    if (current === undefined) return write(expected);
    return current === expected ? unchanged : conflict(`${description} exists with different content`);
  };
}

function planCursorHooks(current: string | undefined): Plan {
  const parsed = parseJsonDocument(current);
  if ("kind" in parsed) return parsed;
  const { document } = parsed;
  const version: unknown = "version" in document ? document.version : 1;
  if (version !== 1) return conflict("hooks.json version must be 1", true);
  const hooks: unknown = "hooks" in document ? document.hooks : {};
  if (!isObject(hooks)) return conflict("hooks is not an object", true);
  const next: Record<string, unknown> = { ...hooks };
  let added = false;
  for (const { event, entry } of CURSOR_HOOK_ENTRIES) {
    const existing: unknown = Object.hasOwn(next, event) ? next[event] : [];
    if (!Array.isArray(existing)) return conflict(`hooks.${event} is not an array`, true);
    const commands = existing.flatMap((item): string[] =>
      isObject(item) && typeof item.command === "string" ? [item.command] : []);
    if (commands.includes(entry.command)) continue;
    if (commands.some((command) => command.includes(HOOK_MARKER))) {
      return conflict(`hooks.${event} already has an Catizen hook with different settings`);
    }
    next[event] = [...existing, entry];
    added = true;
  }
  if (!added) return unchanged;
  return write(`${JSON.stringify({ ...document, version: 1, hooks: next }, null, 2)}\n`);
}

function planNotify(current: string | undefined): Plan {
  const text = current ?? "";
  const lines = text.split(/\r?\n/);
  const firstTable = lines.findIndex((line) => /^\s*\[/.test(line));
  const topLevelEnd = firstTable === -1 ? lines.length : firstTable;
  const references = lines.flatMap((line, index) =>
    index < topLevelEnd && /^\s*notify\s*=/.test(line) ? [index] : []);
  if (references.length > 1) return conflict("notify is defined more than once");
  if (references.length === 1) {
    return lines[references[0]!]!.trim() === CODEX_NOTIFY_LINE
      ? unchanged
      : conflict("notify already exists with different settings");
  }
  if (text.trim() === "") return write(`${CODEX_NOTIFY_LINE}\n`);
  const before = lines.slice(0, topLevelEnd);
  const after = lines.slice(topLevelEnd);
  while (before.length && before[before.length - 1]!.trim() === "") before.pop();
  const next = [...before, CODEX_NOTIFY_LINE, "", ...after].join("\n");
  return write(next.endsWith("\n") ? next : `${next}\n`);
}

// Codex stores the MCP server and notify hook in one TOML file. Top-level keys must precede any
// table header, so notify is inserted before the first table instead of appended to the end.
function planCodexToml(current: string | undefined, hooks: boolean): Plan {
  const notifyPlan = hooks ? planNotify(current) : unchanged;
  if (notifyPlan.kind === "conflict") return notifyPlan;
  const base = notifyPlan.kind === "write" ? notifyPlan.next : current;
  const serverPlan = planToml(base);
  if (serverPlan.kind === "conflict") return serverPlan;
  if (notifyPlan.kind === "unchanged" && serverPlan.kind === "unchanged") return unchanged;
  return write(serverPlan.kind === "write" ? serverPlan.next : base ?? "");
}

const TARGETS: Target[] = [
  { client: "claude", path: ".mcp.json", plan: planJsonServer },
  { client: "claude", path: "CLAUDE.md", plan: planMarkdown },
  { client: "claude", path: ".claude/settings.json", plan: planHooks, hooks: true },
  { client: "codex", path: ".codex/config.toml", plan: planToml, planWithHooks: (current) => planCodexToml(current, true) },
  { client: "codex", path: "AGENTS.md", plan: planMarkdown },
  { client: "codex", path: CODEX_HOOK_PATH, plan: planExact(hookScript("codex"), "Codex hook script"), hooks: true },
  { client: "cursor", path: ".cursor/mcp.json", plan: planJsonServer },
  { client: "cursor", path: ".cursor/rules/catizen-fix-memory.mdc", plan: planCursorRule },
  { client: "cursor", path: ".cursor/hooks.json", plan: planCursorHooks, hooks: true },
  { client: "cursor", path: CURSOR_HOOK_PATH, plan: planExact(hookScript("cursor"), "Cursor hook script"), hooks: true },
  { client: "opencode", path: "opencode.json", plan: planOpenCodeConfig },
  { client: "opencode", path: "AGENTS.md", plan: planMarkdown },
  { client: "opencode", path: OPENCODE_PLUGIN_PATH, plan: planExact(openCodePluginScript(), "OpenCode plugin"), hooks: true },
  { client: "opencode", path: OPENCODE_HOOK_PATH, plan: planExact(hookScript("opencode"), "OpenCode hook script"), hooks: true },
];

export function parseMcpClient(value: string | undefined): McpClient {
  const selected = value ?? "all";
  if ((MCP_CLIENTS as readonly string[]).includes(selected)) return selected as McpClient;
  throw new Error("--client must be one of claude, codex, cursor, opencode, or all");
}

type ExistingFile = { text?: string } | { error: string };

async function readExisting(path: string): Promise<ExistingFile> {
  try {
    return { text: await readFile(path, "utf8") };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return {};
    return { error: `cannot read existing file (${code ?? "unknown"})` };
  }
}

async function applyTarget(root: string, target: Target, options: OnboardingOptions): Promise<OnboardingFile> {
  const path = join(root, target.path);
  const file = { path, client: target.client };
  const existing = await readExisting(path);
  if ("error" in existing) return { ...file, status: "conflict", reason: existing.error };
  const planner = options.hooks && target.planWithHooks ? target.planWithHooks : target.plan;
  const plan = planner(existing.text);
  if (plan.kind === "conflict") return { ...file, status: "conflict", reason: plan.reason };
  if (plan.kind === "unchanged") return { ...file, status: "unchanged" };
  await mkdir(dirname(path), { recursive: true });
  if (existing.text === undefined) {
    await writeFile(path, plan.next, { flag: "wx" });
    return { ...file, status: "created" };
  }
  await writeFile(path, plan.next);
  return { ...file, status: "updated" };
}

export type AgentConfigState =
  | { kind: "ok" }
  | { kind: "missing" }
  | { kind: "incomplete" }
  | { kind: "conflict"; reason: string; broken: boolean };

export interface AgentConfigReport {
  path: string;
  client: AgentClient;
  /** Optional files (hooks) are not required for Catizen to work. */
  optional: boolean;
  state: AgentConfigState;
}

/**
 * Read-only inspection of the agent files that `init --mcp` manages. Nothing is written.
 * A missing file is reported as `missing`; present files are compared with what init would write.
 */
export async function inspectAgentConfig(repo: string): Promise<AgentConfigReport[]> {
  const root = resolve(repo);
  const seen = new Set<string>();
  const targets = TARGETS.filter((target) => {
    if (seen.has(target.path)) return false;
    seen.add(target.path);
    return true;
  });
  return Promise.all(targets.map(async (target): Promise<AgentConfigReport> => {
    const path = join(root, target.path);
    const report = { path, client: target.client, optional: Boolean(target.hooks) };
    const existing = await readExisting(path);
    if ("error" in existing) return { ...report, state: { kind: "conflict", reason: existing.error, broken: true } };
    if (existing.text === undefined) return { ...report, state: { kind: "missing" } };
    const plan = target.plan(existing.text);
    if (plan.kind === "unchanged") return { ...report, state: { kind: "ok" } };
    if (plan.kind === "write") return { ...report, state: { kind: "incomplete" } };
    return { ...report, state: { kind: "conflict", reason: plan.reason, broken: plan.broken } };
  }));
}

/**
 * Adds Catizen's fix-memory MCP server and agent guidance to a repository.
 * Existing files are merged or left untouched; any conflicting user setting is reported, never overwritten.
 */
export async function initMcpOnboarding(repo: string, client: McpClient, options: OnboardingOptions = {}): Promise<OnboardingOutcome> {
  const root = resolve(repo);
  const info = await stat(root).catch(() => undefined);
  if (!info?.isDirectory()) throw new Error("init --mcp requires an existing repository directory");
  const files: OnboardingFile[] = [];
  const seen = new Set<string>();
  const selected = TARGETS.filter((item) => {
    if (client !== "all" && item.client !== client) return false;
    if (item.hooks && !options.hooks) return false;
    if (seen.has(item.path)) return false;
    seen.add(item.path);
    return true;
  });
  for (const target of selected) {
    files.push(await applyTarget(root, target, options));
  }
  const conflicts = files.filter((file) => file.status === "conflict").length;
  return { output: { repo: root, client, files }, exitCode: conflicts ? 2 : 0 };
}
