import type {
  EncodeOptions,
  EncodeResult,
  ExtractOptions,
  ExtractResult,
  Item,
  ModelInfo,
  ScoreOptions,
  ScoreResult,
} from "@superlinked/sie-sdk";
import type { InferenceConfig } from "../src/config.ts";
import type { SIETransport } from "../src/transport.ts";

export interface RecordedEncode {
  model: string;
  items: Item[];
  options: EncodeOptions | undefined;
}

export interface RecordedScore {
  model: string;
  query: Item;
  items: Item[];
  options: ScoreOptions | undefined;
}

export interface RecordedExtract {
  model: string;
  item: Item;
  options: ExtractOptions | undefined;
}

export function makeConfig(overrides: Partial<InferenceConfig> = {}): InferenceConfig {
  const base: InferenceConfig = {
    baseUrl: "http://localhost:8080",
    apiKey: null,
    hasApiKey: false,
    models: {
      embed: "BAAI/bge-m3",
      extract: "urchade/gliner_multi-v2.1",
      rerank: "BAAI/bge-reranker-v2-m3",
    },
    maxInflight: 4,
    maxBatchSize: 32,
    maxAttempts: 3,
    timeoutMs: 60_000,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 4,
    waitForCapacity: false,
    budgetCredits: null,
    allowInsecureHttp: false,
    cacheEnabled: true,
    cacheNamespace: "test",
  };
  return {
    ...base,
    ...overrides,
    models: {
      ...base.models,
      ...(overrides.models ?? {}),
    },
  };
}

export class FakeTransport implements SIETransport {
  readonly encodeCalls: RecordedEncode[] = [];
  readonly scoreCalls: RecordedScore[] = [];
  readonly extractCalls: RecordedExtract[] = [];
  readonly getModelCalls: string[] = [];
  closed = 0;
  activeEncodes = 0;
  maxActiveEncodes = 0;

  encodeImpl:
    | ((model: string, items: Item[], options?: EncodeOptions) => Promise<EncodeResult[]>)
    | null = null;
  scoreImpl:
    | ((model: string, query: Item, items: Item[], options?: ScoreOptions) => Promise<ScoreResult>)
    | null = null;
  extractImpl:
    | ((model: string, item: Item, options?: ExtractOptions) => Promise<ExtractResult>)
    | null = null;
  getModelImpl: ((model: string) => Promise<ModelInfo>) | null = null;

  async encode(
    model: string,
    items: Item[],
    options?: EncodeOptions,
  ): Promise<EncodeResult[]> {
    this.encodeCalls.push({ model, items, options });
    if (this.encodeImpl !== null) return await this.encodeImpl(model, items, options);
    this.activeEncodes += 1;
    this.maxActiveEncodes = Math.max(this.maxActiveEncodes, this.activeEncodes);
    try {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return items.map((item, index) => ({
        ...(item.id === undefined ? {} : { id: item.id }),
        model,
        dense: new Float32Array([index + 1, index + 2, index + 3]),
        request: {
          id: `req-encode-${this.encodeCalls.length}`,
          usage: { inputTokens: items.length, creditsCharged: 0.5 },
        },
      }));
    } finally {
      this.activeEncodes -= 1;
    }
  }

  async score(
    model: string,
    query: Item,
    items: Item[],
    options?: ScoreOptions,
  ): Promise<ScoreResult> {
    this.scoreCalls.push({ model, query, items, options });
    if (this.scoreImpl !== null) return await this.scoreImpl(model, query, items, options);
    return {
      model,
      scores: items
        .map((item, index) => ({
          itemId: item.id ?? `item-${index}`,
          score: items.length - index,
          rank: index,
        }))
        .sort((left, right) => right.score - left.score),
      request: {
        id: `req-score-${this.scoreCalls.length}`,
        usage: { inputTokens: items.length, creditsCharged: 0.25 },
      },
    };
  }

  async extract(
    model: string,
    item: Item,
    options?: ExtractOptions,
  ): Promise<ExtractResult> {
    this.extractCalls.push({ model, item, options });
    if (this.extractImpl !== null) return await this.extractImpl(model, item, options);
    const labels = options?.labels ?? [];
    return {
      ...(item.id === undefined ? {} : { id: item.id }),
      model,
      entities: labels.map((label, index) => ({
        text: `${label}-value`,
        label,
        score: 0.9,
        start: index,
        end: index + label.length,
      })),
      relations: [],
      classifications: [],
      objects: [],
      request: {
        id: `req-extract-${this.extractCalls.length}`,
        usage: { inputTokens: 1, creditsCharged: 0.1 },
      },
    };
  }

  async getModel(model: string): Promise<ModelInfo> {
    this.getModelCalls.push(model);
    if (this.getModelImpl !== null) return await this.getModelImpl(model);
    return {
      name: model,
      loaded: true,
      state: "available",
      inputs: ["text"],
      outputs: ["dense"],
      aliases: [],
    };
  }

  async close(): Promise<void> {
    this.closed += 1;
  }
}
