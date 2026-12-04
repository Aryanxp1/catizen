import { execFile } from "node:child_process";
import { readFile, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import { evolveExperiment, verifyReviewedRepair } from "@catizen/engine";
import type { EvolutionOptions, EvolutionReplay, TargetCheckResult } from "@catizen/engine";
import { digestJson, parseManifest } from "@catizen/protocol";
import { runIsolated, SandboxError } from "@catizen/runner/sandbox";

const execFileAsync = promisify(execFile);
const LOCK_FILE = "catizen.lock.json";
const REVISION_LABEL = "org.catizen.source.revision";
const MAX_PLAN_BYTES = 1024 * 1024;
const MAX_ADAPTER_BYTES = 256 * 1024;
const MAX_PATCH_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const COMMAND_TIMEOUT_MS = 10 * 60_000;

type Argv = [string, ...string[]];
type Fields = Record<string, unknown>;

/** Exit code plus the JSON document the command prints on stdout. */
export interface Outcome {
  exitCode: 0 | 1 | 2 | 3;
  output: unknown;
}

/** Creates an empty lock in the repository directory. Refuses to replace one unless `force` is set. */
export async function initLock(repo: string, force: boolean): Promise<{ created: string }> {
  const directory = resolve(repo);
  if (!(await stat(directory)).isDirectory()) throw new Error("init requires an existing repository directory");
  const created = resolve(directory, LOCK_FILE);
  const body = `${JSON.stringify({ schema_version: 1, vaccines: [] }, null, 2)}\n`;
  await writeFile(created, body, { flag: force ? "w" : "wx" }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") throw new Error(`${LOCK_FILE} already exists; pass --force to replace it`);
    throw error;
  });
  return { created };
}

/** Re-runs one recorded sandbox run and compares its output digest with the recorded value. */
export async function replayEvidence(evidencePath: string): Promise<Outcome> {
  const file = resolve(evidencePath);
  const base = dirname(file);
  const recorded = fields(await readJson(file), "evidence", [
    "manifest", "adapter", "imageId", "seed", "applicability", "outputDigest",
  ]);
  const applicability = fields(recorded.applicability, "applicability", ["decision", "evidence"]);
  if (applicability.decision !== "YES") throw new Error("Replay requires an applicable YES decision");
  const reviewedEvidence = list(applicability.evidence, "applicability.evidence", 1, 24, (value, label) =>
    text(value, label, 2048));
  const manifest = parseManifest(await readJson(resolve(base, text(recorded.manifest, "manifest"))));
  const adapter = adapterRef(recorded.adapter, "adapter");
  const source = await readBounded(resolve(base, adapter.path), MAX_ADAPTER_BYTES);
  const imageId = digestOf(recorded.imageId, "imageId");
  const expectedOutputDigest = digestOf(recorded.outputDigest, "outputDigest");
  const seed = seedOf(recorded.seed) ?? 0;

  try {
    const run = await runIsolated({
      manifest,
      seed,
      imageId,
      reviewedAdapter: { source, digest: adapter.digest },
      applicability: { decision: "YES", evidence: reviewedEvidence },
    });
    const match = run.outputDigest === expectedOutputDigest;
    return {
      exitCode: match ? 0 : 1,
      output: {
        match,
        manifestDigest: digestJson(manifest),
        imageId,
        seed,
        status: run.result.status,
        expectedOutputDigest,
        outputDigest: run.outputDigest,
      },
    };
  } catch (error) {
    // The runner produced no evidence that matches the recording, so this is a failed reproduction.
    if (error instanceof SandboxError && (error.code === "RUN_FAILED" || error.code === "INVALID_OUTPUT")) {
      return {
        exitCode: 1,
        output: { match: false, manifestDigest: digestJson(manifest), imageId, seed, reason: error.code, expectedOutputDigest },
      };
    }
    throw error;
  }
}

/** Applies a reviewed patch to a detached worktree and verifies the frozen witness and target checks. */
export async function verifyRepairPlan(planPath: string): Promise<Outcome> {
  const file = resolve(planPath);
  const base = dirname(file);
  const plan = fields(await readJson(file), "plan", [
    "repository", "baseRevision", "patchPath", "expectedPatchDigest", "approvedPaths", "baselineImageId",
    "manifest", "adapter", "evidence", "seed", "buildCommand", "checks",
  ]);
  const repository = resolve(base, text(plan.repository, "repository"));
  const baseRevision = revisionOf(plan.baseRevision, "baseRevision");
  const patchPath = resolve(base, text(plan.patchPath, "patchPath"));
  const expectedPatchDigest = digestOf(plan.expectedPatchDigest, "expectedPatchDigest");
  const approvedPaths = list(plan.approvedPaths, "approvedPaths", 1, 64, (value, label) => text(value, label, 512));
  const baselineImageId = digestOf(plan.baselineImageId, "baselineImageId");
  const manifest = parseManifest(await readJson(resolve(base, text(plan.manifest, "manifest"))));
  const adapter = adapterRef(plan.adapter, "adapter");
  const source = await readBounded(resolve(base, adapter.path), MAX_ADAPTER_BYTES);
  const evidence = list(plan.evidence, "evidence", 1, 24, (value, label) => text(value, label, 2048));
  const seed = seedOf(plan.seed);
  const buildCommand = argvOf(plan.buildCommand, "buildCommand");
  const checks = list(plan.checks, "checks", 1, 16, (value, label) => {
    const check = fields(value, label, ["name", "command"]);
    return { name: text(check.name, `${label}.name`, 128), command: argvOf(check.command, `${label}.command`) };
  });
  await readBounded(patchPath, MAX_PATCH_BYTES);
  await verifyImageRevision(baselineImageId, baseRevision);

  try {
    const result = await verifyReviewedRepair({
      repository,
      baseRevision,
      patchPath,
      expectedPatchDigest,
      approvedPaths,
      baselineImageId,
      manifest,
      reviewedAdapter: { source, digest: adapter.digest },
      evidence,
      seed,
      buildRepairedImage: (worktree) => buildRepairedImage(buildCommand, worktree),
      runTargetChecks: (worktree) => runTargetChecks(checks, worktree),
    });
    return { exitCode: 0, output: { verified: true, ...result } };
  } catch (error) {
    if (!(error instanceof SandboxError)) throw error;
    return { exitCode: repairExitCode(error.code), output: { verified: false, code: error.code, reason: error.message } };
  }
}

/** Searches the reviewed mutation space, replaying each candidate against the target and corrected images. */
export async function evolvePlan(planPath: string): Promise<Outcome> {
  const file = resolve(planPath);
  const base = dirname(file);
  const plan = fields(await readJson(file), "plan", [
    "manifest", "adapter", "targetImageId", "correctedImageId", "reviewed", "options",
  ]);
  const manifestInput = await readJson(resolve(base, text(plan.manifest, "manifest")));
  const adapter = adapterRef(plan.adapter, "adapter");
  const source = await readBounded(resolve(base, adapter.path), MAX_ADAPTER_BYTES);
  const imageFor = {
    target: digestOf(plan.targetImageId, "targetImageId"),
    corrected: digestOf(plan.correctedImageId, "correctedImageId"),
  } as const;
  if (plan.reviewed === undefined) throw new Error("reviewed must hold the reviewed applicability and mutation assumptions");
  const options = evolutionOptions(plan.options);

  // Each image must carry the label of the revision it is replayed for, as `catizen check` requires.
  const verified = new Map<string, Promise<void>>();
  const replay: EvolutionReplay = async (request) => {
    const imageId = imageFor[request.revision.role];
    const key = `${imageId} ${request.revision.sha}`;
    let check = verified.get(key);
    if (check === undefined) {
      check = verifyImageRevision(imageId, request.revision.sha);
      verified.set(key, check);
    }
    await check;
    const run = await runIsolated({
      manifest: request.manifest,
      seed: request.seed,
      imageId,
      reviewedAdapter: { source, digest: adapter.digest },
      applicability: request.applicability,
    });
    return run.result;
  };

  const result = await evolveExperiment(manifestInput, plan.reviewed, replay, options);
  return { exitCode: 0, output: result };
}

type Check = { name: string; command: Argv };

async function buildRepairedImage(command: Argv, worktree: string): Promise<string> {
  const [program, ...args] = command;
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(program, args, {
      cwd: worktree, encoding: "utf8", timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES,
    }));
  } catch {
    throw new SandboxError("SETUP_FAILED", "The repair build command failed");
  }
  const imageId = stdout.trimEnd().split("\n").at(-1)?.trim() ?? "";
  if (!/^sha256:[0-9a-f]{64}$/.test(imageId)) {
    throw new SandboxError("SETUP_FAILED", "The repair build must print the image ID as its last stdout line");
  }
  return imageId;
}

async function runTargetChecks(checks: Check[], worktree: string): Promise<TargetCheckResult[]> {
  const results: TargetCheckResult[] = [];
  for (const check of checks) {
    const [program, ...args] = check.command;
    const command = check.command.join(" ");
    try {
      const { stdout } = await execFileAsync(program, args, {
        cwd: worktree, encoding: "utf8", timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES,
      });
      const summary = stdout.split("\n").filter((line) => /^ℹ (tests|pass|fail) /.test(line)).join("; ");
      results.push({ name: check.name, command, exitCode: 0, ...(summary ? { summary } : {}) });
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      results.push({ name: check.name, command, exitCode: typeof code === "number" ? code : 1 });
    }
  }
  return results;
}

async function verifyImageRevision(imageId: string, revision: string): Promise<void> {
  const { stdout } = await execFileAsync("docker", [
    "image", "inspect", "-f", `{{ index .Config.Labels "${REVISION_LABEL}" }}`, imageId,
  ], { encoding: "utf8", timeout: 10_000 });
  if (stdout.trim() !== revision) throw new Error("Reviewed image revision differs from the requested revision");
}

function repairExitCode(code: SandboxError["code"]): 1 | 2 | 3 {
  if (code === "RUN_FAILED") return 1;
  if (code === "SETUP_FAILED" || code === "CLEANUP_FAILED") return 3;
  return 2; // DENIED and INVALID_OUTPUT: the repair was not verified
}

function evolutionOptions(value: unknown): EvolutionOptions {
  if (value === undefined) return {};
  const input = fields(value, "options", [
    "seed", "repeats", "correctedRevision", "maxCandidates", "maxSteps", "budgetMs", "minimize",
  ]);
  const options: EvolutionOptions = {};
  if (input.seed !== undefined) options.seed = integerOf(input.seed, "options.seed");
  if (input.repeats !== undefined) options.repeats = integerOf(input.repeats, "options.repeats");
  if (input.correctedRevision !== undefined) options.correctedRevision = revisionOf(input.correctedRevision, "options.correctedRevision");
  if (input.maxCandidates !== undefined) options.maxCandidates = integerOf(input.maxCandidates, "options.maxCandidates");
  if (input.maxSteps !== undefined) options.maxSteps = integerOf(input.maxSteps, "options.maxSteps");
  if (input.budgetMs !== undefined) {
    if (typeof input.budgetMs !== "number") throw new Error("options.budgetMs must be a number");
    options.budgetMs = input.budgetMs;
  }
  if (input.minimize !== undefined) {
    if (typeof input.minimize !== "boolean") throw new Error("options.minimize must be a boolean");
    options.minimize = input.minimize;
  }
  return options;
}

async function readBounded(path: string, maxBytes: number): Promise<string> {
  const info = await stat(path);
  if (!info.isFile() || info.size > maxBytes) throw new Error(`Input must be a file of at most ${maxBytes} bytes: ${path}`);
  return readFile(path, "utf8");
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readBounded(path, MAX_PLAN_BYTES));
}

function fields(value: unknown, label: string, allowed: readonly string[]): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${label} must be a JSON object`);
  const unsupported = Object.keys(value).find((key) => !allowed.includes(key));
  if (unsupported !== undefined) throw new Error(`${label} has unsupported field "${unsupported}"`);
  return value as Fields;
}

function text(value: unknown, label: string, max = 4096): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    throw new Error(`${label} must be a non-empty string of at most ${max} characters`);
  }
  return value;
}

function digestOf(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value)) throw new Error(`${label} must be a sha256 digest`);
  return value;
}

function revisionOf(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{40}$/.test(value)) throw new Error(`${label} must be a 40-character commit SHA`);
  return value;
}

function integerOf(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error(`${label} must be a safe integer`);
  return value;
}

function seedOf(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const seed = integerOf(value, "seed");
  if (seed < 0) throw new Error("seed must be a nonnegative safe integer");
  return seed;
}

function adapterRef(value: unknown, label: string): { path: string; digest: string } {
  const adapter = fields(value, label, ["path", "digest"]);
  return { path: text(adapter.path, `${label}.path`), digest: digestOf(adapter.digest, `${label}.digest`) };
}

function argvOf(value: unknown, label: string): Argv {
  const parts = list(value, label, 1, 64, (entry, entryLabel) => text(entry, entryLabel));
  const [program, ...args] = parts;
  if (program === undefined) throw new Error(`${label} must name a program`);
  return [program, ...args];
}

function list<T>(value: unknown, label: string, min: number, max: number, item: (entry: unknown, label: string) => T): T[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    throw new Error(`${label} must be an array of ${min} to ${max} items`);
  }
  return value.map((entry, index) => item(entry, `${label}[${index}]`));
}
