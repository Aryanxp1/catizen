import { ConfigurationError } from "./errors.ts";

export type Env = Readonly<Record<string, string | undefined>>;

export const DEFAULT_MAX_INFLIGHT = 4;
export const DEFAULT_MAX_BATCH_SIZE = 32;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_RETRY_BASE_DELAY_MS = 250;
export const DEFAULT_RETRY_MAX_DELAY_MS = 4_000;

export const SIE_ENV_KEYS = [
  "SIE_API_KEY",
  "SIE_BASE_URL",
  "SIE_EMBED_MODEL",
  "SIE_EXTRACT_MODEL",
  "SIE_RERANK_MODEL",
  "MAX_INFLIGHT",
  "SIE_BUDGET",
  "SIE_MAX_BATCH",
  "SIE_MAX_ATTEMPTS",
  "SIE_TIMEOUT_MS",
  "SIE_RETRY_BASE_MS",
  "SIE_RETRY_MAX_MS",
  "SIE_WAIT_FOR_CAPACITY",
  "SIE_ALLOW_INSECURE_HTTP",
  "SIE_CACHE",
  "SIE_CACHE_NAMESPACE",
] as const;

export type SIEEnvKey = (typeof SIE_ENV_KEYS)[number];
export type EnvPresence = Record<SIEEnvKey, boolean>;

export interface ModelConfig {
  embed: string;
  extract: string;
  rerank: string;
}

export interface InferenceConfig {
  /** null means SIE Serverless (the SDK default when an API key is present). */
  baseUrl: string | null;
  apiKey: string | null;
  hasApiKey: boolean;
  models: ModelConfig;
  maxInflight: number;
  maxBatchSize: number;
  maxAttempts: number;
  timeoutMs: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
  waitForCapacity: boolean;
  budgetCredits: number | null;
  allowInsecureHttp: boolean;
  cacheEnabled: boolean;
  cacheNamespace: string;
}

export function inspectEnvironment(env: Env = process.env): EnvPresence {
  const presence = {} as EnvPresence;
  for (const key of SIE_ENV_KEYS) {
    presence[key] = read(env, key) !== undefined;
  }
  return presence;
}

function read(env: Env, key: string): string | undefined {
  const value = env[key];
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function requireValue(env: Env, key: string): string {
  const value = read(env, key);
  if (value === undefined) {
    throw new ConfigurationError(`Missing required environment variable ${key}`);
  }
  return value;
}

function parseInteger(
  env: Env,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = read(env, key);
  if (raw === undefined) return fallback;
  if (!/^[0-9]+$/.test(raw)) {
    throw new ConfigurationError(`${key} must be an integer between ${min} and ${max}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConfigurationError(`${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseNumber(
  env: Env,
  key: string,
  fallback: number | null,
  min: number,
): number | null {
  const raw = read(env, key);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min) {
    throw new ConfigurationError(`${key} must be a finite number greater than or equal to ${min}`);
  }
  return value;
}

function parseBoolean(env: Env, key: string, fallback: boolean): boolean {
  const raw = read(env, key);
  if (raw === undefined) return fallback;
  const normalized = raw.toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new ConfigurationError(`${key} must be one of true, false, 1, 0, yes, no, on, off`);
}

function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

function validateBaseUrl(raw: string, allowInsecureHttp: boolean): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigurationError(
      "SIE_BASE_URL must be an absolute http(s) URL, for example http://localhost:8080",
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConfigurationError("SIE_BASE_URL must use http or https");
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new ConfigurationError("SIE_BASE_URL must not embed credentials; use SIE_API_KEY");
  }
  if (url.protocol === "http:" && !isLoopback(url.hostname) && !allowInsecureHttp) {
    throw new ConfigurationError(
      "SIE_BASE_URL must use https for a non-loopback host; set SIE_ALLOW_INSECURE_HTTP=true only for a trusted private network",
    );
  }
  const href = url.toString();
  return href.endsWith("/") ? href.slice(0, -1) : href;
}

export function loadInferenceConfig(env: Env = process.env, options: { embedOnly?: boolean } = {}): InferenceConfig {
  const baseUrlRaw = read(env, "SIE_BASE_URL");
  const apiKey = env["SIE_API_KEY"]?.trim() ? env["SIE_API_KEY"] : undefined;
  const allowInsecureHttp = parseBoolean(env, "SIE_ALLOW_INSECURE_HTTP", false);

  if (baseUrlRaw === undefined && apiKey === undefined) {
    throw new ConfigurationError(
      "SIE is not configured: set SIE_API_KEY for SIE Serverless or SIE_BASE_URL for a local SIE server",
    );
  }

  const baseUrl = baseUrlRaw === undefined
    ? null
    : validateBaseUrl(baseUrlRaw, allowInsecureHttp);

  const embed = requireValue(env, "SIE_EMBED_MODEL");
  const models: ModelConfig = {
    embed,
    extract: options.embedOnly ? embed : requireValue(env, "SIE_EXTRACT_MODEL"),
    rerank: options.embedOnly ? embed : requireValue(env, "SIE_RERANK_MODEL"),
  };

  const retryBaseDelayMs = parseInteger(env, "SIE_RETRY_BASE_MS", DEFAULT_RETRY_BASE_DELAY_MS, 1, 60_000);
  const retryMaxDelayMs = parseInteger(env, "SIE_RETRY_MAX_MS", DEFAULT_RETRY_MAX_DELAY_MS, 1, 300_000);
  if (retryMaxDelayMs < retryBaseDelayMs) {
    throw new ConfigurationError("SIE_RETRY_MAX_MS must be greater than or equal to SIE_RETRY_BASE_MS");
  }

  return {
    baseUrl,
    apiKey: apiKey ?? null,
    hasApiKey: apiKey !== undefined,
    models,
    maxInflight: parseInteger(env, "MAX_INFLIGHT", DEFAULT_MAX_INFLIGHT, 1, 64),
    maxBatchSize: parseInteger(env, "SIE_MAX_BATCH", DEFAULT_MAX_BATCH_SIZE, 1, 256),
    maxAttempts: parseInteger(env, "SIE_MAX_ATTEMPTS", DEFAULT_MAX_ATTEMPTS, 1, 8),
    timeoutMs: parseInteger(env, "SIE_TIMEOUT_MS", DEFAULT_TIMEOUT_MS, 1_000, 600_000),
    retryBaseDelayMs,
    retryMaxDelayMs,
    waitForCapacity: parseBoolean(env, "SIE_WAIT_FOR_CAPACITY", false),
    budgetCredits: parseNumber(env, "SIE_BUDGET", null, 0),
    allowInsecureHttp,
    cacheEnabled: parseBoolean(env, "SIE_CACHE", true),
    cacheNamespace: read(env, "SIE_CACHE_NAMESPACE") ?? "default",
  };
}
