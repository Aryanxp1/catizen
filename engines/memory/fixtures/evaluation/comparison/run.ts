// A / B / C comparison for the vaccine -> repository direction (G2 plus the frontier baseline).
// Usage: node fixtures/evaluation/comparison/run.ts '{"<pair id>":"<local clone path>",...}' > results.json
//
// Frozen inputs: fixtures/evaluation/retrieval/cases.json (pairs, pinned revisions, relevant-file labels).
// Labels are read, never edited here. The sha256 of cases.json is recorded in the output for provenance.
//
// Arms:
//   A-frontier-only  Claude CLI (one call per pair, no tools, no repo access). The model sees only the vaccine
//                    title, contract, prerequisites and exclusions, plus the indexed file list with exported
//                    symbols. No provenance URL, operations, upstream fix, or repository hint is included.
//   B-lexical        matchVaccineToRepository, BM25 only (no SIE client).
//   C-sie-full       matchVaccineToRepository, SIE dense + reciprocal rank fusion + SIE cross-encoder rerank of
//                    the top 20. One fresh InferenceClient and content cache per pair; cold pass, then warm pass
//                    on that same client.
//
// Quality metrics are file-level: a file's rank is the position of its first chunk in the arm's ranking.
// Arm A returns 5 files, so MRR is also reported truncated at 5 (mrrAt5) for an apples-to-apples comparison.
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { matchVaccineToRepository } from "../../../packages/engine/src/match/index.ts";
import type { MatchInferenceDriver, MatchResult } from "../../../packages/engine/src/match/types.ts";
import { indexRepository, type EvidenceChunk } from "../../../packages/indexer/src/index.ts";
import {
  createInferenceClient,
  loadInferenceConfig,
  MemoryInferenceCache,
  type BudgetStatus,
  type InferenceCache,
  type InferenceClient,
} from "../../../packages/inference/src/index.ts";
import { parseManifest, type VaccineManifest } from "../../../packages/protocol/src/index.ts";

const ARM_A = "A-frontier-only";
const ARM_A_BLIND = "A-control-blind";
const ARM_B = "B-lexical";
const ARM_C = "C-sie-full";
const CONTENT_CACHE_ENTRIES = 8_192;
const PASSES = ["cold", "warm"] as const;
type Pass = (typeof PASSES)[number];

const ARM_A_MODEL = "claude-sonnet-4-6";
const ARM_A_TIMEOUT_MS = 60_000;
const ARM_A_MAX_BUDGET_USD = 1;
const ARM_A_SYSTEM_PROMPT =
  "You are a code-location assistant. You have no tools. Answer with strict JSON only, with no prose and no code fences.";
const CLAUDE_BIN = process.env.CLAUDE_BIN ?? "claude";

type Row = Record<string, any>;

const root = resolve(import.meta.dirname, "../../..");
const retrievalDir = resolve(import.meta.dirname, "../retrieval");
const casesText = readFileSync(join(retrievalDir, "cases.json"), "utf8");
const spec = JSON.parse(casesText);
const clones: Record<string, string> = JSON.parse(process.argv[2] ?? "{}");
const config = loadInferenceConfig();

const sha256 = (input: string | Buffer): string => createHash("sha256").update(input).digest("hex");

// ---------- SIE plumbing (same semantics as fixtures/evaluation/retrieval/run.ts) ----------

class CountingCache implements InferenceCache {
  private readonly inner = new MemoryInferenceCache(CONTENT_CACHE_ENTRIES);
  hits = 0;
  misses = 0;
  get(key: string): unknown {
    const value = this.inner.get(key);
    if (value === undefined) this.misses += 1;
    else this.hits += 1;
    return value;
  }
  set(key: string, value: unknown): void {
    this.inner.set(key, value);
  }
}

interface SieCalls { embedCalls: number; embedTexts: number; rerankCalls: number; rerankDocs: number }
const zeroCalls = (): SieCalls => ({ embedCalls: 0, embedTexts: 0, rerankCalls: 0, rerankDocs: 0 });

function instrument(client: InferenceClient, calls: SieCalls): MatchInferenceDriver {
  return {
    embed: async (texts, mode, options) => {
      calls.embedCalls += 1;
      calls.embedTexts += texts.length;
      return client.embed(texts, mode, options);
    },
    rerank: async (query, docs, options) => {
      calls.rerankCalls += 1;
      calls.rerankDocs += docs.length;
      return client.rerank(query, docs, options);
    },
  };
}

// ---------- metrics ----------

/** Deduplicates chunk candidates into a file-level ranking, keeping first-occurrence order. */
function fileRanking(result: MatchResult): string[] {
  return [...new Set(result.candidates.map((candidate) => candidate.chunk?.path ?? "").filter((path) => path !== ""))];
}

function scoreFiles(rankedFiles: readonly string[], relevant: readonly string[]) {
  const first = rankedFiles.findIndex((path) => relevant.includes(path));
  const rank = first < 0 ? null : first + 1;
  return {
    firstRelevantFileRank: rank,
    hitAt1: rank === 1,
    hitAt5: rank !== null && rank <= 5,
    reciprocalRank: rank === null ? 0 : 1 / rank,
    reciprocalRankAt5: rank !== null && rank <= 5 ? 1 / rank : 0,
    top5: rankedFiles.slice(0, 5),
  };
}

// ---------- Arm A ----------

/** Indexed file list with exported symbols. Same file set that Arms B and C can return (paths with >= 1 chunk). */
function armAFiles(chunks: readonly EvidenceChunk[]): { path: string; exports: string[] }[] {
  const byPath = new Map<string, Set<string>>();
  for (const chunk of chunks) {
    const exports = byPath.get(chunk.path) ?? new Set<string>();
    if (chunk.kind === "symbol" && chunk.exported) exports.add(chunk.symbol);
    byPath.set(chunk.path, exports);
  }
  return [...byPath.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([path, exports]) => ({ path, exports: [...exports] }));
}

/**
 * Control only: replaces paths and exported names with opaque IDs so the model cannot use recognition of the
 * repository from its file layout or API names. The extension is kept. Order is by a hash, not by path.
 */
function blindCodec(files: readonly { path: string; exports: string[] }[]) {
  const ordered = [...files].sort((a, b) => sha256(a.path).localeCompare(sha256(b.path)));
  const toAnon = new Map<string, string>();
  const toReal = new Map<string, string>();
  ordered.forEach((file, index) => {
    const anon = `file-${String(index + 1).padStart(3, "0")}${extname(file.path)}`;
    toAnon.set(file.path, anon);
    toReal.set(anon, file.path);
  });
  const symbols = new Map<string, string>();
  for (const file of files) {
    for (const symbol of file.exports) {
      if (!symbols.has(symbol)) symbols.set(symbol, `symbol-${String(symbols.size + 1).padStart(4, "0")}`);
    }
  }
  const blinded = files
    .map((file) => ({ path: toAnon.get(file.path)!, exports: file.exports.map((symbol) => symbols.get(symbol)!) }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return { files: blinded, toReal };
}

function armAPrompt(manifest: VaccineManifest, files: readonly { path: string; exports: string[] }[], blind: boolean): string {
  const exclusions = manifest.exclusions.length === 0 ? ["- (none)"] : manifest.exclusions.map((item) => `- ${item}`);
  return [
    "Vaccine contract (a behaviour the repository should satisfy):",
    `Title: ${manifest.title}`,
    `Contract: ${manifest.contract}`,
    "Prerequisites:",
    ...manifest.prerequisites.map((item) => `- ${item}`),
    "Exclusions:",
    ...exclusions,
    "",
    `Repository file list (${files.length} indexed files at the pinned commit; each line gives a path and its exported symbols):`,
    ...files.map((file) => `${file.path} | exports: ${file.exports.length === 0 ? "(none)" : file.exports.join(", ")}`),
    "",
    "Task: name the 5 files whose code most likely implements the behaviour in the contract, most likely first.",
    "Use only paths from the list above. You cannot open files; decide from the paths and exported symbols.",
    ...(blind ? ["Paths and symbol names are anonymised (file-NNN.ext, symbol-NNNN); judge from the contract and structure only."] : []),
    'Respond with JSON only, exactly this shape: {"files":["path1","path2","path3","path4","path5"]}',
  ].join("\n");
}

function runClaude(prompt: string, cwd: string): Promise<{ stdout: string; failure: string | null }> {
  const args = [
    "--print",
    "--output-format", "json",
    "--model", ARM_A_MODEL,
    "--tools", "",
    "--no-session-persistence",
    "--disable-slash-commands",
    "--system-prompt", ARM_A_SYSTEM_PROMPT,
    "--max-budget-usd", String(ARM_A_MAX_BUDGET_USD),
    prompt,
  ];
  return new Promise((done) => {
    execFile(CLAUDE_BIN, args, {
      cwd,
      timeout: ARM_A_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024 * 1024,
    }, (error, stdout) => {
      if (!error) return done({ stdout, failure: null });
      const timedOut = (error as NodeJS.ErrnoException & { killed?: boolean }).killed === true;
      done({ stdout: stdout ?? "", failure: timedOut ? "TIMEOUT" : `EXIT:${String(error.code ?? error.signal)}` });
    });
  });
}

async function runArmA(
  pair: any, manifest: VaccineManifest, chunks: readonly EvidenceChunk[], emptyDir: string,
  arm: string, blind: boolean,
): Promise<Row> {
  const realFiles = armAFiles(chunks);
  const codec = blind ? blindCodec(realFiles) : null;
  const files = codec ? codec.files : realFiles;
  const prompt = armAPrompt(manifest, files, blind);
  const started = performance.now();
  const { stdout, failure } = await runClaude(prompt, emptyDir);
  const wallMs = Math.round(performance.now() - started);

  let envelope: any = null;
  try { envelope = JSON.parse(stdout); } catch { envelope = null; }
  const resultText = typeof envelope?.result === "string" ? envelope.result : "";

  let status = "OK";
  let error: string | undefined;
  let files5: string[] = [];
  if (failure === "TIMEOUT") {
    status = "TIMEOUT";
  } else if (failure !== null || envelope === null || envelope.is_error === true) {
    status = "ERROR";
    error = failure ?? `envelope:${String(envelope?.subtype ?? "missing")}`;
  } else {
    try {
      const parsed = JSON.parse(resultText.trim());
      if (Array.isArray(parsed?.files) && parsed.files.every((entry: unknown) => typeof entry === "string")) {
        files5 = (parsed.files as string[]).slice(0, 5).map((entry) => codec?.toReal.get(entry) ?? entry);
      } else {
        status = "SCHEMA_ERROR";
      }
    } catch {
      status = "PARSE_ERROR";
    }
  }

  const modelUsage: Record<string, any> = envelope?.modelUsage ?? {};
  const tokens = Object.values(modelUsage).reduce(
    (sum, usage: any) => ({
      input: sum.input + (usage.inputTokens ?? 0),
      cacheCreation: sum.cacheCreation + (usage.cacheCreationInputTokens ?? 0),
      cacheRead: sum.cacheRead + (usage.cacheReadInputTokens ?? 0),
      output: sum.output + (usage.outputTokens ?? 0),
    }),
    { input: 0, cacheCreation: 0, cacheRead: 0, output: 0 },
  );

  return {
    pair: pair.id, split: pair.split, arm, pass: "single", status,
    ...(error === undefined ? {} : { error }),
    wallMs, apiDurationMs: envelope?.duration_api_ms ?? null,
    ...scoreFiles(files5, pair.relevant),
    answer: resultText.slice(0, 500),
    fileCount: files.length,
    promptChars: prompt.length,
    promptSha256: sha256(prompt),
    model: ARM_A_MODEL,
    models: Object.keys(modelUsage),
    numTurns: envelope?.num_turns ?? null,
    stopReason: envelope?.stop_reason ?? null,
    tokens: { ...tokens, total: tokens.input + tokens.cacheCreation + tokens.cacheRead + tokens.output },
    primaryUsage: envelope?.usage
      ? {
        input: envelope.usage.input_tokens ?? 0,
        cacheCreation: envelope.usage.cache_creation_input_tokens ?? 0,
        cacheRead: envelope.usage.cache_read_input_tokens ?? 0,
        output: envelope.usage.output_tokens ?? 0,
      }
      : null,
    costUsd: typeof envelope?.total_cost_usd === "number" ? envelope.total_cost_usd : null,
  };
}

// ---------- Arms B and C ----------

// ---------- warm-up and evidence ----------

async function serverWarmup(): Promise<number> {
  const started = performance.now();
  const client = await createInferenceClient({ config });
  await client.embed(["warm-up"], "dense", { isQuery: true });
  await client.rerank("warm-up", [{ id: "warm-up", text: "warm-up" }]);
  await client.close();
  return Math.round(performance.now() - started);
}

function gitTracked(rel: string): boolean {
  try {
    return execFileSync("git", ["-C", root, "ls-files", "--", rel], { encoding: "utf8" }).trim().length > 0;
  } catch {
    return false;
  }
}

function statusCounts(value: unknown): Record<string, number> | null {
  if (!Array.isArray(value)) return null;
  const counts: Record<string, number> = {};
  for (const entry of value) {
    if (typeof entry?.status === "string") counts[entry.status] = (counts[entry.status] ?? 0) + 1;
  }
  return counts;
}

function evidenceEntry(rel: string): Row {
  const abs = join(root, rel);
  if (!existsSync(abs)) return { path: rel, exists: false };
  if (statSync(abs).isDirectory()) {
    return { path: rel, exists: true, type: "directory", entries: readdirSync(abs).length, tracked: gitTracked(rel) };
  }
  const bytes = readFileSync(abs);
  const entry: Row = { path: rel, exists: true, type: "file", bytes: bytes.length, sha256: sha256(bytes), tracked: gitTracked(rel) };
  if (rel.endsWith(".json")) {
    try {
      const json = JSON.parse(bytes.toString("utf8"));
      // Reported from the file's own fields; nothing here is asserted in advance.
      if (typeof json.status === "string") entry.status = json.status;
      const before = statusCounts(json.before);
      const after = statusCounts(json.after);
      if (before) entry.beforeStatusCounts = before;
      if (after) entry.afterStatusCounts = after;
    } catch {
      entry.jsonParseError = true;
    }
  }
  return entry;
}

const CASES = [
  {
    id: "p-queue-241-queued-abort",
    vaccine: "fixtures/cases/p-queue-241-queued-abort/vaccine.json",
    evidence: [
      "fixtures/cases/p-queue-241-queued-abort/README.md",
      "fixtures/cases/p-queue-241-queued-abort/qualify.ts",
      "fixtures/cases/p-queue-241-queued-abort/qualification-plan.ts",
      "fixtures/cases/p-queue-241-queued-abort/replay.mjs",
      "fixtures/cases/p-queue-241-queued-abort/repair/README.md",
      "fixtures/cases/p-queue-241-queued-abort/repair/evidence.json",
      "fixtures/cases/p-queue-241-queued-abort/repair/repair.patch",
      "fixtures/cases/p-queue-241-queued-abort/repair/verify-repair.ts",
      "fixtures/transfer/queue-cancellation.md",
      "fixtures/transfer/qyu/replay.ts",
    ],
  },
  {
    id: "swr-4355-stale-page",
    vaccine: "fixtures/cases/swr-4355-stale-page/vaccine.json",
    evidence: [
      "fixtures/cases/swr-4355-stale-page/README.md",
      "fixtures/cases/swr-4355-stale-page/qualify.mjs",
      "fixtures/cases/swr-4355-stale-page/replay.test.tsx",
      "fixtures/cases/swr-4355-stale-page/repair/README.md",
      "fixtures/cases/swr-4355-stale-page/repair/evidence.json",
      "fixtures/cases/swr-4355-stale-page/repair/repair.patch",
      "fixtures/cases/swr-4355-stale-page/repair/verify-repair.ts",
      "fixtures/transfer/stale-completion.md",
      "fixtures/transfer/stale-completion-target/replay.ts",
    ],
  },
  {
    id: "async-deduplication",
    vaccine: "fixtures/cases/async-deduplication/vaccine.json",
    evidence: [
      "fixtures/cases/async-deduplication/README.md",
      "fixtures/cases/async-deduplication/qualify.ts",
      "fixtures/cases/async-deduplication/replay.mjs",
      "fixtures/cases/async-deduplication/adapter.mjs",
      "fixtures/cases/async-deduplication/reference",
      "fixtures/cases/async-deduplication/repair/README.md",
      "fixtures/cases/async-deduplication/repair/evidence.json",
      "fixtures/cases/async-deduplication/repair/repair.patch",
      "fixtures/cases/async-deduplication/repair/verify-repair.ts",
      "fixtures/transfer/async-deduplication.md",
      "fixtures/transfer/stale-refresh-target/replay.ts",
    ],
  },
];

function casesStatus(): Row[] {
  return CASES.map((item) => ({
    id: item.id,
    vaccine: { path: item.vaccine, sha256: existsSync(join(root, item.vaccine)) ? sha256(readFileSync(join(root, item.vaccine))) : null },
    evidence: item.evidence.map(evidenceEntry),
  }));
}

// ---------- main ----------

const emptyDir = await mkdtemp(join(tmpdir(), "catizen-arm-a-"));
const runs: Row[] = [];
const perPair: Row[] = [];
const budgets: BudgetStatus[] = [];
let warmupMs = 0;

try {
  warmupMs = await serverWarmup();

  for (const pair of spec.pairs) {
    const repoPath = clones[pair.id];
    if (!repoPath) {
      runs.push({ pair: pair.id, split: pair.split, status: "SKIPPED", reason: "NO_LOCAL_CLONE" });
      continue;
    }
    const manifest = parseManifest(JSON.parse(await readFile(resolve(root, pair.vaccine), "utf8")));
    const snapshot = indexRepository({ repoPath, revision: pair.revision });
    // A labelled file the indexer excluded can never be ranked by any arm, so the pair cannot measure retrieval.
    const indexedPaths = new Set(snapshot.chunks.map((chunk) => chunk.path));
    const corpus = {
      indexedFiles: indexedPaths.size,
      excludedByReason: snapshot.coverage.excludedByReason,
      relevantMissing: (pair.relevant as string[]).filter((path) => !indexedPaths.has(path)),
    };
    const base = { pair: pair.id, split: pair.split, commit: snapshot.commit, chunks: snapshot.chunks.length, corpus };

    // Arm A: one frontier-model call, no tools.
    const armA = await runArmA(pair, manifest, snapshot.chunks, emptyDir, ARM_A, false);
    runs.push({ ...base, ...armA });

    // Control for Arm A: same prompt with paths and exported names anonymised. Not part of the three-way table.
    const armABlind = await runArmA(pair, manifest, snapshot.chunks, emptyDir, ARM_A_BLIND, true);
    runs.push({ ...base, ...armABlind });

    // Arm B: BM25 only. Cold and warm are both timed; warm must reproduce cold exactly.
    let coldFiles: string[] | undefined;
    for (const pass of PASSES) {
      const started = performance.now();
      try {
        const result = await matchVaccineToRepository({ manifest, snapshot, options: { rerank: false, limits: spec.limits } });
        const wallMs = Math.round(performance.now() - started);
        const files = fileRanking(result);
        if (pass === "cold") coldFiles = files;
        runs.push({
          ...base, arm: ARM_B, pass, status: "OK", wallMs, candidates: result.candidates.length,
          ...scoreFiles(files, pair.relevant),
          chunkFirstRelevantRank: (() => {
            const index = result.candidates.findIndex((c) => pair.relevant.includes(c.chunk?.path ?? ""));
            return index < 0 ? null : index + 1;
          })(),
          calls: zeroCalls(), cacheLookups: null,
          ...(pass === "warm" ? { sameRankingAsCold: JSON.stringify(files) === JSON.stringify(coldFiles) } : {}),
        });
      } catch (error) {
        runs.push({ ...base, arm: ARM_B, pass, status: "ERROR", error: `${(error as Error).name}: ${(error as Error).message.slice(0, 200)}` });
      }
    }

    // Arm C: fresh client and fresh content cache for this pair; cold then warm on the same instance.
    const cache = new CountingCache();
    let client: InferenceClient | undefined;
    try {
      client = await createInferenceClient({ config, cache });
    } catch (error) {
      for (const pass of PASSES) {
        runs.push({ ...base, arm: ARM_C, pass, status: "ERROR", error: `${(error as Error).name}: ${(error as Error).message.slice(0, 200)}` });
      }
    }
    if (client !== undefined) {
      const calls = zeroCalls();
      const inference = instrument(client, calls);
      let coldFilesC: string[] | undefined;
      try {
        for (const pass of PASSES) {
          const before = { ...calls };
          const hitsBefore = cache.hits;
          const missesBefore = cache.misses;
          const started = performance.now();
          try {
            const result = await matchVaccineToRepository({
              manifest, snapshot, inference, options: { rerank: true, limits: spec.limits },
            });
            const wallMs = Math.round(performance.now() - started);
            const files = fileRanking(result);
            if (pass === "cold") coldFilesC = files;
            runs.push({
              ...base, arm: ARM_C, pass, status: "OK", wallMs, candidates: result.candidates.length,
              ...scoreFiles(files, pair.relevant),
              chunkFirstRelevantRank: (() => {
                const index = result.candidates.findIndex((c) => pair.relevant.includes(c.chunk?.path ?? ""));
                return index < 0 ? null : index + 1;
              })(),
              calls: {
                embedCalls: calls.embedCalls - before.embedCalls,
                embedTexts: calls.embedTexts - before.embedTexts,
                rerankCalls: calls.rerankCalls - before.rerankCalls,
                rerankDocs: calls.rerankDocs - before.rerankDocs,
              },
              cacheLookups: { hits: cache.hits - hitsBefore, misses: cache.misses - missesBefore },
              ...(pass === "warm" ? { sameRankingAsCold: JSON.stringify(files) === JSON.stringify(coldFilesC) } : {}),
            });
          } catch (error) {
            runs.push({ ...base, arm: ARM_C, pass, status: "ERROR", error: `${(error as Error).name}: ${(error as Error).message.slice(0, 200)}` });
          }
        }
      } finally {
        budgets.push(client.budgetStatus());
        await client.close();
      }
    }

    const cold = (arm: string) => runs.find((row) => row.pair === pair.id && row.arm === arm && row.pass === (arm.startsWith("A-") ? "single" : "cold"));
    perPair.push({
      pair: pair.id,
      split: pair.split,
      relevant: pair.relevant,
      corpusComplete: corpus.relevantMissing.length === 0,
      relevantMissing: corpus.relevantMissing,
      firstRelevantFileRank: {
        [ARM_A]: cold(ARM_A)?.firstRelevantFileRank ?? null,
        [ARM_B]: cold(ARM_B)?.firstRelevantFileRank ?? null,
        [ARM_C]: cold(ARM_C)?.firstRelevantFileRank ?? null,
        [ARM_A_BLIND]: cold(ARM_A_BLIND)?.firstRelevantFileRank ?? null,
      },
    });
  }
} finally {
  await rm(emptyDir, { recursive: true, force: true });
}

// ---------- summaries ----------

function quality(rows: Row[], expected: number) {
  const ok = rows.filter((row) => row.status === "OK");
  const n = ok.length;
  const mean = (values: number[]) => (values.length === 0 ? null : Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(3)));
  return {
    pairsScored: n,
    errors: rows.length - n,
    pairsExpected: expected,
    recallAt1: `${ok.filter((row) => row.hitAt1).length}/${expected}`,
    recallAt5: `${ok.filter((row) => row.hitAt5).length}/${expected}`,
    mrr: mean(ok.map((row) => row.reciprocalRank)),
    mrrAt5: mean(ok.map((row) => row.reciprocalRankAt5)),
  };
}

function timing(rows: Row[]) {
  const ok = rows.filter((row) => row.status === "OK");
  const total = ok.reduce((sum, row) => sum + row.wallMs, 0);
  return { totalWallMs: total, meanWallMs: ok.length ? Math.round(total / ok.length) : null };
}

const expected = spec.pairs.length;
const scorableIds = new Set(perPair.filter((entry) => entry.corpusComplete).map((entry) => entry.pair));
const expectedScorable = scorableIds.size;
const rowsOf = (arm: string, pass: string) => runs.filter((row) => row.arm === arm && row.pass === pass);
const scorableOnly = (rows: Row[]) => rows.filter((row) => scorableIds.has(row.pair));
const armAOk = rowsOf(ARM_A, "single");
const armBCold = rowsOf(ARM_B, "cold");
const armBWarm = rowsOf(ARM_B, "warm");
const armCCold = rowsOf(ARM_C, "cold");
const armCWarm = rowsOf(ARM_C, "warm");
const sum = (rows: Row[], pick: (row: Row) => number) => rows.reduce((total, row) => total + pick(row), 0);

const armABlindOk = rowsOf(ARM_A_BLIND, "single");

function frontierSummary(rows: Row[]) {
  return {
    ...quality(rows, expected),
    wall: timing(rows),
    modelCalls: rows.length,
    tokens: {
      input: sum(rows, (row) => row.tokens?.input ?? 0),
      cacheCreation: sum(rows, (row) => row.tokens?.cacheCreation ?? 0),
      cacheRead: sum(rows, (row) => row.tokens?.cacheRead ?? 0),
      output: sum(rows, (row) => row.tokens?.output ?? 0),
      total: sum(rows, (row) => row.tokens?.total ?? 0),
    },
    costUsd: Number(sum(rows, (row) => row.costUsd ?? 0).toFixed(6)),
    note: "Reported by Claude CLI, all models, including CLI-internal side calls. Cache creation and reads depend on the CLI's prompt cache state, not just this task.",
  };
}

const summary = {
  [ARM_A]: frontierSummary(armAOk),
  [ARM_A_BLIND]: {
    ...frontierSummary(armABlindOk),
    note: "Control only. Same prompt with paths and exported names anonymised. Not part of the three-way comparison.",
  },
  [ARM_B]: {
    ...quality(armBCold, expected),
    wall: { cold: timing(armBCold), warm: timing(armBWarm) },
    sieCalls: 0,
    costUsd: 0,
    warmReproducesCold: armBWarm.every((row) => row.sameRankingAsCold === true),
  },
  [ARM_C]: {
    ...quality(armCCold, expected),
    wall: { cold: timing(armCCold), warm: timing(armCWarm) },
    // embedDriverCalls / rerankDriverCalls count calls into the inference driver (logical calls).
    // Actual SIE HTTP batch requests are not counted per pass; see budget.unknownUsageRequests.
    sie: {
      cold: {
        embedDriverCalls: sum(armCCold, (row) => row.calls?.embedCalls ?? 0),
        textsSentForEmbedding: sum(armCCold, (row) => row.cacheLookups?.misses ?? 0),
        rerankDriverCalls: sum(armCCold, (row) => row.calls?.rerankCalls ?? 0),
        rerankDocs: sum(armCCold, (row) => row.calls?.rerankDocs ?? 0),
      },
      warm: {
        embedDriverCalls: sum(armCWarm, (row) => row.calls?.embedCalls ?? 0),
        textsSentForEmbedding: sum(armCWarm, (row) => row.cacheLookups?.misses ?? 0),
        cacheHitsServedLocally: sum(armCWarm, (row) => row.cacheLookups?.hits ?? 0),
        rerankDriverCalls: sum(armCWarm, (row) => row.calls?.rerankCalls ?? 0),
        rerankDocs: sum(armCWarm, (row) => row.calls?.rerankDocs ?? 0),
      },
    },
    warmReproducesCold: armCWarm.every((row) => row.sameRankingAsCold === true),
    costUsd: 0,
    budget: {
      settledCredits: budgets.reduce((total, status) => total + status.settledCredits, 0),
      unknownUsageRequests: budgets.reduce((total, status) => total + status.unknownUsageRequests, 0),
    },
  },
};

const caveats = [
  "Four pairs (three development, one held-out Qyu). The results are directional and not statistically significant. Every cell is a single run with no repeats.",
  "The Qyu pair cannot measure retrieval. The indexer excludes src/QyuBase.ts (the labelled file) as secretContent, because its secret pattern matches TypeScript `private` class members. Every arm therefore misses it by construction. This is an indexer false positive that is out of scope here; the labels are unchanged. Use scorableSubset for the three pairs whose labels are all indexed.",
  "Arm A is not the same task as Arms B and C. It sees the vaccine text plus a path and export list, but not file contents, chunks, or the isolated verifier/repair pipeline. Arms B and C index full source chunks deterministically.",
  "Arm A receives only file paths and exported symbols, so it cannot read file bodies, tests, or the README text. Arms B and C score excerpts of every chunk.",
  "Contamination: p-queue, swr and async-cache-dedupe are public repositories, and the model may recognise them from paths and export names. The A-control-blind row removes those names (paths and symbols anonymised, same contract text and file count). Compare A and A-control-blind before reading A's lead as task skill.",
  "Arm A returns 5 files, so its MRR is truncated. mrrAt5 is the apples-to-apples MRR across arms.",
  "Arm A is one stochastic sample per pair with no repeats. Its cost includes CLI context overhead per call (cache creation and reads), which depends on the CLI's prompt cache state.",
  "The CLI may make an internal side call on a second model; it is counted in tokens and cost because it is in the reported envelope.",
  "Arm C cold timings are measured on a fresh client and content cache, so they include SIE embedding of every chunk. SIE's own server-side state is not controlled. Model load is excluded by an untimed warm-up.",
  "Arm C warm still calls SIE rerank, because the client does not cache rerank results.",
  "Arm B and C candidate lists come from the union of top-30 dense and top-30 lexical chunks, not the whole corpus. A relevant file outside that union scores 0 reciprocal rank.",
  "Currency cost exists only for Arm A (Claude CLI envelope). SIE reports no usage, so Arm C's SIE cost is unknown; its request count is in the budget field.",
];

console.log(JSON.stringify({
  frozen: spec.frozen,
  labeling: spec.labeling,
  casesSha256: sha256(casesText),
  limits: spec.limits,
  models: { embed: config.models.embed, rerank: config.models.rerank },
  sie: { baseUrl: config.baseUrl, cacheEnabled: config.cacheEnabled, maxBatchSize: config.maxBatchSize, contentCacheEntries: CONTENT_CACHE_ENTRIES },
  serverWarmupMs: warmupMs,
  armA: {
    model: ARM_A_MODEL,
    tools: "none (--tools \"\")",
    timeoutMsPerPair: ARM_A_TIMEOUT_MS,
    maxBudgetUsdPerCall: ARM_A_MAX_BUDGET_USD,
    systemPrompt: ARM_A_SYSTEM_PROMPT,
    cwd: "fresh empty temporary directory, removed after the run",
    persistence: "--no-session-persistence",
    inputs: "vaccine title, contract, prerequisites, exclusions; indexed file paths with exported symbols",
    excludedInputs: "provenance URLs and SHAs, operations, experiment and oracle, repository chunks and excerpts, retrieval hints",
  },
  arms: {
    [ARM_A]: "Frontier model, one call per pair, no tools, sees only file paths and exported symbols",
    [ARM_A_BLIND]: "Control: as A-frontier-only, with paths and exported names anonymised",
    [ARM_B]: "matchVaccineToRepository, BM25 lexical only, inference undefined",
    [ARM_C]: "matchVaccineToRepository, SIE dense + RRF + SIE cross-encoder rerank top 20, fresh client per pair, cold then warm",
  },
  summary,
  scorableSubset: {
    pairsIncluded: [...scorableIds],
    pairsExcluded: perPair.filter((entry) => !entry.corpusComplete).map((entry) => ({ pair: entry.pair, relevantMissing: entry.relevantMissing })),
    rationale: "A pair is scorable only when every labelled file is in the indexed corpus. Excluded pairs cannot be ranked by any arm.",
    summary: {
      [ARM_A]: quality(scorableOnly(armAOk), expectedScorable),
      [ARM_A_BLIND]: quality(scorableOnly(armABlindOk), expectedScorable),
      [ARM_B]: quality(scorableOnly(armBCold), expectedScorable),
      [ARM_C]: quality(scorableOnly(armCCold), expectedScorable),
    },
  },
  perPair,
  runs,
  casesStatus: casesStatus(),
  caveats,
}, null, 2));
