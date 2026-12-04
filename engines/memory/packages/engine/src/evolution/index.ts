import { digestJson, parseManifest } from "@catizen/protocol";
import type { Argument, Step, VaccineManifest } from "@catizen/protocol";
import type { ExperimentResult, ScheduleEvidence } from "@catizen/runner";

/**
 * Bounded, deterministic experiment evolution. The caller supplies a typed
 * replay port; this module never imports or evaluates candidate code.
 */
export const EVOLUTION_LIMITS = {
  maxCandidates: 12,
  maxSteps: 20,
  minRepeats: 3,
} as const;

export type MutationKind = VaccineManifest["mutations"][number]["kind"];
export type EvolutionRole = "target" | "corrected";
export type InsertMutationKind = "insert_rejection" | "insert_retry" | "insert_cancel";

export interface ReviewedApplicability {
  decision: "YES";
  evidence: readonly string[];
}

export type ReviewedMutationAssumption =
  | { kind: "reorder"; max_variants: number }
  | {
      kind: "vary_input";
      max_variants: number;
      step: string;
      alternatives: readonly (readonly Argument[])[];
    }
  | {
      kind: InsertMutationKind;
      max_variants: number;
      steps: readonly Step[];
      before?: string;
    };

export interface ReviewedEvolutionInput {
  applicability: ReviewedApplicability;
  mutations: readonly ReviewedMutationAssumption[];
}

export interface EvolutionReplayRequest {
  readonly manifest: VaccineManifest;
  readonly manifestDigest: string;
  readonly applicability: ReviewedApplicability;
  readonly revision: { readonly role: EvolutionRole; readonly sha: string };
  readonly repeat: number;
  readonly seed: number;
}

/** A typed, injected replay port. It must execute only the supplied manifest. */
export type EvolutionReplay = (request: EvolutionReplayRequest) => Promise<ExperimentResult>;

export interface EvolutionOptions {
  seed?: number;
  /** Deterministic demo failures must be repeated at least three times. */
  repeats?: number;
  correctedRevision?: string;
  maxCandidates?: number;
  maxSteps?: number;
  budgetMs?: number;
  /** Greedily minimize a confirmed witness while preserving target/corrected outcomes. */
  minimize?: boolean;
  now?: () => number;
}

export type CandidateStatus =
  | "confirmed"
  | "duplicate"
  | "no_violation"
  | "unconfirmed"
  | "inconclusive"
  | "error"
  | "skipped";

export interface EvolutionCandidate {
  index: number;
  kind: MutationKind;
  description: string;
  manifest: VaccineManifest;
  manifestDigest: string;
  scheduleDigest: string;
  witnessSignature?: string;
  status: CandidateStatus;
  reason?: string;
  targetRuns: ExperimentResult[];
  correctedRuns: ExperimentResult[];
  minimized: boolean;
}

export interface EvolutionResult {
  parentDigest: string;
  status: "CONFIRMED" | "NO_DISCOVERY" | "INCONCLUSIVE";
  reason?: string;
  limits: {
    maxCandidates: number;
    maxSteps: number;
    repeats: number;
    budgetMs: number;
  };
  baseline?: { witnessSignature: string; result: ExperimentResult };
  candidates: EvolutionCandidate[];
  derivatives: EvolutionCandidate[];
}

export type EvolutionErrorCode =
  | "INVALID_REVIEW"
  | "INVALID_OPTIONS"
  | "LIMIT_EXCEEDED"
  | "MISSING_CORRECTED_REVISION"
  | "INVALID_REPLAY"
  | "REPLAY_FAILED";

export class EvolutionError extends Error {
  readonly code: EvolutionErrorCode;

  constructor(code: EvolutionErrorCode, message: string) {
    super(message);
    this.name = "EvolutionError";
    this.code = code;
  }
}

interface CandidateSpec {
  kind: MutationKind;
  description: string;
  steps: Step[];
}

interface CandidateVariant {
  description: string;
  steps: Step[];
}

interface ResolvedOptions {
  seed: number;
  repeats: number;
  maxCandidates: number;
  maxSteps: number;
  budgetMs: number;
  minimize: boolean;
  now: () => number;
}

type RepeatSuccess = { ok: true; signature: string; runs: ExperimentResult[] };
type RepeatFailure = {
  ok: false;
  kind: "no_violation" | "unconfirmed" | "inconclusive" | "error";
  reason: string;
  runs: ExperimentResult[];
};

/**
 * Enumerate deterministic variants declared by the parent, replay them against
 * the target and the corrected revision, and return only distinct confirmed
 * witnesses. The parent contract, oracle and controls are never mutated.
 */
export async function evolveExperiment(
  input: unknown,
  reviewedInput: unknown,
  replay: EvolutionReplay,
  options: EvolutionOptions = {},
): Promise<EvolutionResult> {
  const parent = parseManifest(input);
  const reviewed = validateReviewed(parent, reviewedInput);
  const resolved = resolveOptions(options);
  assertScheduleLimits(parent, resolved.maxSteps);

  const parentDigest = digestJson(parent);
  const targetSha = parent.provenance.buggy_sha;
  const correctedSha = options.correctedRevision ?? parent.provenance.fixed_sha;
  if (correctedSha === undefined || !/^[0-9a-f]{40}$/.test(correctedSha) || correctedSha === targetSha) {
    throw new EvolutionError(
      "MISSING_CORRECTED_REVISION",
      "Evolution requires a distinct corrected or repaired revision",
    );
  }

  const specs = generateCandidates(parent, reviewed, parentDigest, resolved);
  const result: EvolutionResult = {
    parentDigest,
    status: "NO_DISCOVERY",
    limits: {
      maxCandidates: resolved.maxCandidates,
      maxSteps: resolved.maxSteps,
      repeats: resolved.repeats,
      budgetMs: resolved.budgetMs,
    },
    candidates: [],
    derivatives: [],
  };
  if (specs.length === 0) {
    result.reason = "NO_MUTATION_CANDIDATES";
    return result;
  }

  const started = resolved.now();
  const elapsed = () => resolved.now() - started > resolved.budgetMs;
  const scheduleKeys = new Set<string>([scheduleDigest(parent)]);
  const seenWitnesses = new Set<string>();
  const distinctWitnesses = new Set<string>();

  const baseline = await replayResult(
    replay, parent, parentDigest, reviewed.applicability, "target", targetSha, 0, resolved.seed,
  );
  if (baseline.status === "FAIL") {
    const witnessSignature = witnessSignatureOf(parent, baseline);
    seenWitnesses.add(witnessSignature);
    distinctWitnesses.add(witnessSignature);
    result.baseline = { witnessSignature, result: baseline };
  }

  let hadError = false;
  let hadInconclusive = false;
  let skipped = 0;

  for (const [index, spec] of specs.entries()) {
    const candidate = buildCandidate(parent, spec.steps, parentDigest, resolved.maxSteps);
    if (candidate === undefined) {
      hadError = true;
      result.candidates.push(errorCandidate(index, spec, parent, parentDigest));
      continue;
    }
    if (elapsed()) {
      skipped++;
      result.candidates.push(skippedCandidate(index, spec, candidate, digestJson(candidate)));
      continue;
    }

    const digest = digestJson(candidate);
    const currentSchedule = scheduleDigest(candidate);
    if (scheduleKeys.has(currentSchedule)) {
      result.candidates.push(duplicateCandidate(index, spec, candidate, digest, currentSchedule, "DUPLICATE_SCHEDULE"));
      continue;
    }
    scheduleKeys.add(currentSchedule);

    const target = await runRepeats(
      replay, candidate, digest, reviewed.applicability, "target", targetSha, resolved.seed, resolved.repeats, "FAIL",
    );
    if (!target.ok) {
      hadError ||= target.kind === "error";
      hadInconclusive ||= target.kind === "inconclusive";
      result.candidates.push(failedCandidate(index, spec, candidate, digest, currentSchedule, target));
      continue;
    }

    if (seenWitnesses.has(target.signature)) {
      result.candidates.push(duplicateCandidate(
        index, spec, candidate, digest, currentSchedule, "DUPLICATE_WITNESS", target.signature, target.runs,
      ));
      continue;
    }
    seenWitnesses.add(target.signature);

    const corrected = await runRepeats(
      replay, candidate, digest, reviewed.applicability, "corrected", correctedSha, resolved.seed,
      resolved.repeats, "PASS",
    );
    if (!corrected.ok) {
      hadError ||= corrected.kind === "error";
      hadInconclusive ||= corrected.kind === "inconclusive";
      result.candidates.push(failedCandidate(
        index, spec, candidate, digest, currentSchedule, corrected, target.runs, target.signature,
      ));
      continue;
    }

    let confirmedManifest = candidate;
    let confirmedTarget = target;
    let confirmedCorrected = corrected;
    let minimized = false;
    if (resolved.minimize) {
      const reduced = await minimizeCandidate(
        parent, candidate, digest, target, distinctWitnesses, replay, reviewed.applicability,
        targetSha, correctedSha, resolved,
      );
      if (reduced !== undefined) {
        confirmedManifest = reduced.manifest;
        confirmedTarget = reduced.target;
        confirmedCorrected = reduced.corrected;
        minimized = true;
      }
    }

    const confirmedDigest = digestJson(confirmedManifest);
    const confirmedSchedule = scheduleDigest(confirmedManifest);
    const confirmed: EvolutionCandidate = {
      index,
      kind: spec.kind,
      description: minimized ? `${spec.description} (minimized)` : spec.description,
      manifest: confirmedManifest,
      manifestDigest: confirmedDigest,
      scheduleDigest: confirmedSchedule,
      witnessSignature: confirmedTarget.signature,
      status: "confirmed",
      targetRuns: confirmedTarget.runs,
      correctedRuns: confirmedCorrected.runs,
      minimized,
    };
    scheduleKeys.add(confirmedSchedule);
    distinctWitnesses.add(confirmedTarget.signature);
    seenWitnesses.add(confirmedTarget.signature);
    result.candidates.push(confirmed);
    result.derivatives.push(confirmed);
  }

  if (result.derivatives.length > 0) {
    result.status = "CONFIRMED";
  } else if (hadError || hadInconclusive || skipped > 0) {
    result.status = "INCONCLUSIVE";
    if (skipped > 0) result.reason = "BUDGET_EXHAUSTED";
  } else {
    result.status = "NO_DISCOVERY";
  }
  return result;
}

function validateReviewed(parent: VaccineManifest, value: unknown): ReviewedEvolutionInput {
  if (!isRecord(value)) {
    throw new EvolutionError("INVALID_REVIEW", "Reviewed evolution input must be an object");
  }
  const applicability = value.applicability;
  if (!isRecord(applicability) || applicability.decision !== "YES") {
    throw new EvolutionError("INVALID_REVIEW", "Reviewed applicability must be an explicit YES decision");
  }
  if (!Array.isArray(applicability.evidence) || applicability.evidence.length === 0 ||
      applicability.evidence.some((entry) => typeof entry !== "string" || entry.trim().length === 0)) {
    throw new EvolutionError("INVALID_REVIEW", "Reviewed applicability evidence must be non-empty strings");
  }
  const evidence = applicability.evidence as string[];
  if (new Set(evidence).size !== evidence.length) {
    throw new EvolutionError("INVALID_REVIEW", "Reviewed applicability evidence must be unique");
  }

  if (!Array.isArray(value.mutations)) {
    throw new EvolutionError("INVALID_REVIEW", "Reviewed mutation assumptions must be an array");
  }
  if (value.mutations.length !== parent.mutations.length) {
    throw new EvolutionError(
      "INVALID_REVIEW",
      "Reviewed mutation assumptions must exactly match the manifest mutation declarations",
    );
  }
  const mutations: ReviewedMutationAssumption[] = [];
  for (const [index, declaration] of parent.mutations.entries()) {
    mutations.push(validateAssumption(declaration, value.mutations[index], parent, index));
  }
  return {
    applicability: { decision: "YES", evidence: [...evidence] },
    mutations,
  };
}

function validateAssumption(
  declaration: VaccineManifest["mutations"][number],
  value: unknown,
  parent: VaccineManifest,
  index: number,
): ReviewedMutationAssumption {
  if (!isRecord(value)) {
    throw new EvolutionError("INVALID_REVIEW", `Mutation assumption ${index} must be an object`);
  }
  if (value.kind !== declaration.kind || value.max_variants !== declaration.max_variants) {
    throw new EvolutionError(
      "INVALID_REVIEW",
      `Mutation assumption ${index} must exactly match kind and max_variants`,
    );
  }
  const kind = declaration.kind;
  if (kind === "reorder") {
    rejectUnknownKeys(value, ["kind", "max_variants"], index);
    return { kind, max_variants: declaration.max_variants };
  }
  if (kind === "vary_input") {
    rejectUnknownKeys(value, ["kind", "max_variants", "step", "alternatives"], index);
    const stepId = value.step;
    const target = typeof stepId === "string"
      ? parent.experiment.find((step) => step.id === stepId)
      : undefined;
    if (target === undefined) {
      throw new EvolutionError("INVALID_REVIEW", `Mutation assumption ${index} names an unknown step`);
    }
    const alternatives = value.alternatives;
    if (!Array.isArray(alternatives) || alternatives.length === 0 ||
        alternatives.length > declaration.max_variants) {
      throw new EvolutionError(
        "INVALID_REVIEW",
        `Mutation assumption ${index} must provide 1..${declaration.max_variants} reviewed alternatives`,
      );
    }
    for (const alternative of alternatives) {
      if (!Array.isArray(alternative) || alternative.length !== target.args.length) {
        throw new EvolutionError("INVALID_REVIEW", `Mutation assumption ${index} has a malformed alternative`);
      }
    }
    return {
      kind,
      max_variants: declaration.max_variants,
      step: target.id,
      alternatives: alternatives as Argument[][],
    };
  }

  rejectUnknownKeys(value, ["kind", "max_variants", "steps", "before"], index);
  const steps = value.steps;
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > declaration.max_variants) {
    throw new EvolutionError(
      "INVALID_REVIEW",
      `Mutation assumption ${index} must provide 1..${declaration.max_variants} reviewed steps`,
    );
  }
  const before = value.before;
  if (before !== undefined && (typeof before !== "string" ||
      !parent.experiment.some((step) => step.id === before))) {
    throw new EvolutionError("INVALID_REVIEW", `Mutation assumption ${index} has an unknown insertion point`);
  }
  const reviewedSteps: Step[] = [];
  for (const step of steps) {
    if (!isRecord(step) || typeof step.id !== "string" || typeof step.op !== "string" ||
        !Array.isArray(step.args)) {
      throw new EvolutionError("INVALID_REVIEW", `Mutation assumption ${index} has a malformed step`);
    }
    if (parent.experiment.some((existing) => existing.id === step.id)) {
      throw new EvolutionError("INVALID_REVIEW", `Mutation assumption ${index} reuses an existing step id`);
    }
    reviewedSteps.push(step as Step);
  }
  return {
    kind,
    max_variants: declaration.max_variants,
    steps: reviewedSteps,
    ...(before === undefined ? {} : { before }),
  };
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: readonly string[], index: number): void {
  const keys = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!keys.has(key)) {
      throw new EvolutionError("INVALID_REVIEW", `Mutation assumption ${index} has an unexpected key: ${key}`);
    }
  }
}

function resolveOptions(options: EvolutionOptions): ResolvedOptions {
  const seed = options.seed ?? 0;
  if (!Number.isSafeInteger(seed) || seed < 0) {
    throw new EvolutionError("INVALID_OPTIONS", "Seed must be a nonnegative safe integer");
  }
  const repeats = options.repeats ?? EVOLUTION_LIMITS.minRepeats;
  if (!Number.isSafeInteger(repeats) || repeats < EVOLUTION_LIMITS.minRepeats || repeats > 20) {
    throw new EvolutionError("INVALID_OPTIONS", "Repeats must be an integer between 3 and 20");
  }
  const maxCandidates = options.maxCandidates ?? EVOLUTION_LIMITS.maxCandidates;
  if (!Number.isSafeInteger(maxCandidates) || maxCandidates < 1 ||
      maxCandidates > EVOLUTION_LIMITS.maxCandidates) {
    throw new EvolutionError("INVALID_OPTIONS", "maxCandidates must be between 1 and 12");
  }
  const maxSteps = options.maxSteps ?? EVOLUTION_LIMITS.maxSteps;
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1 || maxSteps > EVOLUTION_LIMITS.maxSteps) {
    throw new EvolutionError("INVALID_OPTIONS", "maxSteps must be between 1 and 20");
  }
  const budgetMs = options.budgetMs ?? 30_000;
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) {
    throw new EvolutionError("INVALID_OPTIONS", "budgetMs must be a positive number");
  }
  return {
    seed,
    repeats,
    maxCandidates,
    maxSteps,
    budgetMs,
    minimize: options.minimize ?? true,
    now: options.now ?? Date.now,
  };
}

function assertScheduleLimits(manifest: VaccineManifest, maxSteps: number): void {
  const schedules = [manifest.experiment, ...manifest.controls.map((control) => control.experiment)];
  for (const schedule of schedules) {
    if (schedule.length > maxSteps) {
      throw new EvolutionError(
        "LIMIT_EXCEEDED",
        `The frozen parent schedule exceeds the ${maxSteps}-step evolution limit`,
      );
    }
  }
}

function generateCandidates(
  parent: VaccineManifest,
  reviewed: ReviewedEvolutionInput,
  parentDigest: string,
  options: ResolvedOptions,
): CandidateSpec[] {
  const specs: CandidateSpec[] = [];
  for (const assumption of reviewed.mutations) {
    for (const variant of variantsFor(parent, assumption, parentDigest, options.maxSteps)) {
      if (specs.length >= options.maxCandidates) return specs;
      specs.push({ kind: assumption.kind, description: variant.description, steps: variant.steps });
    }
  }
  return specs;
}

function variantsFor(
  parent: VaccineManifest,
  assumption: ReviewedMutationAssumption,
  parentDigest: string,
  maxSteps: number,
): CandidateVariant[] {
  const base = parent.experiment;
  if (assumption.kind === "reorder") {
    const variants: CandidateVariant[] = [];
    const parentSchedule = digestJson(base);
    for (let index = 0; index + 1 < base.length && variants.length < assumption.max_variants; index++) {
      const next = base.map((step) => ({ ...step, args: [...step.args] }));
      const left = next[index];
      const right = next[index + 1];
      if (left === undefined || right === undefined) continue;
      next[index] = right;
      next[index + 1] = left;
      if (digestJson(next) === parentSchedule) continue;
      const candidate = buildCandidate(parent, next, parentDigest, maxSteps);
      if (candidate !== undefined) {
        variants.push({ description: `reorder steps ${index + 1} and ${index + 2}`, steps: candidate.experiment });
      }
    }
    return variants;
  }

  if (assumption.kind === "vary_input") {
    const variants: CandidateVariant[] = [];
    const index = base.findIndex((step) => step.id === assumption.step);
    if (index < 0) return variants;
    for (const [alternativeIndex, args] of assumption.alternatives.entries()) {
      const next = base.map((step, stepIndex) =>
        stepIndex === index ? { ...step, args: [...args] } : step);
      const candidate = buildCandidate(parent, next, parentDigest, maxSteps);
      if (candidate !== undefined) {
        variants.push({
          description: `vary ${assumption.step} with alternative ${alternativeIndex + 1}`,
          steps: candidate.experiment,
        });
      }
    }
    return variants;
  }

  const variants: CandidateVariant[] = [];
  const insertionPoint = assumption.before === undefined
    ? base.length
    : base.findIndex((step) => step.id === assumption.before);
  if (insertionPoint < 0) return variants;
  for (const step of assumption.steps) {
    const next = [...base.slice(0, insertionPoint), step, ...base.slice(insertionPoint)];
    const candidate = buildCandidate(parent, next, parentDigest, maxSteps);
    if (candidate !== undefined) {
      variants.push({
        description: `insert ${assumption.kind} step ${step.id}`,
        steps: candidate.experiment,
      });
    }
  }
  return variants;
}

function buildCandidate(
  parent: VaccineManifest,
  steps: readonly Step[],
  parentDigest: string,
  maxSteps: number,
): VaccineManifest | undefined {
  if (steps.length > maxSteps) return undefined;
  try {
    const candidate = parseManifest({ ...parent, experiment: steps, parent_digest: parentDigest });
    if (digestJson(frozenFields(parent)) !== digestJson(frozenFields(candidate))) return undefined;
    return candidate;
  } catch {
    return undefined;
  }
}

function frozenFields(manifest: VaccineManifest) {
  return {
    schema_version: manifest.schema_version,
    id: manifest.id,
    version: manifest.version,
    title: manifest.title,
    failure_family: manifest.failure_family,
    contract: manifest.contract,
    prerequisites: manifest.prerequisites,
    exclusions: manifest.exclusions,
    operations: manifest.operations,
    oracle: manifest.oracle,
    controls: manifest.controls,
    mutations: manifest.mutations,
    limits: manifest.limits,
    provenance: manifest.provenance,
  };
}

async function replayResult(
  replay: EvolutionReplay,
  manifest: VaccineManifest,
  manifestDigest: string,
  applicability: ReviewedApplicability,
  role: EvolutionRole,
  sha: string,
  repeat: number,
  seed: number,
): Promise<ExperimentResult> {
  let result: ExperimentResult;
  try {
    result = await replay({
      manifest,
      manifestDigest,
      applicability,
      revision: { role, sha },
      repeat,
      seed,
    });
  } catch (error) {
    throw new EvolutionError("REPLAY_FAILED", `Replay failed: ${errorMessage(error)}`);
  }
  validateResult(manifest, manifestDigest, seed, result);
  return result;
}

function validateResult(
  manifest: VaccineManifest,
  manifestDigest: string,
  seed: number,
  result: ExperimentResult,
): void {
  if (!isRecord(result)) {
    throw new EvolutionError("INVALID_REPLAY", "Replay returned a malformed result");
  }
  if (result.manifestDigest !== manifestDigest) {
    throw new EvolutionError("INVALID_REPLAY", "Replay returned a different manifest digest");
  }
  if (result.seed !== seed) {
    throw new EvolutionError("INVALID_REPLAY", "Replay returned a different seed");
  }
  if (!Array.isArray(result.controls) || result.controls.length > manifest.controls.length) {
    throw new EvolutionError("INVALID_REPLAY", "Replay returned malformed control evidence");
  }
  if (result.status !== "PASS" && result.status !== "FAIL") return;
  if (result.controls.length !== manifest.controls.length) {
    throw new EvolutionError("INVALID_REPLAY", "Replay omitted a control");
  }
  for (const [index, evidence] of result.controls.entries()) {
    const control = manifest.controls[index];
    if (control === undefined || !controlPassed(evidence, control.id)) {
      throw new EvolutionError("INVALID_REPLAY", "Replay control evidence did not pass");
    }
  }
  const experiment = result.experiment;
  if (experiment === undefined || experiment.id !== "experiment" || experiment.assertion === undefined) {
    throw new EvolutionError("INVALID_REPLAY", "Replay omitted the experiment assertion");
  }
  if (experiment.assertion.holds !== (result.status === "PASS")) {
    throw new EvolutionError("INVALID_REPLAY", "Replay assertion contradicts its status");
  }
  if (!Array.isArray(experiment.trace) || experiment.trace.length > manifest.experiment.length) {
    throw new EvolutionError("INVALID_REPLAY", "Replay returned an oversized trace");
  }
}

function controlPassed(evidence: ScheduleEvidence | undefined, id: string): boolean {
  return evidence !== undefined && evidence.id === id && evidence.assertion?.holds === true;
}

async function runRepeats(
  replay: EvolutionReplay,
  manifest: VaccineManifest,
  manifestDigest: string,
  applicability: ReviewedApplicability,
  role: EvolutionRole,
  sha: string,
  seed: number,
  repeats: number,
  expected: "FAIL" | "PASS",
): Promise<RepeatSuccess | RepeatFailure> {
  const runs: ExperimentResult[] = [];
  let signature: string | undefined;
  for (let repeat = 0; repeat < repeats; repeat++) {
    let result: ExperimentResult;
    try {
      result = await replayResult(replay, manifest, manifestDigest, applicability, role, sha, repeat, seed);
    } catch (error) {
      return {
        ok: false,
        kind: "error",
        reason: error instanceof EvolutionError ? error.code : "REPLAY_FAILED",
        runs,
      };
    }
    runs.push(result);
    if (expected === "FAIL" && result.status === "PASS") {
      return { ok: false, kind: "no_violation", reason: "TARGET_PASSED", runs };
    }
    if (expected === "PASS" && result.status === "FAIL") {
      return { ok: false, kind: "unconfirmed", reason: "CORRECTED_FAILED", runs };
    }
    if (result.status !== expected) {
      return { ok: false, kind: "inconclusive", reason: `UNEXPECTED_${result.status}`, runs };
    }
    const current = witnessSignatureOf(manifest, result);
    if (signature === undefined) {
      signature = current;
    } else if (signature !== current) {
      return { ok: false, kind: "unconfirmed", reason: "NONDETERMINISTIC_WITNESS", runs };
    }
  }
  return { ok: true, signature: signature ?? "", runs };
}

async function minimizeCandidate(
  parent: VaccineManifest,
  candidate: VaccineManifest,
  candidateDigest: string,
  target: RepeatSuccess,
  distinctWitnesses: ReadonlySet<string>,
  replay: EvolutionReplay,
  applicability: ReviewedApplicability,
  targetSha: string,
  correctedSha: string,
  options: ResolvedOptions,
): Promise<{ manifest: VaccineManifest; target: RepeatSuccess; corrected: RepeatSuccess } | undefined> {
  let current = candidate;
  let currentTarget = target;
  let currentCorrected: RepeatSuccess | undefined;
  let changed = false;

  for (let pass = 0; pass < options.maxSteps; pass++) {
    let removed = false;
    for (let index = current.experiment.length - 1; index >= 0; index--) {
      const steps = current.experiment.filter((_, stepIndex) => stepIndex !== index);
      if (steps.length === 0) continue;
      const next = buildCandidate(parent, steps, digestJson(parent), options.maxSteps);
      if (next === undefined) continue;
      const nextDigest = digestJson(next);
      const nextTarget = await runRepeats(
        replay, next, nextDigest, applicability, "target", targetSha, options.seed, options.repeats, "FAIL",
      );
      if (!nextTarget.ok || distinctWitnesses.has(nextTarget.signature)) continue;
      const nextCorrected = await runRepeats(
        replay, next, nextDigest, applicability, "corrected", correctedSha, options.seed,
        options.repeats, "PASS",
      );
      if (!nextCorrected.ok) continue;
      current = next;
      currentTarget = nextTarget;
      currentCorrected = nextCorrected;
      changed = true;
      removed = true;
      break;
    }
    if (!removed) break;
  }

  if (!changed || currentCorrected === undefined) return undefined;
  return { manifest: current, target: currentTarget, corrected: currentCorrected };
}

function scheduleDigest(manifest: VaccineManifest): string {
  return digestJson({ experiment: manifest.experiment, oracle: manifest.oracle });
}

/**
 * A witness is the observed failing behavior, not the schedule that produced it: two
 * schedules that make the same oracle observe the same wrong value are one witness.
 */
function witnessSignatureOf(manifest: VaccineManifest, result: ExperimentResult): string {
  const assertion = result.experiment?.assertion;
  return digestJson({
    oracle: manifest.oracle,
    observed: assertion ? { op: assertion.op, actual: assertion.actual, expected: assertion.expected } : null,
    reason: result.experiment?.reason ?? null,
  });
}

function duplicateCandidate(
  index: number,
  spec: CandidateSpec,
  manifest: VaccineManifest,
  manifestDigest: string,
  schedule: string,
  reason: string,
  witnessSignature?: string,
  targetRuns: ExperimentResult[] = [],
): EvolutionCandidate {
  return {
    index,
    kind: spec.kind,
    description: spec.description,
    manifest,
    manifestDigest,
    scheduleDigest: schedule,
    ...(witnessSignature === undefined ? {} : { witnessSignature }),
    status: "duplicate",
    reason,
    targetRuns,
    correctedRuns: [],
    minimized: false,
  };
}

function failedCandidate(
  index: number,
  spec: CandidateSpec,
  manifest: VaccineManifest,
  manifestDigest: string,
  schedule: string,
  failure: RepeatFailure,
  targetRuns: ExperimentResult[] = failure.runs,
  witnessSignature?: string,
): EvolutionCandidate {
  const status: CandidateStatus = failure.kind === "no_violation"
    ? "no_violation"
    : failure.kind === "error"
      ? "error"
      : failure.kind === "inconclusive"
        ? "inconclusive"
        : "unconfirmed";
  return {
    index,
    kind: spec.kind,
    description: spec.description,
    manifest,
    manifestDigest,
    scheduleDigest: schedule,
    ...(witnessSignature === undefined ? {} : { witnessSignature }),
    status,
    reason: failure.reason,
    targetRuns,
    correctedRuns: failure.runs === targetRuns ? [] : failure.runs,
    minimized: false,
  };
}

function skippedCandidate(
  index: number,
  spec: CandidateSpec,
  manifest: VaccineManifest,
  manifestDigest: string,
): EvolutionCandidate {
  return {
    index,
    kind: spec.kind,
    description: spec.description,
    manifest,
    manifestDigest,
    scheduleDigest: scheduleDigest(manifest),
    status: "skipped",
    reason: "BUDGET_EXHAUSTED",
    targetRuns: [],
    correctedRuns: [],
    minimized: false,
  };
}

function errorCandidate(
  index: number,
  spec: CandidateSpec,
  parent: VaccineManifest,
  parentDigest: string,
): EvolutionCandidate {
  return {
    index,
    kind: spec.kind,
    description: spec.description,
    manifest: parent,
    manifestDigest: parentDigest,
    scheduleDigest: scheduleDigest(parent),
    status: "error",
    reason: "INVALID_CANDIDATE",
    targetRuns: [],
    correctedRuns: [],
    minimized: false,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown replay error";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
