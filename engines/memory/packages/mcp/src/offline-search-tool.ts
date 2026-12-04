import { mkdirSync, readFileSync, existsSync } from "node:fs";
import { channel } from "node:diagnostics_channel";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DetectedEnvironment } from "./fix-context.ts";
import { detectRepoEnvironment } from "./fix-context.ts";
import { searchSavedFixesOffline } from "./fix-search.ts";
import { openFixStore } from "./fix-store.ts";
import { locateRepoContext } from "./repo-locator.ts";
import { listRepairTemplates } from "./repair-templates.ts";
import { leanSearchCandidate, toolResponse } from "./tool-response.ts";

// Cheap marker-file probe (a few small reads) so offline search can reject fixes from another ecosystem.
const LANGUAGE_MARKERS: Array<[string, string]> = [["setup.py", "python"], ["requirements.txt", "python"], ["pom.xml", "java"], ["build.gradle", "java"], ["build.gradle.kts", "java"]];
function detectQueryEnvironment(repoPath: string | undefined): DetectedEnvironment | undefined {
  if (!repoPath) return undefined;
  const root = resolve(repoPath);
  const detected = detectRepoEnvironment(root);
  if (detected?.language) return detected;
  const language = LANGUAGE_MARKERS.find(([file]) => existsSync(join(root, file)))?.[1];
  return language ? { language, frameworks: [], dependencies: {} } : undefined;
}

let store: ReturnType<typeof openFixStore> | undefined;
const perfChannel = channel("catizen.search_fixes");
let coldStartMs = 0;
function getStore() {
  if (store) return store;
  const started = performance.now();
  const database = resolve(process.env.CATIZEN_FIX_DB?.trim() || join(homedir(), ".catizen", "fixes.sqlite3"));
  mkdirSync(dirname(database), { recursive: true, mode: 0o700 });
  store = openFixStore(database);
  if (process.env.CATIZEN_BUNDLED_COMMUNITY !== "0") {
    const bundled = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../../data/community-fixes.json"), "utf8"));
    store.seedCommunity(bundled.items);
  }
  coldStartMs = performance.now() - started;
  return store;
}

export type OfflineSearchOptions = {
  /** Lean profile: crisp candidates, one narrowed target file, and a text-only response. */
  lean?: boolean;
};

export async function searchOffline(query: { symptom?: string; rawError?: string; context?: string; rootCause?: string; repoPath?: string }, options: OfflineSearchOptions = {}) {
  const lean = options.lean === true;
  const symptom = query.symptom ?? query.rawError?.split(/\r?\n/, 1)[0] ?? "";
  if (!symptom.trim()) return toolResponse({ status: "INVALID_QUERY", code: "SYMPTOM_OR_ERROR_REQUIRED" }, true, lean);
  try {
    const started = performance.now();
    const active = getStore();
    const dbStarted = performance.now();
    const fixes = active.list();
    const lexicalIds = active.lexical([symptom, query.context, query.rootCause].filter(Boolean).join(" "));
    const dbMs = performance.now() - dbStarted;
    const env = detectQueryEnvironment(query.repoPath);
    const matches = await searchSavedFixesOffline({ symptom, context: query.context, rootCause: query.rootCause, ...(env ? { env } : {}) }, fixes, lexicalIds);
    const selected = matches.action === "APPLY_AND_VERIFY" ? matches.candidates.slice(0, 1) : matches.candidates;
    const candidates: Array<Record<string, unknown>> = selected.map(candidate => lean
      ? leanSearchCandidate({ ...candidate, executionPath: "DIRECT_REPAIR" })
      : {
        id: candidate.id, title: candidate.title, symptom: candidate.symptom,
        ...(candidate.rootCause ? { rootCause: candidate.rootCause } : {}),
        resolution: candidate.resolution, verification: candidate.verification.check,
        similarity: candidate.similarity, applicability: { catizen_ops: candidate.applicability.catizen_ops }, executionPath: "DIRECT_REPAIR",
      });
    const locateText = [symptom, query.context, query.rootCause, candidates[0]?.title, candidates[0]?.rootCause].filter(Boolean).join(" ");
    const locateStart = performance.now();
    const locateOptions = { hasCandidates: candidates.length > 0, compact: lean };
    let repoContext = locateRepoContext(query.repoPath, locateText, locateOptions);
    if (repoContext && query.repoPath && matches.action === "APPLY_AND_VERIFY" && candidates[0]) {
      let patchedPath: string | undefined;
      for (const target of repoContext.targetFiles) {
        const filePath = resolve(query.repoPath, target.path);
        if (!existsSync(filePath)) continue;
        const source = readFileSync(filePath, "utf8");
        for (const template of listRepairTemplates()) {
          const preview = template.applyDeterministic(source, filePath);
          if (preview.applied && preview.diffPreview) {
            candidates[0] = {
              ...candidates[0], executionPath: "EXACT_VERIFIED_REUSE",
              deterministicPatch: {
                templateId: preview.templateId,
                templateVersion: preview.templateVersion,
                filePath: target.path,
                diffPreview: preview.diffPreview,
              },
            };
            patchedPath = target.path;
            break;
          }
        }
        if (patchedPath) break;
      }
      // The lean profile keeps only the file the patch matched, re-read with the full excerpt budget.
      if (lean && patchedPath) repoContext = locateRepoContext(query.repoPath, locateText, { ...locateOptions, hasCandidates: true, preferredFile: patchedPath }) ?? repoContext;
    }
    const repoLocateMs = performance.now() - locateStart;
    const totalMs = performance.now() - started;
    perfChannel.publish({ coldStartMs, dbMs, syncMs: 0, hostedInferenceMs: 0, networkTransitMs: 0, repoLocateMs, totalMs });
    const value = lean
      ? {
        search: { tier: "L1", timing: { totalMs: Math.round(totalMs * 10) / 10 } },
        status: candidates.length ? "CANDIDATES" : "NO_MATCH",
        action: candidates.length ? matches.action : "CONTINUE_WITHOUT_CATIZEN",
        candidates,
        ...(repoContext ? { repoContext } : {}),
      }
      : {
        search: { provider: "local-lexical", tier: "L1", timing: { totalMs } },
        status: candidates.length ? "CANDIDATES" : "NO_MATCH",
        action: candidates.length ? matches.action : "CONTINUE_WITHOUT_CATIZEN",
        candidates,
        ...(repoContext ? { repoContext } : {}),
      };
    return toolResponse(value, false, lean);
  } catch {
    return toolResponse({ status: "SEARCH_UNAVAILABLE", code: "FIX_STORE_UNAVAILABLE" }, true, lean);
  }
}

export function closeOfflineSearch() {
  store?.close();
  store = undefined;
}
