import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { digestJson, parseManifest } from "@catizen/protocol";
import { adapterDigest, runIsolated, SandboxError } from "@catizen/runner/sandbox";
import type { SandboxEvidence } from "@catizen/runner/sandbox";
import { Type } from "@sinclair/typebox";
import type { Static, TProperties } from "@sinclair/typebox";
import { TypeCompiler } from "@sinclair/typebox/compiler";

const exec = promisify(execFile);
const strict = <T extends TProperties>(fields: T) => Type.Object(fields, { additionalProperties: false });
const digest = Type.String({ pattern: "^sha256:[0-9a-f]{64}$" });
const artifact = strict({ path: Type.String({ minLength: 1, maxLength: 4096 }), digest });
const targetSchema = strict({
  repository: Type.String({ pattern: "^[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+$", maxLength: 256 }),
  revision: Type.String({ pattern: "^[0-9a-f]{40}$" }),
  imageId: digest,
  adapter: artifact,
  lockfile: artifact,
  evidence: Type.Array(Type.String({ minLength: 1, maxLength: 2048 }), { minItems: 1, maxItems: 24 }),
});
const planCheck = TypeCompiler.Compile(strict({
  manifestDigest: digest,
  seed: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  buggy: Type.Optional(targetSchema),
  fixed: Type.Optional(targetSchema),
  transfer: Type.Optional(targetSchema),
}));
type Target = Static<typeof targetSchema>;
type Stage = "buggy" | "fixed" | "transfer";

export interface QualificationResult {
  manifestDigest: string;
  level: 0 | 1 | 2 | 3;
  seed: number;
  failure?: { stage: Stage; code: string };
  stages: Array<{
    stage: Stage;
    repository: string;
    revision: string;
    lockfileDigest: string;
    applicability: string[];
    runs: SandboxEvidence[];
  }>;
}

export async function qualifyManifest(
  input: unknown,
  reviewedPlan: unknown,
  planDirectory: string,
): Promise<QualificationResult> {
  const manifest = parseManifest(input);
  const manifestDigest = digestJson(manifest);
  if (!planCheck.Check(reviewedPlan)) {
    const error = planCheck.Errors(reviewedPlan).First();
    throw new Error(`Invalid qualification plan at ${error?.path || "/"}: ${error?.message}`);
  }
  const { buggy, fixed, transfer, seed = 0 } = reviewedPlan;
  if (reviewedPlan.manifestDigest !== manifestDigest) throw new Error("The reviewed manifest digest differs");
  if ((fixed && !buggy) || (transfer && !fixed)) throw new Error("Qualification stages must be contiguous");
  const source = new URL(manifest.provenance.source_url);
  const sourceRepo = source.pathname.split("/").slice(1, 3).join("/").toLowerCase();
  const stages = [
    ["buggy", buggy, manifest.provenance.buggy_sha, "FAIL", 1],
    ["fixed", fixed, manifest.provenance.fixed_sha, "PASS", 2],
    ["transfer", transfer, transfer?.revision, null, 3],
  ] as const;
  for (const [stage, target, revision] of stages) {
    if (!target) continue;
    const sameRepository = target.repository.toLowerCase() === sourceRepo;
    if (target.revision !== revision || source.hostname !== "github.com" ||
        sameRepository !== (stage !== "transfer") ||
        (stage === "transfer" && [buggy?.revision, fixed?.revision].includes(revision))) {
      throw new Error(`Reviewed ${stage} target does not match the required repository and revision`);
    }
  }
  if (fixed && buggy?.adapter.digest !== fixed.adapter.digest) {
    throw new Error("The buggy and fixed source snapshots require the same reviewed adapter digest");
  }

  const result: QualificationResult = { manifestDigest, level: 0, seed, stages: [] };
  for (const [stage, target, , expected, level] of stages) {
    if (!target) break;
    const runs: SandboxEvidence[] = [];
    result.stages.push({
      stage, repository: target.repository, revision: target.revision,
      lockfileDigest: target.lockfile.digest, applicability: target.evidence, runs,
    });
    try {
      const source = await inspectTarget(target, planDirectory);
      for (let attempt = 0; attempt < 3; attempt++) {
        const run = await runIsolated({
          manifest, seed, imageId: target.imageId,
          reviewedAdapter: { source, digest: target.adapter.digest },
          applicability: { decision: "YES", evidence: target.evidence },
        });
        runs.push(run);
        const observed = run.result.status;
        if ((expected !== null && expected !== observed) ||
            (observed !== "PASS" && observed !== "FAIL")) {
          return { ...result, failure: { stage, code: `UNEXPECTED_${observed}` } };
        }
        if (run.outputDigest !== runs[0]?.outputDigest) {
          return { ...result, failure: { stage, code: "NONDETERMINISTIC_WITNESS" } };
        }
      }
    } catch (error) {
      if (!(error instanceof SandboxError)) throw error;
      return { ...result, failure: { stage, code: error.code } };
    }
    result.level = level;
  }
  return result;
}

async function inspectTarget(target: Target, directory: string): Promise<string> {
  const artifacts = await Promise.all([
    readFile(resolve(directory, target.adapter.path), "utf8"),
    readFile(resolve(directory, target.lockfile.path)),
  ]).catch(() => {
    throw new SandboxError("SETUP_FAILED", "A reviewed qualification artifact is unavailable");
  });
  const [source, lockfile] = artifacts;
  if (adapterDigest(source) !== target.adapter.digest ||
      `sha256:${createHash("sha256").update(lockfile).digest("hex")}` !== target.lockfile.digest) {
    throw new SandboxError("DENIED", "A qualification artifact differs from the reviewed digest");
  }
  try {
    const { stdout } = await exec("docker", [
      "image", "inspect", "-f", '{{ index .Config.Labels "org.catizen.source.revision" }}', target.imageId,
    ], { timeout: 10_000 });
    if (stdout.trim() === target.revision) return source;
  } catch {
    throw new SandboxError("SETUP_FAILED", "The reviewed image is unavailable");
  }
  throw new SandboxError("DENIED", "The image revision differs from the reviewed target");
}
