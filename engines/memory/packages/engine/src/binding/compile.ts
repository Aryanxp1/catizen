import ts from "typescript";
import { adapterDigest } from "@catizen/runner/sandbox";
import type { RepositorySnapshot } from "@catizen/indexer";
import type { VaccineManifest } from "@catizen/protocol";
import { planQueueBinding } from "./queue.ts";

export function compileQueueBinding(manifest: VaccineManifest, snapshot: RepositorySnapshot) {
  const { applicability, citations, plan } = planQueueBinding(manifest, snapshot);
  if (!plan) return { applicability, citations, binding: null };

  // The plan is built from the pinned snapshot and every code fragment is from the compiler's vocabulary.
  const { target, operations } = plan;
  const body = `import { ${target.export} as Queue } from ${JSON.stringify(target.module)};

export default function createAdapter(context) {
  const queue = new Queue({ ${target.concurrency}: 1 });
  let unblock;
  let outcome = "pending";
  let aborted = false;
  let taskRan = false;

  function release() {
    context.signal.removeEventListener("abort", release);
    unblock?.();
    unblock = undefined;
  }

  return new Map([
    ["occupy", async () => {
      const started = Promise.withResolvers();
      const blocker = Promise.withResolvers();
      unblock = blocker.resolve;
      context.signal.addEventListener("abort", release, { once: true });
      context.track(queue.${operations.occupy.method}({ ${operations.occupy.callback}: () => {
        started.resolve();
        return blocker.promise;
      } }));
      await started.promise;
    }],
    ["enqueue", alreadyAborted => {
      aborted = alreadyAborted;
      const controller = new AbortController();
      if (alreadyAborted) controller.abort();
      context.track(queue.${operations.enqueue.method}({
        ${operations.enqueue.callback}: () => { taskRan = true; return "control-queued-value"; },
        ${operations.enqueue.signal}: controller.signal,
      }).then(value => { outcome = value; }, error => {
        outcome = typeof error?.name === "string" ? error.name : "rejected-without-name";
      }));
    }],
    ["release", release],
    ["observe", () => {
      if (aborted && taskRan) throw new Error("The aborted callback ran");
      return outcome;
    }],
  ]);
}
`;
  const { outputText: source, diagnostics } = ts.transpileModule(body, {
    fileName: "adapter.mts",
    compilerOptions: { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext, newLine: ts.NewLineKind.LineFeed },
    reportDiagnostics: true,
  });
  if (diagnostics?.some(({ category }) => category === ts.DiagnosticCategory.Error)) {
    throw new Error("Generated queue adapter did not compile");
  }
  return { applicability, citations, binding: { plan, adapter: { source, digest: adapterDigest(source) } } };
}
