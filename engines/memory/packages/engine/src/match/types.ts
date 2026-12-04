import type { CandidateDoc, EmbedOptions, RankedDoc, RerankOptions } from "@catizen/inference";
import type { EvidenceChunk } from "@catizen/indexer";
import type { VaccineManifest } from "@catizen/protocol";

export type MatchDirection = "repository-to-vaccine" | "vaccine-to-repository";

/**
 * The subset of @catizen/inference used by matching. An InferenceClient is
 * assignable to this interface, while tests can inject a deterministic driver.
 */
export interface MatchInferenceDriver {
  embed(
    texts: readonly string[],
    mode: "dense",
    options?: EmbedOptions,
  ): Promise<{ vectors: readonly Float32Array[] }>;
  rerank?(
    query: string,
    docs: readonly CandidateDoc[],
    options?: RerankOptions,
  ): Promise<readonly RankedDoc[]>;
}

/** Design defaults from the hybrid retrieval specification. */
export const DEFAULT_MATCH_LIMITS = {
  denseTopK: 30,
  lexicalTopK: 30,
  rerankTopK: 20,
  shortlistSize: 5,
  rrfK: 60,
  maxDocuments: 2_000,
} as const;

export interface MatchLimits {
  denseTopK: number;
  lexicalTopK: number;
  rerankTopK: number;
  shortlistSize: number;
  rrfK: number;
  maxDocuments: number;
}

export interface MatchOptions {
  limits?: Partial<MatchLimits>;
  /** Set false to compare the un-reranked fusion path. */
  rerank?: boolean;
  instruction?: string;
}

export type SupportedLanguage = "javascript" | "typescript";

export interface MatchFilters {
  /** Adapter-supported code languages. Documentation remains eligible. */
  languages?: readonly SupportedLanguage[];
  /** Restrict vaccine candidates to the supported failure families. */
  failureFamilies?: readonly VaccineManifest["failure_family"][];
  /** Stable vaccine ids as `id@version` or bare manifest ids. */
  revoked?: readonly string[];
  /** Escape hatch for documented dependency or version constraints. */
  allowVaccine?: (manifest: VaccineManifest) => boolean;
  allowChunk?: (chunk: EvidenceChunk) => boolean;
}

export interface RepositoryCapability {
  id?: string;
  text: string;
}

export interface MatchDocument {
  id: string;
  kind: "vaccine" | "symbol" | "test" | "documentation";
  text: string;
  digest?: string;
  manifest?: VaccineManifest;
  chunk?: EvidenceChunk;
}

export interface MatchCandidate {
  id: string;
  kind: "vaccine" | "symbol" | "test" | "documentation";
  text: string;
  /** Final 1-based rank after fusion and optional reranking. */
  rank: number;
  /** Rerank score when available, otherwise the reciprocal-rank-fusion score. */
  score: number;
  rrfScore: number;
  denseRank: number | null;
  lexicalRank: number | null;
  rerankRank: number | null;
  rerankScore: number | null;
  digest?: string;
  manifest?: VaccineManifest;
  chunk?: EvidenceChunk;
}

export interface MatchResult {
  direction: MatchDirection;
  query: { id: string | null; text: string };
  candidates: MatchCandidate[];
  shortlist: MatchCandidate[];
  limits: MatchLimits;
}

export interface ApplicabilityEvidence {
  id: string;
  text: string;
  /** Requirement statements this evidence confirms. */
  supports?: readonly string[];
  /** Requirement statements this evidence contradicts. */
  refutes?: readonly string[];
}

export interface RequirementDecision {
  requirement: string;
  kind: "prerequisite" | "exclusion";
  /** YES means the requirement holds; for exclusions that means it applies. */
  decision: "YES" | "NO" | "UNKNOWN";
  evidence: readonly string[];
  reason: string;
}

export type ApplicabilityDecision =
  | {
      decision: "YES";
      evidence: readonly string[];
      requirements: readonly RequirementDecision[];
    }
  | {
      decision: "NO" | "UNKNOWN";
      reason: string;
      evidence: readonly string[];
      requirements: readonly RequirementDecision[];
    };
