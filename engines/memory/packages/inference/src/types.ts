import type {
  Classification,
  DetectedObject,
  Entity,
  Relation,
} from "@superlinked/sie-sdk";
import type { ProviderError } from "./errors.ts";

export type InferenceOperation = "embed" | "extract" | "rerank";

export interface EvidenceText {
  id?: string;
  text: string;
}

export interface FieldSpec {
  /** Stable field name returned in ExtractionResult.fields. */
  name: string;
  /** GLiNER label to match. Defaults to name. */
  label?: string;
  description?: string;
  required?: boolean;
}

export interface CandidateDoc {
  id?: string;
  text: string;
}

export interface ProviderUsage {
  inputTokens?: number;
  contentInputTokens?: number;
  outputTokens?: number;
  pairs?: number;
  images?: number;
  pages?: number;
  creditsCharged?: number;
  creditsChargedDecimal?: string;
  creditsDebited?: number;
  creditsDebitedDecimal?: string;
  rateBookVersion?: string;
}

export interface Provenance {
  provider: "sie";
  operation: InferenceOperation;
  modelId: string;
  latencyMs: number;
  requestId: string | null;
  inputDigest: string;
  /** null means the provider did not report usage. Missing is not zero. */
  usage: ProviderUsage | null;
  cacheHit: boolean;
  attempts: number;
}

export interface EmbeddingItem {
  index: number;
  vector: Float32Array;
  provenance: Provenance;
}

export interface EmbeddingBatch {
  mode: "dense";
  vectors: Float32Array[];
  items: EmbeddingItem[];
}

export type ExtractedEntity = Entity;

export interface ExtractionField {
  field: string;
  label: string;
  values: ExtractedEntity[];
}

export interface ExtractionResult {
  id: string | null;
  fields: ExtractionField[];
  entities: ExtractedEntity[];
  relations: Relation[];
  classifications: Classification[];
  objects: DetectedObject[];
  data: Record<string, unknown> | null;
  provenance: Provenance;
}

export interface RankedDoc {
  index: number;
  id: string | null;
  score: number;
  rank: number;
  provenance: Provenance;
}

export interface ModelVerification {
  modelId: string;
  found: boolean;
  state: string | null;
  outputs: string[];
  latencyMs: number;
  error: ProviderError | null;
}

export function isDenseVector(value: unknown): value is Float32Array {
  return value instanceof Float32Array && value.length > 0;
}
