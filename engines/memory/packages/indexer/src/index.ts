import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

export type ChunkKind = "symbol" | "test" | "documentation";

export interface EvidenceChunk {
  id: string;
  repoId: string;
  commit: string;
  path: string;
  symbol: string;
  startLine: number;
  endLine: number;
  contentHash: string;
  language: "javascript" | "typescript" | "markdown";
  kind: ChunkKind;
  exported: boolean;
  excerpt: string;
}

export interface ImportEdge {
  fromPath: string;
  specifier: string;
  toPath: string | null;
  line: number;
  kind: "import" | "export" | "require";
}

export interface RepositorySnapshot {
  repoId: string;
  commit: string;
  baseCommit: string | null;
  chunks: EvidenceChunk[];
  imports: ImportEdge[];
  changedPaths: string[];
  deletedPaths: string[];
  coverage: {
    trackedFiles: number;
    indexedFiles: number;
    excludedFiles: number;
    chunkedFiles: number;
    excludedByReason: Record<string, number>;
    complete: boolean;
  };
}

export interface IndexRepositoryOptions {
  repoPath: string;
  revision: string;
  repoId?: string;
  baseRevision?: string;
  maxFileBytes?: number;
  maxExcerptChars?: number;
}

interface TreeFile {
  mode: string;
  oid: string;
  path: string;
}

const sourceExtensions = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
const generatedPath = /(^|\/)(?:node_modules|vendor|vendors|dist|build|coverage|\.next|\.turbo|generated|__generated__)(\/|$)|(?:\.min\.(?:js|css)|\.generated\.[^.]+|\.gen\.[^.]+|\.d\.ts)$/i;
const secretPath = /(^|\/)(?:\.env(?:\..*)?|secrets?|credentials?)(?:\/|$)|(^|\/)(?:id_(?:rsa|dsa|ecdsa|ed25519)|.*\.(?:pem|key|p12|pfx|keystore))$/i;
const secretContent = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /^\s*(?:(?:export\s+)?(?:const|let|var)\s+)?[A-Z0-9_]*(?:API|ACCESS|AUTH|PRIVATE_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*\s*[:=]\s*["'`](?!\$\{|<REDACTED>|\*{3})[^"'`\s]{8,}["'`]/im,
  /^\s*[A-Z0-9_]*(?:API|ACCESS|AUTH|PRIVATE_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*\s*=\s*(?!\$\{|<REDACTED>|\*{3})[A-Za-z0-9_./+-]{12,}\s*$/m,
];

export function indexRepository(options: IndexRepositoryOptions): RepositorySnapshot {
  const maxFileBytes = options.maxFileBytes ?? 256 * 1024;
  const maxExcerptChars = options.maxExcerptChars ?? 1200;
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1) throw new RangeError("maxFileBytes must be a positive safe integer");
  if (!Number.isSafeInteger(maxExcerptChars) || maxExcerptChars < 1) throw new RangeError("maxExcerptChars must be a positive safe integer");

  const repoPath = realpathSync(options.repoPath);
  const git = (...args: string[]) => execFileSync("git", ["-C", repoPath, "--no-replace-objects", ...args], {
    encoding: "buffer",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_NO_LAZY_FETCH: "1" },
    maxBuffer: 32 * 1024 * 1024,
  });
  const commit = git("rev-parse", "--verify", "--end-of-options", `${options.revision}^{commit}`).toString("utf8").trim();
  const baseCommit = options.baseRevision
    ? git("rev-parse", "--verify", "--end-of-options", `${options.baseRevision}^{commit}`).toString("utf8").trim()
    : null;
  const repoId = options.repoId ?? `repo-${hash(repoPath).slice(0, 16)}`;
  const entries = parseTree(git("ls-tree", "-rz", "--full-tree", commit));
  const chunks: EvidenceChunk[] = [];
  const imports: ImportEdge[] = [];
  const excludedByReason: Record<string, number> = {};
  let indexedFiles = 0;
  const includedPaths = new Set<string>();
  const sourcePaths = new Set(entries.filter((entry) => sourceExtensions.has(path.posix.extname(entry.path).toLowerCase())).map((entry) => entry.path));

  for (const entry of entries) {
    const ext = path.posix.extname(entry.path).toLowerCase();
    const source = sourceExtensions.has(ext);
    const documentation = /\.(?:md|mdx|rst|txt)$/i.test(entry.path);
    if (!source && !documentation) continue;
    const reason = exclusionReason(entry, maxFileBytes, git);
    if (reason) {
      excludedByReason[reason] = (excludedByReason[reason] ?? 0) + 1;
      continue;
    }
    const bytes = git("cat-file", "blob", entry.oid);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      excludedByReason.binary = (excludedByReason.binary ?? 0) + 1;
      continue;
    }
    if (bytes.includes(0)) {
      excludedByReason.binary = (excludedByReason.binary ?? 0) + 1;
      continue;
    }
    const secret = secretContent.some((pattern) => pattern.test(text));
    if (secret) {
      excludedByReason.secretContent = (excludedByReason.secretContent ?? 0) + 1;
      continue;
    }
    includedPaths.add(entry.path);
    indexedFiles += 1;
    if (source) {
      const scriptKind = scriptKindFor(ext);
      const file = ts.createSourceFile(entry.path, text, ts.ScriptTarget.Latest, true, scriptKind);
      chunks.push(...sourceChunks(file, { repoId, commit, path: entry.path, language: ext.includes("ts") ? "typescript" : "javascript", maxExcerptChars }));
      imports.push(...importEdges(file, entry.path, sourcePaths));
    } else {
      chunks.push(...documentationChunks(text, { repoId, commit, path: entry.path, maxExcerptChars }));
    }
  }

  const changedPaths: string[] = [];
  const deletedPaths: string[] = [];
  if (baseCommit) {
    const changes = git("diff", "--name-status", "-z", "--no-renames", baseCommit, commit, "--").toString("utf8").split("\0");
    for (let i = 0; i + 1 < changes.length; i += 2) {
      const status = changes[i];
      const changedPath = changes[i + 1];
      if (!status || !changedPath) continue;
      (status === "D" ? deletedPaths : changedPaths).push(changedPath);
    }
  }

  chunks.sort((a, b) => a.path.localeCompare(b.path) || a.startLine - b.startLine || a.kind.localeCompare(b.kind) || a.symbol.localeCompare(b.symbol));
  imports.sort((a, b) => a.fromPath.localeCompare(b.fromPath) || a.line - b.line || a.specifier.localeCompare(b.specifier));
  const excludedFiles = Object.values(excludedByReason).reduce((sum, count) => sum + count, 0);
  const chunkedFiles = new Set(chunks.map((chunk) => chunk.path)).size;
  return {
    repoId,
    commit,
    baseCommit,
    chunks,
    imports,
    changedPaths: [...new Set(changedPaths)].sort(),
    deletedPaths: [...new Set(deletedPaths)].sort(),
    coverage: {
      trackedFiles: entries.filter((entry) => sourceExtensions.has(path.posix.extname(entry.path).toLowerCase()) || /\.(?:md|mdx|rst|txt)$/i.test(entry.path)).length,
      indexedFiles,
      excludedFiles,
      chunkedFiles,
      excludedByReason,
      complete: includedPaths.size + excludedFiles === entries.filter((entry) => sourceExtensions.has(path.posix.extname(entry.path).toLowerCase()) || /\.(?:md|mdx|rst|txt)$/i.test(entry.path)).length,
    },
  };
}

function parseTree(output: Buffer): TreeFile[] {
  return output.toString("utf8").split("\0").filter(Boolean).map((record) => {
    const separator = record.indexOf("\t");
    const [mode, , oid] = record.slice(0, separator).split(" ");
    return { mode: mode!, oid: oid!, path: record.slice(separator + 1) };
  }).filter((entry) => entry.mode !== "120000" && entry.mode !== "160000");
}

function exclusionReason(entry: TreeFile, maxFileBytes: number, git: (...args: string[]) => Buffer): string | null {
  if (generatedPath.test(entry.path)) return "generatedOrDependency";
  if (secretPath.test(entry.path)) return "secretPath";
  if (Number(git("cat-file", "-s", entry.oid).toString("utf8")) > maxFileBytes) return "oversized";
  return null;
}

function sourceChunks(file: ts.SourceFile, meta: { repoId: string; commit: string; path: string; language: "javascript" | "typescript"; maxExcerptChars: number }): EvidenceChunk[] {
  const result: EvidenceChunk[] = [];
  const visit = (node: ts.Node, parent?: ts.Node) => {
    if (isDeclaration(node)) {
      const start = node.getStart(file);
      const end = node.end;
      const text = file.text.slice(start, end);
      const name = declarationName(node) ?? (ts.isExportAssignment(node) ? "default" : "<anonymous>");
      const exported = isExported(node, parent);
      result.push(makeChunk(meta, text, start, end, file, "symbol", name, exported));
    }
    if (ts.isCallExpression(node) && isTestCall(node)) {
      const name = literalText(node.arguments[0]) ?? "<dynamic test>";
      const callback = node.arguments[node.arguments.length - 1];
      if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
        result.push(makeChunk(meta, file.text.slice(callback.getStart(file), callback.end), callback.getFullStart(), callback.end, file, "test", name, false));
      }
    }
    ts.forEachChild(node, (child) => visit(child, node));
  };
  visit(file);
  return result.map((chunk) => ({ ...chunk, excerpt: chunk.excerpt.slice(0, meta.maxExcerptChars) }));
}

function isDeclaration(node: ts.Node): boolean {
  return ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) || ts.isVariableStatement(node) || ts.isExportAssignment(node) || ts.isExportDeclaration(node) || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node) || ts.isPropertyDeclaration(node);
}

function declarationName(node: ts.Node): string | null {
  if (ts.isVariableStatement(node)) return node.declarationList.declarations.map((item) => item.name.getText()).join(", ");
  if (ts.isExportAssignment(node)) return "default";
  if (ts.isExportDeclaration(node)) {
    if (!node.exportClause) return `* from ${node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier) ? node.moduleSpecifier.text : "module"}`;
    if (ts.isNamespaceExport(node.exportClause)) return `* as ${node.exportClause.name.text}`;
    return node.exportClause.elements.map((item) => item.name.text).join(", ");
  }
  const named = node as ts.NamedDeclaration;
  if (named.name && ts.isIdentifier(named.name)) return named.name.text;
  return null;
}

function isExported(node: ts.Node, parent?: ts.Node): boolean {
  if (ts.isExportDeclaration(node)) return true;
  if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword || modifier.kind === ts.SyntaxKind.DefaultKeyword)) return true;
  return ts.isVariableStatement(node) && parent === node.parent && ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true;
}

function isTestCall(node: ts.CallExpression): boolean {
  const name = node.expression.getText();
  return /^(?:it|test|specify)(?:\.(?:only|skip|todo|each))?$/.test(name);
}

function literalText(node: ts.Expression | undefined): string | null {
  if (!node) return null;
  if (ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isCallExpression(node) && node.arguments.length) return literalText(node.arguments[0]);
  return null;
}

function importEdges(file: ts.SourceFile, fromPath: string, sourcePaths: Set<string>): ImportEdge[] {
  const edges: ImportEdge[] = [];
  const add = (specifier: string, node: ts.Node, kind: ImportEdge["kind"]) => {
    const resolved = specifier.startsWith(".") ? resolveImport(fromPath, specifier, sourcePaths) : null;
    edges.push({ fromPath, specifier, toPath: resolved, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1, kind });
  };
  const visit = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) add(node.moduleSpecifier.text, node, ts.isImportDeclaration(node) ? "import" : "export");
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.Identifier && node.expression.getText() === "require" && node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0]!)) add(node.arguments[0]!.text, node, "require");
    ts.forEachChild(node, visit);
  };
  visit(file);
  return edges;
}

function resolveImport(fromPath: string, specifier: string, sourcePaths: Set<string>): string | null {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromPath), specifier));
  const substituted = base.replace(/\.(?:js|jsx|mjs|cjs)$/i, ".ts");
  for (const candidate of [base, substituted, ...[".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].map((extension) => `${base}${extension}`), ...["index.ts", "index.tsx", "index.js", "index.jsx"].map((name) => `${base}/${name}`)]) {
    if (sourcePaths.has(candidate)) return candidate;
  }
  return null;
}

function documentationChunks(text: string, meta: { repoId: string; commit: string; path: string; maxExcerptChars: number }): EvidenceChunk[] {
  const lines = text.split(/\r?\n/);
  const headings: Array<{ line: number; title: string }> = [];
  lines.forEach((line, index) => {
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (match) headings.push({ line: index, title: match[2]! });
  });
  if (!headings.length) headings.push({ line: 0, title: path.posix.basename(meta.path) });
  return headings.map((heading, index) => {
    const endLine = headings[index + 1]?.line ?? lines.length;
    const excerpt = lines.slice(heading.line, endLine).join("\n");
    return { ...makeChunk(meta, excerpt, lineOffset(lines, heading.line), lineOffset(lines, endLine), undefined, "documentation", heading.title, false), startLine: heading.line + 1, endLine };
  }).map((chunk) => ({ ...chunk, excerpt: chunk.excerpt.slice(0, meta.maxExcerptChars) }));
}

function makeChunk(meta: { repoId: string; commit: string; path: string; language?: "javascript" | "typescript" | "markdown"; maxExcerptChars: number }, text: string, start: number, end: number, file: ts.SourceFile | undefined, kind: ChunkKind, symbol: string, exported: boolean): EvidenceChunk {
  const startLine = file ? file.getLineAndCharacterOfPosition(start).line + 1 : text ? 1 : 0;
  const endLine = file ? file.getLineAndCharacterOfPosition(Math.max(start, end - 1)).line + 1 : text ? text.split("\n").length : 0;
  const language = meta.language ?? "markdown";
  const contentHash = hash(text);
  return {
    id: hash(`${meta.repoId}\0${meta.commit}\0${meta.path}\0${kind}\0${symbol}\0${start}\0${end}\0${contentHash}`),
    repoId: meta.repoId,
    commit: meta.commit,
    path: meta.path,
    symbol,
    startLine,
    endLine,
    contentHash,
    language,
    kind,
    exported,
    excerpt: text.slice(0, meta.maxExcerptChars),
  };
}

function lineOffset(lines: string[], line: number): number {
  let offset = 0;
  for (let index = 0; index < line && index < lines.length; index += 1) offset += lines[index]!.length + 1;
  return offset;
}

function scriptKindFor(extension: string): ts.ScriptKind {
  if (extension === ".tsx") return ts.ScriptKind.TSX;
  if (extension === ".jsx") return ts.ScriptKind.JSX;
  if ([".ts", ".mts", ".cts"].includes(extension)) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function hash(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}
export * from "./capability.ts";
