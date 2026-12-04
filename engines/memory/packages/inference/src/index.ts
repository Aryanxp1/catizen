export {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_MAX_BATCH_SIZE,
  DEFAULT_MAX_INFLIGHT,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_RETRY_MAX_DELAY_MS,
  DEFAULT_TIMEOUT_MS,
  SIE_ENV_KEYS,
  inspectEnvironment,
  loadInferenceConfig,
} from "./config.ts";
export type {
  Env,
  EnvPresence,
  InferenceConfig,
  ModelConfig,
  SIEEnvKey,
} from "./config.ts";

export {
  classifyProviderError,
  ConfigurationError,
  ProviderError,
  redactSecret,
} from "./errors.ts";
export type {
  ErrorContext,
  InferenceStatus,
  ProviderErrorInit,
  ProviderFailureKind,
} from "./errors.ts";

export { MemoryInferenceCache } from "./cache.ts";
export type { InferenceCache } from "./cache.ts";
export { Semaphore, chunk } from "./concurrency.ts";
export { canonicalJson, digestText, normalizeText, sha256Digest } from "./digest.ts";

export { InferenceClient, createInferenceClient } from "./client.ts";
export type {
  BudgetStatus,
  CacheOptions,
  CreateInferenceClientOptions,
  EmbedOptions,
  ExtractCallOptions,
  InferenceClientOptions,
  RerankOptions,
} from "./client.ts";

export { NativeSIETransport } from "./transport.ts";
export type { SIETransport } from "./transport.ts";

export { isDenseVector } from "./types.ts";
export type {
  CandidateDoc,
  EmbeddingBatch,
  EmbeddingItem,
  EvidenceText,
  ExtractedEntity,
  ExtractionField,
  ExtractionResult,
  FieldSpec,
  InferenceOperation,
  ModelVerification,
  Provenance,
  ProviderUsage,
  RankedDoc,
} from "./types.ts";
