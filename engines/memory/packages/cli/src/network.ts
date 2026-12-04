import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { exploreScenario, type OperatorKind } from "@catizen/engine";
import { configureFixSync, connectFixSync } from "@catizen/mcp/fix-sync";
import { openFixStore, type SavedFix } from "@catizen/mcp/fix-store";
import { buildImmunityGraph, neighborhood, readDiscoveries, summarizeFamilies, toDot } from "@catizen/mcp/immunity-graph";
import { operatorsForFamilies, propagate, readPropagationConfig, readPropagationState, writePropagationConfig } from "@catizen/mcp/propagation";
import { fixDatabasePath, loadImmunity, runGuard } from "@catizen/mcp/repo-immunity";
import { recordDiscoveries } from "./discover.ts";
import { repositoryKey } from "./immunity.ts";

/** Opens the local fix library, optionally refreshing it from the organization feed first. */
export async function loadFixes(refresh: boolean): Promise<SavedFix[]> {
  let config: ReturnType<typeof configureFixSync>;
  try { config = configureFixSync(); } catch { config = undefined; }
  const path = fixDatabasePath(process.env, config?.namespace);
  if (!existsSync(path) && !config) return [];
  const store = openFixStore(path, Boolean(config));
  try {
    if (refresh && config) {
      const sync = connectFixSync(config, store);
      try { await Promise.race([sync.refresh(), new Promise(resolvePromise => setTimeout(resolvePromise, 12_000))]); } finally { sync.close(); }
    }
    return store.list();
  } finally {
    store.close();
  }
}

export async function runGraphCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: {
    repo: { type: "string", default: "." }, family: { type: "string" }, json: { type: "boolean" }, dot: { type: "boolean" },
  } });
  const repo = resolve(values.repo);
  let lock;
  try { lock = loadImmunity(repo); } catch { lock = undefined; }
  const graph = buildImmunityGraph({ fixes: await loadFixes(false), ...(lock ? { lock } : {}), discoveries: readDiscoveries(repo), repoLabel: basename(repo) });
  const focused = values.family ? neighborhood(graph, `family:${values.family}`, 2) : graph;
  if (values.dot) { console.log(toDot(focused)); return 0; }
  const families = summarizeFamilies(graph);
  if (values.json) { console.log(JSON.stringify({ families, ...(values.family ? { graph: focused } : { nodes: graph.nodes.length, edges: graph.edges.length }) })); return 0; }
  console.log(`${graph.nodes.length} nodes, ${graph.edges.length} edges`);
  for (const item of families.slice(0, 25)) {
    console.log(`${item.family.padEnd(22)} fixes ${String(item.fixes).padStart(4)}  verified ${String(item.verifiedReuse).padStart(3)}  protections ${item.protections}  discoveries ${item.discoveries}${item.gap ? `  ⚠ ${item.gap}` : ""}`);
  }
  return 0;
}

export async function runPropagateCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: {
    repo: { type: "string", default: "." }, enable: { type: "boolean" }, disable: { type: "boolean" }, "auto-run": { type: "boolean" },
    all: { type: "boolean" }, run: { type: "boolean" }, "budget-ms": { type: "string" }, json: { type: "boolean" },
  } });
  const repo = resolve(values.repo);
  if (values.enable || values.disable) {
    writePropagationConfig(repo, { enabled: Boolean(values.enable), ...(values["auto-run"] ? { autoRun: true } : {}) });
    console.log(values.json ? JSON.stringify(readPropagationConfig(repo)) : `Propagation ${values.enable ? "enabled" : "disabled"} for ${repo}.`);
    return 0;
  }
  const config = readPropagationConfig(repo);
  if (!config.enabled) {
    console.error("Propagation is opt-in. Run `catizen propagate --enable` in this repository first.");
    return 3;
  }
  const outcome = propagate(repo, await loadFixes(true), { ...(values.all ? { all: true } : {}), ...(config.maxAdvisories ? { maxAdvisories: config.maxAdvisories } : {}) });
  let scheduled: Record<string, unknown> | undefined;
  let exitCode = 0;
  // NET-02: run the protections and explorations that new advisories touch, without a manual search.
  if (values.run || config.autoRun) {
    const guard = await runGuard({ repo });
    const families = [...new Set(readPropagationState(repo).advisories.slice(0, 20).flatMap(item => item.families))];
    const operators = operatorsForFamilies(families) as OperatorKind[];
    const scenarioDir = join(repo, ".catizen", "scenarios");
    const scenarios = existsSync(scenarioDir) ? readdirSync(scenarioDir).filter(name => /\.(?:mjs|js|ts)$/.test(name)) : [];
    const budget = Number(values["budget-ms"] ?? 60_000);
    const explorations = [];
    for (const name of scenarios) {
      const result = await exploreScenario({
        repo, scenario: join(".catizen", "scenarios", name), budgetMs: Math.max(5_000, Math.floor(budget / scenarios.length)),
        ...(operators.length ? { operators } : {}), emitDir: "test/catizen-discovered",
      });
      recordDiscoveries(repo, result, false);
      explorations.push({ scenario: result.scenario, status: result.status, runs: result.runs, discoveries: result.discoveries.filter(item => item.status === "confirmed").length });
      if (result.status === "DISCOVERED") exitCode = Math.max(exitCode, 1);
    }
    scheduled = { guard: { exitCode: guard.exitCode, results: guard.results.length }, operators, explorations };
    if (guard.exitCode) exitCode = guard.exitCode === 3 ? 3 : Math.max(exitCode, guard.exitCode);
  }
  if (values.json) console.log(JSON.stringify({ ...outcome, ...(scheduled ? { scheduled } : {}) }));
  else {
    console.log(`Scanned ${outcome.scanned} new fix(es) against ${outcome.profile.language ?? "unknown"} repo (${outcome.profile.families.join(", ") || "no behavior families detected"}).`);
    for (const advisory of outcome.added.slice(0, 10)) console.log(`- ${advisory.catizen_ops} ${advisory.title}  (${advisory.reasons.join("; ")})`);
    if (!outcome.added.length) console.log("No new advisories.");
    if (scheduled) console.log(`Scheduled: guard exit ${(scheduled.guard as { exitCode: number }).exitCode}; ${(scheduled.explorations as unknown[]).length} exploration(s).`);
  }
  return exitCode;
}

/**
 * NET-06: a stable key for a scenario, shared by every device exploring it. By default the key is the repository's
 * identity plus scenario content. A `contract` id instead shares one ledger across repositories that implement the
 * same failure contract (same operations and inputs), so a peer can skip schedules a different codebase already ran.
 */
export async function scenarioKey(repo: string, scenario: string, contract?: string): Promise<string> {
  if (contract) return createHash("sha256").update(`contract\0${contract}`).digest("hex").slice(0, 32);
  const content = createHash("sha256").update(readFileSync(resolve(repo, scenario))).digest("hex");
  return createHash("sha256").update(`${await repositoryKey(repo)}\0${scenario}\0${content}`).digest("hex").slice(0, 32);
}

export async function coordinatedExplore(options: Parameters<typeof exploreScenario>[0] & { contract?: string }) {
  const sync = configureFixSync();
  if (!sync) throw new Error("--coordinate requires `catizen auth login` or CATIZEN_API_URL/CATIZEN_API_TOKEN");
  const { contract, ...explore } = options;
  const key = await scenarioKey(explore.repo, explore.scenario, contract);
  const url = new URL(`/api/v1/exploration/${key}`, sync.endpoint);
  const headers = { authorization: `Bearer ${sync.token}`, "content-type": "application/json" };
  const pulled = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  const ledger = pulled.ok ? await pulled.json() as { schedules: string[]; signatures: string[] } : { schedules: [], signatures: [] };
  const result = await exploreScenario({ ...explore, skipDigests: new Set(ledger.schedules) });
  const known = new Set(ledger.signatures);
  const signatures = result.discoveries.filter(item => item.status === "confirmed").map(item => item.signature);
  const pushed = await fetch(url, {
    method: "POST", headers, signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({ schedules: result.exploredDigests.slice(-2000), signatures }),
  }).then(response => response.ok).catch(() => false);
  return { result, coordination: { scenarioKey: key, skipped: ledger.schedules.length, alreadyKnown: signatures.filter(sig => known.has(sig)).length, pushed } };
}
