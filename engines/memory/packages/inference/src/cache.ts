export interface InferenceCache {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

function cloneValue<T>(value: T): T {
  if (value instanceof Float32Array) {
    return new Float32Array(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => cloneValue(entry)) as T;
  }
  if (typeof value === "object" && value !== null) {
    return structuredClone(value) as T;
  }
  return value;
}

export class MemoryInferenceCache implements InferenceCache {
  readonly maxEntries: number;
  private readonly entries = new Map<string, unknown>();

  constructor(maxEntries = 2_048) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError("maxEntries must be a positive integer");
    }
    this.maxEntries = maxEntries;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): unknown {
    const value = this.entries.get(key);
    return value === undefined ? undefined : cloneValue(value);
  }

  set(key: string, value: unknown): void {
    if (!this.entries.has(key) && this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
    this.entries.set(key, cloneValue(value));
  }

  clear(): void {
    this.entries.clear();
  }
}
