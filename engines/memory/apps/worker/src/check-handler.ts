import { readFile, realpath } from "node:fs/promises";
import { dirname, relative, isAbsolute } from "node:path";
import { checkRepository } from "@catizen/engine";
import type { JobHandler } from "./jobs.ts";

const revisionPattern = /^[0-9a-f]{40}$/;

interface CheckInput {
  repoPath: string;
  revision: string;
  lockPath: string;
  base?: string;
}

function text(record: Record<string, unknown>, name: string, maximum: number, optional = false): string | undefined {
  const value = record[name];
  if (value === undefined && optional) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > maximum) {
    throw new Error(`check payload ${name} must be a non-empty string of at most ${maximum} characters`);
  }
  return value;
}

export function parseCheckInput(input: unknown): CheckInput {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("check payload must be an object");
  }
  const record = input as Record<string, unknown>;
  const repoPath = text(record, "repoPath", 4_096);
  const revision = text(record, "revision", 40);
  const lockPath = text(record, "lockPath", 4_096);
  const base = text(record, "base", 4_096, true);
  if (!revisionPattern.test(revision ?? "")) throw new Error("check payload revision must be a 40-hex commit");
  return { repoPath: repoPath!, revision: revision!, lockPath: lockPath!, ...(base === undefined ? {} : { base }) };
}

/** Resolves symlinks and accepts the path only if it lies inside one of the approved roots. */
async function within(path: string, approved: readonly string[]): Promise<string | undefined> {
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    return undefined;
  }
  for (const root of approved) {
    let realRoot: string;
    try {
      realRoot = await realpath(root);
    } catch {
      continue;
    }
    const rel = relative(realRoot, real);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) return real;
  }
  return undefined;
}

/**
 * Job payloads are submitted through the API, so the repository and the lock must come from directories the
 * operator approved. The lock decides which adapters run; an arbitrary lock path would let a job submitter choose
 * them. Invalid or out-of-scope payloads fail terminally instead of retrying.
 */
export function createCheckHandler(roots: { repos: readonly string[]; locks: readonly string[] }): JobHandler {
  return async (input) => {
    let payload: CheckInput;
    try {
      payload = parseCheckInput(input);
    } catch {
      return { state: "failed", outcome: { code: "INVALID_CHECK_PAYLOAD" } };
    }
    const repoPath = await within(payload.repoPath, roots.repos);
    const lockPath = await within(payload.lockPath, roots.locks);
    if (!repoPath || !lockPath) return { state: "failed", outcome: { code: "PATH_NOT_ALLOWED" } };
    return runCheck({ ...payload, repoPath, lockPath });
  };
}

async function runCheck(payload: CheckInput) {
  const { lockPath } = payload;
  const lock: unknown = JSON.parse(await readFile(lockPath, "utf8"));
  const result = await checkRepository({
    repoPath: payload.repoPath,
    revision: payload.revision,
    baseRevision: payload.base,
    lock,
    lockDirectory: dirname(lockPath),
  });
  const outcome = {
    revision: result.revision,
    baseRevision: result.baseRevision ?? null,
    exitCode: result.exitCode,
    results: result.results.map(({ digest, required, status, reason, outputDigest }) => ({
      digest,
      required,
      status,
      ...(reason === undefined ? {} : { reason }),
      ...(outputDigest === undefined ? {} : { outputDigest }),
    })),
  };
  return { state: result.exitCode === 0 ? "succeeded" as const : "failed" as const, outcome };
}
