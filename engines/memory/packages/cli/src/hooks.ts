/**
 * Provider-neutral hook evaluation for the agent clients Catizen can onboard.
 *
 * The same classifier powers the portable hook scripts written by `init --mcp --hooks`, so a
 * Claude Code, Cursor, Codex, or OpenCode event is interpreted uniformly: a bug-fix prompt, a
 * failing test/build check, or an edit to a protected file produces one concise nudge; every other
 * event is silently ignored. Generated scripts always exit 0 and never throw.
 */
export type HookProvider = "claude" | "cursor" | "codex" | "opencode";

export type HookKind = "bug" | "failure" | "edit";

export interface HookClassification {
  kind: HookKind | null;
  message: string;
  event: string;
}

export const HOOK_MARKER = "catizen:fix-memory";

export const BUG_FIX_MESSAGE =
  "Catizen fix memory: this looks like an ordinary functional bug. Before changing code, call search_fixes with the observed symptom and preflight_change for known-failure constraints. If a reused fix fails or causes issues, call report_fix_outcome; save a new passing resolution when appropriate.";
export const FAILURE_MESSAGE =
  "Catizen fix memory: a test or build check failed. Call search_fixes with the observed symptom before changing code, then call preflight_change before implementing the fix. After a passing local check, save a new resolution when appropriate; call report_fix_outcome for a reused fix only if it failed or caused issues.";
export const PROTECTED_EDIT_MESSAGE =
  "Catizen guard: this edit touches a protected or test/build file. Run `catizen guard` to re-check affected protections; if a check regressed, call search_fixes with the failure before changing more code.";

const BUG_INTENT =
  /(^|[^a-z])(?:fix|bugs?|failing|failure|regression|broken|crash|crashes|crashing|crashed|exception|traceback|doesn'?t work|not working|fails?)([^a-z]|$)/i;
const ERROR_CONTEXT = /\berrors?\b/i;
const DEBUG_CONTEXT = /(^|[^a-z])(?:fix|debug|why|getting|throws?|thrown|occur|occurred|keep|keeps|seeing)([^a-z]|$)/i;
const FAILURE_TEXT =
  /(^|[^a-z])(?:error|errors|failed|failure|failing|traceback|exception|panic|assertionerror|FAIL|FAILED|not ok|exit code [1-9][0-9]*|exited with code [1-9])([^a-z]|$)|ERR!/i;
const TEST_COMMAND = /(^|[^a-z])(?:test|tests|pytest|vitest|jest|mocha|check|typecheck|lint|build|tsc|compile|ci)([^a-z]|$)/i;
const PROTECTED_PATH =
  /(?:^|\/)(?:\.catizen\/|catizen\.lock\.json|immunity\.lock\.json|package-lock\.json|npm-shrinkwrap\.json|\.mcp\.json|\.cursor\/hooks\.json|\.codex\/config\.toml|opencode\.json|\.claude\/settings\.json)|(?:\.test\.|\.spec\.|\/tests?\/|__tests__)/i;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const get = (value: unknown, key: string): unknown => isObject(value) ? value[key] : undefined;

function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(text).filter(Boolean).join("\n");
  if (isObject(value)) {
    try {
      return JSON.stringify(value);
    } catch {
      return "";
    }
  }
  return "";
}

const pick = (...values: unknown[]): string => {
  for (const value of values) {
    const candidate = text(value);
    if (candidate !== "") return candidate;
  }
  return "";
};

function parseMaybe(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

interface HookPayload {
  event: string;
  prompt: string;
  command: string;
  file: string;
  output: string;
  status: string;
  exitCode: number | undefined;
  explicitFailure: boolean;
}

function extract(payload: unknown): HookPayload {
  const root = isObject(payload) ? payload : {};
  const properties = isObject(root.properties) ? root.properties : {};
  const input = isObject(root.input) ? root.input : {};
  const toolInput = isObject(root.tool_input) ? root.tool_input
    : isObject(root.toolInput) ? root.toolInput : {};
  const event = pick(root.hook_event_name, root.hookEventName, root.event, root.type, root.name, properties.type).toLowerCase();
  const prompt = pick(
    root.prompt, root.user_prompt, root.userPrompt, root.message,
    root["input-messages"], root.inputMessages, root.input_messages, root.task,
    properties.prompt, get(properties.prompt, "text"), properties.message, properties.text, input.message,
  );
  const command = pick(
    root.command, root.cmd, root.commandLine,
    toolInput.command, toolInput.cmd, input.command, input.cmd,
    properties.command, get(properties.input, "command"), get(properties.tool_input, "command"),
  );
  const file = pick(
    root.file_path, root.filePath, root.path, root.file,
    toolInput.file_path, toolInput.filePath, input.file_path, input.filePath,
    properties.file_path, properties.filePath, properties.file,
    get(properties.input, "file_path"), get(properties.input, "filePath"),
    Array.isArray(root.modified_files) ? root.modified_files[0] : undefined,
    Array.isArray(root.modifiedFiles) ? root.modifiedFiles[0] : undefined,
  );
  const output = [
    root.output, root.tool_output, root.toolOutput, root.tool_response, root.toolResponse,
    root.error_message, root.errorMessage, root.error, root.result, root.stderr, root.stdout,
    root.last_assistant_message, root["last-assistant-message"], root.lastAssistantMessage,
    properties.output, properties.error, properties.message, input.output,
  ].map(text).filter(Boolean).join("\n");
  const status = pick(root.status, root.outcome, root.failure_type, root.failureType, properties.status).toLowerCase();
  const exitValue = root.exitCode ?? root.exit_code ?? root.exit_status
    ?? get(parseMaybe(root.tool_response), "exitCode") ?? get(parseMaybe(root.toolResponse), "exitCode")
    ?? get(parseMaybe(root.tool_output), "exitCode") ?? get(parseMaybe(root.toolOutput), "exitCode");
  const exitCode = typeof exitValue === "number" ? exitValue
    : typeof exitValue === "string" && /^-?\d+$/.test(exitValue) ? Number(exitValue) : undefined;
  const explicitFailure = root.is_error === true || root.isError === true || root.success === false
    || root.ok === false || /error|fail|timeout|denied|cancel/.test(status)
    || (typeof exitCode === "number" && exitCode !== 0);
  return { event, prompt, command, file, output, status, exitCode, explicitFailure };
}

const looksProtected = (file: string): boolean => PROTECTED_PATH.test(file.replaceAll("\\", "/"));

export function classifyHookPayload(payload: unknown): HookClassification {
  const extracted = extract(payload);
  const { event, prompt, command, file, output } = extracted;
  const promptEvent = /prompt|submit/.test(event) || (prompt !== "" && command === "" && file === "");
  const editEvent = /fileedit|file_edit|edit|write|modified/.test(event) || (file !== "" && command === "");
  const failureEvent = /failure|failed|error|posttooluse|aftershellexecution|tool\.execute|session\.error/.test(event);

  if (editEvent && file !== "" && looksProtected(file)) {
    return { kind: "edit", message: PROTECTED_EDIT_MESSAGE, event };
  }
  if (prompt !== "" && (BUG_INTENT.test(prompt) || (ERROR_CONTEXT.test(prompt) && DEBUG_CONTEXT.test(prompt)))) {
    return { kind: "bug", message: BUG_FIX_MESSAGE, event };
  }
  const failureEvidence = extracted.explicitFailure || FAILURE_TEXT.test(output);
  const testLike = TEST_COMMAND.test(command) || TEST_COMMAND.test(output);
  if (failureEvidence && (testLike || (failureEvent && command === ""))) {
    return { kind: "failure", message: FAILURE_MESSAGE, event };
  }
  // Claude Code's PostToolUse payload historically nudges on a test command even without a captured
  // exit status, because Cheap hooks cannot always see the tool result.
  if (/posttooluse/.test(event) && TEST_COMMAND.test(command)) {
    return { kind: "failure", message: FAILURE_MESSAGE, event };
  }
  return { kind: null, message: "", event: promptEvent ? event : "" };
}

function claudeEventName(classification: HookClassification, payload: unknown): string {
  const root = isObject(payload) ? payload : {};
  return pick(root.hookEventName, root.hook_event_name) || (classification.kind === "bug" ? "UserPromptSubmit" : "PostToolUse");
}

export function formatHookOutput(provider: HookProvider, classification: HookClassification, payload: unknown): string {
  if (classification.kind === null) return "";
  if (provider === "claude") {
    return JSON.stringify({
      hookSpecificOutput: { hookEventName: claudeEventName(classification, payload), additionalContext: classification.message },
    });
  }
  if (provider === "cursor") return JSON.stringify({ continue: true, additional_context: classification.message });
  return `${classification.message}\n`;
}

/** Evaluates one provider event payload. An empty string means the hook should stay silent. */
export function evaluateHook(provider: HookProvider, payload: unknown): string {
  return formatHookOutput(provider, classifyHookPayload(payload), payload);
}

// The portable runtime embedded in generated scripts. Kept as a string so the scripts need neither
// the CLI package nor a TypeScript loader at hook time. It mirrors classifyHookPayload above.
const RUNTIME = String.raw`
const MARKER = "catizen:fix-memory";
const BUG_MESSAGE = ${JSON.stringify(BUG_FIX_MESSAGE)};
const FAILURE_MESSAGE = ${JSON.stringify(FAILURE_MESSAGE)};
const EDIT_MESSAGE = ${JSON.stringify(PROTECTED_EDIT_MESSAGE)};
const BUG_INTENT = /(^|[^a-z])(?:fix|bugs?|failing|failure|regression|broken|crash|crashes|crashing|crashed|exception|traceback|doesn'?t work|not working|fails?)([^a-z]|$)/i;
const ERROR_CONTEXT = /\berrors?\b/i;
const DEBUG_CONTEXT = /(^|[^a-z])(?:fix|debug|why|getting|throws?|thrown|occur|occurred|keep|keeps|seeing)([^a-z]|$)/i;
const FAILURE_TEXT = /(^|[^a-z])(?:error|errors|failed|failure|failing|traceback|exception|panic|assertionerror|FAIL|FAILED|not ok|exit code [1-9][0-9]*|exited with code [1-9])([^a-z]|$)|ERR!/i;
const TEST_COMMAND = /(^|[^a-z])(?:test|tests|pytest|vitest|jest|mocha|check|typecheck|lint|build|tsc|compile|ci)([^a-z]|$)/i;
const PROTECTED_PATH = /(?:^|\/)(?:\.catizen\/|catizen\.lock\.json|immunity\.lock\.json|package-lock\.json|npm-shrinkwrap\.json|\.mcp\.json|\.cursor\/hooks\.json|\.codex\/config\.toml|opencode\.json|\.claude\/settings\.json)|(?:\.test\.|\.spec\.|\/tests?\/|__tests__)/i;

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function get(value, key) {
  return isObject(value) ? value[key] : undefined;
}
function text(value) {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(text).filter(Boolean).join("\n");
  if (isObject(value)) {
    try { return JSON.stringify(value); } catch { return ""; }
  }
  return "";
}
function pick(...values) {
  for (const value of values) {
    const candidate = text(value);
    if (candidate !== "") return candidate;
  }
  return "";
}
function parseMaybe(value) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
  try { return JSON.parse(trimmed); } catch { return value; }
}
function extract(payload) {
  const root = isObject(payload) ? payload : {};
  const properties = isObject(root.properties) ? root.properties : {};
  const input = isObject(root.input) ? root.input : {};
  const toolInput = isObject(root.tool_input) ? root.tool_input : (isObject(root.toolInput) ? root.toolInput : {});
  const event = pick(root.hook_event_name, root.hookEventName, root.event, root.type, root.name, properties.type).toLowerCase();
  const prompt = pick(
    root.prompt, root.user_prompt, root.userPrompt, root.message,
    root["input-messages"], root.inputMessages, root.input_messages, root.task,
    properties.prompt, get(properties.prompt, "text"), properties.message, properties.text, input.message
  );
  const command = pick(
    root.command, root.cmd, root.commandLine,
    toolInput.command, toolInput.cmd, input.command, input.cmd,
    properties.command, get(properties.input, "command"), get(properties.tool_input, "command")
  );
  const file = pick(
    root.file_path, root.filePath, root.path, root.file,
    toolInput.file_path, toolInput.filePath, input.file_path, input.filePath,
    properties.file_path, properties.filePath, properties.file,
    get(properties.input, "file_path"), get(properties.input, "filePath"),
    Array.isArray(root.modified_files) ? root.modified_files[0] : undefined,
    Array.isArray(root.modifiedFiles) ? root.modifiedFiles[0] : undefined
  );
  const output = [
    root.output, root.tool_output, root.toolOutput, root.tool_response, root.toolResponse,
    root.error_message, root.errorMessage, root.error, root.result, root.stderr, root.stdout,
    root.last_assistant_message, root["last-assistant-message"], root.lastAssistantMessage,
    properties.output, properties.error, properties.message, input.output
  ].map(text).filter(Boolean).join("\n");
  const status = pick(root.status, root.outcome, root.failure_type, root.failureType, properties.status).toLowerCase();
  const exitValue = root.exitCode ?? root.exit_code ?? root.exit_status
    ?? get(parseMaybe(root.tool_response), "exitCode") ?? get(parseMaybe(root.toolResponse), "exitCode")
    ?? get(parseMaybe(root.tool_output), "exitCode") ?? get(parseMaybe(root.toolOutput), "exitCode");
  const exitCode = typeof exitValue === "number" ? exitValue
    : (typeof exitValue === "string" && /^-?\d+$/.test(exitValue) ? Number(exitValue) : undefined);
  const explicitFailure = root.is_error === true || root.isError === true || root.success === false
    || root.ok === false || /error|fail|timeout|denied|cancel/.test(status)
    || (typeof exitCode === "number" && exitCode !== 0);
  return { event, prompt, command, file, output, status, exitCode, explicitFailure };
}
function looksProtected(file) {
  const normalized = String(file).replaceAll("\\", "/");
  if (PROTECTED_PATH.test(normalized)) return true;
  try {
    const fs = process.getBuiltinModule && process.getBuiltinModule("node:fs");
    const path = process.getBuiltinModule && process.getBuiltinModule("node:path");
    if (!fs || !path) return false;
    const lock = JSON.parse(fs.readFileSync(".catizen/immunity.lock.json", "utf8"));
    const watched = Array.isArray(lock.vaccines)
      ? lock.vaccines.flatMap((vaccine) => Array.isArray(vaccine.watchPaths) ? vaccine.watchPaths : [])
      : [];
    return watched.some((watch) => typeof watch === "string"
      && (normalized === watch.replaceAll("\\", "/") || normalized.endsWith("/" + watch.replaceAll("\\", "/"))
        || path.resolve(normalized) === path.resolve(watch)));
  } catch {
    return false;
  }
}
function classify(payload) {
  const extracted = extract(payload);
  const event = extracted.event;
  const prompt = extracted.prompt;
  const command = extracted.command;
  const file = extracted.file;
  const output = extracted.output;
  const editEvent = /fileedit|file_edit|edit|write|modified/.test(event) || (file !== "" && command === "");
  const failureEvent = /failure|failed|error|posttooluse|aftershellexecution|tool\.execute|session\.error/.test(event);
  if (editEvent && file !== "" && looksProtected(file)) {
    return { kind: "edit", message: EDIT_MESSAGE, event };
  }
  if (prompt !== "" && (BUG_INTENT.test(prompt) || (ERROR_CONTEXT.test(prompt) && DEBUG_CONTEXT.test(prompt)))) {
    return { kind: "bug", message: BUG_MESSAGE, event };
  }
  const failureEvidence = extracted.explicitFailure || FAILURE_TEXT.test(output);
  const testLike = TEST_COMMAND.test(command) || TEST_COMMAND.test(output);
  if (failureEvidence && (testLike || (failureEvent && command === ""))) {
    return { kind: "failure", message: FAILURE_MESSAGE, event };
  }
  if (/posttooluse/.test(event) && TEST_COMMAND.test(command)) {
    return { kind: "failure", message: FAILURE_MESSAGE, event };
  }
  return { kind: null, message: "", event };
}
function format(provider, classification, payload) {
  if (!classification.message) return "";
  if (provider === "claude") {
    const event = pick(get(payload, "hookEventName"), get(payload, "hook_event_name"))
      || (classification.kind === "bug" ? "UserPromptSubmit" : "PostToolUse");
    return JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: classification.message } });
  }
  if (provider === "cursor") {
    return JSON.stringify({ continue: true, additional_context: classification.message });
  }
  return classification.message + "\n";
}
function nudgeFor(payload) {
  try { return classify(payload).message; } catch { return ""; }
}
`;

function scriptHeader(provider: string): string {
  return `#!/usr/bin/env node\n/* ${HOOK_MARKER}: provider=${provider} */\nconst PROVIDER = ${JSON.stringify(provider)};\n`;
}

/** Standalone stdin hook script for Cursor, Codex, or OpenCode. Always exits 0. */
export function hookScript(provider: Exclude<HookProvider, "claude">): string {
  return `${scriptHeader(provider)}${RUNTIME}
async function readInput() {
  for (const arg of process.argv.slice(2).reverse()) {
    const trimmed = String(arg).trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) return trimmed;
  }
  let raw = "";
  try {
    for await (const chunk of process.stdin) raw += chunk;
  } catch {}
  return raw;
}
(async () => {
  try {
    const raw = await readInput();
    let payload = {};
    try { payload = raw.trim() ? JSON.parse(raw) : {}; } catch { payload = {}; }
    const output = format(PROVIDER, classify(payload), payload);
    if (output) process.stdout.write(output);
  } catch {}
  process.exitCode = 0;
})();
`;
}

/** OpenCode plugin module: registers tool/session/error/file hooks and never throws. */
export function openCodePluginScript(): string {
  return `${scriptHeader("opencode")}${RUNTIME}
function appendNudge(holder, keys, message) {
  if (!holder) return false;
  for (const key of keys) {
    if (typeof holder[key] === "string") {
      holder[key] = holder[key] + "\\n\\n" + message;
      return true;
    }
  }
  return false;
}
const plugin = {
  id: "catizen.fix-memory",
  async setup(ctx) {
    try {
      if (ctx && ctx.tool && typeof ctx.tool.hook === "function") {
        await ctx.tool.hook("execute.after", (event) => {
          try {
            const message = nudgeFor(event);
            if (!message) return;
            if (event && (event.status === "error" || event.error) && appendNudge(event.error, ["message"], message)) return;
            if (appendNudge(event, ["output", "content", "text"], message)) return;
            if (appendNudge(event && event.result, ["content", "output", "text"], message)) return;
            if (appendNudge(event && event.output, ["output", "content", "text"], message)) return;
          } catch {}
        });
      }
      if (ctx && ctx.session && typeof ctx.session.hook === "function") {
        await ctx.session.hook("prompt", (event) => {
          try {
            if (!event || !event.prompt || typeof event.prompt.text !== "string") return;
            const message = nudgeFor({ prompt: event.prompt.text, hook_event_name: "beforeSubmitPrompt" });
            if (!message) return;
            event.prompt.text = event.prompt.text + "\\n\\n" + message;
          } catch {}
        });
      }
      if (ctx && ctx.event && typeof ctx.event.subscribe === "function") {
        const controller = new AbortController();
        void (async () => {
          try {
            for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
              try {
                const data = event && event.properties ? event.properties : event;
                const message = nudgeFor(data);
                if (!message) continue;
                const sessionID = data && (data.sessionID || data.session_id);
                if (sessionID && ctx.session && typeof ctx.session.synthetic === "function") {
                  await ctx.session.synthetic({ sessionID, text: message });
                }
              } catch {}
            }
          } catch {}
        })();
        return () => { try { controller.abort(); } catch {} };
      }
    } catch {}
  },
  async server() {
    return {
      "tool.execute.after": async (input, output) => {
        try {
          const message = nudgeFor({ ...input, ...output, hook_event_name: "tool.execute.after" });
          if (!message) return;
          if (output && typeof output.output === "string") output.output = output.output + "\\n\\n" + message;
        } catch {}
      },
      "chat.message": async (input, output) => {
        try {
          const message = nudgeFor({ prompt: (input && input.message) || (output && output.message), hook_event_name: "beforeSubmitPrompt" });
          if (!message) return;
          if (output && typeof output.message === "string") output.message = output.message + "\\n\\n" + message;
        } catch {}
      },
      event: async ({ event }) => {
        try {
          const message = nudgeFor(event && event.properties ? event.properties : event);
          if (message) console.log(message);
        } catch {}
      },
    };
  },
};
export default plugin;
export { plugin, nudgeFor, MARKER };
`;
}
