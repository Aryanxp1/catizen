import type {
  EncodeOptions,
  EncodeResult,
  ExtractOptions,
  ScoreOptions,
} from "@superlinked/sie-sdk";
import { MemoryInferenceCache, type InferenceCache } from "./cache.ts";
import { chunk, Semaphore } from "./concurrency.ts";
import type { InferenceConfig } from "./config.ts";
import { digestText, normalizeText, sha256Digest } from "./digest.ts";
import {
  classifyProviderError,
  ConfigurationError,
  ProviderError,
} from "./errors.ts";
import {
  isDenseVector,
  type CandidateDoc,
  type EmbeddingBatch,
  type EmbeddingItem,
  type EvidenceText,
  type ExtractionField,
  type ExtractionResult,
  type FieldSpec,
  type ModelVerification,
  type ProviderUsage,
  type Provenance,
  type RankedDoc,
} from "./types.ts";
import { NativeSIETransport, type SIETransport } from "./transport.ts";

type RequestMetadata = NonNullable<EncodeResult["request"]>;

type CachedExtraction = {
  entities: ExtractionResult["entities"];
  relations: ExtractionResult["relations"];
  classifications: ExtractionResult["classifications"];
  objects: ExtractionResult["objects"];
  data: Record<string, unknown> | null;
};

export interface CacheOptions {
  /** Defaults to SIE_CACHE, which defaults to true. */
  cache?: boolean;
  /** Cache namespace. Keep tenants separate when sharing a cache instance. */
  namespace?: string;
}

export interface EmbedOptions extends CacheOptions {
  instruction?: string;
  isQuery?: boolean;
  adapterOptions?: Record<string, unknown>;
}

export interface ExtractCallOptions extends CacheOptions {
  threshold?: number;
  instruction?: string;
  adapterOptions?: Record<string, unknown>;
}

export interface RerankOptions {
  instruction?: string;
  adapterOptions?: Record<string, unknown>;
}

export interface BudgetStatus {
  maxCredits: number | null;
  settledCredits: number;
  unknownUsageRequests: number;
  remainingCredits: number | null;
  exhausted: boolean;
}

export interface InferenceClientOptions {
  config: InferenceConfig;
  transport?: SIETransport;
  cache?: InferenceCache;
  sleep?: (delayMs: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

export interface CreateInferenceClientOptions extends InferenceClientOptions {
  /** Defaults to true: verify every configured model ID with GET /v1/models/{id}. */
  verifyModels?: boolean;
}

const RETRY_AFTER_CAP_MS = 30_000;

class BudgetLedger {
  private readonly maxCredits: number | null;
  private settledCredits = 0;
  private unknownUsageRequests = 0;

  constructor(maxCredits: number | null) {
    this.maxCredits = maxCredits;
  }

  record(usage: ProviderUsage | null, cacheHit: boolean): void {
    if (cacheHit) return;
    const credits = usage?.creditsDebited ?? usage?.creditsCharged;
    if (typeof credits === "number" && Number.isFinite(credits)) {
      this.settledCredits += credits;
    } else {
      this.unknownUsageRequests += 1;
    }
  }

  get exhausted(): boolean {
    return this.maxCredits !== null && this.settledCredits >= this.maxCredits;
  }

  status(): BudgetStatus {
    return {
      maxCredits: this.maxCredits,
      settledCredits: this.settledCredits,
      unknownUsageRequests: this.unknownUsageRequests,
      remainingCredits: this.maxCredits === null
        ? null
        : Math.max(0, this.maxCredits - this.settledCredits),
      exhausted: this.exhausted,
    };
  }
}

function usageFrom(meta: RequestMetadata | undefined): ProviderUsage | null {
  if (meta === undefined) return null;
  const usage = meta.usage;
  const result: ProviderUsage = {};
  let found = false;

  if (usage !== undefined) {
    if (typeof usage.inputTokens === "number") {
      result.inputTokens = usage.inputTokens;
      found = true;
    }
    if (typeof usage.contentInputTokens === "number") {
      result.contentInputTokens = usage.contentInputTokens;
      found = true;
    }
    if (typeof usage.outputTokens === "number") {
      result.outputTokens = usage.outputTokens;
      found = true;
    }
    if (typeof usage.pairs === "number") {
      result.pairs = usage.pairs;
      found = true;
    }
    if (typeof usage.images === "number") {
      result.images = usage.images;
      found = true;
    }
    if (typeof usage.pages === "number") {
      result.pages = usage.pages;
      found = true;
    }
    if (typeof usage.creditsCharged === "number") {
      result.creditsCharged = usage.creditsCharged;
      found = true;
    }
    if (typeof usage.creditsChargedDecimal === "string") {
      result.creditsChargedDecimal = usage.creditsChargedDecimal;
      found = true;
    }
    if (typeof usage.rateBookVersion === "string") {
      result.rateBookVersion = usage.rateBookVersion;
      found = true;
    }
  }

  if (typeof meta.creditsDebited === "number") {
    result.creditsDebited = meta.creditsDebited;
    found = true;
  }
  if (typeof meta.creditsDebitedDecimal === "string") {
    result.creditsDebitedDecimal = meta.creditsDebitedDecimal;
    found = true;
  }
  if (typeof meta.rateBookVersion === "string") {
    result.rateBookVersion = meta.rateBookVersion;
    found = true;
  }

  return found ? result : null;
}

function fieldsFrom(
  schema: readonly FieldSpec[],
  entities: ExtractionResult["entities"],
): ExtractionField[] {
  return schema.map((field) => {
    const label = field.label ?? field.name;
    return {
      field: field.name,
      label,
      values: entities.filter((entity) => entity.label === label),
    };
  });
}

function validateSchema(schema: readonly FieldSpec[]): void {
  if (schema.length === 0) {
    throw new ConfigurationError("extract requires at least one FieldSpec");
  }
  const names = new Set<string>();
  for (const field of schema) {
    if (field.name.trim().length === 0) {
      throw new ConfigurationError("FieldSpec.name must not be empty");
    }
    if (names.has(field.name)) {
      throw new ConfigurationError(`Duplicate FieldSpec.name ${field.name}`);
    }
    names.add(field.name);
  }
}

export class InferenceClient {
  readonly config: InferenceConfig;
  private readonly transport: SIETransport;
  private readonly cache: InferenceCache;
  private readonly semaphore: Semaphore;
  private readonly budget: BudgetLedger;
  private readonly sleep: (delayMs: number) => Promise<void>;
  private readonly random: () => number;
  private readonly now: () => number;
  private closed = false;

  constructor(options: InferenceClientOptions) {
    this.config = options.config;
    this.transport = options.transport ?? new NativeSIETransport(options.config);
    this.cache = options.cache ?? new MemoryInferenceCache();
    this.semaphore = new Semaphore(options.config.maxInflight);
    this.budget = new BudgetLedger(options.config.budgetCredits);
    this.sleep = options.sleep ?? ((delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)));
    this.random = options.random ?? Math.random;
    this.now = options.now ?? (() => performance.now());
  }

  budgetStatus(): BudgetStatus {
    return this.budget.status();
  }

  async embed(
    texts: readonly string[],
    mode: "dense" = "dense",
    options: EmbedOptions = {},
  ): Promise<EmbeddingBatch> {
    this.assertOpen();
    if (mode !== "dense") {
      throw new ConfigurationError("Only dense embeddings are supported");
    }
    const modelId = this.config.models.embed;
    this.assertBudget("embed", modelId);

    const cacheEnabled = options.cache ?? this.config.cacheEnabled;
    const namespace = options.namespace ?? this.config.cacheNamespace;
    const callConfigDigest = sha256Digest({
      model: modelId,
      instruction: options.instruction ?? null,
      isQuery: options.isQuery ?? false,
      adapterOptions: options.adapterOptions ?? null,
    });
    const items: Array<EmbeddingItem | undefined> = new Array(texts.length);
    const misses: number[] = [];
    const digests: string[] = new Array(texts.length);
    const keys: string[] = new Array(texts.length);

    for (const [index, text] of texts.entries()) {
      const inputDigest = digestText(text);
      digests[index] = inputDigest;
      const key = `embed:${namespace}:${callConfigDigest}:${inputDigest}`;
      keys[index] = key;
      if (cacheEnabled) {
        const cached = this.cache.get(key);
        if (cached instanceof Float32Array && cached.length > 0) {
          items[index] = {
            index,
            vector: new Float32Array(cached),
            provenance: this.cachedProvenance("embed", modelId, inputDigest),
          };
          continue;
        }
      }
      misses.push(index);
    }

    const encodeOptions: EncodeOptions = { outputTypes: ["dense"] };
    if (options.instruction !== undefined) encodeOptions.instruction = options.instruction;
    if (options.isQuery !== undefined) encodeOptions.isQuery = options.isQuery;
    if (options.adapterOptions !== undefined) encodeOptions.adapterOptions = options.adapterOptions;

    await Promise.all(
      chunk(misses, this.config.maxBatchSize).map(async (batch) => {
        const batchDigest = sha256Digest({
          operation: "embed",
          model: modelId,
          texts: batch.map((index) => normalizeText(requiredText(texts, index))),
        });
        const inputs = batch.map((index) => ({
          id: `embed-${index}`,
          text: requiredText(texts, index),
        }));
        const outcome = await this.runWithRetry(
          "embed",
          modelId,
          batchDigest,
          () => this.transport.encode(modelId, inputs, encodeOptions),
        );
        const results = outcome.value;
        if (results.length !== batch.length) {
          throw new ProviderError(
            `SIE encode returned ${results.length} results for ${batch.length} inputs`,
            {
              kind: "schema",
              operation: "embed",
              modelId,
              retryable: false,
              attempts: outcome.attempts,
            },
          );
        }

        const firstMeta = results[0]?.request;
        const usage = usageFrom(firstMeta);
        const requestId = firstMeta?.id ?? null;
        this.budget.record(usage, false);

        for (let offset = 0; offset < batch.length; offset += 1) {
          const index = batch[offset];
          const result = results[offset];
          if (index === undefined || result === undefined) continue;
          const dense = result.dense;
          if (!isDenseVector(dense)) {
            throw new ProviderError("SIE encode result did not include a dense vector", {
              kind: "schema",
              operation: "embed",
              modelId: result.model ?? modelId,
              requestId,
              retryable: false,
              attempts: outcome.attempts,
            });
          }
          const vector = new Float32Array(dense);
          items[index] = {
            index,
            vector,
            provenance: {
              provider: "sie",
              operation: "embed",
              modelId: result.model ?? modelId,
              latencyMs: outcome.latencyMs,
              requestId,
              inputDigest: digests[index] ?? batchDigest,
              usage,
              cacheHit: false,
              attempts: outcome.attempts,
            },
          };
          const key = keys[index];
          if (cacheEnabled && key !== undefined) this.cache.set(key, vector);
        }
      }),
    );

    const complete = items.filter((item): item is EmbeddingItem => item !== undefined);
    if (complete.length !== texts.length) {
      throw new ProviderError("SIE encode did not produce every requested vector", {
        kind: "schema",
        operation: "embed",
        modelId,
        retryable: false,
        attempts: 1,
      });
    }
    complete.sort((left, right) => left.index - right.index);
    return {
      mode: "dense",
      vectors: complete.map((item) => item.vector),
      items: complete,
    };
  }

  async extract(
    input: EvidenceText,
    schema: readonly FieldSpec[],
    options: ExtractCallOptions = {},
  ): Promise<ExtractionResult> {
    this.assertOpen();
    validateSchema(schema);
    const modelId = this.config.models.extract;
    this.assertBudget("extract", modelId);

    const labels = [...new Set(schema.map((field) => field.label ?? field.name))];
    const inputDigest = digestText(input.text);
    const cacheKey = `extract:${options.namespace ?? this.config.cacheNamespace}:${sha256Digest({
      model: modelId,
      labels,
      threshold: options.threshold ?? null,
      instruction: options.instruction ?? null,
      adapterOptions: options.adapterOptions ?? null,
      text: normalizeText(input.text),
    })}`;
    const cacheEnabled = options.cache ?? this.config.cacheEnabled;
    if (cacheEnabled) {
      const cached = this.cache.get(cacheKey);
      if (isCachedExtraction(cached)) {
        return this.extractionFrom(
          cached,
          input.id ?? null,
          this.cachedProvenance("extract", modelId, inputDigest),
          schema,
        );
      }
    }

    const extractOptions: ExtractOptions = { labels };
    if (options.threshold !== undefined) extractOptions.threshold = options.threshold;
    if (options.instruction !== undefined) extractOptions.instruction = options.instruction;
    if (options.adapterOptions !== undefined) extractOptions.adapterOptions = options.adapterOptions;

    const item = input.id === undefined
      ? { text: input.text }
      : { id: input.id, text: input.text };
    const outcome = await this.runWithRetry(
      "extract",
      modelId,
      inputDigest,
      () => this.transport.extract(modelId, item, extractOptions),
    );
    const result = outcome.value;
    const usage = usageFrom(result.request);
    const requestId = result.request?.id ?? null;
    this.budget.record(usage, false);

    if (result.error !== undefined) {
      throw new ProviderError(
        `SIE extraction failed with ${result.error.code}`,
        {
          kind: "schema",
          operation: "extract",
          modelId: result.model ?? modelId,
          requestId,
          retryable: false,
          attempts: outcome.attempts,
        },
      );
    }

    const cached: CachedExtraction = {
      entities: requireArray(result.entities, "entities", modelId, requestId, outcome.attempts),
      relations: requireArray(result.relations, "relations", modelId, requestId, outcome.attempts),
      classifications: requireArray(result.classifications, "classifications", modelId, requestId, outcome.attempts),
      objects: requireArray(result.objects, "objects", modelId, requestId, outcome.attempts),
      data: result.data ?? null,
    };
    if (cacheEnabled) this.cache.set(cacheKey, cached);

    return this.extractionFrom(cached, input.id ?? result.id ?? null, {
      provider: "sie",
      operation: "extract",
      modelId: result.model ?? modelId,
      latencyMs: outcome.latencyMs,
      requestId,
      inputDigest,
      usage,
      cacheHit: false,
      attempts: outcome.attempts,
    }, schema);
  }

  async rerank(
    query: string,
    docs: readonly CandidateDoc[],
    options: RerankOptions = {},
  ): Promise<RankedDoc[]> {
    this.assertOpen();
    if (query.trim().length === 0) {
      throw new ConfigurationError("rerank requires a non-empty query");
    }
    if (docs.length === 0) return [];
    const modelId = this.config.models.rerank;
    this.assertBudget("rerank", modelId);

    const scoreOptions: ScoreOptions = {};
    if (options.instruction !== undefined) scoreOptions.instruction = options.instruction;
    if (options.adapterOptions !== undefined) scoreOptions.adapterOptions = options.adapterOptions;

    const results: RankedDoc[] = [];
    await Promise.all(
      chunk(docs.map((doc, index) => ({ doc, index })), this.config.maxBatchSize).map(
        async (batch) => {
          const batchDigest = sha256Digest({
            operation: "rerank",
            model: modelId,
            query: normalizeText(query),
            docs: batch.map((entry) => ({
              index: entry.index,
              id: entry.doc.id ?? null,
              text: normalizeText(entry.doc.text),
            })),
            instruction: options.instruction ?? null,
            adapterOptions: options.adapterOptions ?? null,
          });
          const items = batch.map((entry) => ({
            id: `candidate-${entry.index}`,
            text: entry.doc.text,
          }));
          const outcome = await this.runWithRetry(
            "rerank",
            modelId,
            batchDigest,
            () => this.transport.score(modelId, { text: query }, items, scoreOptions),
          );
          const scoreResult = outcome.value;
          const usage = usageFrom(scoreResult.request);
          const requestId = scoreResult.request?.id ?? null;
          this.budget.record(usage, false);

          if (!Array.isArray(scoreResult.scores)) {
            throw new ProviderError("SIE score response did not include a scores array", {
              kind: "schema",
              operation: "rerank",
              modelId,
              requestId,
              retryable: false,
              attempts: outcome.attempts,
            });
          }

          const byId = new Map<string, number>();
          for (const score of scoreResult.scores) {
            if (typeof score.itemId !== "string" || typeof score.score !== "number" || !Number.isFinite(score.score)) {
              throw new ProviderError("SIE score response contained a malformed score entry", {
                kind: "schema",
                operation: "rerank",
                modelId,
                requestId,
                retryable: false,
                attempts: outcome.attempts,
              });
            }
            if (byId.has(score.itemId)) {
              throw new ProviderError("SIE score response repeated an item id", {
                kind: "schema",
                operation: "rerank",
                modelId,
                requestId,
                retryable: false,
                attempts: outcome.attempts,
              });
            }
            byId.set(score.itemId, score.score);
          }

          for (const entry of batch) {
            const score = byId.get(`candidate-${entry.index}`);
            if (score === undefined) {
              throw new ProviderError("SIE score response omitted a document", {
                kind: "schema",
                operation: "rerank",
                modelId,
                requestId,
                retryable: false,
                attempts: outcome.attempts,
              });
            }
            results.push({
              index: entry.index,
              id: entry.doc.id ?? null,
              score,
              rank: 0,
              provenance: {
                provider: "sie",
                operation: "rerank",
                modelId: scoreResult.model ?? modelId,
                latencyMs: outcome.latencyMs,
                requestId,
                inputDigest: digestText(entry.doc.text),
                usage,
                cacheHit: false,
                attempts: outcome.attempts,
              },
            });
          }
        },
      ),
    );

    results.sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return left.index - right.index;
    });
    return results.map((entry, rank) => ({ ...entry, rank }));
  }

  async verifyModels(): Promise<ModelVerification[]> {
    this.assertOpen();
    const getModel = this.transport.getModel;
    if (getModel === undefined) {
      throw new ConfigurationError("The injected SIE transport does not support model verification");
    }
    const modelIds = [
      ...new Set([
        this.config.models.embed,
        this.config.models.extract,
        this.config.models.rerank,
      ]),
    ];
    return await Promise.all(
      modelIds.map(async (modelId): Promise<ModelVerification> => {
        const startedAt = this.now();
        try {
          const info = await this.semaphore.run(() => getModel.call(this.transport, modelId));
          return {
            modelId,
            found: true,
            state: info.state ?? null,
            outputs: info.outputs,
            latencyMs: Math.max(0, Math.round(this.now() - startedAt)),
            error: null,
          };
        } catch (error) {
          const providerError = classifyProviderError(error, {
            operation: "verify",
            modelId,
            attempts: 1,
            apiKey: this.config.apiKey,
          });
          return {
            modelId,
            found: false,
            state: null,
            outputs: [],
            latencyMs: Math.max(0, Math.round(this.now() - startedAt)),
            error: providerError,
          };
        }
      }),
    );
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.transport.close !== undefined) {
      await this.transport.close();
    }
  }

  private async runWithRetry<T>(
    operation: "embed" | "extract" | "rerank",
    modelId: string,
    _inputDigest: string,
    call: () => Promise<T>,
  ): Promise<{ value: T; attempts: number; latencyMs: number }> {
    this.assertOpen();
    this.assertBudget(operation, modelId);
    const startedAt = this.now();
    let lastError: ProviderError | null = null;

    for (let attempt = 1; attempt <= this.config.maxAttempts; attempt += 1) {
      try {
        const value = await this.semaphore.run(call);
        return {
          value,
          attempts: attempt,
          latencyMs: Math.max(0, Math.round(this.now() - startedAt)),
        };
      } catch (error) {
        const providerError = classifyProviderError(error, {
          operation,
          modelId,
          attempts: attempt,
          apiKey: this.config.apiKey,
        });
        lastError = providerError;
        if (!providerError.retryable || attempt >= this.config.maxAttempts) {
          throw providerError;
        }
        const delay = this.retryDelay(attempt, providerError.retryAfterMs);
        if (delay > 0) await this.sleep(delay);
      }
    }

    throw lastError ?? new ProviderError("SIE request failed", {
      kind: "unknown",
      operation,
      modelId,
      retryable: false,
      attempts: this.config.maxAttempts,
    });
  }

  private retryDelay(attempt: number, retryAfterMs: number | null): number {
    if (retryAfterMs !== null && retryAfterMs >= 0) {
      return Math.min(RETRY_AFTER_CAP_MS, retryAfterMs);
    }
    const exponential = Math.min(
      this.config.retryMaxDelayMs,
      this.config.retryBaseDelayMs * 2 ** (attempt - 1),
    );
    const jitter = Math.floor(this.random() * Math.min(this.config.retryBaseDelayMs, exponential));
    return Math.min(this.config.retryMaxDelayMs, exponential + jitter);
  }

  private cachedProvenance(
    operation: "embed" | "extract",
    modelId: string,
    inputDigest: string,
  ): Provenance {
    return {
      provider: "sie",
      operation,
      modelId,
      latencyMs: 0,
      requestId: null,
      inputDigest,
      usage: null,
      cacheHit: true,
      attempts: 0,
    };
  }

  private extractionFrom(
    cached: CachedExtraction,
    id: string | null,
    provenance: Provenance,
    schema: readonly FieldSpec[] = [],
  ): ExtractionResult {
    const fields = schema.length > 0 ? fieldsFrom(schema, cached.entities) : [];
    return {
      id,
      fields,
      entities: cached.entities,
      relations: cached.relations,
      classifications: cached.classifications,
      objects: cached.objects,
      data: cached.data,
      provenance,
    };
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new ConfigurationError("InferenceClient is closed");
    }
  }

  private assertBudget(operation: string, modelId: string): void {
    if (!this.budget.exhausted) return;
    const status = this.budget.status();
    throw new ProviderError(
      `SIE budget exhausted: ${status.settledCredits} credits settled against a cap of ${status.maxCredits ?? "unknown"}`,
      {
        kind: "budget_exhausted",
        operation,
        modelId,
        retryable: false,
        attempts: 0,
      },
    );
  }
}

function requiredText(texts: readonly string[], index: number): string {
  const text = texts[index];
  if (text === undefined) {
    throw new ConfigurationError(`Missing text at index ${index}`);
  }
  return text;
}

function requireArray<T>(
  value: T[],
  field: string,
  modelId: string,
  requestId: string | null,
  attempts: number,
): T[] {
  if (!Array.isArray(value)) {
    throw new ProviderError(`SIE extract response did not include ${field}`, {
      kind: "schema",
      operation: "extract",
      modelId,
      requestId,
      retryable: false,
      attempts,
    });
  }
  return value;
}

function isCachedExtraction(value: unknown): value is CachedExtraction {
  return typeof value === "object" && value !== null;
}

export async function createInferenceClient(
  options: CreateInferenceClientOptions,
): Promise<InferenceClient> {
  const client = new InferenceClient(options);
  if (options.verifyModels ?? true) {
    try {
      const checks = await client.verifyModels();
      const bad = checks.find((check) => !check.found || check.state === "failed");
      if (bad !== undefined) {
        const error = bad.error ?? new ProviderError(
          `SIE model ${bad.modelId} is not available`,
          {
            kind: "configuration",
            operation: "verify",
            modelId: bad.modelId,
            retryable: false,
            attempts: 1,
          },
        );
        await client.close();
        throw error;
      }
    } catch (error) {
      await client.close();
      throw error;
    }
  }
  return client;
}
