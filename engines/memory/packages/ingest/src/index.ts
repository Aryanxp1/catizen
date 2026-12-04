export { extractSourceClaims, importSource, parseGitHubSource, SourceUnavailableError } from "./source.ts";
export type { SourceEvidence } from "./source.ts";
export { draftFromManifest, importDraft } from "./draft.ts";
export { buildCuratedFix, deduplicateCuratedFixes, FixImportError, identifyObsoleteFixes, mechanismKeyFor } from "./fix-importer.ts";
export type { BuildCuratedFixOptions, CuratedFixRecord, UpstreamBugRecord } from "./fix-importer.ts";
export * from "./replay-qualify.ts";
