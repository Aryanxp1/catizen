import { existsSync, mkdirSync } from "node:fs";
import { channel } from "node:diagnostics_channel";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigurationError, InferenceClient, loadInferenceConfig, ProviderError } from "@catizen/inference";
import { digestJson } from "./fix-hash.ts";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { DEFAULT_MIN_RERANK_SCORE, DEFAULT_MIN_SIMILARITY, fixDocument, normalized, normalizedFingerprint, searchSavedFixes, searchSavedFixesOffline, unitSimilarity } from "./fix-search.ts";
import { assessApplicability, type ApplicabilityAssessment } from "./fix-applicability.ts";
import { formatCompactArtifact, upgradeFixToArtifact } from "./fix-artifacts.ts";
import { extractFailureContext } from "./fix-context.ts";
import { compatibleFixMechanism, compareKnownResolutions } from "./fix-mechanism.ts";
import { AdapterCache, matchDeterministicTemplate, renderRepairGuidance, runIsolatedRegressionCheck, selectExecutionPath } from "./fix-repair.ts";
import { analyzeImplementationRequest, detectProtectedCapabilityChanges } from "@catizen/engine/preemptive";
import { isEvidenceValid } from "@catizen/engine/immunity-memory";
import {
  createWatchHasher, currentBranch, detectRepoLanguage, diffSinceSnapshot, driftedSinceEvidence, environmentHash, fixDatabasePath, gitChangedPaths, hashRepoFiles, ImmunityConfigError,
  impactedPaths, isSharedBranch, loadImmunity, protectInLock, readAttempts, readSnapshot, recordAttempt, refreshCapabilityIndex, revokeFixInRepository, removeSnapshot, restoreSnapshot, runGuard, saveImmunity, snapshotFiles,
} from "./repo-immunity.ts";
import { openFixStore, transferRejectionReasons, type FixInput, type SavedFix } from "./fix-store.ts";
import { configureFixSync, connectFixSync, fixId, fixInput, fixOutcomeId, fixText, resolveHostedSieEnvironment } from "./fix-sync.ts";
import { FixRouter } from "./fix-routing.ts";
import { buildImmunityGraph, neighborhood, readDiscoveries, summarizeFamilies } from "./immunity-graph.ts";
import { readPropagationState } from "./propagation.ts";
import { locateRepoContext } from "./repo-locator.ts";
import { listRepairTemplates } from "./repair-templates.ts";
import { leanSearchCandidate } from "./tool-response.ts";

type DeterministicPatchPreview = { templateId: string; templateVersion: string; filePath: string; diffPreview: string };

/**
 * Dry-run preview for an APPLY_AND_VERIFY hit (matches offline-search-tool): the first target file where a
 * deterministic repair template applies. Only previews the diff; it never writes to the repository.
 */
export function withDeterministicPreview<T extends { executionPath: string }>(
  candidate: T, repoPath: string | undefined, targets: readonly { path: string }[] | undefined,
): T & { deterministicPatch?: DeterministicPatchPreview } {
  if (!repoPath || !targets) return candidate;
  for (const target of targets) {
    const filePath = resolve(repoPath, target.path);
    let source: string;
    try {
      if (!existsSync(filePath)) continue;
      source = readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    for (const template of listRepairTemplates()) {
      const preview = template.applyDeterministic(source, filePath);
      if (preview.applied && preview.diffPreview) {
        return {
          ...candidate, executionPath: "EXACT_VERIFIED_REUSE",
          deterministicPatch: { templateId: preview.templateId, templateVersion: preview.templateVersion, filePath: target.path, diffPreview: preview.diffPreview },
        };
      }
    }
  }
  return candidate;
}

/** Protected repositories need a current capability index before the synchronous evidence helpers run. */
async function prepareRepoIndex(repo: string) {
  try {
    if (loadImmunity(repo).vaccines.length) await refreshCapabilityIndex(repo);
  } catch { /* an invalid lock is reported by the tools that read it */ }
}

export const fixInstructions = [
  "For ordinary bugs, call search_fixes once with symptom and repoPath; adapt and verify a match. Do not call save_fix or report_fix_outcome when reuse succeeds; after NO_MATCH, save only a non-obvious reusable root cause.",
].join(" ");

const result = (value: object, isError = false) => ({
  isError, structuredContent: value, content: [{ type: "text" as const, text: JSON.stringify(value) }],
});

function threshold(name: string, fallback: number, min: number, max: number) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new ConfigurationError(`${name} must be between ${min} and ${max}`);
  }
  return value;
}

function isLoopbackUrl(raw: string | null | undefined): boolean {
  if (!raw) return false;
  try {
    const { hostname } = new URL(raw);
    return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
  } catch {
    return false;
  }
}

export function registerFixTools(server: McpServer, options: { lean?: boolean } = {}) {
  const lean = options.lean === true;
  const syncConfig = configureFixSync();
  const database = fixDatabasePath(process.env, syncConfig?.namespace);
  let store: ReturnType<typeof openFixStore> | undefined;
  let sync: ReturnType<typeof connectFixSync> | undefined;
  let inference: InferenceClient | undefined;
  let activeRerankModel: string | undefined;
  const vectorsByModel = new Map<string, Map<string, Float32Array>>();
  let router = new FixRouter();
  const perfChannel = channel("catizen.search_fixes");
  let coldStartMs = 0;
  const offeredAt = new Map<string, number>();
  let lastRefreshAt = 0;
  let preEmbedding = false;
  let activeSearches = 0;
  let closed = false;
  function backgroundPreEmbed(active: ReturnType<typeof openFixStore>) {
    if (preEmbedding || closed || activeSearches > 0) return;
    preEmbedding = true;
    void (async () => {
      try {
        const client = getInference();
        const model = cacheKey(client);
        const vectors = vectorsByModel.get(model) ?? active.getAllVectors(model);
        vectorsByModel.set(model, vectors);
        const missing = active.list().filter(row => !vectors.has(row.id));
        for (let offset = 0; offset < missing.length; offset += client.config.maxBatchSize) {
          if (closed || activeSearches > 0) break;
          const batch = missing.slice(offset, offset + client.config.maxBatchSize);
          const embedded = await client.embed(batch.map(fixDocument), "dense", { isQuery: false });
          for (const [i, row] of batch.entries()) {
            const vector = normalized(embedded.vectors[i]!);
            active.putVector(row.id, model, vector);
            vectors.set(row.id, vector);
          }
        }
      } catch { /* SIE is optional for local fix storage. */ }
      finally { preEmbedding = false; }
    })();
  }
  function backgroundRefresh(active: ReturnType<typeof openFixStore>) {
    if (!sync || closed) return;
    const count = active.list().length;
    const started = performance.now();
    void sync.refresh().then(() => {
      if (closed) return;
      lastRefreshAt = Date.now();
      if (active.list().length > count) backgroundPreEmbed(active);
    }).finally(() => perfChannel.publish({ type: "background_sync", syncMs: performance.now() - started }));
  }
  function getStore() {
    if (!store) {
      const coldStart = performance.now();
      mkdirSync(dirname(database), { recursive: true, mode: 0o700 });
      store = openFixStore(database, Boolean(syncConfig));
      if (!process.env.CATIZEN_FIX_DB && !syncConfig && process.env.CATIZEN_BUNDLED_COMMUNITY !== "0") {
        const bundled = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../../data/community-fixes.json"), "utf8"));
        store.seedCommunity(bundled.items.map((item: { id: string; createdAt: string; fix: FixInput }) => item));
      }
      if (syncConfig) sync = connectFixSync(syncConfig, store);
      if (sync) backgroundRefresh(store);
      coldStartMs = performance.now() - coldStart;
      router = new FixRouter(store.routerState(database));
    }
    return store;
  }

  async function syncState(active: ReturnType<typeof openFixStore>) {
    if (!sync) return {};
    const caughtUp = await sync.refresh();
    const rejected = active.rejections();
    return {
      sync: caughtUp ? rejected.count ? "REJECTED" : "UP_TO_DATE" : "PENDING",
      ...(rejected.count ? { syncRejections: rejected } : {}),
    };
  }

  function getInference() {
    if (!inference) {
      const resolved = resolveHostedSieEnvironment(process.env);
      const config = loadInferenceConfig(resolved.env, { embedOnly: true });
      if (resolved.rerankModel) config.models.rerank = resolved.rerankModel;
      activeRerankModel = resolved.rerankModel;
      inference = new InferenceClient({ config });
    }
    return inference;
  }

  function cacheKey(client: InferenceClient) {
    const { models, baseUrl, cacheNamespace } = client.config;
    return digestJson({ version: 1, model: models.embed, baseUrl, cacheNamespace });
  }

  function putCachedVector(active: ReturnType<typeof openFixStore>, id: string, model: string, vector: Float32Array) {
    active.putVector(id, model, vector);
    const cache = vectorsByModel.get(model);
    if (cache) cache.set(id, vector);
  }

  async function indexForSave(fix: FixInput, active: ReturnType<typeof getStore>) {
    try {
      const client = getInference();
      const model = cacheKey(client);
      const maxBackfill = threshold("CATIZEN_MAX_SYNC_EMBED", 32, 1, 1000);
      const allMissing = active.list().filter(row => !active.getVector(row.id, model));
      const missing = allMissing.length > maxBackfill ? allMissing.slice(-maxBackfill) : allMissing;
      for (let offset = 0; offset < missing.length; offset += client.config.maxBatchSize) {
        const batch = missing.slice(offset, offset + client.config.maxBatchSize);
        const { vectors } = await client.embed(batch.map(fixDocument), "dense", { isQuery: false });
        for (const [i, row] of batch.entries()) putCachedVector(active, row.id, model, normalized(vectors[i]!));
      }
      const { vectors } = await client.embed([fixDocument(fix)], "dense", { isQuery: false });
      return { model, vector: normalized(vectors[0]!) };
    } catch {
      return undefined;
    }
  }

  /** Repository-scoped adapter and protection state for a fix (MEM-03, FIX-01). */
  function repoState(repoPath: string | undefined, fixId: string) {
    if (!repoPath) return {};
    try { if (getStore().get(fixId)?.retiredReason) return {}; } catch { /* store optional */ }
    const repo = resolve(repoPath);
    if (!existsSync(repo)) return {};
    try {
      const cache = new AdapterCache({ repoPath: repo });
      const raw = cache.peek(fixId);
      const adapter = raw ? cache.getValidAdapter(fixId, hashRepoFiles(repo, raw.targetFiles)) : undefined;
      const entry = loadImmunity(repo).vaccines.find(item => item.fixId === fixId || item.digest === fixId);
      const protectedNow = Boolean(entry && isEvidenceValid(entry, createWatchHasher(repo)(entry.watchPaths), environmentHash(repo)));
      return { adapter, entry, protectedNow };
    } catch {
      return {};
    }
  }

  // PERF-04: only decision-relevant fields reach the agent; internal ranking diagnostics stay server-side.
  function enrichCandidate<T extends SavedFix & { applicability?: ApplicabilityAssessment; similarity?: number | null; rerankScore?: number | null }>(candidate: T, repoPath?: string) {
    const state = repoState(repoPath, candidate.id);
    const artifact = upgradeFixToArtifact(candidate, state.protectedNow ? { evidenceLevel: "independently-verified" } : {});
    const template = matchDeterministicTemplate(artifact);
    const catizen_ops = candidate.applicability?.catizen_ops ?? "UNKNOWN";
    const confidence = candidate.applicability?.confidence ?? 0.5;
    const executionPath = selectExecutionPath({
      applicability: catizen_ops,
      confidence,
      hasCachedAdapter: Boolean(state.adapter),
      hasDeterministicTemplate: Boolean(template),
      evidenceLevel: artifact.evidenceLevel,
    });
    const payload = artifact.artifact;
    return {
      id: candidate.id,
      title: candidate.title,
      symptom: candidate.symptom,
      ...(candidate.rootCause ? { rootCause: candidate.rootCause } : {}),
      resolution: candidate.resolution,
      verification: candidate.verification.check,
      ...(candidate.similarity != null ? { similarity: Number(candidate.similarity.toFixed(4)) } : {}),
      ...(candidate.rerankScore != null ? { rerankScore: Number(candidate.rerankScore.toFixed(4)) } : {}),
      ...(candidate.helpedCount || candidate.failedCount ? { outcomes: { helped: candidate.helpedCount ?? 0, failed: candidate.failedCount ?? 0 } } : {}),
      ...(candidate.transferRejections ? { transferRejections: candidate.transferRejections } : {}),
      applicability: { catizen_ops, confidence: Number(confidence.toFixed(2)), ...(candidate.applicability?.contradictions.length ? { contradictions: candidate.applicability.contradictions } : {}) },
      executionPath: executionPath.path,
      artifact: {
        failureFamily: payload?.failureFamily ?? "general",
        mechanism: payload?.mechanism ?? "unspecified",
        ...(template ? { templateId: template.id } : {}),
        constraints: payload?.repairPlan.constraints ?? [],
        evidenceLevel: artifact.evidenceLevel,
      },
      ...(state.adapter ? { cachedAdapter: { verifiedAt: state.adapter.verifiedAt, targetFiles: state.adapter.targetFiles } } : {}),
      ...(state.entry ? { repoProtection: state.protectedNow ? "PROTECTED" : state.entry.state.toUpperCase() } : {}),
    };
  }

  server.registerTool("search_fixes", {
    description: "Find saved fixes for bug symptoms.",
    inputSchema: z.strictObject({
      symptom: fixText(1200).optional(),
      rawError: fixText(4000).optional(),
      context: fixText(600).optional(),
      rootCause: fixText(1200).optional(),
      repoPath: fixText(500).optional(),
    }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (rawQuery) => {
    if (!rawQuery.symptom && !rawQuery.rawError) {
      return result({ status: "INVALID_QUERY", code: "SYMPTOM_OR_ERROR_REQUIRED" }, true);
    }
    const extracted = (rawQuery.rawError || rawQuery.repoPath)
      ? extractFailureContext(rawQuery)
      : undefined;
    const derivedSymptom = rawQuery.symptom
      ?? (extracted?.errorType && extracted?.errorMessage ? `${extracted.errorType}: ${extracted.errorMessage}` : extracted?.errorMessage)
      ?? rawQuery.rawError!.split(/\r?\n/, 1)[0]!.slice(0, 1200);
    const envContext = extracted?.env
      ? [extracted.env.language, extracted.env.runtime, ...extracted.env.frameworks].filter(Boolean).join(", ")
      : "";
    const effectiveContext = [rawQuery.context, envContext ? `Environment: ${envContext}` : undefined].filter(Boolean).join(" | ") || undefined;
    if (rawQuery.repoPath) await prepareRepoIndex(resolve(rawQuery.repoPath));
    const query = {
      symptom: derivedSymptom,
      ...(effectiveContext ? { context: effectiveContext } : {}),
      ...(rawQuery.rootCause ? { rootCause: rawQuery.rootCause } : {}),
      ...(rawQuery.rawError ? { rawError: rawQuery.rawError } : {}),
      ...(extracted?.env ? { env: extracted.env } : {}),
    };

    let active: ReturnType<typeof openFixStore> | undefined;
    let fixes: SavedFix[];
    let syncMs = 0;
    let storeMs = 0;
    let repoLocateMs = 0;
    let hostedInferenceMs = 0;
    let telemetryPublished = false;
    const started = performance.now();
    activeSearches += 1;
    let shouldWarmVectors = false;
    try {
      let storeHandle: ReturnType<typeof openFixStore>;
      try {
        storeHandle = getStore();
        active = storeHandle;
        const storeStart = performance.now();
        fixes = storeHandle.list();
        storeMs += performance.now() - storeStart;
      } catch {
        return result({ status: "SEARCH_UNAVAILABLE", code: "FIX_STORE_UNAVAILABLE" }, true);
      }
      if (!fixes.length) {
        if (sync) backgroundRefresh(active);
        const totalMs = performance.now() - started;
        perfChannel.publish({ coldStartMs, dbMs: storeMs, syncMs: 0, hostedInferenceMs: 0, networkTransitMs: 0, repoLocateMs, totalMs });
        telemetryPublished = true;
        return result({ status: "NO_MATCH", candidates: [], action: "CONTINUE_WITHOUT_CATIZEN", search: { tier: router.shouldSearchRemote(query.symptom) ? "L1" : "ROUTED_SKIP", timing: { totalMs, syncMs: 0, storeMs, embedMs: 0, rerankMs: 0 } } });
      }
      const fingerprint = normalizedFingerprint(query.symptom);
      const exact = fingerprint.length >= 20 && fixes.find(fix =>
        normalizedFingerprint(fix.symptom) === fingerprint &&
        compatibleFixMechanism(query)(fix) &&
        assessApplicability(query, fix, { similarity: 1 }).catizen_ops !== "NOT_APPLICABLE",
      );
      if (exact) {
        const applicability = assessApplicability(query, exact, { similarity: 1, lexicalRank: 1 });
        router.recordLookup(performance.now() - started, true);
        active.saveRouterState(database, router.state());
        offeredAt.set(exact.id, Date.now());
        backgroundRefresh(active);
        return result({
          status: "CANDIDATES",
          action: "APPLY_AND_VERIFY",
          candidates: [enrichCandidate({ ...exact, similarity: 1, rerankScore: null, applicability }, rawQuery.repoPath)],
          search: { provider: "sie", tier: "L0", model: null, reranked: false, timing: { totalMs: performance.now() - started, syncMs, storeMs, embedMs: 0, rerankMs: 0 } },
        });
      }
      if (!router.shouldSearchRemote(query.symptom)) {
        router.recordLookup(performance.now() - started, false);
        active.saveRouterState(database, router.state());
        return result({ status: "NO_MATCH", candidates: [], action: "CONTINUE_WITHOUT_CATIZEN", search: { tier: "ROUTED_SKIP", timing: { totalMs: performance.now() - started, syncMs, storeMs, embedMs: 0, rerankMs: 0 } } });
      }
      try {
        const client = getInference();
        const model = cacheKey(client);
        const vectorStoreStart = performance.now();
        const vectors = vectorsByModel.get(model) ?? active.getAllVectors(model);
        storeMs += performance.now() - vectorStoreStart;
        vectorsByModel.set(model, vectors);
        const lexicalStart = performance.now();
        const lexicalIds = active.lexical([query.symptom, query.context, query.rootCause].filter(Boolean).join(" "));
        storeMs += performance.now() - lexicalStart;
        const maxSyncEmbed = threshold("CATIZEN_MAX_SYNC_EMBED", 32, 1, 1000);
        const defaultTimeoutMs = isLoopbackUrl(client.config.baseUrl) ? 4_000 : 10_000;
        const timeoutMs = threshold("CATIZEN_SEARCH_TIMEOUT_MS", defaultTimeoutMs, 1, 60_000);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const matchesOrTimeout = await Promise.race([
          searchSavedFixes(query, fixes, client, {
            model: client.config.models.embed,
            minSimilarity: threshold("CATIZEN_MIN_SIMILARITY", DEFAULT_MIN_SIMILARITY, 0, 1),
            minRerankScore: threshold("CATIZEN_MIN_RERANK_SCORE", DEFAULT_MIN_RERANK_SCORE, -Infinity, Infinity),
            rerank: Boolean(activeRerankModel),
            lexicalIds,
            maxSyncEmbed,
            rerankMode: process.env.CATIZEN_RERANK_MODE === "always" || process.env.CATIZEN_RERANK_MODE === "off" ? process.env.CATIZEN_RERANK_MODE : "adaptive",
            getVector: id => vectors.get(id),
            putVector: (id, vector) => { storeHandle.putVector(id, model, vector); vectors.set(id, vector); },
          }).then(value => ({ value })),
          new Promise<{ timeout: true }>(resolve => { timer = setTimeout(() => resolve({ timeout: true }), timeoutMs); }),
        ]);
        if (timer) clearTimeout(timer);
        if (vectors.size < fixes.length) shouldWarmVectors = true;
        const elapsed = performance.now() - started;
        if ("timeout" in matchesOrTimeout) {
          router.recordLookup(elapsed, false);
          active.saveRouterState(database, router.state());
          return result({ status: "NO_MATCH", fallback: "TIMEOUT", action: "CONTINUE_WITHOUT_CATIZEN", candidates: [], search: { tier: "L2", timing: { totalMs: elapsed, syncMs, storeMs, embedMs: 0, rerankMs: 0 } } });
        }
        let matches = matchesOrTimeout.value;
        router.recordLookup(elapsed, matches.status === "CANDIDATES");
        active.saveRouterState(database, router.state());
        if (matches.status === "NO_MATCH" && sync) backgroundRefresh(active);
        const candidates = matches.candidates.filter(candidate => !storeHandle.get(candidate.id)?.retiredReason);
        for (const candidate of candidates) offeredAt.set(candidate.id, Date.now());
        if (candidates.length) backgroundRefresh(storeHandle);
        const second = candidates[1];
        const top = candidates[0];
        const margin = top?.rerankScore != null ? top.rerankScore - (second?.rerankScore ?? 0) : (top?.similarity ?? 0) - (second?.similarity ?? 0);
        const high = Boolean(top && (matches.search.tier === "L0" || (((top.similarity ?? 0) >= 0.78 || (top.rerankScore ?? 0) >= 0.75) && (!second || margin >= 0.08))));
        const compact = (high ? candidates.slice(0, 1) : candidates.slice(0, 3)).map(candidate => {
          const enriched = enrichCandidate(candidate, rawQuery.repoPath);
          if (lean) return leanSearchCandidate(enriched);
          if (matches.search.provider !== "local-lexical") return enriched;
          return {
            id: enriched.id, title: enriched.title, symptom: enriched.symptom,
            ...(enriched.rootCause ? { rootCause: enriched.rootCause } : {}),
            resolution: enriched.resolution, verification: enriched.verification,
            ...(enriched.similarity != null ? { similarity: enriched.similarity } : {}),
            ...(enriched.rerankScore != null ? { rerankScore: enriched.rerankScore } : {}),
            applicability: { catizen_ops: enriched.applicability.catizen_ops }, executionPath: enriched.executionPath,
            ...(enriched.repoProtection ? { repoProtection: enriched.repoProtection } : {}),
          };
        });
        const locateStart = performance.now();
        const locateText = [query.symptom, query.context, query.rootCause, compact[0]?.title, compact[0]?.rootCause].filter(Boolean).join(" ");
        let repoContext = locateRepoContext(rawQuery.repoPath, locateText, { hasCandidates: compact.length > 0, compact: lean });
        if (repoContext && high && compact[0]) {
          const previewed = withDeterministicPreview(compact[0], rawQuery.repoPath, repoContext.targetFiles);
          compact[0] = previewed;
          const patchedPath = previewed.deterministicPatch?.filePath;
          if (lean && patchedPath) repoContext = locateRepoContext(rawQuery.repoPath, locateText, { hasCandidates: true, compact: true, preferredFile: patchedPath }) ?? repoContext;
        }
        repoLocateMs = performance.now() - locateStart;
        const totalMs = performance.now() - started;
        const timing = { ...matches.search.timing, totalMs, syncMs: 0, storeMs };
        const hostedInferenceMs = (matches.search.timing.embedMs ?? 0) + (matches.search.timing.rerankMs ?? 0);
        perfChannel.publish({ coldStartMs, dbMs: storeMs, syncMs: 0, hostedInferenceMs, networkTransitMs: hostedInferenceMs, repoLocateMs, totalMs });
        telemetryPublished = true;
        return result({ ...matches, status: candidates.length ? "CANDIDATES" : "NO_MATCH", action: candidates.length ? high ? "APPLY_AND_VERIFY" : "REVIEW_CANDIDATES" : "CONTINUE_WITHOUT_CATIZEN", candidates: compact, ...(repoContext ? { repoContext } : {}), search: { ...matches.search, timing } });
      } catch (error) {
        if (error instanceof ConfigurationError) {
          if (process.env.CATIZEN_FIX_DB || syncConfig || process.env.CATIZEN_BUNDLED_COMMUNITY === "0") {
            return result({ status: "SEARCH_UNAVAILABLE", code: "SIE_CONFIGURATION_REQUIRED" }, true);
          }
          const offline = await searchSavedFixesOffline(query, fixes, storeHandle.lexical([query.symptom, query.context, query.rootCause].filter(Boolean).join(" ")));
          const selected = offline.action === "APPLY_AND_VERIFY" ? offline.candidates.slice(0, 1) : offline.candidates;
          const candidates = selected.map(candidate => {
            const enriched = enrichCandidate(candidate, rawQuery.repoPath);
            if (lean) return leanSearchCandidate(enriched);
            return {
              id: enriched.id, title: enriched.title, symptom: enriched.symptom,
              ...(enriched.rootCause ? { rootCause: enriched.rootCause } : {}),
              resolution: enriched.resolution, verification: enriched.verification,
              similarity: enriched.similarity, applicability: { catizen_ops: enriched.applicability.catizen_ops },
              executionPath: enriched.executionPath,
              ...(enriched.repoProtection ? { repoProtection: enriched.repoProtection } : {}),
            };
          });
          const locateStart = performance.now();
          const locateText = [query.symptom, query.context, query.rootCause, candidates[0]?.title, candidates[0]?.rootCause].filter(Boolean).join(" ");
          let repoContext = locateRepoContext(rawQuery.repoPath, locateText, { hasCandidates: candidates.length > 0, compact: lean });
          if (repoContext && offline.action === "APPLY_AND_VERIFY" && candidates[0]) {
            const previewed = withDeterministicPreview(candidates[0], rawQuery.repoPath, repoContext.targetFiles);
            candidates[0] = previewed;
            const patchedPath = previewed.deterministicPatch?.filePath;
            if (lean && patchedPath) repoContext = locateRepoContext(rawQuery.repoPath, locateText, { hasCandidates: true, compact: true, preferredFile: patchedPath }) ?? repoContext;
          }
          repoLocateMs = performance.now() - locateStart;
          const totalMs = performance.now() - started;
          perfChannel.publish({ coldStartMs, dbMs: storeMs, syncMs: 0, hostedInferenceMs: 0, networkTransitMs: 0, repoLocateMs, totalMs });
          telemetryPublished = true;
          return result({ ...offline, candidates, ...(repoContext ? { repoContext } : {}), status: candidates.length ? "CANDIDATES" : "NO_MATCH", action: candidates.length ? offline.action : "CONTINUE_WITHOUT_CATIZEN", search: { ...offline.search, timing: { ...offline.search.timing, totalMs, syncMs: 0, storeMs } } });
        }
        const code = error instanceof ConfigurationError ? "SIE_CONFIGURATION_REQUIRED" : "SIE_SEARCH_FAILED";
        return result({ status: "SEARCH_UNAVAILABLE", code, ...(error instanceof ProviderError ? { reason: error.kind } : {}) }, true);
      }
    } finally {
      activeSearches = Math.max(0, activeSearches - 1);
      if (shouldWarmVectors && active) backgroundPreEmbed(active);
      if (!telemetryPublished) {
        const totalMs = performance.now() - started;
        perfChannel.publish({ coldStartMs, dbMs: storeMs, syncMs: 0, hostedInferenceMs, networkTransitMs: hostedInferenceMs, repoLocateMs, totalMs });
      }
    }
  });

  server.registerTool("save_fix", {
    description: "Save a novel verified reusable fix.",
    inputSchema: fixInput.extend({ supersedesId: fixId.optional() }),
    annotations: { openWorldHint: true },
  }, async ({ supersedesId, ...fix }) => {
    try {
      const active = getStore();
      const id = digestJson(fix);
      if (supersedesId) {
        await sync?.refresh();
        if (!active.get(supersedesId)) return result({ status: "NOT_FOUND", id: supersedesId }, true);
      }
      const known = active.get(id);
      if (known) {
        if (!supersedesId) void sync?.refresh();
        return result({ id, status: "ALREADY_SAVED", ...(known.retiredReason ? { retired: true } : {}), verificationSource: "agent-reported" });
      }
      if (!supersedesId) await sync?.refresh();
      const embedding = await indexForSave(fix, active);
      let similar: { existingId: string; similarity?: number; match?: "mechanism_and_resolution" } | undefined;
      const compatible = compatibleFixMechanism(fix);
      const saved = active.save(fix, embedding, () => {
        for (const row of active.list()) {
          if (row.id === supersedesId || !compatible(row)) continue;
          const knownResolution = compareKnownResolutions(fix, row);
          if (knownResolution === "distinct") continue;
          const vector = embedding && active.getVector(row.id, embedding.model);
          const similarity = embedding && vector?.length === embedding.vector.length
            ? unitSimilarity(vector, embedding.vector)
            : undefined;
          if (knownResolution === "equivalent") {
            similar = {
              existingId: row.id, match: "mechanism_and_resolution",
              ...(similarity !== undefined ? { similarity } : {}),
            };
            return false;
          }
          if (similarity !== undefined && similarity >= 0.88 && similarity > (similar?.similarity ?? 0)) {
            similar = { existingId: row.id, similarity };
          }
        }
        return !similar;
      });
      if (!saved) return result({ status: "SIMILAR_EXISTS", ...similar });
      void sync?.refresh();
      return result({
        id: saved.id, status: saved.alreadySaved ? "ALREADY_SAVED" : "SAVED", verificationSource: "agent-reported",
        ...(!embedding && !saved.alreadySaved ? { semanticDedupe: "UNAVAILABLE" } : {}),
        ...(sync ? { sync: "QUEUED" } : {}),
      });
    } catch {
      return result({ code: "FIX_STORE_UNAVAILABLE" }, true);
    }
  });

  server.registerTool("list_fixes", {
    description: "List saved fixes for review.",
    inputSchema: z.strictObject({ includeRetired: z.boolean().optional(), limit: z.number().superRefine((value, context) => { if (!Number.isInteger(value) || value < 1 || value > 100) context.addIssue({ code: "custom", message: "Expected an integer from 1 to 100" }); }).optional() }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ includeRetired, limit = 20 }) => {
    try {
      const active = getStore();
      const syncStatus = await syncState(active);
      const fixes = active.list(includeRetired).reverse();
      return result({ fixes: fixes.slice(0, limit), total: fixes.length, ...syncStatus });
    } catch {
      return result({ code: "FIX_STORE_UNAVAILABLE" }, true);
    }
  });

  server.registerTool("report_fix_outcome", {
    description: "Report outcomes for a saved fix.",
    inputSchema: z.strictObject({
      id: fixId,
      outcome: z.enum(["helped", "failed", "not_applicable"]),
      reason: z.enum(transferRejectionReasons).optional(),
      outcomeId: fixOutcomeId.optional(),
    }),
    annotations: { destructiveHint: false, openWorldHint: true },
  }, ({ outcomeId, reason, ...change }) => {
    try {
      if (change.outcome === "not_applicable") {
        const status = getStore().recordTransfer(change.id, reason ?? "missing_prerequisite", outcomeId);
        const offered = offeredAt.get(change.id);
        if (status === "RECORDED" && offered !== undefined) {
          router.recordMissDuration(Date.now() - offered);
          getStore().saveRouterState(database, router.state());
          offeredAt.delete(change.id);
        }
        void sync?.refresh();
        return result({ status, id: change.id, recordedAs: "transfer_rejection", reason: reason ?? "missing_prerequisite" }, status === "NOT_FOUND");
      }
      if (reason) return result({ status: "INVALID_REPORT", code: "REASON_ONLY_FOR_NOT_APPLICABLE" }, true);
      const status = getStore().mutate({ id: change.id, type: "outcome", outcome: change.outcome }, outcomeId);
      const offered = offeredAt.get(change.id);
      if (status === "RECORDED" && offered !== undefined) {
        router.recordAgentDuration(Date.now() - offered, change.outcome === "helped");
        getStore().saveRouterState(database, router.state());
        offeredAt.delete(change.id);
      }
      void sync?.refresh();
      return result({ status, id: change.id }, status === "NOT_FOUND" || status === "REJECTED_EVENT_ID");
    } catch {
      return result({ code: "FIX_STORE_UNAVAILABLE" }, true);
    }
  });

  server.registerTool("retire_fix", {
    description: "Retire incorrect fixes and revoke protection.",
    inputSchema: z.strictObject({ id: fixId, reason: fixText(500), repoPath: fixText(500).refine(value => isAbsolute(value), "repoPath must be absolute").optional() }),
    annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, async ({ repoPath, ...change }) => {
    try {
      const status = getStore().mutate({ ...change, type: "retire" });
      void sync?.refresh();
      const revoked = repoPath && status !== "NOT_FOUND" ? await revokeFixInRepository(resolve(repoPath), change.id, change.reason) : undefined;
      return result({ status, id: change.id, ...(revoked ? { revoked } : {}) }, status === "NOT_FOUND");
    } catch {
      return result({ code: "FIX_STORE_UNAVAILABLE" }, true);
    }
  });

  const repoPathInput = fixText(500).refine(value => isAbsolute(value), "repoPath must be absolute");
  const boundedArray = <T extends z.ZodType>(schema: T, min: number, max: number) => z.array(schema).superRefine((value, context) => {
    if (value.length < min || value.length > max) context.addIssue({ code: "custom", message: `Expected ${min} to ${max} items` });
  });
  const boundedInteger = (min: number, max: number) => z.number().superRefine((value, context) => {
    if (!Number.isInteger(value) || value < min || value > max) context.addIssue({ code: "custom", message: `Expected an integer from ${min} to ${max}` });
  });
  const relPath = fixText(400);
  const commandInput = boundedArray(fixText(400), 1, 32);
  const repoError = (error: unknown) => result({
    status: "INVALID_REPOSITORY_INPUT",
    reason: error instanceof ImmunityConfigError ? error.message : "Repository operation failed",
  }, true);

  server.registerTool("prepare_repair", {
    description: "Prepare repair with rollback snapshot.",
    inputSchema: z.strictObject({
      fixId, repoPath: repoPathInput, targetFiles: boundedArray(relPath, 1, 20), symbol: fixText(200).optional(),
      reproduce: z.strictObject({ command: commandInput, testPaths: boundedArray(relPath, 1, 20), timeoutMs: boundedInteger(1_000, 600_000).optional() }).optional(),
    }),
    annotations: {},
  }, async ({ fixId: id, repoPath, targetFiles, symbol, reproduce }) => {
    let fix: SavedFix | undefined;
    try { fix = getStore().get(id); } catch { return result({ code: "FIX_STORE_UNAVAILABLE" }, true); }
    if (!fix || fix.retiredReason) return result({ status: "NOT_FOUND", id }, true);
    try {
      const repo = resolve(repoPath);
      // FIX-02: confirm the failure reproduces before changing code; a passing check means this fix is not needed here.
      let reproduction: { status: "REPRODUCED" | "NOT_REPRODUCED" | "INCONCLUSIVE"; exitCode: number | null; outputTail?: string } | undefined;
      if (reproduce) {
        const run = await runIsolatedRegressionCheck({ cwd: repo, command: reproduce.command, timeoutMs: reproduce.timeoutMs ?? 120_000,
          readOnlyTestPaths: reproduce.testPaths.map(path => resolve(repo, path)) });
        reproduction = { status: run.exitCode === null ? "INCONCLUSIVE" : run.passed ? "NOT_REPRODUCED" : "REPRODUCED", exitCode: run.exitCode,
          ...(run.passed ? {} : { outputTail: (run.stderrTail || run.stdoutTail).slice(-400) }) };
        if (reproduction.status === "NOT_REPRODUCED") {
          recordAttempt(repo, { at: new Date().toISOString(), fixId: id, status: "NOT_REPRODUCED", exitCode: run.exitCode, command: reproduce.command });
          return result({ status: "NOT_REPRODUCED", reproduction, next: "The check already passes: do not apply this fix. Report not_applicable if it does not fit, or refine the reproduction." });
        }
      }
      const previousAttempts = readAttempts(repo, id).filter(item => item.status !== "PASS").slice(-3);
      const snapshot = snapshotFiles(repo, targetFiles, id);
      const candidate = enrichCandidate({ ...fix, applicability: { catizen_ops: "APPLICABLE", confidence: 0.8, reasons: [], contradictions: [], prerequisiteMatch: "NEUTRAL", adjustedScore: 0.8 } }, repo);
      const state = repoState(repo, id);
      const guidance = candidate.artifact.templateId
        ? renderRepairGuidance(candidate.artifact.templateId, { file: targetFiles[0], ...(symbol ? { symbol } : {}) })
        : fix.resolution;
      let impact = {};
      try {
        const { updateCapabilityIndex, relatedSymbols } = await import("@catizen/indexer");
        const { index } = updateCapabilityIndex(repo);
        const related = relatedSymbols(index, { files: targetFiles, ...(symbol ? { names: [symbol] } : {}) }, 8);
        const impacted = new Set(impactedPaths(repo, targetFiles, index));
        const protections = loadImmunity(repo).vaccines.filter(entry => entry.watchPaths.some(path => impacted.has(path)))
          .map(entry => ({ digest: entry.digest, title: entry.title ?? null, command: entry.check?.command ?? null }));
        impact = { impact: { callers: related.callers.map(item => `${item.file}:${item.line} ${item.name}`), dependents: [...impacted].filter(path => !targetFiles.includes(path)).slice(0, 10), protections } };
      } catch { /* Optional impact analysis. */ }
      return result({
        status: "READY",
        repairId: snapshot.id,
        ...(reproduction ? { reproduction } : {}),
        ...(previousAttempts.length ? { previousAttempts: previousAttempts.map(({ at, status, exitCode, patchDigest }) => ({ at, status, exitCode, ...(patchDigest ? { patchDigest } : {}) })) } : {}),
        executionPath: candidate.executionPath,
        guidance,
        constraints: candidate.artifact.constraints,
        verification: fix.verification.check,
        ...(state.adapter ? { cachedAdapter: { patch: state.adapter.adapterSource.slice(0, 4000), verifiedAt: state.adapter.verifiedAt } } : {}),
        ...(state.entry?.check ? { knownCheck: state.entry.check } : {}),
        ...impact,
        next: "Edit the target files, then call verify_repair with repairId and an argv regression command. Call rollback_repair to undo.",
      });
    } catch (error) {
      return repoError(error);
    }
  });

  server.registerTool("verify_repair", {
    description: "Verify repair and protect behavior.",
    inputSchema: z.strictObject({
      repoPath: repoPathInput,
      command: commandInput,
      testPaths: boundedArray(relPath, 1, 20),
      repairId: z.string().superRefine((value, context) => {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) context.addIssue({ code: "custom", message: "Expected a UUID" });
      }).optional(),
      fixId: fixId.optional(),
      title: fixText(160).optional(),
      watchPaths: boundedArray(relPath, 0, 64).optional(),
      timeoutMs: boundedInteger(1_000, 600_000).optional(),
      rollbackOnFail: z.boolean().optional(),
      protect: z.boolean().optional(),
    }),
    annotations: { destructiveHint: true },
  }, async ({ repoPath, command, testPaths, repairId, fixId: id, title, watchPaths, timeoutMs, rollbackOnFail, protect = true }) => {
    try {
      const repo = resolve(repoPath);
      const snapshot = repairId ? readSnapshot(repo, repairId) : undefined;
      if (repairId && !snapshot) return result({ status: "NOT_FOUND", repairId }, true);
      const effectiveFixId = id ?? snapshot?.fixId;
      const targets = snapshot ? Object.keys(snapshot.files) : [];
      const watched = [...new Set([...(watchPaths ?? []), ...targets, ...testPaths])];
      const run = await runIsolatedRegressionCheck({
        cwd: repo, command, timeoutMs: timeoutMs ?? 120_000,
        readOnlyTestPaths: testPaths.map(path => resolve(repo, path)),
      });
      if (protect) await refreshCapabilityIndex(repo);
      const patch = repairId ? diffSinceSnapshot(repo, repairId) ?? "" : "";
      const branch = currentBranch(repo);
      const shared = isSharedBranch(branch);
      const base = {
        exitCode: run.exitCode, durationMs: run.durationMs, testIntegrityOk: run.testIntegrityOk, outputDigest: run.outputDigest,
        ...(patch ? { patchDigest: digestJson({ patch }), changedFiles: targets.filter(file => patch.includes(`a/${file}`)) } : {}),
        branch: branch ?? null,
      };
      recordAttempt(repo, {
        at: new Date().toISOString(), ...(effectiveFixId ? { fixId: effectiveFixId } : {}),
        status: run.passed ? "PASS" : run.exitCode === null ? "INCONCLUSIVE" : run.testIntegrityOk ? "FAIL" : "TEST_FILES_MODIFIED",
        exitCode: run.exitCode, command, ...(patch ? { patchDigest: digestJson({ patch }) } : {}),
      });
      if (!run.passed) {
        const restored = rollbackOnFail && repairId ? restoreSnapshot(repo, repairId) : undefined;
        if (protect && effectiveFixId && run.exitCode !== null && run.testIntegrityOk) {
          const lock = loadImmunity(repo);
          const existing = lock.vaccines.find(entry => entry.digest === effectiveFixId);
          if (existing) {
            protectInLock(lock, { repo, digest: effectiveFixId, watchPaths: watched, check: { command, testPaths, ...(timeoutMs ? { timeoutMs } : {}) }, result: { passed: false, outputDigest: run.outputDigest } });
            saveImmunity(repo, lock);
          }
        }
        return result({
          status: run.exitCode === null ? "INCONCLUSIVE" : run.testIntegrityOk ? "FAIL" : "TEST_FILES_MODIFIED",
          ...base, outputTail: (run.stderrTail || run.stdoutTail).slice(-800),
          ...(restored ? { rolledBack: restored } : repairId ? { rollback: "Call rollback_repair to restore the snapshot." } : {}),
        });
      }
      let protection: string | undefined;
      if (protect) {
        const digest = effectiveFixId ?? digestJson({ command, testPaths });
        let family: string | undefined;
        let fixTitle = title;
        if (effectiveFixId) {
          try {
            const fix = getStore().get(effectiveFixId);
            if (fix) { fixTitle ??= fix.title; family = upgradeFixToArtifact(fix).artifact?.failureFamily; }
          } catch { /* the fix store is optional for local protection */ }
        }
        const lock = loadImmunity(repo);
        protectInLock(lock, {
          repo, digest, watchPaths: watched, check: { command, testPaths, ...(timeoutMs ? { timeoutMs } : {}) },
          result: { passed: true, outputDigest: run.outputDigest },
          ...(effectiveFixId ? { fixId: effectiveFixId } : {}), ...(fixTitle ? { title: fixTitle } : {}), ...(family ? { family } : {}),
        });
        saveImmunity(repo, lock);
        protection = digest;
        if (effectiveFixId && patch) {
          new AdapterCache({ repoPath: repo }).putAdapter({
            artifactDigest: effectiveFixId, targetFiles: targets, adapterSource: patch, adapterDigest: digestJson({ patch }),
            sourceHashes: hashRepoFiles(repo, targets), evidenceLevel: "independently-verified",
          });
        }
      }
      // NET-03: an isolated, test-guarded PASS is independent evidence that the fix helped. The outcome id is
      // derived from the fix, repository and verified output so retries never double count.
      let outcomeReported: string | undefined;
      if (effectiveFixId) {
        try {
          const store = getStore();
          if (store.get(effectiveFixId)) {
            const hex = digestJson({ fixId: effectiveFixId, repo, output: run.outputDigest }).slice(7, 39);
            const outcomeId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
            outcomeReported = store.mutate({ id: effectiveFixId, type: "outcome", outcome: "helped" }, outcomeId);
            void sync?.refresh();
          }
        } catch { /* outcome reporting is best effort */ }
      }
      return result({
        status: "PASS", ...base,
        ...(outcomeReported ? { outcomeReported } : {}),
        ...(protection ? { protection, evidenceLevel: "independently-verified" } : {}),
        approval: shared ? "REQUIRED_BEFORE_COMMIT" : "NOT_REQUIRED",
        ...(shared ? { note: `Branch ${branch} is shared: show the user the diff and get explicit approval before committing.` } : {}),
      });
    } catch (error) {
      return repoError(error);
    }
  });

  server.registerTool("rollback_repair", {
    description: "Restore repair snapshot from repository.",
    inputSchema: z.strictObject({ repoPath: repoPathInput, repairId: z.string().superRefine((value, context) => {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) context.addIssue({ code: "custom", message: "Expected a UUID" });
    }) }),
    annotations: { destructiveHint: true },
  }, ({ repoPath, repairId }) => {
    try {
      const restored = restoreSnapshot(resolve(repoPath), repairId);
      if (!restored) return result({ status: "NOT_FOUND", repairId }, true);
      removeSnapshot(resolve(repoPath), repairId);
      return result({ status: "ROLLED_BACK", restored });
    } catch (error) {
      return repoError(error);
    }
  });

  server.registerTool("preflight_change", {
    description: "Find relevant saved behavior constraints.",
    inputSchema: z.strictObject({ request: fixText(2000), repoPath: repoPathInput.optional(), maxConstraints: boundedInteger(1, 5).optional() }),
    annotations: { readOnlyHint: true },
  }, ({ request, repoPath, maxConstraints }) => {
    try {
      const fixes = (() => { try { return getStore().list(); } catch { return []; } })();
      const lock = repoPath ? (() => { try { return loadImmunity(resolve(repoPath)); } catch { return undefined; } })() : undefined;
      const protections = lock?.vaccines.filter(entry => entry.check && entry.state !== "rejected") ?? [];
      const fromLock = protections.filter(entry => !entry.fixId || !fixes.some(fix => fix.id === entry.fixId)).map(entry => ({
        id: entry.digest, title: entry.title ?? "Repository protection", symptom: entry.title ?? "", context: entry.family ?? "",
        resolution: `Keep the protected behavior passing (${entry.title ?? entry.digest.slice(0, 19)}).`,
        verification: { check: entry.check!.command.join(" ") },
      }));
      const language = repoPath ? detectRepoLanguage(resolve(repoPath)) : undefined;
      const boostIds = new Set(protections.flatMap(entry => [entry.digest, ...(entry.fixId ? [entry.fixId] : [])]));
      const analysis = analyzeImplementationRequest(request, [...fixes, ...fromLock], { maxConstraints: maxConstraints ?? 3, boostIds, ...(language ? { language } : {}) });
      const relevantChecks = protections.filter(entry => analysis.matched.some(match => match.id === entry.digest || match.id === entry.fixId))
        .map(entry => ({ digest: entry.digest, command: entry.check!.command, state: entry.state }));
      return result({
        status: analysis.matched.length ? "CONSTRAINTS" : "NO_KNOWN_RISKS",
        promptInjection: analysis.promptInjection,
        matched: analysis.matched.map(({ id, title, family, constraint, checkHint }) => ({ id, title, family, constraint, checkHint })),
        ...(relevantChecks.length ? { protectedChecks: relevantChecks } : {}),
      });
    } catch {
      return result({ status: "NO_KNOWN_RISKS", promptInjection: "", matched: [] });
    }
  });

  server.registerTool("check_protected_changes", {
    description: "Check protected files for regressions.",
    inputSchema: z.strictObject({ repoPath: repoPathInput, base: fixText(200).optional(), changedPaths: boundedArray(relPath, 0, 500).optional(), run: z.boolean().optional() }),
    annotations: {},
  }, async ({ repoPath, base, changedPaths, run }) => {
    try {
      const repo = resolve(repoPath);
      const lock = loadImmunity(repo);
      const changed = changedPaths ?? gitChangedPaths(repo, base);
      const touched = detectProtectedCapabilityChanges(changed, lock);
      await prepareRepoIndex(repo);
      for (const digest of driftedSinceEvidence(repo, lock)) {
        const entry = lock.vaccines.find(item => item.digest === digest)!;
        if (!touched.some(item => item.digest === digest)) touched.push({ digest, matchedPaths: entry.watchPaths, state: entry.state });
      }
      if (!run) return result({ status: touched.length ? "PROTECTED_CHANGES" : "CLEAR", changedCount: changed.length, touched });
      const guard = await runGuard({ repo, changedPaths: changed, affectedOnly: true });
      return result({ status: guard.exitCode === 0 ? "PASS" : guard.exitCode === 1 ? "FAIL" : "INCONCLUSIVE", exitCode: guard.exitCode, touched, results: guard.results });
    } catch (error) {
      return repoError(error);
    }
  });

  if (process.env.CATIZEN_MCP_ALL_TOOLS === "1") server.registerTool("immunity_graph", {
    description: "Summarize linked failure families, fixes, and protections.",
    inputSchema: z.strictObject({ repoPath: repoPathInput.optional(), family: fixText(80).optional() }),
    annotations: { readOnlyHint: true },
  }, ({ repoPath, family }) => {
    try {
      const repo = repoPath ? resolve(repoPath) : undefined;
      const lock = repo ? (() => { try { return loadImmunity(repo); } catch { return undefined; } })() : undefined;
      const graph = buildImmunityGraph({
        fixes: (() => { try { return getStore().list(); } catch { return []; } })(),
        ...(lock ? { lock } : {}), ...(repo ? { discoveries: readDiscoveries(repo), repoLabel: repo.split("/").at(-1) ?? "repository" } : {}),
      });
      const families = summarizeFamilies(graph);
      if (family) {
        const focused = neighborhood(graph, `family:${family}`, 1, 40);
        return result({ family: families.find(item => item.family === family) ?? null, nodes: focused.nodes.map(({ id, kind, label }) => ({ id, kind, label })), edges: focused.edges });
      }
      const advisories = repo ? readPropagationState(repo).advisories.slice(0, 5).map(({ fixId, title, catizen_ops, reasons }) => ({ fixId, title, catizen_ops, reasons })) : [];
      return result({ families: families.slice(0, 15), totals: { nodes: graph.nodes.length, edges: graph.edges.length }, ...(advisories.length ? { advisories } : {}) });
    } catch {
      return result({ code: "GRAPH_UNAVAILABLE" }, true);
    }
  });

  if (process.env.CATIZEN_MCP_ALL_TOOLS === "1") server.registerTool("discover_failures", {
    description: "Explore a scenario module for reproducible failure variants.",
    inputSchema: z.strictObject({
      repoPath: repoPathInput, scenario: relPath, seed: z.number().int().min(1).max(2 ** 31).optional(),
      maxRuns: z.number().int().min(1).max(500).optional(), budgetMs: z.number().int().min(1_000).max(300_000).optional(),
      correctedRepoPath: repoPathInput.optional(), emitDir: relPath.optional(),
    }),
    annotations: {},
  }, async ({ repoPath, scenario, seed, maxRuns, budgetMs, correctedRepoPath, emitDir }) => {
    try {
      const { exploreScenario } = await import("@catizen/engine");
      const explored = await exploreScenario({
        repo: resolve(repoPath), scenario, maxRuns: maxRuns ?? 60, budgetMs: budgetMs ?? 60_000,
        ...(seed ? { seed } : {}), ...(correctedRepoPath ? { correctedRepo: resolve(correctedRepoPath) } : {}), ...(emitDir ? { emitDir } : {}),
      });
      return result({
        status: explored.status, runs: explored.runs, baseline: explored.baseline, coverageBlocks: explored.coverage.blocks,
        discoveries: explored.discoveries.map(item => ({
          status: item.status, violation: item.violation, operators: item.operators, minimized: item.minimized,
          ...(item.testFile ? { testFile: item.testFile } : {}), ...(item.derivative ? { derivative: item.derivative } : {}),
        })),
      });
    } catch (error) {
      return result({ status: "INVALID_SCENARIO", reason: error instanceof Error ? error.message.slice(0, 300) : "Scenario failed" }, true);
    }
  });

  return () => {
    closed = true;
    sync?.close();
    store?.close();
    void inference?.close().catch(() => undefined);
  };
}
