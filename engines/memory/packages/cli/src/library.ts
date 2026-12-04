import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { qualifyByReplay, type ReplayLanguage, type ReplayQualification, type ReplaySandbox } from "@catizen/ingest";
import { fixFamilies } from "@catizen/mcp/immunity-graph";

type LibraryItem = {
  id: string; repo: string; stack?: string; license?: string; commitSha?: string; sourceUrl?: string; difficulty?: string;
  fix: { title: string; symptom: string; context: string; rootCause?: string; resolution: string };
};

const MILESTONES = [{ name: "initial launch corpus", target: 1_000 }, { name: "early production", target: 10_000 }];

function readLibrary(path: string): LibraryItem[] {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { items?: LibraryItem[] } | LibraryItem[];
  const items = Array.isArray(parsed) ? parsed : parsed.items ?? [];
  if (!items.every(item => typeof item.id === "string" && typeof item.repo === "string" && item.fix?.title)) throw new Error(`${path} is not a fix library`);
  return items;
}

type QualificationFile = { schema: "catizen.library-qualification/v1"; records: Record<string, ReplayQualification> };

function readQualifications(path: string): QualificationFile {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as QualificationFile;
    if (parsed.schema === "catizen.library-qualification/v1" && parsed.records) return parsed;
  } catch { /* new file */ }
  return { schema: "catizen.library-qualification/v1", records: {} };
}

/** LIB-05: corpus coverage across stacks, failure families, repositories and evidence, with gaps. */
export function libraryStats(items: readonly LibraryItem[], qualifications: QualificationFile["records"] = {}) {
  const count = (values: string[]) => Object.fromEntries([...values.reduce((map, value) => map.set(value, (map.get(value) ?? 0) + 1), new Map<string, number>())]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
  const stacks = count(items.map(item => item.stack ?? "unknown"));
  const families = count(items.flatMap(item => fixFamilies([item.fix.title, item.fix.symptom, item.fix.context, item.fix.rootCause ?? ""].join("\n"))));
  const repositories = new Set(items.map(item => item.repo)).size;
  const records = Object.values(qualifications);
  const statuses = count(records.map(record => record.status));
  const qualified = records.filter(record => record.status === "QUALIFIED").length;
  // Older records predate multi-language replay and were all Node, so a missing language means JS/TS.
  const label = (record: ReplayQualification): string => ({ node: "JS/TS", python: "Python", go: "Go" })[record.language ?? "node"];
  const languages = Object.fromEntries(["JS/TS", "Python", "Go"].map(name => {
    const scoped = records.filter(record => label(record) === name);
    return [name, {
      replayed: scoped.length,
      qualified: scoped.filter(record => record.status === "QUALIFIED").length,
      statuses: count(scoped.map(record => record.status)),
    }];
  }));
  const perFamilyTarget = 25;
  return {
    total: items.length, repositories, stacks, families,
    evidence: { replayed: records.length, qualified, statuses, languages },
    milestones: MILESTONES.map(item => ({ ...item, progress: Number((items.length / item.target).toFixed(3)) })),
    gaps: {
      families: Object.entries(families).filter(([family, total]) => family !== "general" && total < perFamilyTarget).map(([family, total]) => ({ family, total, need: perFamilyTarget - total })),
      stacks: Object.entries(stacks).filter(([, total]) => total < 10).map(([stack, total]) => ({ stack, total })),
      unclassified: families.general ?? 0,
    },
  };
}

export async function runLibraryCommand(args: string[]): Promise<number> {
  const bundledLibrary = fileURLToPath(new URL("../data/community-fixes.json", import.meta.url));
  const workspaceLibrary = fileURLToPath(new URL("../../../data/community-fixes.json", import.meta.url));
  const defaultLibrary = existsSync(bundledLibrary) ? bundledLibrary : workspaceLibrary;
  const bundledQualifications = fileURLToPath(new URL("../data/library-qualification.json", import.meta.url));
  const workspaceQualifications = fileURLToPath(new URL("../../../data/library-qualification.json", import.meta.url));
  const [action, ...rest] = args;
  const defaultOut = action === "stats"
    ? (existsSync(bundledQualifications) ? bundledQualifications : workspaceQualifications)
    : "data/library-qualification.json";
  const { values } = parseArgs({ args: rest, options: {
    library: { type: "string", default: defaultLibrary }, out: { type: "string", default: defaultOut },
    id: { type: "string", multiple: true }, all: { type: "boolean" }, limit: { type: "string" }, sandbox: { type: "string", default: "docker" },
    image: { type: "string" }, repeats: { type: "string" }, "cache-dir": { type: "string" }, retry: { type: "boolean" }, json: { type: "boolean" },
  } });
  const libraryPath = resolve(values.library);
  if (!existsSync(libraryPath)) throw new Error(`Library not found: ${values.library}`);
  const items = readLibrary(libraryPath);
  const outPath = resolve(values.out);
  const qualifications = readQualifications(outPath);
  if (action === "stats") {
    const stats = libraryStats(items, qualifications.records);
    if (values.json) { console.log(JSON.stringify(stats)); return 0; }
    console.log(`${stats.total} fixes from ${stats.repositories} repositories; ${stats.evidence.qualified}/${stats.evidence.replayed} replayed fixes qualified`);
    console.log(`Replay qualification by language: ${Object.entries(stats.evidence.languages).map(([name, evidence]) => `${name} ${evidence.qualified}/${evidence.replayed}`).join(", ")}`);
    for (const milestone of stats.milestones) console.log(`  ${milestone.name}: ${Math.round(milestone.progress * 100)}% of ${milestone.target}`);
    console.log(`Stacks: ${Object.entries(stats.stacks).map(([key, value]) => `${key} ${value}`).join(", ")}`);
    console.log(`Families: ${Object.entries(stats.families).map(([key, value]) => `${key} ${value}`).join(", ")}`);
    if (stats.gaps.families.length) console.log(`Gaps: ${stats.gaps.families.map(gap => `${gap.family} (+${gap.need})`).join(", ")}`);
    return 0;
  }
  if (action !== "qualify") throw new Error("Usage: catizen library stats|qualify [--library <path>] [--id <fixId>|--all] [--limit n] [--sandbox docker|local-unsafe] [--json]");
  if (values.sandbox !== "docker" && values.sandbox !== "local-unsafe") throw new Error("--sandbox must be docker or local-unsafe");
  if (!values.id?.length && !values.all) throw new Error("Choose fixes with --id <fixId> (repeatable) or --all");
  const limit = values.limit ? Number(values.limit) : values.id?.length ?? 10;
  const selected = items.filter(item => (values.all || values.id?.includes(item.id)) && item.commitSha && (values.retry || !qualifications.records[item.id]))
    .slice(0, Number.isInteger(limit) && limit > 0 ? limit : 10);
  const results: ReplayQualification[] = [];
  for (const item of selected) {
    const record = await qualifyByReplay({
      repository: `https://github.com/${item.repo}.git`, fixedSha: item.commitSha!, fixId: item.id, sandbox: values.sandbox as ReplaySandbox,
      ...(values.image ? { image: values.image } : {}), ...(values.repeats ? { repeats: Number(values.repeats) } : {}),
      ...(values["cache-dir"] ? { cacheDir: values["cache-dir"] } : {}),
    });
    qualifications.records[item.id] = record;
    results.push(record);
    // Persist after every replay so long qualification runs are resumable.
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(`${outPath}.tmp`, `${JSON.stringify(qualifications, null, 2)}\n`);
    renameSync(`${outPath}.tmp`, outPath);
    if (!values.json) console.log(`${record.status.padEnd(15)} ${item.repo}@${item.commitSha!.slice(0, 10)}  ${item.fix.title.slice(0, 70)}${record.reason ? `  (${record.reason})` : ""}`);
  }
  if (values.json) console.log(JSON.stringify({ replayed: results.length, results: results.map(({ fixId, status, reason, testFiles }) => ({ fixId, status, reason, testFiles })) }));
  else if (!results.length) console.log("Nothing to replay (already recorded; pass --retry to replay again).");
  return 0;
}
