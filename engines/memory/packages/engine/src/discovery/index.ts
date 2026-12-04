import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { digestJson } from "@catizen/protocol";
import { DRIVER_SOURCE, EXECUTOR_SOURCE } from "./executor.ts";

/**
 * Self-evolving failure discovery (EVO-01..06).
 *
 * A scenario module describes operations over the repository's own code plus a behavioral invariant.
 * The explorer mutates schedules with timing, interleaving, latency-inversion, cancellation, retry/
 * rejection, duplication and state-transition operators, combines compatible operators, draws property
 * inputs from the scenario's generators and prioritizes schedules that reach new V8 coverage. Each
 * distinct violation is confirmed by repetition, minimized with delta debugging, emitted as a standalone
 * regression test and, when a corrected revision is supplied, qualified as a derivative vaccine.
 */

export type ScheduleEvent = { op: string; input?: unknown; delay?: number; abortAfter?: number };
export type FaultPlan = { delay?: number; reject?: boolean };
export type Schedule = { seed: number; events: ScheduleEvent[]; faults?: Record<string, Array<FaultPlan | null>> };

export type OperatorKind =
  | "reorder" | "timing" | "latency_inversion" | "cancel" | "reject" | "retry_burst" | "duplicate" | "state_transition" | "vary_input";

const OPERATOR_FAMILY: Record<OperatorKind, string> = {
  reorder: "concurrency", timing: "concurrency", latency_inversion: "stale-state", cancel: "cancellation",
  reject: "retry", retry_burst: "retry", duplicate: "concurrency", state_transition: "state-transition", vary_input: "input",
};

export type ScenarioDescription = {
  name: string;
  operations: Record<string, { hasInput: boolean }>;
  samples: Record<string, unknown[]>;
  baseline: ScheduleEvent[] | null;
  faultPoints: string[];
};

export type RunOutcome = { status: "ok" | "violation" | "timeout" | "error"; violation?: string; coverage: Set<string>; durationMs: number; error?: string };

export type Discovery = {
  signature: string;
  violation: string;
  status: "confirmed" | "unconfirmed" | "known";
  operators: OperatorKind[];
  families: string[];
  schedule: Schedule;
  minimized: Schedule;
  reproductions: number;
  /** Number of exploration runs spent before this mechanism was first observed. */
  foundAtRun: number;
  testFile?: string;
  qualification?: { correctedRepo: string; passes: number; runs: number; qualified: boolean };
  derivative?: DerivativeDraft;
};

export type DerivativeDraft = {
  title: string;
  symptom: string;
  context: string;
  failureFamily: string;
  evidenceLevel: "reproduced" | "independently-verified";
  scheduleDigest: string;
  parentScenario: string;
  publishable: boolean;
  reason: string;
};

export type ExploreOptions = {
  repo: string;
  scenario: string;
  seed?: number;
  maxRuns?: number;
  budgetMs?: number;
  runTimeoutMs?: number;
  repeats?: number;
  maxCombination?: number;
  operators?: OperatorKind[];
  /** Corrected revision checkout used to qualify derivatives (EVO-06). */
  correctedRepo?: string;
  /** Directory for emitted regression tests, relative to the repository. */
  emitDir?: string;
  /** Schedule digests already explored elsewhere (NET-06 coordination). */
  skipDigests?: ReadonlySet<string>;
  minimize?: boolean;
  now?: () => number;
};

export type ExploreResult = {
  scenario: string;
  status: "DISCOVERED" | "NO_DISCOVERY" | "INCONCLUSIVE";
  baseline: { violation: string | null; status: RunOutcome["status"] };
  runs: number;
  inconclusiveRuns: number;
  coverage: { blocks: number; corpus: number };
  exploredDigests: string[];
  operatorStats: Record<string, { runs: number; newCoverage: number; violations: number }>;
  discoveries: Discovery[];
  limits: { maxRuns: number; budgetMs: number; repeats: number; maxCombination: number };
};

export class DiscoveryError extends Error {}

const ALL_OPERATORS: OperatorKind[] = ["reorder", "timing", "latency_inversion", "cancel", "reject", "retry_burst", "duplicate", "state_transition", "vary_input"];
const DELAYS = [0, 1, 3, 7, 15];
const MAX_EVENTS = 12;

function rng(seed: number) {
  let state = (seed >>> 0) || 1;
  const next = () => { state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0; return state / 4294967296; };
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]! };
}

const clone = <T>(value: T): T => structuredClone(value);
export const scheduleDigest = (schedule: Schedule) => digestJson({ events: schedule.events, faults: schedule.faults ?? {}, seed: schedule.seed });
export const violationSignature = (violation: string) =>
  digestJson({ violation: violation.toLowerCase().replace(/0x[0-9a-f]+/g, "H").replace(/\d+(\.\d+)?/g, "N").replace(/\s+/g, " ").trim() });

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Signature with the schedule's own input values masked, so `stale a@0` and `stale b@0` dedupe. */
export function mechanismSignature(violation: string, schedule: Schedule) {
  let masked = violation;
  const inputs = new Set<string>();
  for (const event of schedule.events) {
    if (typeof event.input === "string" || typeof event.input === "number") inputs.add(String(event.input));
  }
  for (const input of [...inputs].sort((a, b) => b.length - a.length)) {
    if (!input) continue;
    masked = masked.replace(new RegExp(`(?<![\\w])${escapeRegExp(input)}(?![\\w])`, "g"), "<input>");
  }
  return violationSignature(masked);
}

function driverPath(scratch: string) {
  const path = join(scratch, "catizen-discovery-driver.mjs");
  if (!existsSync(path)) writeFileSync(path, DRIVER_SOURCE);
  return path;
}

function cleanEnv(extra: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^AWS_/i.test(key) || /(?:^|_)(?:TOKEN|KEY|SECRET|PASSWORD|CREDENTIALS?)$/i.test(key)) continue;
    if (key === "NODE_TEST_CONTEXT" || key === "NODE_OPTIONS" || key === "NODE_V8_COVERAGE") continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

function runDriver(cwd: string, driver: string, scenario: string, schedulePath: string, timeoutMs: number, extraArgs: string[] = [], env: Record<string, string> = {}) {
  return new Promise<{ payload?: Record<string, unknown>; timedOut: boolean; stderr: string; durationMs: number }>((resolvePromise) => {
    const started = Date.now();
    execFile(process.execPath, [driver, scenario, schedulePath, ...extraArgs], {
      cwd, env: cleanEnv(env), timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: "utf8", killSignal: "SIGKILL",
    }, (error, stdout, stderr) => {
      const marker = stdout.lastIndexOf("@@CATIZEN@@");
      let payload: Record<string, unknown> | undefined;
      if (marker !== -1) {
        try { payload = JSON.parse(stdout.slice(marker + 13).split("\n", 1)[0]!); } catch { /* malformed */ }
      }
      const timedOut = Boolean(error && (error as { killed?: boolean }).killed);
      resolvePromise({ ...(payload ? { payload } : {}), timedOut, stderr: String(stderr).slice(-2000), durationMs: Date.now() - started });
    });
  });
}

function readCoverage(directory: string, repo: string, exclude: string): Set<string> {
  const blocks = new Set<string>();
  const root = `file://${resolve(repo)}${sep}`;
  let files: string[] = [];
  try { files = readdirSync(directory).filter(name => name.endsWith(".json")); } catch { return blocks; }
  for (const name of files) {
    try {
      const report = JSON.parse(readFileSync(join(directory, name), "utf8")) as { result?: Array<{ url: string; functions: Array<{ functionName: string; ranges: Array<{ startOffset: number; endOffset: number; count: number }> }> }> };
      for (const script of report.result ?? []) {
        if (!script.url.startsWith(root) || script.url.includes("/node_modules/") || script.url.includes(exclude)) continue;
        const file = script.url.slice(root.length);
        for (const fn of script.functions) for (const range of fn.ranges) {
          if (range.count > 0) blocks.add(`${file}:${range.startOffset}-${range.endOffset}`);
        }
      }
    } catch { /* partial coverage file */ }
  }
  return blocks;
}

export async function describeScenario(repo: string, scenario: string, seed = 1, timeoutMs = 15_000): Promise<ScenarioDescription> {
  const scratch = mkdtempSync(join(tmpdir(), "catizen-discover-"));
  try {
    const schedulePath = join(scratch, "schedule.json");
    writeFileSync(schedulePath, JSON.stringify({ seed, events: [] }));
    const result = await runDriver(repo, driverPath(scratch), scenario, schedulePath, timeoutMs, ["--describe"]);
    if (!result.payload) throw new DiscoveryError(`Scenario could not be loaded: ${result.stderr.trim().split("\n").at(-1) ?? "no output"}`);
    const description = result.payload as unknown as ScenarioDescription;
    if (!Object.keys(description.operations ?? {}).length) throw new DiscoveryError("Scenario declares no operations");
    return description;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Mutation operators (EVO-01/02). Each returns false when it does not apply to the schedule. */
function applyOperator(kind: OperatorKind, schedule: Schedule, description: ScenarioDescription, random: ReturnType<typeof rng>): boolean {
  const events = schedule.events;
  const ops = Object.keys(description.operations);
  const pickInput = (op: string) => {
    const samples = description.samples[op];
    return samples?.length ? clone(random.pick(samples)) : undefined;
  };
  switch (kind) {
    case "reorder": {
      if (events.length < 2) return false;
      const a = random.int(events.length); let b = random.int(events.length - 1); if (b >= a) b++;
      [events[a], events[b]] = [events[b]!, events[a]!];
      return true;
    }
    case "timing": {
      if (!events.length) return false;
      const event = random.pick(events);
      event.delay = random.pick(DELAYS.filter(value => value !== (event.delay ?? 0)));
      return true;
    }
    case "latency_inversion": {
      if (!description.faultPoints.length) return false;
      const point = random.pick(description.faultPoints);
      const plan = schedule.faults?.[point] ?? [];
      // Earlier calls finish later than subsequent ones: the classic stale-completion trigger.
      const first = random.int(Math.max(1, Math.min(events.length, 3)));
      while (plan.length <= first + 1) plan.push(null);
      plan[first] = { ...(plan[first] ?? {}), delay: random.pick([10, 20, 30]) };
      plan[first + 1] = { ...(plan[first + 1] ?? {}), delay: random.pick([0, 1]) };
      schedule.faults = { ...(schedule.faults ?? {}), [point]: plan };
      return true;
    }
    case "cancel": {
      if (!events.length) return false;
      const event = random.pick(events);
      event.abortAfter = random.pick([0, 1, 2, 5, 12]);
      return true;
    }
    case "reject": {
      if (!description.faultPoints.length) return false;
      const point = random.pick(description.faultPoints);
      const plan = schedule.faults?.[point] ?? [];
      const index = random.int(Math.max(1, events.length));
      while (plan.length <= index) plan.push(null);
      plan[index] = { ...(plan[index] ?? {}), reject: true };
      schedule.faults = { ...(schedule.faults ?? {}), [point]: plan };
      return true;
    }
    case "retry_burst": {
      if (!description.faultPoints.length) return false;
      const point = random.pick(description.faultPoints);
      const failures = 1 + random.int(3);
      schedule.faults = { ...(schedule.faults ?? {}), [point]: [...Array.from({ length: failures }, () => ({ reject: true, delay: random.pick([0, 2]) })), ...(schedule.faults?.[point]?.slice(failures) ?? [])] };
      return true;
    }
    case "duplicate": {
      if (!events.length || events.length >= MAX_EVENTS) return false;
      const event = clone(random.pick(events));
      events.splice(random.int(events.length + 1), 0, { ...event, delay: random.pick(DELAYS) });
      return true;
    }
    case "state_transition": {
      if (events.length >= MAX_EVENTS) return false;
      const op = random.pick(ops);
      const input = pickInput(op);
      events.splice(random.int(events.length + 1), 0, { op, ...(input !== undefined ? { input } : {}), delay: random.pick(DELAYS) });
      return true;
    }
    case "vary_input": {
      const withInput = events.filter(event => description.operations[event.op]?.hasInput);
      if (!withInput.length) return false;
      const event = random.pick(withInput);
      event.input = pickInput(event.op);
      return true;
    }
  }
}

/** Delta-debugging minimization over events, fault entries and timing fields (EVO-04). */
async function minimizeSchedule(schedule: Schedule, reproduces: (candidate: Schedule) => Promise<boolean>, maxChecks = 60): Promise<Schedule> {
  let current = clone(schedule);
  let checks = 0;
  const attempt = async (candidate: Schedule) => {
    if (checks >= maxChecks) return false;
    checks++;
    if (await reproduces(candidate)) { current = candidate; return true; }
    return false;
  };
  // ddmin over events.
  let granularity = 2;
  while (current.events.length >= 2 && checks < maxChecks) {
    const size = Math.ceil(current.events.length / granularity);
    let reduced = false;
    for (let start = 0; start < current.events.length; start += size) {
      const candidate = clone(current);
      candidate.events.splice(start, size);
      if (candidate.events.length && await attempt(candidate)) { granularity = Math.max(granularity - 1, 2); reduced = true; break; }
    }
    if (!reduced) {
      if (granularity >= current.events.length) break;
      granularity = Math.min(current.events.length, granularity * 2);
    }
  }
  // Drop fault entries, then simplify per-event timing/cancellation fields.
  for (const point of Object.keys(current.faults ?? {})) {
    const without = clone(current); delete without.faults![point];
    if (!Object.keys(without.faults!).length) delete without.faults;
    if (await attempt(without)) continue;
    const plan = current.faults![point]!;
    for (let index = 0; index < plan.length; index++) {
      if (!plan[index]) continue;
      const candidate = clone(current); candidate.faults![point]![index] = null;
      await attempt(candidate);
    }
  }
  for (let index = 0; index < current.events.length; index++) {
    for (const field of ["abortAfter", "delay", "input"] as const) {
      if (current.events[index]![field] === undefined) continue;
      const candidate = clone(current); delete candidate.events[index]![field];
      await attempt(candidate);
    }
  }
  return current;
}

/**
 * Minimize, then re-run the minimized schedule `repeats` times before trusting it (EVO-04). A deletion
 * can leave a schedule that only sporadically violates the invariant; emitting that schedule would make
 * the generated regression test flaky. If the reduction is not deterministic, keep the original
 * confirmed schedule so the emitted test replays a schedule that was already stable.
 */
export async function minimizeScheduleStable(schedule: Schedule, reproduces: (candidate: Schedule) => Promise<boolean>, repeats: number, maxChecks = 60): Promise<Schedule> {
  const minimized = await minimizeSchedule(schedule, reproduces, maxChecks);
  if (scheduleDigest(minimized) === scheduleDigest(schedule)) return minimized;
  let stable = 0;
  for (let repeat = 0; repeat < repeats; repeat++) if (await reproduces(clone(minimized))) stable++;
  return stable === repeats ? minimized : clone(schedule);
}

function familiesFor(operators: OperatorKind[]) {
  return [...new Set(operators.map(kind => OPERATOR_FAMILY[kind]).filter(family => family !== "input"))];
}

/** Emits a standalone node:test regression test that replays the minimized counterexample. */
export function renderRegressionTest(scenarioRelativeToTest: string, discovery: Pick<Discovery, "violation" | "signature" | "minimized">, title: string) {
  const importPath = scenarioRelativeToTest.startsWith(".") ? scenarioRelativeToTest : `./${scenarioRelativeToTest}`;
  return `// Generated by \`catizen discover\`: minimized counterexample ${discovery.signature.slice(0, 19)}.
// Observed violation: ${discovery.violation.replace(/\s+/g, " ").slice(0, 200)}
import test from "node:test";
import assert from "node:assert/strict";
import * as loaded from ${JSON.stringify(importPath)};
${EXECUTOR_SOURCE}
const schedule = ${JSON.stringify(discovery.minimized, null, 2)};

test(${JSON.stringify(title)}, async () => {
  const outcome = await catizenExecute(loaded.default ?? loaded, schedule);
  assert.equal(outcome.violation, null, outcome.violation ?? "");
});
`;
}

export async function exploreScenario(options: ExploreOptions): Promise<ExploreResult> {
  const repo = resolve(options.repo);
  const scenario = resolve(repo, options.scenario);
  const scenarioRel = relative(repo, scenario);
  if (scenarioRel.startsWith("..") || isAbsolute(scenarioRel)) throw new DiscoveryError("Scenario must live inside the repository");
  if (!existsSync(scenario)) throw new DiscoveryError(`Scenario not found: ${options.scenario}`);
  const now = options.now ?? Date.now;
  const started = now();
  const limits = {
    maxRuns: Math.min(Math.max(options.maxRuns ?? 60, 1), 2_000),
    budgetMs: Math.min(Math.max(options.budgetMs ?? 60_000, 1_000), 3_600_000),
    repeats: Math.min(Math.max(options.repeats ?? 3, 1), 10),
    maxCombination: Math.min(Math.max(options.maxCombination ?? 3, 1), 4),
  };
  const runTimeoutMs = options.runTimeoutMs ?? 10_000;
  const random = rng(options.seed ?? 1);
  const operators = (options.operators?.length ? options.operators : ALL_OPERATORS).filter(kind => ALL_OPERATORS.includes(kind));
  const description = await describeScenario(repo, scenario, options.seed ?? 1);
  const scratch = mkdtempSync(join(tmpdir(), "catizen-discover-"));
  const driver = driverPath(scratch);
  let sequence = 0;

  const run = async (schedule: Schedule, cwd = repo, scenarioPath = scenario, coverage = true): Promise<RunOutcome> => {
    const id = sequence++;
    const schedulePath = join(scratch, `schedule-${id}.json`);
    writeFileSync(schedulePath, JSON.stringify(schedule));
    const coverageDir = join(scratch, `coverage-${id}`);
    const result = await runDriver(cwd, driver, scenarioPath, schedulePath, runTimeoutMs, [], coverage ? { NODE_V8_COVERAGE: coverageDir } : {});
    const blocks = coverage ? readCoverage(coverageDir, cwd, "catizen-discovery-driver") : new Set<string>();
    rmSync(coverageDir, { recursive: true, force: true });
    rmSync(schedulePath, { force: true });
    if (result.timedOut) return { status: "timeout", coverage: blocks, durationMs: result.durationMs };
    if (!result.payload) return { status: "error", coverage: blocks, durationMs: result.durationMs, error: result.stderr.trim().split("\n").at(-1) ?? "no output" };
    const violation = result.payload.violation;
    return typeof violation === "string"
      ? { status: "violation", violation, coverage: blocks, durationMs: result.durationMs }
      : { status: "ok", coverage: blocks, durationMs: result.durationMs };
  };

  try {
    const baseEvents: ScheduleEvent[] = description.baseline ?? Object.keys(description.operations).map(op => {
      const input = description.samples[op]?.[0];
      return { op, ...(input !== undefined ? { input } : {}) };
    });
    const base: Schedule = { seed: options.seed ?? 1, events: baseEvents.slice(0, MAX_EVENTS) };
    const baselineRun = await run(base);
    if (baselineRun.status === "error") throw new DiscoveryError(`Baseline schedule failed to execute: ${baselineRun.error}`);
    const knownSignature = baselineRun.violation ? violationSignature(baselineRun.violation) : undefined;
    const knownMechanism = baselineRun.violation ? mechanismSignature(baselineRun.violation, base) : undefined;
    const mechanisms = new Set<string>();

    const coverage = new Set(baselineRun.coverage);
    const corpus: Array<{ schedule: Schedule; operators: OperatorKind[]; energy: number }> = [{ schedule: base, operators: [], energy: 1 }];
    const explored = new Set<string>([scheduleDigest(base)]);
    const stats: ExploreResult["operatorStats"] = Object.fromEntries(operators.map(kind => [kind, { runs: 0, newCoverage: 0, violations: 0 }]));
    const discoveries = new Map<string, Discovery>();
    let runs = 1;
    let inconclusiveRuns = baselineRun.status === "timeout" ? 1 : 0;
    let stale = 0;

    while (runs < limits.maxRuns && now() - started < limits.budgetMs && stale < limits.maxRuns * 4) {
      // Coverage-guided parent selection (EVO-03): schedules that reached new blocks get more energy.
      const totalEnergy = corpus.reduce((sum, item) => sum + item.energy, 0);
      let ticket = random.next() * totalEnergy;
      const parent = corpus.find(item => (ticket -= item.energy) <= 0) ?? corpus[0]!;
      const child = clone(parent.schedule);
      // Compositional generation (EVO-05): combine up to maxCombination compatible operators.
      const count = 1 + random.int(limits.maxCombination);
      const applied: OperatorKind[] = [];
      for (let attempt = 0; attempt < count * 3 && applied.length < count; attempt++) {
        const kind = random.pick(operators);
        if (applyOperator(kind, child, description, random)) applied.push(kind);
      }
      const digest = scheduleDigest(child);
      if (!applied.length || explored.has(digest) || options.skipDigests?.has(digest)) { stale++; continue; }
      explored.add(digest);
      const outcome = await run(child);
      runs++;
      const lineage = [...parent.operators, ...applied];
      let gained = 0;
      for (const block of outcome.coverage) if (!coverage.has(block)) { coverage.add(block); gained++; }
      for (const kind of new Set(applied)) {
        stats[kind]!.runs++;
        if (gained) stats[kind]!.newCoverage++;
        if (outcome.status === "violation") stats[kind]!.violations++;
      }
      if (gained) corpus.push({ schedule: child, operators: lineage, energy: 1 + Math.min(gained, 20) / 4 });
      else if (outcome.status === "ok" && corpus.length < 64 && random.next() < 0.1) corpus.push({ schedule: child, operators: lineage, energy: 0.5 });
      if (outcome.status === "timeout" || outcome.status === "error") { inconclusiveRuns++; continue; }
      if (outcome.status !== "violation") continue;
      const signature = violationSignature(outcome.violation!);
      const mechanism = mechanismSignature(outcome.violation!, child);
      if (discoveries.has(signature) || mechanisms.has(mechanism)) continue;
      mechanisms.add(mechanism);
      const known = signature === knownSignature || mechanism === knownMechanism;
      // Confirm by repetition before believing a schedule-dependent failure.
      let reproductions = 1;
      for (let repeat = 1; repeat < limits.repeats; repeat++) {
        const again = await run(child, repo, scenario, false);
        if (again.status === "violation" && violationSignature(again.violation!) === signature) reproductions++;
      }
      const confirmed = reproductions >= limits.repeats;
      const reproduces = async (candidate: Schedule) => {
        const result = await run(candidate, repo, scenario, false);
        return result.status === "violation" && violationSignature(result.violation!) === signature;
      };
      const minimized = confirmed && options.minimize !== false ? await minimizeScheduleStable(child, reproduces, limits.repeats) : child;
      discoveries.set(signature, {
        signature, violation: outcome.violation!, status: known ? "known" : confirmed ? "confirmed" : "unconfirmed",
        operators: [...new Set(lineage)], families: familiesFor(lineage), schedule: child, minimized, reproductions, foundAtRun: runs,
      });
    }

    // Emit regression tests and qualify derivatives for confirmed discoveries (EVO-04, EVO-06).
    for (const discovery of discoveries.values()) {
      if (discovery.status !== "confirmed") continue;
      if (options.emitDir) {
        const directory = resolve(repo, options.emitDir);
        const rel = relative(repo, directory);
        if (rel.startsWith("..") || isAbsolute(rel)) throw new DiscoveryError("emitDir must be inside the repository");
        mkdirSync(directory, { recursive: true });
        const file = join(directory, `discovered-${discovery.signature.slice(7, 19)}.test.mjs`);
        const title = `${description.name}: ${discovery.violation.slice(0, 80)}`;
        writeFileSync(file, renderRegressionTest(relative(dirname(file), scenario).split(sep).join("/"), discovery, title));
        discovery.testFile = relative(repo, file).split(sep).join("/");
      }
      if (options.correctedRepo) {
        const corrected = resolve(options.correctedRepo);
        const correctedScenario = join(corrected, scenarioRel);
        let passes = 0;
        if (existsSync(correctedScenario)) {
          for (let repeat = 0; repeat < limits.repeats; repeat++) {
            const result = await run(discovery.minimized, corrected, correctedScenario, false);
            if (result.status === "ok") passes++;
          }
        }
        discovery.qualification = { correctedRepo: corrected, passes, runs: limits.repeats, qualified: passes === limits.repeats };
      }
      const family = discovery.families[0] ?? "concurrency";
      const qualified = discovery.qualification?.qualified ?? false;
      discovery.derivative = {
        title: `${description.name}: ${discovery.violation.slice(0, 100)}`.slice(0, 160),
        symptom: discovery.violation.slice(0, 1200),
        context: `${description.name} under ${discovery.operators.join(" + ")} (minimized to ${discovery.minimized.events.length} operation(s))`.slice(0, 600),
        failureFamily: family,
        evidenceLevel: qualified ? "independently-verified" : "reproduced",
        scheduleDigest: scheduleDigest(discovery.minimized),
        parentScenario: scenarioRel.split(sep).join("/"),
        publishable: qualified,
        reason: qualified
          ? "Fails on the target and passes on the corrected revision in every repetition."
          : options.correctedRepo ? "The corrected revision did not pass every repetition; keep as a private finding." : "Reproduced on the target only; supply a corrected revision to qualify for publication.",
      };
    }

    const all = [...discoveries.values()];
    const confirmedNew = all.filter(item => item.status === "confirmed");
    return {
      scenario: scenarioRel.split(sep).join("/"),
      status: confirmedNew.length ? "DISCOVERED" : runs <= inconclusiveRuns + 1 && inconclusiveRuns > 0 ? "INCONCLUSIVE" : "NO_DISCOVERY",
      baseline: { violation: baselineRun.violation ?? null, status: baselineRun.status },
      runs, inconclusiveRuns,
      coverage: { blocks: coverage.size, corpus: corpus.length },
      exploredDigests: [...explored],
      operatorStats: stats,
      discoveries: all,
      limits,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
