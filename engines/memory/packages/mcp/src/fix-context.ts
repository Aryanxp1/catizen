import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type DetectedEnvironment = {
  language?: string;
  runtime?: string;
  frameworks: string[];
  dependencies: Record<string, string>;
};

export type StackFrame = {
  file: string;
  fn?: string;
  line?: number;
};

export type ExtractedFailureContext = {
  errorType?: string;
  errorMessage?: string;
  frames: StackFrame[];
  relevantFiles: string[];
  relevantSymbols: string[];
  normalizedFingerprint: string;
  normalizedText: string;
  env?: DetectedEnvironment;
};

const REPO_ANCHOR_RE = /(?:^|\/)(packages|apps|src|lib|dist|build|test|tests|spec|fixtures|scripts|node_modules|site-packages)(\/|$)/;

const NODE_FRAMEWORK_MAP: ReadonlyArray<readonly [RegExp, string]> = [
  [/^react(?:-dom)?$/, "react"],
  [/^next$/, "next"],
  [/^express$/, "express"],
  [/^hono$/, "hono"],
  [/^fastify$/, "fastify"],
  [/^koa$/, "koa"],
  [/^@nestjs\/core$/, "nestjs"],
  [/^vue$/, "vue"],
  [/^nuxt$/, "nuxt"],
  [/^svelte$/, "svelte"],
  [/^@angular\/core$/, "angular"],
  [/^(?:graphql|@apollo\/server|apollo-server(?:-express)?|type-graphql)$/, "graphql"],
  [/^(?:prisma|@prisma\/client)$/, "prisma"],
  [/^drizzle-orm$/, "drizzle"],
  [/^typeorm$/, "typeorm"],
  [/^sequelize$/, "sequelize"],
  [/^mongoose$/, "mongoose"],
  [/^vitest$/, "vitest"],
  [/^jest$/, "jest"],
  [/^(?:playwright|@playwright\/test)$/, "playwright"],
  [/^zod$/, "zod"],
  [/^@modelcontextprotocol\/(?:server|sdk|client)$/, "mcp"],
];

const PYTHON_FRAMEWORK_MAP: ReadonlyArray<readonly [RegExp, string]> = [
  [/^django$/i, "django"],
  [/^fastapi$/i, "fastapi"],
  [/^flask$/i, "flask"],
  [/^pytest$/i, "pytest"],
  [/^sqlalchemy$/i, "sqlalchemy"],
  [/^pydantic$/i, "pydantic"],
  [/^starlette$/i, "starlette"],
  [/^celery$/i, "celery"],
  [/^aiohttp$/i, "aiohttp"],
];

const RUST_FRAMEWORK_MAP: ReadonlyArray<readonly [RegExp, string]> = [
  [/^tokio$/, "tokio"],
  [/^axum$/, "axum"],
  [/^actix-web$/, "actix-web"],
  [/^rocket$/, "rocket"],
  [/^warp$/, "warp"],
  [/^serde$/, "serde"],
  [/^sqlx$/, "sqlx"],
  [/^diesel$/, "diesel"],
  [/^reqwest$/, "reqwest"],
];

const GO_FRAMEWORK_MAP: ReadonlyArray<readonly [RegExp, string]> = [
  [/gin-gonic\/gin/i, "gin"],
  [/labstack\/echo/i, "echo"],
  [/gofiber\/fiber/i, "fiber"],
  [/go-chi\/chi/i, "chi"],
  [/gorilla\/mux/i, "gorilla"],
  [/gorm\.io\/gorm/i, "gorm"],
  [/jmoiron\/sqlx/i, "sqlx"],
];

function addFrameworks(target: Set<string>, name: string, mapping: ReadonlyArray<readonly [RegExp, string]>) {
  for (const [pattern, framework] of mapping) {
    if (pattern.test(name)) target.add(framework);
  }
}

function safeReadText(filePath: string): string | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function detectNodeEnv(repoPath: string): DetectedEnvironment | undefined {
  const raw = safeReadText(join(repoPath, "package.json"));
  if (!raw) return undefined;
  try {
    const pkg = JSON.parse(raw) as {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
      peerDependencies?: Record<string, unknown>;
    };
    const dependencies: Record<string, string> = {};
    const frameworks = new Set<string>();
    for (const section of [pkg.peerDependencies, pkg.devDependencies, pkg.dependencies]) {
      if (!section || typeof section !== "object") continue;
      for (const [name, version] of Object.entries(section)) {
        if (typeof version === "string") dependencies[name] = version;
        addFrameworks(frameworks, name, NODE_FRAMEWORK_MAP);
      }
    }
    const hasTs = "typescript" in dependencies || existsSync(join(repoPath, "tsconfig.json"));
    const runtime = "bun" in dependencies || "bun-types" in dependencies
      ? "bun"
      : existsSync(join(repoPath, "deno.json")) || existsSync(join(repoPath, "deno.jsonc"))
        ? "deno"
        : "node";
    return {
      language: hasTs ? "typescript" : "javascript",
      runtime,
      frameworks: [...frameworks],
      dependencies,
    };
  } catch {
    return undefined;
  }
}

function detectPythonEnv(repoPath: string): DetectedEnvironment | undefined {
  const raw = safeReadText(join(repoPath, "pyproject.toml"));
  if (!raw) return undefined;
  const dependencies: Record<string, string> = {};
  const frameworks = new Set<string>();

  // Parse [project] dependencies = [ "pkg>=1.0", ... ]
  const depsArrayMatch = raw.match(/\bdependencies\s*=\s*\[([\s\S]*?)\]/);
  if (depsArrayMatch?.[1]) {
    for (const itemMatch of depsArrayMatch[1].matchAll(/["']([^"']+)["']/g)) {
      const spec = itemMatch[1]?.trim();
      if (!spec) continue;
      const parsed = spec.match(/^([A-Za-z0-9_.-]+)(?:\[[^\]]+\])?\s*(.*)$/);
      if (parsed?.[1]) {
        const name = parsed[1].toLowerCase();
        dependencies[name] = parsed[2]?.trim() || "*";
        addFrameworks(frameworks, name, PYTHON_FRAMEWORK_MAP);
      }
    }
  }

  // Parse [tool.poetry.dependencies] or [tool.poetry.group.*.dependencies]
  let inPoetryDeps = false;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      inPoetryDeps = /^\[tool\.poetry(?:\.group\.[^.]+)?\.dependencies\]$/i.test(trimmed);
      continue;
    }
    if (!inPoetryDeps || !trimmed || trimmed.startsWith("#")) continue;
    const kv = trimmed.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (kv?.[1] && kv[1].toLowerCase() !== "python") {
      const name = kv[1].toLowerCase();
      const verMatch = kv[2]?.match(/["']([^"']+)["']/);
      dependencies[name] = verMatch?.[1] ?? kv[2]!.trim();
      addFrameworks(frameworks, name, PYTHON_FRAMEWORK_MAP);
    }
  }

  return {
    language: "python",
    runtime: "python",
    frameworks: [...frameworks],
    dependencies,
  };
}

function detectRustEnv(repoPath: string): DetectedEnvironment | undefined {
  const raw = safeReadText(join(repoPath, "Cargo.toml"));
  if (!raw) return undefined;
  const dependencies: Record<string, string> = {};
  const frameworks = new Set<string>();
  let inDeps = false;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      inDeps = /^\[(?:dev-|build-)?dependencies(?:\.[^\]]+)?\]$/i.test(trimmed);
      continue;
    }
    if (!inDeps || !trimmed || trimmed.startsWith("#")) continue;
    const kv = trimmed.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (kv?.[1] && kv[2]) {
      const name = kv[1];
      const inlineVer = kv[2].match(/version\s*=\s*["']([^"']+)["']/) ?? kv[2].match(/^["']([^"']+)["']/);
      dependencies[name] = inlineVer?.[1] ?? "*";
      addFrameworks(frameworks, name, RUST_FRAMEWORK_MAP);
    }
  }

  return {
    language: "rust",
    runtime: "rust",
    frameworks: [...frameworks],
    dependencies,
  };
}

function detectGoEnv(repoPath: string): DetectedEnvironment | undefined {
  const raw = safeReadText(join(repoPath, "go.mod"));
  if (!raw) return undefined;
  const dependencies: Record<string, string> = {};
  const frameworks = new Set<string>();
  let inRequireBlock = false;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.replace(/\/\/.*$/, "").trim();
    if (!trimmed) continue;
    if (/^require\s*\($/.test(trimmed)) {
      inRequireBlock = true;
      continue;
    }
    if (inRequireBlock && trimmed === ")") {
      inRequireBlock = false;
      continue;
    }
    const reqLine = inRequireBlock ? trimmed : trimmed.replace(/^require\s+/, "");
    if (inRequireBlock || trimmed.startsWith("require ")) {
      const match = reqLine.match(/^([^\s]+)\s+(v[^\s]+)/);
      if (match?.[1] && match[2]) {
        dependencies[match[1]] = match[2];
        addFrameworks(frameworks, match[1], GO_FRAMEWORK_MAP);
      }
    }
  }

  return {
    language: "go",
    runtime: "go",
    frameworks: [...frameworks],
    dependencies,
  };
}

export function detectRepoEnvironment(repoPath: string): DetectedEnvironment | undefined {
  try {
    return (
      detectNodeEnv(repoPath) ??
      detectPythonEnv(repoPath) ??
      detectRustEnv(repoPath) ??
      detectGoEnv(repoPath)
    );
  } catch {
    return undefined;
  }
}

function normalizeAbsolutePath(rawPath: string): string {
  const forward = rawPath.replace(/\\/g, "/");
  const anchorMatch = forward.match(REPO_ANCHOR_RE);
  if (anchorMatch && anchorMatch.index !== undefined) {
    const tail = forward.slice(anchorMatch.index).replace(/^\/+/, "");
    return `<ROOT>/${tail}`;
  }
  const segments = forward.split("/").filter(Boolean);
  const last = segments[segments.length - 1];
  if (last && /\.[A-Za-z0-9]{1,8}$/.test(last)) {
    return `<PATH>/${last}`;
  }
  return "<PATH>";
}

export function normalizeStackFingerprint(text: string): { normalizedText: string; hash: string } {
  let normalized = text.replace(/\r\n/g, "\n");

  // 1. ISO timestamps
  normalized = normalized.replace(
    /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g,
    "<TIMESTAMP>",
  );

  // 2. UUIDs
  normalized = normalized.replace(
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    "<UUID>",
  );

  // 3. Hex addresses
  normalized = normalized.replace(/\b0x[0-9a-f]+\b/gi, "<HEX>");

  // 4. Ephemeral ports on hosts/IPs and explicit port mentions
  normalized = normalized.replace(
    /\b(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|(?:\d{1,3}\.){3}\d{1,3}):(\d{4,5})\b/gi,
    (full, host: string, portStr: string) => {
      const port = Number(portStr);
      if (port >= 10000 && port !== 27017 && port <= 65535) {
        return `${host}:<PORT>`;
      }
      return full;
    },
  );
  normalized = normalized.replace(
    /\b(ephemeral\s+port|port)\s+(\d{4,5})\b/gi,
    (full, label: string, portStr: string) => {
      const port = Number(portStr);
      if (port >= 10000 && port !== 27017 && port <= 65535) {
        return `${label} <PORT>`;
      }
      return full;
    },
  );

  // 5. file:/// URIs and Windows paths -> forward slashes before generic absolute path replacement
  normalized = normalized.replace(/file:\/\/\/(?=[A-Za-z]:[\\/])/gi, "");
  normalized = normalized.replace(/file:\/\/\//gi, "/");
  normalized = normalized.replace(
    /(?<![:/\w])[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n\s)]+\\)*[^\\/:*?"<>|\r\n\s)]*/g,
    match => match.replace(/\\/g, "/"),
  );

  // 6. Line/col numbers on paths (before replacing paths, or preserve suffix after normalizing path)
  // Normalize TypeScript path(line,col) first
  normalized = normalized.replace(
    /(\.[A-Za-z0-9]{1,8})\(\d+,\s*\d+\)/g,
    "$1(<LINE>,<COL>)",
  );

  // Normalize Python ", line 123"
  normalized = normalized.replace(/\bline\s+\d+\b/gi, "line <LINE>");

  // Normalize :line:col and :line attached to files or paths
  normalized = normalized.replace(/:(\d+):(\d+)\b/g, ":<LINE>:<COL>");
  normalized = normalized.replace(
    /(\.[A-Za-z0-9]{1,8}|node:[^\s:()]+):(\d+)\b/g,
    "$1:<LINE>",
  );

  // 7. Absolute paths (Unix or Windows drive converted to forward slashes)
  // Guard against matching URL paths after http:// or https:// or scheme://
  normalized = normalized.replace(
    /(^|[\s("'\[=,@])((?:[A-Za-z]:)?\/(?:[^\s:)"'<>]+\/)*[^\s:)"'<>]+)/g,
    (_full, prefix: string, absPath: string, offset: number, source: string) => {
      // Avoid matching inside URLs (e.g. "https://host/path")
      if (offset >= 2 && source.slice(Math.max(0, offset - 3), offset).includes(":/")) {
        return `${prefix}${absPath}`;
      }
      // Avoid matching single "/" or MIME types or regex-like fragments without multiple path segments or file extensions
      if (absPath === "/" || (!absPath.slice(1).includes("/") && !/\.[A-Za-z0-9]{1,8}$/.test(absPath))) {
        return `${prefix}${absPath}`;
      }
      return `${prefix}${normalizeAbsolutePath(absPath)}`;
    },
  );

  // Re-run :line normalization in case path normalization produced <PATH>/file.ts:123
  normalized = normalized.replace(
    /(<PATH>|<ROOT>\/[^\s:()]+):(\d+)\b/g,
    "$1:<LINE>",
  );

  // 8. Collapse horizontal whitespace and trim lines
  normalized = normalized
    .split("\n")
    .map(line => line.replace(/[ \t]+/g, " ").trim())
    .filter((line, idx, arr) => line !== "" || (idx > 0 && arr[idx - 1] !== ""))
    .join("\n")
    .trim();

  const hash = `sha256:${createHash("sha256").update(normalized).digest("hex")}`;
  return { normalizedText: normalized, hash };
}

function cleanFilePath(file: string): string {
  return file.replace(/^file:\/\/\/(?=[A-Za-z]:[\\/])/i, "").replace(/^file:\/\//i, "").trim();
}

function isInternalOrStdlibFrame(frame: StackFrame): boolean {
  const f = frame.file.replace(/\\/g, "/");
  if (!f || f === "<anonymous>" || f === "native" || f === "[native code]") return true;
  if (f.startsWith("node:") || f.startsWith("internal/")) return true;
  if (/(?:^|\/)node_modules(?:\/|$)/.test(f)) return true;
  if (/\/(?:usr|usr\/local)\/lib\/python[\d.]*\//.test(f) || /(?:^|\/)site-packages(?:\/|$)/.test(f) || f.startsWith("<frozen ")) return true;
  if (/\/go\/src\//.test(f) || /\/go\/pkg\/mod\//.test(f)) return true;
  if (/^\/rustc\//.test(f) || /\/\.cargo\/registry\//.test(f) || /\/\.rustup\//.test(f)) return true;
  return false;
}

function isNoisySymbol(fn: string): boolean {
  return (
    fn === "<anonymous>" ||
    fn === "<module>" ||
    fn === "Object.<anonymous>" ||
    fn === "Module._compile" ||
    fn === "Module.load"
  );
}

function parseFrames(text: string): StackFrame[] {
  const lines = text.split(/\r?\n/);
  const frames: StackFrame[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";

    // JS/TS V8 frame: at [async|new] [fn] (file:line[:col]) | at file:line[:col]
    const v8Named = line.match(/^\s*at\s+(?:(?:async|new)\s+)?(.+?)\s+\((.+?):(\d+)(?::\d+)?\)\s*$/);
    if (v8Named?.[1] && v8Named[2] && v8Named[3]) {
      frames.push({
        file: cleanFilePath(v8Named[2]),
        fn: v8Named[1].trim(),
        line: Number(v8Named[3]),
      });
      continue;
    }
    const v8Anon = line.match(/^\s*at\s+(?:(?:async|new)\s+)?([^\s()]+):(\d+)(?::\d+)?\s*$/);
    if (v8Anon?.[1] && v8Anon[2]) {
      frames.push({
        file: cleanFilePath(v8Anon[1]),
        line: Number(v8Anon[2]),
      });
      continue;
    }

    // Python frame: File "/path/file.py", line 42, in func_name
    const py = line.match(/^\s*File\s+"([^"]+)",\s+line\s+(\d+)(?:,\s+in\s+(.+))?\s*$/);
    if (py?.[1] && py[2]) {
      frames.push({
        file: cleanFilePath(py[1]),
        ...(py[3] ? { fn: py[3].trim() } : {}),
        line: Number(py[2]),
      });
      continue;
    }

    // Rust backtrace frame: "   0: crate::mod::fn" followed by "             at src/lib.rs:14:9"
    const rustFn = line.match(/^\s*\d+:\s+([^\s]+)\s*$/);
    const nextLine = lines[i + 1] ?? "";
    const rustAt = nextLine.match(/^\s*at\s+([^\s:]+):(\d+)(?::\d+)?\s*$/);
    if (rustFn?.[1] && rustAt?.[1] && rustAt[2]) {
      frames.push({
        file: cleanFilePath(rustAt[1]),
        fn: rustFn[1].trim(),
        line: Number(rustAt[2]),
      });
      i++;
      continue;
    }

    // Rust panic location: thread '...' panicked at src/main.rs:12:5:
    const rustPanicLoc = line.match(/^thread\s+'[^']+'\s+panicked\s+at\s+(?:'[^']+',\s+)?([^\s:]+):(\d+)(?::\d+)?:?\s*$/);
    if (rustPanicLoc?.[1] && rustPanicLoc[2]) {
      frames.push({
        file: cleanFilePath(rustPanicLoc[1]),
        line: Number(rustPanicLoc[2]),
      });
      continue;
    }

    // Go stack frame: "pkg/path.FuncName(...)" followed by "\t/path/to/file.go:42 +0x1a"
    const goFn = line.match(/^([^\s(][^\s]*)\(.*\)\s*$/);
    const goLoc = nextLine.match(/^\s+([^\s:]+\.go):(\d+)(?:\s+\+0x[0-9a-f]+)?\s*$/);
    if (goFn?.[1] && goLoc?.[1] && goLoc[2]) {
      frames.push({
        file: cleanFilePath(goLoc[1]),
        fn: goFn[1].trim(),
        line: Number(goLoc[2]),
      });
      i++;
      continue;
    }

    // TypeScript compiler error location: src/foo.ts(10,5): error TS2345: ...
    const tsLoc = line.match(/^([^\s:(]+\.(?:ts|tsx|mts|cts|js|jsx))(?:\((\d+),\d+\):?|:(\d+):\d+\s*-)\s*error\s+TS\d+:/);
    if (tsLoc?.[1]) {
      const ln = tsLoc[2] ?? tsLoc[3];
      frames.push({
        file: cleanFilePath(tsLoc[1]),
        ...(ln ? { line: Number(ln) } : {}),
      });
    }
  }

  return frames;
}

function parseErrorHeader(text: string): { errorType?: string; errorMessage?: string } {
  const lines = text.split(/\r?\n/);

  // 1. TypeScript compiler diagnostic: error TS1234: message
  for (const line of lines) {
    const tsMatch = line.match(/\b(?:error\s+)?(TS\d+)\s*:\s*(.+)$/);
    if (tsMatch?.[1] && tsMatch[2]) {
      return { errorType: tsMatch[1], errorMessage: tsMatch[2].trim() };
    }
  }

  // 2. Rust panic: thread '...' panicked at 'msg', file:line:col OR thread '...' panicked at file:line:col:\nmsg
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const oldRust = line.match(/^thread\s+'[^']+'\s+panicked\s+at\s+'([^']+)',\s*\S+/);
    if (oldRust?.[1]) {
      return { errorType: "panic", errorMessage: oldRust[1].trim() };
    }
    const newRust = line.match(/^thread\s+'[^']+'\s+panicked\s+at\s+[^\s:]+:\d+(?::\d+)?:\s*$/);
    if (newRust) {
      const msg = (lines[i + 1] ?? "").trim();
      return { errorType: "panic", ...(msg ? { errorMessage: msg } : {}) };
    }
  }

  // 3. Go panic: panic: message
  for (const line of lines) {
    const goMatch = line.match(/^panic:\s*(.+)$/);
    if (goMatch?.[1]) {
      return { errorType: "panic", errorMessage: goMatch[1].trim() };
    }
  }

  // 4. Python traceback: look for final Exception/Error line after Traceback
  const hasTraceback = lines.some(l => /^Traceback \(most recent call last\):/.test(l.trim()));
  if (hasTraceback) {
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = (lines[i] ?? "").trim();
      if (!trimmed) continue;
      const pyErr = trimmed.match(/^([A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception|Warning|Exit|Interrupt))(?::\s*(.*))?$/);
      if (pyErr?.[1]) {
        return {
          errorType: pyErr[1],
          ...(pyErr[2] ? { errorMessage: pyErr[2].trim() } : {}),
        };
      }
    }
    return { errorType: "Traceback" };
  }

  // 5. JS/TS/Python single-line or leading error: TypeError: ..., ReferenceError: ..., AssertionError [ERR_ASSERTION]: ..., ValueError: ...
  for (const line of lines) {
    const trimmed = line.trim();
    const errMatch = trimmed.match(
      /^([A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception))(?:\s*\[[^\]]+\])?:\s*(.*)$/,
    );
    if (errMatch?.[1]) {
      return {
        errorType: errMatch[1],
        ...(errMatch[2] ? { errorMessage: errMatch[2].trim() } : {}),
      };
    }
  }

  // 6. Test runner Expected ... Received ... or FAIL ...
  const expectedReceived = text.match(/Expected[:\s]+(.+?)\r?\n\s*Received[:\s]+(.+)/i);
  if (expectedReceived) {
    return {
      errorType: "AssertionError",
      errorMessage: `Expected ${expectedReceived[1]!.trim()}, Received ${expectedReceived[2]!.trim()}`,
    };
  }
  for (const line of lines) {
    const failMatch = line.trim().match(/^FAIL(?:ED)?\s+(.+)$/);
    if (failMatch?.[1]) {
      return { errorType: "TestFailure", errorMessage: failMatch[1].trim() };
    }
  }

  return {};
}

export function extractFailureContext(input: {
  rawError?: string;
  symptom?: string;
  context?: string;
  repoPath?: string;
}): ExtractedFailureContext {
  const combined = [input.rawError, input.symptom, input.context].filter(Boolean).join("\n");
  const parseSource = input.rawError?.trim() ? input.rawError : combined;

  const { errorType, errorMessage } = parseErrorHeader(parseSource);
  const frames = parseFrames(parseSource);

  const relevantFilesSet = new Set<string>();
  const relevantSymbolsSet = new Set<string>();
  for (const frame of frames) {
    if (isInternalOrStdlibFrame(frame)) continue;
    relevantFilesSet.add(frame.file);
    if (frame.fn && !isNoisySymbol(frame.fn)) {
      relevantSymbolsSet.add(frame.fn);
    }
  }

  const { normalizedText, hash } = normalizeStackFingerprint(combined);
  const env = input.repoPath ? detectRepoEnvironment(input.repoPath) : undefined;

  return {
    ...(errorType ? { errorType } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    frames,
    relevantFiles: [...relevantFilesSet],
    relevantSymbols: [...relevantSymbolsSet],
    normalizedFingerprint: hash,
    normalizedText,
    ...(env ? { env } : {}),
  };
}
