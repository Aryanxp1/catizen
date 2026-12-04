export { MatchInputError } from "./errors.ts";
export {
  buildCapabilityDocuments,
  buildVaccineDocuments,
  capabilityQuery,
  matchRepositoryToVaccines,
  matchVaccineToRepository,
  planProtection,
  vaccineDocument,
  vaccineKey,
  vaccineQuery,
} from "./corpus.ts";
export type {
  MatchRepositoryToVaccinesInput,
  MatchVaccineToRepositoryInput,
} from "./corpus.ts";
export {
  cosineSimilarity,
  denseRank,
  lexicalRank,
  rankDocuments,
  reciprocalRankFusion,
  resolveMatchLimits,
} from "./retrieval.ts";
export { assessApplicability } from "./applicability.ts";
export type { AssessApplicabilityInput } from "./applicability.ts";
export {
  DEFAULT_MATCH_LIMITS,
} from "./types.ts";
export type {
  ApplicabilityDecision,
  ApplicabilityEvidence,
  MatchCandidate,
  MatchDirection,
  MatchDocument,
  MatchFilters,
  MatchInferenceDriver,
  MatchLimits,
  MatchOptions,
  MatchResult,
  RepositoryCapability,
  RequirementDecision,
  SupportedLanguage,
} from "./types.ts";
