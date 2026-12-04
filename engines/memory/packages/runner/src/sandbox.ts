import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseManifest } from "@catizen/protocol";
import type { Applicability, ExperimentResult } from "./index.ts";
import { verifyResult } from "./verify.ts";

const run = promisify(execFile);
const imagePattern = /^sha256:[0-9a-f]{64}$/;
const maxAdapterBytes = 256 * 1024;

export function adapterDigest(source: string): string {
  return `sha256:${createHash("sha256").update(source).digest("hex")}`;
}

interface SandboxInput {
  manifest: unknown;
  reviewedAdapter: { source: string; digest: string };
  applicability: Applicability;
  imageId: string;
  seed?: number;
}

export interface SandboxEvidence {
  imageId: string;
  adapterDigest: string;
  outputDigest: string;
  result: ExperimentResult;
}

export class SandboxError extends Error {
  code: "DENIED" | "SETUP_FAILED" | "RUN_FAILED" | "INVALID_OUTPUT" | "CLEANUP_FAILED";

  constructor(code: SandboxError["code"], message: string) {
    super(message);
    this.name = "SandboxError";
    this.code = code;
  }
}

export async function runIsolated(input: SandboxInput): Promise<SandboxEvidence> {
  const manifest = parseManifest(input.manifest);
  const seed = input.seed ?? 0;
  const { reviewedAdapter, imageId } = input;
  if (!imagePattern.test(imageId)) throw new SandboxError("DENIED", "Runner image must be a local image ID");
  if (input.applicability.decision !== "YES" || input.applicability.evidence.length === 0 ||
      input.applicability.evidence.some((entry) => !entry.trim())) {
    throw new SandboxError("DENIED", "An applicable check with evidence is required");
  }
  if (!reviewedAdapter.source.isWellFormed() || Buffer.byteLength(reviewedAdapter.source) > maxAdapterBytes ||
      adapterDigest(reviewedAdapter.source) !== reviewedAdapter.digest) {
    throw new SandboxError("DENIED", "Adapter differs from the reviewed input or exceeds its size limit");
  }
  if (!Number.isSafeInteger(seed) || seed < 0) throw new RangeError("Seed must be a nonnegative safe integer");

  const dir = await mkdtemp(join(tmpdir(), "catizen-run-"));
  const name = `catizen-${randomUUID()}`;
  let created = false;
  try {
    await chmod(dir, 0o755);
    await writeFile(join(dir, "request.json"), JSON.stringify({ manifest, applicability: input.applicability, seed }));
    await writeFile(join(dir, "adapter.mjs"), reviewedAdapter.source);
    try {
      await run("docker", [
        "create", "--name", name, "--pull", "never", "--network", "none", "--read-only", "--init",
        "--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "--cpus", "1", "--memory", "256m", "--memory-swap", "256m", "--pids-limit", "64",
        "--log-driver", "none",
        "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=32m",
        "--mount", `type=bind,source=${dir},target=/input,readonly`,
        imageId,
      ], { timeout: 10_000 });
      created = true;
    } catch {
      throw new SandboxError("SETUP_FAILED", "Could not create the isolated runner container");
    }
    let output: string;
    try {
      const { stdout } = await run("docker", ["start", "--attach", name], {
        timeout: manifest.limits.timeout_ms + 5_000,
        maxBuffer: 1024 * 1024,
      });
      output = stdout;
    } catch {
      throw new SandboxError("RUN_FAILED", "Isolated runner exited unsuccessfully or exceeded a resource limit");
    }
    let result: ExperimentResult;
    try {
      result = verifyResult(manifest, JSON.parse(output), seed);
    } catch {
      throw new SandboxError("INVALID_OUTPUT", "Isolated runner produced invalid evidence");
    }
    return {
      imageId, adapterDigest: reviewedAdapter.digest, outputDigest: adapterDigest(output), result,
    };
  } finally {
    try {
      if (created) await run("docker", ["rm", "--force", name], { timeout: 10_000 });
    } catch {
      throw new SandboxError("CLEANUP_FAILED", `Could not remove sandbox container ${name}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
