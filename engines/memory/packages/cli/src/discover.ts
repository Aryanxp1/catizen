import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { exploreScenario, type ExploreResult, type OperatorKind } from "@catizen/engine";
import { loadImmunity, protectInLock, refreshCapabilityIndex, saveImmunity } from "@catizen/mcp/repo-immunity";

const integer = (value: string | undefined, name: string, min: number, max: number) => {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return parsed;
};

/**
 * Persists confirmed discoveries: derivative drafts for review/publication (EVO-06) and, with --protect,
 * the emitted regression tests as repository protections so `catizen guard` fails until they are fixed.
 */
export function recordDiscoveries(repo: string, result: ExploreResult, protect: boolean) {
  const saved: string[] = [];
  const confirmed = result.discoveries.filter(item => item.status === "confirmed");
  if (!confirmed.length) return saved;
  const directory = join(repo, ".catizen", "discoveries");
  mkdirSync(directory, { recursive: true });
  const lock = protect ? loadImmunity(repo) : undefined;
  for (const item of confirmed) {
    const file = join(directory, `${item.signature.slice(7, 19)}.json`);
    writeFileSync(file, `${JSON.stringify({
      schema: "catizen.discovery/v1", scenario: result.scenario, signature: item.signature, violation: item.violation,
      operators: item.operators, families: item.families, minimized: item.minimized, reproductions: item.reproductions,
      ...(item.testFile ? { testFile: item.testFile } : {}), ...(item.qualification ? { qualification: { passes: item.qualification.passes, runs: item.qualification.runs, qualified: item.qualification.qualified } } : {}),
      derivative: item.derivative,
    }, null, 2)}\n`);
    saved.push(file);
    if (lock && item.testFile) {
      protectInLock(lock, {
        repo, digest: item.signature, title: item.derivative?.title ?? item.violation.slice(0, 160), family: item.families[0] ?? "concurrency",
        watchPaths: [item.testFile, result.scenario], check: { command: ["node", "--test", item.testFile], testPaths: [item.testFile, result.scenario] },
        // The counterexample fails on the current code by construction; guard reports it until repaired.
        result: { passed: false, outputDigest: item.signature },
      });
    }
  }
  if (lock) saveImmunity(repo, lock);
  return saved;
}

export async function runDiscoverCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: {
    scenario: { type: "string" }, repo: { type: "string", default: "." }, seed: { type: "string" },
    "max-runs": { type: "string" }, "budget-ms": { type: "string" }, corrected: { type: "string" },
    emit: { type: "boolean" }, "emit-dir": { type: "string" }, protect: { type: "boolean" }, save: { type: "boolean" },
    operators: { type: "string" }, coordinate: { type: "boolean" }, contract: { type: "string" }, json: { type: "boolean" },
  } });
  if (!values.scenario) {
    throw new Error("Usage: catizen discover --scenario <file> [--repo <path>] [--seed n] [--max-runs n] [--budget-ms n] [--corrected <path>] [--emit] [--protect] [--save] [--coordinate [--contract <id>]] [--json]");
  }
  const contract = values.contract?.trim();
  if (values.contract !== undefined && !contract) throw new Error("--contract must be a non-empty id");
  if (contract && !values.coordinate) throw new Error("--contract only applies to a coordinated run; add --coordinate");
  const repo = resolve(values.repo);
  const emitDir = values["emit-dir"] ?? (values.emit || values.protect ? "test/catizen-discovered" : undefined);
  const seed = integer(values.seed, "--seed", 1, 2 ** 31);
  const maxRuns = integer(values["max-runs"], "--max-runs", 1, 2000);
  const budgetMs = integer(values["budget-ms"], "--budget-ms", 1000, 3_600_000);
  const explore = values.coordinate ? (await import("./network.ts")).coordinatedExplore : undefined;
  const exploreOptions = {
    repo, scenario: values.scenario,
    ...(seed !== undefined ? { seed } : {}), ...(maxRuns !== undefined ? { maxRuns } : {}), ...(budgetMs !== undefined ? { budgetMs } : {}),
    ...(values.corrected ? { correctedRepo: resolve(values.corrected) } : {}), ...(emitDir ? { emitDir } : {}),
    ...(values.operators ? { operators: values.operators.split(",").map(item => item.trim()) as OperatorKind[] } : {}),
  };
  const coordinated = explore ? await explore({ ...exploreOptions, ...(contract ? { contract } : {}) }) : undefined;
  const result = coordinated?.result ?? await exploreScenario(exploreOptions);
  if (values.protect) await refreshCapabilityIndex(repo);
  const saved = values.save || values.protect ? recordDiscoveries(repo, result, Boolean(values.protect)) : [];
  if (values.json) {
    console.log(JSON.stringify({ ...result, exploredDigests: result.exploredDigests.length, saved, ...(coordinated ? { coordination: coordinated.coordination } : {}) }));
  } else {
    console.log(`${result.status}  ${result.runs} runs, ${result.coverage.blocks} covered blocks, ${result.inconclusiveRuns} inconclusive`);
    if (coordinated) console.log(`Coordinated: skipped ${coordinated.coordination.skipped} schedule(s) already explored by teammates${coordinated.coordination.pushed ? "; shared this run" : ""}.`);
    for (const item of result.discoveries) {
      console.log(`- ${item.status.toUpperCase()} ${item.violation}`);
      console.log(`  via ${item.operators.join(" + ")}; minimized to ${item.minimized.events.length} operation(s)${item.testFile ? `; test ${item.testFile}` : ""}`);
      if (item.derivative) console.log(`  derivative: ${item.derivative.evidenceLevel}${item.derivative.publishable ? " (publishable)" : ""} — ${item.derivative.reason}`);
    }
  }
  return result.status === "DISCOVERED" ? 1 : result.status === "INCONCLUSIVE" ? 2 : 0;
}
