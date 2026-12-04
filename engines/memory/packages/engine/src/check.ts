import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { indexRepository } from "@catizen/indexer";
import { digestJson, parseManifest } from "@catizen/protocol";
import { runIsolated, SandboxError } from "@catizen/runner/sandbox";
import { Type } from "@sinclair/typebox";
import type { TProperties } from "@sinclair/typebox";
import { TypeCompiler } from "@sinclair/typebox/compiler";
import { syncRegistry } from "./registry-sync.ts";

const exec = promisify(execFile);
const strict = <T extends TProperties>(fields: T) => Type.Object(fields, { additionalProperties: false });
const path = Type.String({ minLength: 1, maxLength: 4096 });
const digest = Type.String({ pattern: "^sha256:[a-f0-9]{64}$" });
const approval = strict({
  digest,
  adapter: strict({ path, digest }),
  manifest: Type.Optional(path),
  imageId: digest,
  required: Type.Boolean(),
  watchPaths: Type.Array(path, { maxItems: 128 }),
  evidence: Type.Array(Type.String({ minLength: 1, maxLength: 2048 }), { minItems: 1, maxItems: 24 }),
});
const lockSchema = TypeCompiler.Compile(strict({
  schema_version: Type.Literal(1),
  vaccines: Type.Array(approval, { maxItems: 25 }),
  registry: Type.Optional(strict({ origin: Type.String({ minLength: 1, maxLength: 2048 }), publicKey: path })),
}));

interface CheckResult {
  digest: string;
  required: boolean;
  status: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_APPLICABLE" | "SETUP_FAILED" | "SKIPPED";
  reason?: string;
  outputDigest?: string;
}

export async function checkRepository({
  repoPath, revision, baseRevision, lock, lockDirectory,
}: {
  repoPath: string;
  revision: string;
  baseRevision?: string;
  lock: unknown;
  lockDirectory: string;
}) {
  if (!lockSchema.Check(lock)) {
    const error = lockSchema.Errors(lock).First();
    throw new Error(`Invalid check lock at ${error?.path || "/"}: ${error?.message}`);
  }
  if (new Set(lock.vaccines.map(({ digest }) => digest)).size !== lock.vaccines.length ||
      lock.vaccines.some((entry) => !entry.manifest && !lock.registry)) {
    throw new Error("Pinned digests require distinct entries and a manifest or registry");
  }

  const snapshot = indexRepository({ repoPath, revision, baseRevision });
  const affected = new Set([...snapshot.changedPaths, ...snapshot.deletedPaths]);
  if (snapshot.baseCommit) {
    const old = indexRepository({ repoPath, revision: snapshot.baseCommit });
    const dependents = new Map<string, Set<string>>();
    for (const edge of [...old.imports, ...snapshot.imports]) {
      if (edge.toPath === null) continue;
      const group = dependents.get(edge.toPath) ?? new Set<string>();
      group.add(edge.fromPath);
      dependents.set(edge.toPath, group);
    }
    for (const changed of affected) {
      for (const dependent of dependents.get(changed) ?? []) affected.add(dependent);
    }
  }

  const selected = (entry: { watchPaths: string[] }) =>
    !baseRevision || entry.watchPaths.length === 0 || entry.watchPaths.some((location) => affected.has(location));
  const registryDigests = lock.vaccines.filter((entry) => selected(entry) && !entry.manifest).map((entry) => entry.digest);
  let registry: Awaited<ReturnType<typeof syncRegistry>> | undefined;
  if (lock.registry && registryDigests.length > 0) {
    const { origin, publicKey } = lock.registry;
    registry = await syncRegistry({
      address: origin, publicKey: await readFile(resolve(lockDirectory, publicKey), "utf8"), approved: registryDigests,
    }).catch(() => undefined);
  }

  const results: CheckResult[] = [];
  let exitCode: 0 | 1 | 2 | 3 = 0;
  for (const entry of lock.vaccines) {
    const identity = { digest: entry.digest, required: entry.required };
    let catizen_ops: CheckResult;
    if (!selected(entry)) {
      catizen_ops = { ...identity, status: "SKIPPED", reason: "UNCHANGED" };
    } else if (!entry.manifest && !registry?.cache.manifests[entry.digest]) {
      const reason = registry?.summary.revoked.includes(entry.digest) ? "REVOKED" : "ARTIFACT_UNAVAILABLE";
      catizen_ops = { ...identity, status: "INCONCLUSIVE", reason };
    } else {
      try {
        const prepared = entry.manifest
          ? JSON.parse(await readFile(resolve(lockDirectory, entry.manifest), "utf8"))
          : registry?.cache.manifests[entry.digest];
        const manifest = parseManifest(prepared);
        if (digestJson(manifest) !== entry.digest) throw new Error("Reviewed manifest digest differs");
        const { stdout } = await exec("docker", [
          "image", "inspect", "-f", '{{ index .Config.Labels "org.catizen.source.revision" }}', entry.imageId,
        ], { timeout: 10_000 });
        if (stdout.trim() !== snapshot.commit) throw new Error("Reviewed image revision differs");
        const artifact = await readFile(resolve(lockDirectory, entry.adapter.path), "utf8");
        const evidence = await runIsolated({
          manifest, imageId: entry.imageId, reviewedAdapter: { source: artifact, digest: entry.adapter.digest },
          applicability: { decision: "YES", evidence: entry.evidence },
        });
        catizen_ops = { ...identity, status: evidence.result.status, outputDigest: evidence.outputDigest };
        if (evidence.result.reason) catizen_ops.reason = evidence.result.reason;
      } catch (error) {
        if (error instanceof SandboxError && (error.code === "DENIED" || error.code === "RUN_FAILED" || error.code === "INVALID_OUTPUT")) {
          catizen_ops = { ...identity, status: "INCONCLUSIVE", reason: error.code };
        } else {
          catizen_ops = { ...identity, status: "SETUP_FAILED", reason: "INVALID_CHECK_INPUT" };
        }
      }
    }
    results.push(catizen_ops);
    if (!entry.required) continue;
    if (catizen_ops.status === "SETUP_FAILED") exitCode = 3;
    else if (catizen_ops.status === "INCONCLUSIVE" || catizen_ops.status === "NOT_APPLICABLE") exitCode = exitCode === 3 ? 3 : 2;
    else if (catizen_ops.status === "FAIL" && exitCode === 0) exitCode = 1;
  }
  return { revision: snapshot.commit, baseRevision: snapshot.baseCommit, results, exitCode };
}
