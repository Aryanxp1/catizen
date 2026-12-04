import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { digestJson } from "@catizen/protocol";
import type { ApplicabilityCatizenOps } from "./fix-applicability.ts";
import {
  findTemplate,
  templateIdFor,
  type DeterministicTemplate,
  type EvidenceLevel,
  type RepairArtifact,
} from "./fix-artifacts.ts";
import { findRepairTemplate, type TemplateApplication } from "./repair-templates.ts";

export type ExecutionPath =
  | "EXACT_VERIFIED_REUSE"
  | "TRANSFERABLE_ADAPT"
  | "UNCERTAIN_EVIDENCE"
  | "NO_MATCH_FALLBACK";

export type FrontierTokensNeeded = "zero" | "minimal" | "normal";

export type ExecutionPathInput = {
  applicability: ApplicabilityCatizenOps;
  confidence: number;
  hasCachedAdapter: boolean;
  hasDeterministicTemplate: boolean;
  evidenceLevel: EvidenceLevel;
};

export function selectExecutionPath(
  input: ExecutionPathInput,
): { path: ExecutionPath; frontierTokensNeeded: FrontierTokensNeeded; reason: string } {
  if (input.applicability === "NOT_APPLICABLE") {
    return {
      path: "NO_MATCH_FALLBACK",
      frontierTokensNeeded: "normal",
      reason: "Candidate was contradicted by the applicability check.",
    };
  }

  const qualified =
    input.evidenceLevel === "independently-verified" || input.evidenceLevel === "vaccine-qualified";

  if (
    input.applicability === "APPLICABLE" &&
    input.hasCachedAdapter &&
    qualified &&
    input.confidence >= 0.8
  ) {
    return {
      path: "EXACT_VERIFIED_REUSE",
      frontierTokensNeeded: "zero",
      reason: "Cached adapter and qualified evidence match the current source hashes.",
    };
  }

  if (
    input.applicability === "APPLICABLE" &&
    input.confidence >= 0.6 &&
    (input.hasDeterministicTemplate || input.hasCachedAdapter)
  ) {
    return {
      path: "TRANSFERABLE_ADAPT",
      frontierTokensNeeded: "minimal",
      reason: "Applicable mechanism has a deterministic template or cached adapter to adapt.",
    };
  }

  if (
    input.applicability === "UNKNOWN" ||
    (input.applicability === "APPLICABLE" && input.confidence >= 0.5)
  ) {
    return {
      path: "UNCERTAIN_EVIDENCE",
      frontierTokensNeeded: "minimal",
      reason: "Mechanism is plausible but evidence or applicability is not strong enough for reuse.",
    };
  }

  return {
    path: "NO_MATCH_FALLBACK",
    frontierTokensNeeded: "normal",
    reason: "No applicable mechanism, adapter, or template was found.",
  };
}

export function matchDeterministicTemplate(artifact: RepairArtifact): DeterministicTemplate | undefined {
  const payload = artifact.artifact;
  if (!payload) return undefined;
  const explicit = payload.repairPlan.templateId ? findTemplate(payload.repairPlan.templateId) : undefined;
  if (explicit) return explicit;
  const derived = templateIdFor(payload.failureFamily, payload.mechanism);
  return derived ? findTemplate(derived) : undefined;
}

export function renderRepairGuidance(
  templateId: string,
  target: { symbol?: string; file?: string },
): string {
  const template = findTemplate(templateId);
  if (!template) throw new Error(`Unknown repair template: ${templateId}`);
  const symbol = target.symbol ?? "the target symbol";
  const file = target.file ?? "the target file";
  return template.guidance.replace(/\{symbol\}/g, symbol).replace(/\{file\}/g, file);
}

export type DeterministicRepairResult = TemplateApplication & {
  path?: ExecutionPath;
  frontierTokensNeeded?: FrontierTokensNeeded;
  rollbackApplied?: boolean;
};

export async function tryDeterministicRepair(options: {
  templateId: string;
  source: string;
  filePath: string;
  dryRun?: boolean;
  reproduce?: () => Promise<boolean>;
  verify?: (patchedSource: string) => Promise<boolean>;
}): Promise<DeterministicRepairResult> {
  const template = findRepairTemplate(options.templateId);
  if (!template) return { applied: false, reason: "Unknown deterministic template.", templateId: options.templateId, templateVersion: "1.0.0" };
  const patch = template.applyDeterministic(options.source, options.filePath);
  if (!patch.applied || !patch.patchedSource) return patch;
  const reproduce = await options.reproduce?.() ?? false;
  if (!reproduce) return { ...patch, applied: false, patchedSource: undefined, reason: "Regression reproduction did not pass before applying the template." };
  if (options.dryRun !== false) return { ...patch, path: "TRANSFERABLE_ADAPT", frontierTokensNeeded: "minimal" };
  if (!options.verify) return { ...patch, applied: false, patchedSource: undefined, reason: "A verification callback is required before applying a repair." };

  const file = resolve(options.filePath);
  const original = readFileSync(file, "utf8");
  if (original !== options.source) return { ...patch, applied: false, patchedSource: undefined, reason: "Target changed after template precondition check." };
  writeFileSync(file, patch.patchedSource, "utf8");
  try {
    if (options.verify && !await options.verify(patch.patchedSource)) throw new Error("Patched source failed verification.");
  } catch (error) {
    writeFileSync(file, original, "utf8");
    return { ...patch, applied: false, patchedSource: undefined, rollbackApplied: true, reason: error instanceof Error ? error.message : "Verification failed; original source restored." };
  }
  return { ...patch, path: "EXACT_VERIFIED_REUSE", frontierTokensNeeded: "zero" };
}

export type AdapterRecord = {
  artifactDigest: string;
  repoPath: string;
  targetFiles: string[];
  adapterSource: string;
  adapterDigest: string;
  verifiedAt: string;
  sourceHashes: Record<string, string>;
  evidenceLevel: EvidenceLevel;
  rollbackPatch?: string;
};

export type AdapterInput = Omit<AdapterRecord, "verifiedAt" | "repoPath"> & {
  repoPath?: string;
  verifiedAt?: string;
};

export type AdapterCacheOptions = {
  directory?: string;
  repoPath?: string;
  repoFingerprint?: string;
};

type CacheState = {
  version: 1;
  records: Record<string, AdapterRecord>;
};

export class AdapterCache {
  readonly path: string;
  readonly repoFingerprint: string;
  private readonly repoPath: string;

  constructor(options: AdapterCacheOptions | string = {}) {
    const settings = typeof options === "string" ? { directory: options } : options;
    this.repoPath = resolve(settings.repoPath ?? process.cwd());
    this.path = settings.directory
      ? join(resolve(settings.directory), "adapters.json")
      : join(this.repoPath, ".catizen", "adapters.json");
    this.repoFingerprint = settings.repoFingerprint ?? digestJson({ repoPath: this.repoPath });
  }

  private key(artifactDigest: string): string {
    return `${this.repoFingerprint}:${artifactDigest}`;
  }

  private readState(): CacheState {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        (parsed as { version?: unknown }).version === 1 &&
        typeof (parsed as { records?: unknown }).records === "object" &&
        (parsed as { records?: unknown }).records !== null
      ) {
        return parsed as CacheState;
      }
    } catch {
      // A missing or corrupt cache file is treated as an empty cache.
    }
    return { version: 1, records: {} };
  }

  private writeState(state: CacheState): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
    renameSync(temporary, this.path);
    chmodSync(this.path, 0o600);
  }

  /** Returns the stored record without validating source hashes. */
  peek(artifactDigest: string): AdapterRecord | undefined {
    return this.readState().records[this.key(artifactDigest)];
  }

  getValidAdapter(
    artifactDigest: string,
    currentFileHashes: Record<string, string>,
  ): AdapterRecord | undefined {
    const state = this.readState();
    const key = this.key(artifactDigest);
    const record = state.records[key];
    if (!record) return undefined;

    const valid = Object.entries(record.sourceHashes).every(
      ([file, hash]) => currentFileHashes[file] === hash,
    );

    if (!valid) {
      delete state.records[key];
      this.writeState(state);
      return undefined;
    }
    return record;
  }

  putAdapter(input: AdapterInput): AdapterRecord {
    const record: AdapterRecord = {
      ...input,
      repoPath: input.repoPath ?? this.repoPath,
      verifiedAt: input.verifiedAt ?? new Date().toISOString(),
    };
    const state = this.readState();
    state.records[this.key(record.artifactDigest)] = record;
    this.writeState(state);
    return record;
  }

  revokeArtifact(artifactDigest: string): boolean {
    const state = this.readState();
    let removed = false;
    for (const [key, record] of Object.entries(state.records)) {
      if (record.artifactDigest === artifactDigest) {
        delete state.records[key];
        removed = true;
      }
    }
    if (removed) this.writeState(state);
    return removed;
  }
}

export type IsolatedRegressionOptions = {
  cwd: string;
  command: string[];
  timeoutMs?: number;
  readOnlyTestPaths?: string[];
};

export type IsolatedRegressionResult = {
  passed: boolean;
  exitCode: number | null;
  durationMs: number;
  outputDigest: string;
  testIntegrityOk: boolean;
  stdoutTail: string;
  stderrTail: string;
};

const TAIL_LIMIT = 2000;

function sha256(value: string | Buffer): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function cleanEnvironment(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (/^AWS_/i.test(key)) continue;
    // A parent test runner's context makes nested `node --test` report upstream and exit 0 regardless of failures.
    if (key === "NODE_TEST_CONTEXT" || key === "NODE_OPTIONS") continue;
    if (/(?:^|_)(?:TOKEN|KEY|SECRET|PASSWORD|CREDENTIALS?)$/i.test(key)) continue;
    env[key] = value;
  }
  if (!env.PATH) env.PATH = "/usr/local/bin:/usr/bin:/bin";
  return env;
}

function hashPath(file: string): string | undefined {
  try {
    return sha256(readFileSync(file));
  } catch {
    return undefined;
  }
}

function hashPaths(paths: readonly string[]): Map<string, string> | undefined {
  const hashes = new Map<string, string>();
  for (const path of paths) {
    const hash = hashPath(path);
    if (hash === undefined) return undefined;
    hashes.set(path, hash);
  }
  return hashes;
}

function tail(value: string): string {
  return value.length <= TAIL_LIMIT ? value : value.slice(value.length - TAIL_LIMIT);
}

export function runIsolatedRegressionCheck(
  options: IsolatedRegressionOptions,
): Promise<IsolatedRegressionResult> {
  const [file, ...args] = options.command;
  if (!file) return Promise.reject(new Error("A command is required"));

  const readOnlyPaths = options.readOnlyTestPaths ?? [];
  const before = hashPaths(readOnlyPaths);
  const started = Date.now();

  return new Promise((resolvePromise) => {
    execFile(
      file,
      args,
      {
        cwd: options.cwd,
        env: cleanEnvironment(),
        timeout: options.timeoutMs ?? 15_000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8",
        shell: false,
      },
      (error, stdout, stderr) => {
        const durationMs = Date.now() - started;
        const after = hashPaths(readOnlyPaths);
        const testIntegrityOk =
          before !== undefined &&
          after !== undefined &&
          readOnlyPaths.every(path => before.get(path) === after.get(path));

        const rawCode = (error as NodeJS.ErrnoException | null)?.code;
        const exitCode = typeof rawCode === "number" ? rawCode : error ? null : 0;
        const stdoutText = typeof stdout === "string" ? stdout : String(stdout);
        const stderrText = typeof stderr === "string" ? stderr : String(stderr);

        resolvePromise({
          passed: exitCode === 0 && testIntegrityOk,
          exitCode,
          durationMs,
          outputDigest: sha256(`${stdoutText}\n${stderrText}`),
          testIntegrityOk,
          stdoutTail: tail(stdoutText),
          stderrTail: tail(stderrText),
        });
      },
    );
  });
}
