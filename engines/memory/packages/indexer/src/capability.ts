import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

/**
 * CTX-05/06: incrementally maintained capability index of the working tree.
 *
 * Each JS/TS file is parsed once per content hash into exported/internal symbols, behavior capabilities,
 * resolved import bindings and intra-repository call edges. Unchanged files are reused from
 * `.catizen/index.json`, so re-indexing after an edit costs one parse per changed file.
 */

export type SymbolRecord = {
  id: string;
  name: string;
  kind: "function" | "class" | "method" | "variable";
  exported: boolean;
  startLine: number;
  endLine: number;
  capabilities: string[];
};
export type ImportBinding = { specifier: string; toPath: string | null; names: Array<{ imported: string; local: string }> };
export type CallRecord = { from: string; callee: string; member?: string };
export type FileRecord = { hash: string; symbols: SymbolRecord[]; imports: ImportBinding[]; calls: CallRecord[] };
export type CapabilityIndex = { version: 1; files: Record<string, FileRecord> };
export type IndexStats = { files: number; parsed: number; reused: number; removed: number };

const VERSION = 1;
const SOURCE = /\.(?:[cm]?[jt]sx?)$/i;
const IGNORE = /(^|\/)(node_modules|dist|build|coverage|vendor|\.catizen)\//;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES = 5000;

const CAPABILITY_CUES: ReadonlyArray<[string, RegExp]> = [
  ["concurrency", /\bPromise\.(?:all|race|any|allSettled)\b|\binflight\b|in-?flight|\bmutex\b|\bsemaphore\b|\bconcurrency\b|\bqueue\b/i],
  ["caching", /\bcache\b|\bmemo(?:ize)?\b|\bttl\b|\bstale\b|\binvalidat/i],
  ["cancellation", /\bAbortSignal\b|\bAbortController\b|\babort\b|\bcancel/i],
  ["retry", /\bretr(?:y|ies)\b|\bbackoff\b/i],
  ["timers", /\bsetTimeout\b|\bsetInterval\b|\bclearTimeout\b/],
  ["events", /\.on\(|\.addEventListener\(|\bEventEmitter\b|\bsubscribe\b/],
  ["io", /\bfetch\(|\bhttp\.|\bfs\.|\bquery\(|\bconnect\(/],
  ["transaction", /\btransaction\b|\brollback\b|\bcommit\(/i],
  ["auth", /\bcookie\b|\bsession\b|\btoken\b|\bjwt\b|\bauth/i],
  ["time", /\bDate\b|\btimezone\b|\butc\b/i],
];

function sha(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

function listFiles(root: string): string[] {
  try {
    const tracked = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
    return [...new Set(tracked.split("\n").map(line => line.trim()).filter(file => SOURCE.test(file) && !IGNORE.test(file)))].sort().slice(0, MAX_FILES);
  } catch {
    return [];
  }
}

function resolveSpecifier(fromPath: string, specifier: string, files: ReadonlySet<string>): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromPath), specifier));
  const stem = base.replace(/\.(?:[cm]?js|jsx)$/i, "");
  const candidates = [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, `${stem}.js`, `${stem}.mjs`, `${stem}.cjs`, `${stem}.jsx`,
    ...["index.ts", "index.tsx", "index.js", "index.mjs"].map(name => `${base}/${name}`)];
  return candidates.find(candidate => files.has(candidate)) ?? null;
}

function scriptKind(file: string) {
  if (/\.tsx$/i.test(file)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(file)) return ts.ScriptKind.JSX;
  if (/\.[cm]?ts$/i.test(file)) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function isExported(node: ts.Node) {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
}

/** Parses one file into symbols, capabilities, import bindings and call edges. */
export function parseCapabilities(file: string, text: string, files: ReadonlySet<string>): Omit<FileRecord, "hash"> {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
  const symbols: SymbolRecord[] = [];
  const imports: ImportBinding[] = [];
  const calls: CallRecord[] = [];
  const exportedNames = new Set<string>();
  const line = (position: number) => source.getLineAndCharacterOfPosition(position).line + 1;
  const addSymbol = (name: string, kind: SymbolRecord["kind"], node: ts.Node, exported: boolean) => {
    const body = node.getText(source);
    symbols.push({
      id: `${file}#${name}`, name, kind, exported,
      startLine: line(node.getStart(source)), endLine: line(node.getEnd()),
      capabilities: CAPABILITY_CUES.filter(([, cue]) => cue.test(body)).map(([capability]) => capability),
    });
  };
  const owner: string[] = [];
  const visit = (node: ts.Node) => {
    let pushed = false;
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const names: ImportBinding["names"] = [];
      const clause = node.importClause;
      if (clause?.name) names.push({ imported: "default", local: clause.name.text });
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const element of clause.namedBindings.elements) names.push({ imported: (element.propertyName ?? element.name).text, local: element.name.text });
      }
      if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) names.push({ imported: "*", local: clause.namedBindings.name.text });
      imports.push({ specifier: node.moduleSpecifier.text, toPath: resolveSpecifier(file, node.moduleSpecifier.text, files), names });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      imports.push({ specifier: node.moduleSpecifier.text, toPath: resolveSpecifier(file, node.moduleSpecifier.text, files), names: [] });
    } else if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const element of node.exportClause.elements) exportedNames.add((element.propertyName ?? element.name).text);
    } else if (ts.isExportAssignment(node) && ts.isIdentifier(node.expression)) {
      exportedNames.add(node.expression.text);
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require" && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      imports.push({ specifier: node.arguments[0].text, toPath: resolveSpecifier(file, node.arguments[0].text, files), names: [] });
    }
    if (ts.isFunctionDeclaration(node) && node.name) {
      addSymbol(node.name.text, "function", node, isExported(node)); owner.push(node.name.text); pushed = true;
    } else if (ts.isClassDeclaration(node) && node.name) {
      addSymbol(node.name.text, "class", node, isExported(node)); owner.push(node.name.text); pushed = true;
    } else if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && owner.length) {
      addSymbol(`${owner[0]}.${node.name.text}`, "method", node, false);
    } else if (ts.isVariableStatement(node) && node.parent === source) {
      for (const declaration of node.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) continue;
        const initializer = declaration.initializer;
        const isFunction = initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer));
        addSymbol(declaration.name.text, isFunction ? "function" : "variable", declaration, isExported(node));
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.parent.parent?.parent === source) { owner.push(node.name.text); pushed = true; }
    if (ts.isCallExpression(node) && owner.length) {
      const target = node.expression;
      if (ts.isIdentifier(target) && target.text !== "require") calls.push({ from: owner[0]!, callee: target.text });
      else if (ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression)) calls.push({ from: owner[0]!, callee: target.expression.text, member: target.name.text });
    }
    ts.forEachChild(node, visit);
    if (pushed) owner.pop();
  };
  visit(source);
  for (const symbol of symbols) if (exportedNames.has(symbol.name)) symbol.exported = true;
  const seen = new Set<string>();
  return { symbols, imports, calls: calls.filter(call => { const key = `${call.from}>${call.callee}.${call.member ?? ""}`; if (seen.has(key)) return false; seen.add(key); return true; }) };
}

function cachePath(root: string) {
  return path.join(root, ".catizen", "index.json");
}

function readCache(root: string): CapabilityIndex {
  try {
    const cached = JSON.parse(readFileSync(cachePath(root), "utf8")) as CapabilityIndex;
    if (cached.version === VERSION && cached.files && typeof cached.files === "object") return cached;
  } catch { /* rebuild */ }
  return { version: VERSION, files: {} };
}

/** Updates the index incrementally and persists it. Import targets are re-resolved when the file set changes. */
export function updateCapabilityIndex(repo: string, options: { persist?: boolean } = {}): { index: CapabilityIndex; stats: IndexStats } {
  const root = path.resolve(repo);
  const previous = readCache(root);
  const list = listFiles(root);
  const files = new Set(list);
  const fileSetChanged = Object.keys(previous.files).length !== list.length || list.some(file => !previous.files[file]);
  const next: CapabilityIndex = { version: VERSION, files: {} };
  const stats: IndexStats = { files: list.length, parsed: 0, reused: 0, removed: 0 };
  for (const file of list) {
    const full = path.join(root, file);
    let text: string;
    try {
      if (statSync(full).size > MAX_FILE_BYTES) continue;
      text = readFileSync(full, "utf8");
    } catch {
      continue;
    }
    const hash = sha(text);
    const cached = previous.files[file];
    if (cached && cached.hash === hash && !fileSetChanged) { next.files[file] = cached; stats.reused++; continue; }
    if (cached && cached.hash === hash) {
      next.files[file] = { ...cached, imports: cached.imports.map(item => ({ ...item, toPath: resolveSpecifier(file, item.specifier, files) })) };
      stats.reused++;
      continue;
    }
    next.files[file] = { hash, ...parseCapabilities(file, text, files) };
    stats.parsed++;
  }
  stats.removed = Object.keys(previous.files).filter(file => !next.files[file]).length;
  if (options.persist !== false && (stats.parsed || stats.removed || fileSetChanged)) {
    const target = cachePath(root);
    mkdirSync(path.dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(next));
    renameSync(temporary, target);
  }
  return { index: next, stats };
}

/** File → files it imports (resolved, intra-repository). */
export function dependencyGraph(index: CapabilityIndex): Map<string, Set<string>> {
  const graph = new Map<string, Set<string>>();
  for (const [file, record] of Object.entries(index.files)) {
    graph.set(file, new Set(record.imports.flatMap(item => item.toPath ? [item.toPath] : [])));
  }
  return graph;
}

/** Transitive dependencies of the given files (excluding themselves). */
export function dependencyClosure(index: CapabilityIndex, paths: readonly string[], limit = 500): string[] {
  const graph = dependencyGraph(index);
  const seen = new Set<string>(paths);
  const queue = [...paths];
  while (queue.length && seen.size < limit) {
    for (const next of graph.get(queue.shift()!) ?? []) if (!seen.has(next)) { seen.add(next); queue.push(next); }
  }
  for (const item of paths) seen.delete(item);
  return [...seen].sort();
}

/** Transitive importers of the given files: everything whose behavior a change may affect. */
export function dependentClosure(index: CapabilityIndex, paths: readonly string[], limit = 500): string[] {
  const reverse = new Map<string, Set<string>>();
  for (const [file, targets] of dependencyGraph(index)) for (const target of targets) {
    const group = reverse.get(target) ?? new Set<string>();
    group.add(file);
    reverse.set(target, group);
  }
  const seen = new Set<string>(paths);
  const queue = [...paths];
  while (queue.length && seen.size < limit) {
    for (const next of reverse.get(queue.shift()!) ?? []) if (!seen.has(next)) { seen.add(next); queue.push(next); }
  }
  for (const item of paths) seen.delete(item);
  return [...seen].sort();
}

/** Symbol-level call graph: `file#caller` → `file#callee`, resolving local and imported bindings. */
export function callGraph(index: CapabilityIndex): Array<{ from: string; to: string }> {
  const edges: Array<{ from: string; to: string }> = [];
  for (const [file, record] of Object.entries(index.files)) {
    const local = new Set(record.symbols.map(symbol => symbol.name));
    const bindings = new Map<string, { toPath: string; imported: string }>();
    for (const item of record.imports) if (item.toPath) for (const name of item.names) bindings.set(name.local, { toPath: item.toPath, imported: name.imported });
    for (const call of record.calls) {
      let target: string | undefined;
      if (!call.member && local.has(call.callee)) target = `${file}#${call.callee}`;
      const binding = bindings.get(call.callee);
      if (binding) {
        const name = binding.imported === "*" ? call.member : binding.imported === "default"
          ? index.files[binding.toPath]?.symbols.find(symbol => symbol.exported)?.name : binding.imported;
        if (name && index.files[binding.toPath]?.symbols.some(symbol => symbol.name === name)) target = `${binding.toPath}#${name}`;
      }
      if (target) edges.push({ from: `${file}#${call.from}`, to: target });
    }
  }
  return edges;
}

/** Symbols (and their callers) related to files or names, for grounding a diagnosis or repair. */
export function relatedSymbols(index: CapabilityIndex, seeds: { files?: readonly string[]; names?: readonly string[] }, limit = 20) {
  const wanted = new Set<string>();
  for (const [file, record] of Object.entries(index.files)) for (const symbol of record.symbols) {
    if (seeds.files?.includes(file) || seeds.names?.includes(symbol.name)) wanted.add(symbol.id);
  }
  const edges = callGraph(index);
  const callers = new Set(edges.filter(edge => wanted.has(edge.to)).map(edge => edge.from));
  const callees = new Set(edges.filter(edge => wanted.has(edge.from)).map(edge => edge.to));
  const describe = (id: string) => {
    const [file, name] = id.split("#") as [string, string];
    const symbol = index.files[file]?.symbols.find(item => item.name === name);
    return symbol ? { id, file, name, line: symbol.startLine, capabilities: symbol.capabilities } : undefined;
  };
  return {
    symbols: [...wanted].slice(0, limit).flatMap(id => describe(id) ?? []),
    callers: [...callers].filter(id => !wanted.has(id)).slice(0, limit).flatMap(id => describe(id) ?? []),
    callees: [...callees].filter(id => !wanted.has(id)).slice(0, limit).flatMap(id => describe(id) ?? []),
  };
}

export function hasCapabilityIndex(repo: string) {
  return existsSync(cachePath(path.resolve(repo)));
}
