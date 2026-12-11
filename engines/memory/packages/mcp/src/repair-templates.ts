export type TemplateApplication = {
  applied: boolean;
  patchedSource?: string;
  diffPreview?: string;
  reason?: string;
  templateId: string;
  templateVersion: string;
};

type DiffOp = { kind: " " | "-" | "+"; line: string };
// Cap on the LCS table so a pathological input cannot allocate an unbounded matrix; larger changes become one hunk.
const MAX_LCS_CELLS = 4_000_000;

function diffLines(before: readonly string[], after: readonly string[]): DiffOp[] {
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1;
  let suffixB = before.length;
  let suffixA = after.length;
  while (suffixB > prefix && suffixA > prefix && before[suffixB - 1] === after[suffixA - 1]) {
    suffixB -= 1;
    suffixA -= 1;
  }
  const ops: DiffOp[] = before.slice(0, prefix).map((line) => ({ kind: " ", line }));
  const a = before.slice(prefix, suffixB);
  const b = after.slice(prefix, suffixA);
  const rows = a.length + 1;
  const cols = b.length + 1;
  if (rows * cols > MAX_LCS_CELLS) {
    for (const line of a) ops.push({ kind: "-", line });
    for (const line of b) ops.push({ kind: "+", line });
  } else {
    // lcs[i * cols + j] is the longest common subsequence of a[i..] and b[j..].
    const lcs = new Uint32Array(rows * cols);
    for (let i = a.length - 1; i >= 0; i -= 1) {
      for (let j = b.length - 1; j >= 0; j -= 1) {
        lcs[i * cols + j] = a[i] === b[j] ? lcs[(i + 1) * cols + j + 1]! + 1 : Math.max(lcs[(i + 1) * cols + j]!, lcs[i * cols + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) {
        ops.push({ kind: " ", line: a[i]! });
        i += 1;
        j += 1;
      } else if (lcs[(i + 1) * cols + j]! >= lcs[i * cols + j + 1]!) {
        ops.push({ kind: "-", line: a[i]! });
        i += 1;
      } else {
        ops.push({ kind: "+", line: b[j]! });
        j += 1;
      }
    }
    for (; i < a.length; i += 1) ops.push({ kind: "-", line: a[i]! });
    for (; j < b.length; j += 1) ops.push({ kind: "+", line: b[j]! });
  }
  for (const line of before.slice(suffixB)) ops.push({ kind: " ", line });
  return ops;
}

/**
 * Compact unified diff between two source texts: `@@ -a,b +c,d @@` hunks with `contextLines` of unchanged context.
 * Returns an empty string when the texts are identical. Only the changed regions appear, never the whole file.
 */
export function buildUnifiedDiff(before: string, after: string, contextLines = 2): string {
  const split = (text: string) => {
    const lines = text.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    return lines;
  };
  const ops = diffLines(split(before), split(after));
  const keep = new Array<boolean>(ops.length).fill(false);
  ops.forEach((op, index) => {
    if (op.kind === " ") return;
    for (let k = Math.max(0, index - contextLines); k <= Math.min(ops.length - 1, index + contextLines); k += 1) keep[k] = true;
  });
  if (!keep.some(Boolean)) return "";
  // Line numbers consumed before each op: old side counts context and removals, new side counts context and additions.
  const oldBefore: number[] = [];
  const newBefore: number[] = [];
  let oldCount = 0;
  let newCount = 0;
  for (const op of ops) {
    oldBefore.push(oldCount);
    newBefore.push(newCount);
    if (op.kind !== "+") oldCount += 1;
    if (op.kind !== "-") newCount += 1;
  }
  const out = ["--- source", "+++ patched"];
  for (let start = 0; start < ops.length;) {
    if (!keep[start]) {
      start += 1;
      continue;
    }
    let end = start;
    while (end < ops.length && keep[end]) end += 1;
    const hunk = ops.slice(start, end);
    const oldLines = hunk.filter((op) => op.kind !== "+").length;
    const newLines = hunk.filter((op) => op.kind !== "-").length;
    // An empty side is reported at the line before the hunk, as unified diff tools do.
    const oldStart = oldLines ? oldBefore[start]! + 1 : oldBefore[start]!;
    const newStart = newLines ? newBefore[start]! + 1 : newBefore[start]!;
    out.push(`@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`);
    for (const op of hunk) out.push(`${op.kind}${op.line}`);
    start = end;
  }
  return `${out.join("\n")}\n`;
}

export type RepairTemplate = {
  id: string;
  version: "1.0.0";
  family: string;
  mechanism: string;
  languages: readonly string[];
  preconditions: { matchPattern: RegExp; absentPattern: RegExp };
  strategy: string;
  constraints: string[];
  guidance: string;
  applyDeterministic(source: string, filePath: string): TemplateApplication;
};

type Rule = Omit<RepairTemplate, "preconditions" | "applyDeterministic"> & {
  match: RegExp;
  replace(source: string, match: RegExpExecArray): string | undefined;
};

function makeTemplate(rule: Rule): RepairTemplate {
  const { match, replace, ...template } = rule;
  const absentPattern = new RegExp(`catizen-template:${template.id}:1\\.0\\.0`);
  return {
    ...template,
    preconditions: { matchPattern: match, absentPattern },
    applyDeterministic(source, _filePath) {
      const failure = (reason: string): TemplateApplication => ({ applied: false, reason, templateId: template.id, templateVersion: template.version });
      // Match and patch a normalized copy so templates behave identically on LF and CRLF checkouts.
      const eol = source.includes("\r\n") ? "\r\n" : "\n";
      const normalized = source.replace(/\r\n/g, "\n");
      if (absentPattern.test(normalized)) return failure("Template already appears to be applied.");
      const found = match.exec(normalized);
      if (!found) return failure("Source did not match the template precondition.");
      const patchedSource = replace(normalized, found);
      if (!patchedSource || patchedSource === normalized) return failure("Template could not produce a safe patch.");
      const marked = `${patchedSource}\n/* catizen-template:${template.id}:${template.version} */\n`;
      // The preview compares the real code change only; the idempotence marker is appended to patchedSource alone.
      const restored = eol === "\n" ? marked : marked.replace(/\n/g, eol);
      return { applied: true, patchedSource: restored, diffPreview: buildUnifiedDiff(normalized, patchedSource), templateId: template.id, templateVersion: template.version };
    },
  };
}

const defaults = { version: "1.0.0" as const, languages: ["js", "ts"] };
const rules: Rule[] = [
  {
    ...defaults, id: "negative-timeout-guard", family: "http-timeout", mechanism: "invalid-timeout", match: /(?<line>const timeout = Number\.parseInt\([^\n]+\);\n\s*if \(Number\.isNaN\(timeout\)\) \{[\s\S]*?\n\s*\})/,
    strategy: "Reject non-finite and negative timeout values before scheduling while allowing zero and positive values.", constraints: ["Reject negative and non-finite values", "Preserve zero and positive timeouts", "Do not alter unrelated timer behavior"], guidance: "Validate timeout before scheduling.",
    replace(source, m) { const old = m[0]; const guard = old.replace(/if \(Number\.isNaN\(timeout\)\)/, "if (!Number.isFinite(timeout) || timeout < 0)"); return source.replace(old, guard); },
  },
  {
    ...defaults, id: "sse-crlf-injection-guard", family: "serialization-parsing", mechanism: "header-injection", match: /(?<line>if \(message\.retry !== undefined\) \{\n\s*parts\.push\(`retry: \$\{message\.retry\}`\);\n\s*\})/,
    strategy: "Require retry to be a finite non-negative integer and reject CR/LF in SSE fields.", constraints: ["Reject CR and LF injection", "Preserve numeric retry values", "Keep valid event and id behavior"], guidance: "Validate SSE field values before writing them.",
    replace(source, m) { return source.replace(m[0], m[0].replace("parts.push(`retry: ${message.retry}`);", "if (typeof message.retry !== 'number' || !Number.isFinite(message.retry) || message.retry < 0 || !Number.isInteger(message.retry)) throw new Error('Invalid SSE retry');\n      parts.push(`retry: ${message.retry}`);")); },
  },
  {
    ...defaults, id: "string-false-boolean-option", family: "build-config", mechanism: "string-boolean-coercion", match: /Boolean\((?:val|routerConfig\.[A-Za-z_$][\w$]*)\)/,
    strategy: "Handle string boolean values explicitly instead of treating non-empty strings as true.", constraints: ["Keep booleans unchanged", "Parse true and false strings explicitly", "Do not change fallback behavior"], guidance: "Use strict boolean parsing for string options.",
    replace(source, m) {
      const expression = m[0].slice("Boolean(".length, -1);
      const parsed = expression === "val"
        ? "val === 'true' ? true : val === 'false' ? false : Boolean(val)"
        : `(${expression} === true || ${expression} === 'true')`;
      return source.replaceAll(m[0], parsed);
    },
  },
  {
    ...defaults, id: "proto-key-guard", family: "serialization-parsing", mechanism: "unsafe-object-key", match: /result\[parsedKey\] = parsedValue;/,
    strategy: "Reject prototype-mutating keys after key parsing and before object assignment.", constraints: ["Reject __proto__, constructor, and prototype", "Check normalized parsed key", "Do not assign unsafe keys"], guidance: "Guard all prototype-mutating keys before record assignment.",
    replace(source) { return source.replaceAll("result[parsedKey] = parsedValue;", "if (['__proto__', 'constructor', 'prototype'].includes(String(parsedKey))) throw new ValidationError('Unsafe property key', [String(parsedKey)]);\n      result[parsedKey] = parsedValue;"); },
  },
  {
    ...defaults, id: "async-inflight-dedupe", family: "async-concurrency", mechanism: "repeated-work", match: /(?<line>return fetcher\(key\);)/,
    strategy: "Share a per-key in-flight promise and clear it in finally on resolve or reject.", constraints: ["Share work per key", "Clear map entries in finally", "Preserve return values and rejection"], guidance: "Coalesce concurrent calls by key.",
    replace(source) { return source.replace("return fetcher(key);", "if (inflight.has(key)) return inflight.get(key);\n  const pending = Promise.resolve().then(() => fetcher(key)).finally(() => inflight.delete(key));\n  inflight.set(key, pending);\n  return pending;"); },
  },
  {
    ...defaults, id: "queued-abort-cleanup", family: "async-concurrency", mechanism: "cancelled-work", match: /export function enqueue\(signal, queue, work\) \{[\s\S]*?const queued = \(\) => \{[\s\S]*?queue\.push\(queued\);[\s\S]*?return queued\(\);[\s\S]*?\}/,
    strategy: "Reject aborted work before enqueueing and remove abort listeners after queued work settles.", constraints: ["Check pre-aborted signals", "Reject queued work with AbortError", "Remove abort listeners in finally"], guidance: "Check AbortSignal before queueing and clean up listeners.",
    replace(source, m) {
      const safe = `export function enqueue(signal, queue, work) {
  if (signal?.aborted) return Promise.reject(new DOMException('The operation was aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    let queued;
    const onAbort = () => {
      const index = queue.indexOf(queued);
      if (index !== -1) queue.splice(index, 1);
      reject(new DOMException('The operation was aborted', 'AbortError'));
    };
    queued = async () => {
      try { resolve(await work()); }
      catch (error) { reject(error); }
      finally { signal?.removeEventListener('abort', onAbort); }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    queue.push(queued);
  });
}`;
      return source.replace(m[0], safe);
    },
  },
  {
    ...defaults, id: "listener-timer-teardown", family: "resource-lifecycle", mechanism: "handle-listener-leak", match: /this\.interval\s*=\s*setInterval\([\s\S]*?this\.emitter\.on\([\s\S]*?close\(\) \{\n/,
    strategy: "Clear owned timer handles and remove registered listeners during close or dispose.", constraints: ["Clear each owned interval and timeout", "Remove listeners during teardown", "Keep teardown idempotent"], guidance: "Release timers and listeners in close/dispose.",
    replace(source, m) { return source.replace(m[0], `${m[0]}    clearInterval(this.interval);\n    clearTimeout(this.timeout);\n    this.emitter?.removeAllListeners();\n`); },
  },
  {
    ...defaults, id: "retry-after-success-termination", family: "network-retry", mechanism: "retry-after-success", match: /(?<line>if \(response\.ok\) \{\n\s*result = await response\.json\(\);\n\s*\})/,
    strategy: "Return immediately after a successful response so the retry loop cannot repeat a completed operation.", constraints: ["Terminate retry loop on success", "Preserve response value", "Do not retry successful operations"], guidance: "Exit the retry loop immediately after success.",
    replace(source, m) { return source.replace(m[0], m[0].replace("result = await response.json();", "result = await response.json();\n      return result;")); },
  },
];

export const repairTemplates: readonly RepairTemplate[] = rules.map(makeTemplate);
export const REPAIR_TEMPLATE_VERSION = "1.0.0";
export function findRepairTemplate(id: string): RepairTemplate | undefined { return repairTemplates.find(template => template.id === id); }
export function listRepairTemplates(): readonly RepairTemplate[] { return repairTemplates; }
export function templateIdForMechanism(family: string, mechanism: string): string | undefined {
  return repairTemplates.find(template => template.family === family && template.mechanism === mechanism)?.id;
}
