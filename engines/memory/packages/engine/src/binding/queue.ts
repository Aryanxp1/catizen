import { createHash } from "node:crypto";
import ts from "typescript";
import type { EvidenceChunk, RepositorySnapshot } from "@catizen/indexer";
import { digestJson } from "@catizen/protocol";
import type { VaccineManifest } from "@catizen/protocol";
import { assessApplicability } from "../match/applicability.ts";
import type { ApplicabilityEvidence } from "../match/types.ts";

const queueModule = "/qyu/dist/esm/index.js";
const queuedOnly = "Cancellation of user code that is already running.";
const prerequisitesByContract: Readonly<Record<string, readonly string[]>> = {
  "Adding already-aborted work rejects the returned promise while the queue is full.": [
    "The queue exposes a concurrency limit and accepts per-task abort signals.",
    "The queue promises to reject the add promise when its signal is already aborted.",
  ],
  "Adding already-aborted work while the queue is occupied rejects with AbortError.": [
    "The queue can be occupied and accepts an abort signal for each pending task.",
  ],
};

export interface BindingCitation {
  id: string;
  path: string;
  startLine: number;
  endLine: number;
  contentHash: string;
}

export interface QueueBindingPlan {
  compiler: "queue-options-v1";
  vaccineDigest: string;
  targetRevision: string;
  target: { module: typeof queueModule; export: "Qyu"; concurrency: "concurrency" };
  operations: {
    occupy: { method: "add"; callback: "fn"; evidence: string };
    enqueue: { method: "add"; callback: "fn"; signal: "signal"; evidence: string };
    release: { action: "resolve-blocker" };
    observe: { source: "add-promise-settlement"; evidence: string };
  };
  citations: BindingCitation[];
  assumptions: string[];
}

const supportedOperations = [
  { name: "occupy", args: [], returns: "void" },
  { name: "enqueue", args: ["boolean"], returns: "void" },
  { name: "release", args: [], returns: "void" },
  { name: "observe", args: [], returns: "string" },
] satisfies VaccineManifest["operations"];

function compact(node: ts.Node): string {
  return node.getText().replace(/\s/g, "");
}

function isWholeChunk(chunk: EvidenceChunk): boolean {
  return createHash("sha256").update(chunk.excerpt).digest("hex") === chunk.contentHash;
}

function testShape(chunk: EvidenceChunk): "pre-aborted" | "queued" | null {
  if (!isWholeChunk(chunk)) return null;
  const file = ts.createSourceFile("evidence.ts", chunk.excerpt, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const expression = file.statements[0];
  if (file.statements.length !== 1 || !expression || !ts.isExpressionStatement(expression) ||
      !ts.isArrowFunction(expression.expression) || !ts.isBlock(expression.expression.body)) return null;
  const statements = expression.expression.body.statements;
  const declarations = statements.flatMap((statement, index) => {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) return [];
    return statement.declarationList.declarations.flatMap(({ name, initializer }) =>
      ts.isIdentifier(name) && initializer ? [{ name: name.text, value: compact(initializer), index }] : []);
  });
  const queue = declarations.find(({ value }) => value === "newQyu({concurrency:1})");
  const callback = declarations.find(({ value }) => value === "sinon.spy()");
  if (!queue || !callback) return null;
  for (const signal of declarations) {
    const preAborted = signal.value === "AbortSignal.abort()";
    if (!preAborted && signal.value !== "newAbortController()") continue;
    const signalValue = preAborted ? signal.name : `${signal.name}.signal`;
    const operation = `${queue.name}.add`;
    const result = declarations.find(({ value, index }) => value ===
      `${operation}({${callback.name === "fn" ? "fn" : `fn:${callback.name}`},signal:${signalValue}})` &&
      index > Math.max(queue.index, callback.index, signal.index));
    if (!result) continue;
    const rejection = statements.findIndex(statement => compact(statement).replaceAll('"', "'") ===
      `awaitexpect(${result.name}).to.eventually.be.rejected.and.be.instanceOf(DOMException).and.contain({name:'AbortError'});`);
    const notCalled = statements.findIndex(statement => compact(statement) === `expect(${callback.name}.notCalled).to.be.true;`);
    if (rejection <= result.index || notCalled <= rejection) continue;
    if (preAborted) return "pre-aborted";
    const blocker = declarations.find(({ value, index }) => index > queue.index && index < result.index &&
      value.startsWith(`${operation}(`) && value !== `${operation}()`);
    const abort = statements.findIndex(statement => compact(statement) === `${signal.name}.abort();`);
    if (blocker && result.index < abort && abort < rejection &&
        statements.slice(rejection + 1, notCalled).some(statement => compact(statement) === `await${blocker.name};`)) return "queued";
  }
  return null;
}

export function planQueueBinding(manifest: VaccineManifest, snapshot: RepositorySnapshot) {
  const classified: ApplicabilityEvidence[] = [];
  const spans: BindingCitation[] = [];
  const supported = prerequisitesByContract[manifest.contract];
  const compatible = manifest.failure_family === "queued_cancellation" && Array.isArray(supported) &&
    manifest.prerequisites.length === supported.length && supported.every(text => manifest.prerequisites.includes(text)) &&
    manifest.exclusions.length === 1 && manifest.exclusions[0] === queuedOnly;
  const entry = snapshot.chunks.find(chunk => chunk.path === "src/index.ts" && chunk.exported && chunk.commit === snapshot.commit &&
    isWholeChunk(chunk) && /^export\s*\{\s*Qyu\s*[,}]/.test(chunk.excerpt));
  const hasEdge = (fromPath: string, toPath: string) => snapshot.imports.some(edge => edge.fromPath === fromPath && edge.toPath === toPath);
  let early: EvidenceChunk | undefined;
  let queued: EvidenceChunk | undefined;
  // shortcut: support the reviewed Qyu package layout until a second options-object queue is calibrated.
  if (compatible && entry && hasEdge(entry.path, "src/Qyu.ts") && hasEdge("spec/libraryEntrypoint.ts", entry.path)) {
    for (const chunk of snapshot.chunks) {
      if (chunk.kind !== "test" || chunk.commit !== snapshot.commit || !hasEdge(chunk.path, "spec/libraryEntrypoint.ts")) continue;
      const shape = testShape(chunk);
      if (shape === "pre-aborted") early ??= chunk;
      if (shape === "queued") queued ??= chunk;
      if (early && queued) break;
    }
    if (early) classified.push({ id: early.id, text: early.excerpt, supports: supported });
    if (queued) classified.push({ id: queued.id, text: queued.excerpt, refutes: [queuedOnly] });
    for (const { id, path, startLine, endLine, contentHash } of [entry, early, queued].filter(chunk => chunk !== undefined)) {
      spans.push({ id, path, startLine, endLine, contentHash });
    }
  }
  const applicability = assessApplicability({ manifest, evidence: classified });
  const sameOperations = manifest.operations.length === supportedOperations.length && supportedOperations.every(operation =>
    manifest.operations.some(candidate => digestJson(candidate) === digestJson(operation)));
  const plan: QueueBindingPlan | null = applicability.decision === "YES" && entry && early && queued && sameOperations ? {
    compiler: "queue-options-v1",
    vaccineDigest: digestJson(manifest),
    targetRevision: snapshot.commit,
    target: { module: queueModule, export: "Qyu", concurrency: "concurrency" },
    operations: {
      occupy: { method: "add", callback: "fn", evidence: queued.id },
      enqueue: { method: "add", callback: "fn", signal: "signal", evidence: early.id },
      release: { action: "resolve-blocker" },
      observe: { source: "add-promise-settlement", evidence: early.id },
    },
    citations: spans,
    assumptions: ["The replay image must contain the built Qyu package for this revision.",
      "The frozen controls must validate settlement and the timing seam in isolation."],
  } : null;
  return { applicability, citations: spans, plan };
}
