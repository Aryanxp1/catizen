import {
  SIEClient,
  type EncodeOptions,
  type EncodeResult,
  type ExtractOptions,
  type ExtractResult,
  type Item,
  type ModelInfo,
  type ScoreOptions,
  type ScoreResult,
} from "@superlinked/sie-sdk";
import type { InferenceConfig } from "./config.ts";

export interface SIETransport {
  encode(model: string, items: Item[], options?: EncodeOptions): Promise<EncodeResult[]>;
  score(
    model: string,
    query: Item,
    items: Item[],
    options?: ScoreOptions,
  ): Promise<ScoreResult>;
  extract(model: string, item: Item, options?: ExtractOptions): Promise<ExtractResult>;
  getModel?(model: string): Promise<ModelInfo>;
  close?(): Promise<void>;
}

export class NativeSIETransport implements SIETransport {
  readonly client: SIEClient;

  constructor(config: InferenceConfig) {
    const options = {
      timeoutMs: config.timeoutMs,
      waitForCapacity: config.waitForCapacity,
      apiKey: config.apiKey ?? "",
    };
    this.client = config.baseUrl === null
      ? new SIEClient(undefined, options)
      : new SIEClient(config.baseUrl, options);
  }

  async encode(
    model: string,
    items: Item[],
    options?: EncodeOptions,
  ): Promise<EncodeResult[]> {
    const result = await this.client.encode(model, items, options);
    return Array.isArray(result) ? result : [result];
  }

  async score(
    model: string,
    query: Item,
    items: Item[],
    options?: ScoreOptions,
  ): Promise<ScoreResult> {
    return await this.client.score(model, query, items, options);
  }

  async extract(
    model: string,
    item: Item,
    options?: ExtractOptions,
  ): Promise<ExtractResult> {
    return await this.client.extract(model, item, options);
  }

  async getModel(model: string): Promise<ModelInfo> {
    return await this.client.getModel(model);
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}
