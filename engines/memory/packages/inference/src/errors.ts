import {
  AccountInactiveError,
  AccountStateUnavailableError,
  EstimateUnroutableError,
  IncompleteBatchError,
  InputTooLongError,
  InsufficientCreditsError,
  LoraLoadingError,
  ModelLoadFailedError,
  ModelLoadingError,
  PoolError,
  ProvisioningError,
  RateLimitError,
  RelayUnavailableError,
  RequestError,
  ResourceExhaustedError,
  SIEConnectionError,
  SIEError,
  ServerError,
  SpendLimitError,
} from "@superlinked/sie-sdk";

export type ProviderFailureKind =
  | "authentication"
  | "authorization"
  | "configuration"
  | "invalid_request"
  | "rate_limit"
  | "timeout"
  | "unavailable"
  | "budget_exhausted"
  | "schema"
  | "unknown";

export type InferenceStatus = "DEGRADED" | "INCONCLUSIVE";

export interface ProviderErrorInit {
  kind: ProviderFailureKind;
  operation: string;
  modelId?: string | null;
  statusCode?: number | null;
  requestId?: string | null;
  retryAfterMs?: number | null;
  retryable: boolean;
  attempts: number;
  cause?: unknown;
}

export class ConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigurationError";
  }
}

export class ProviderError extends Error {
  readonly kind: ProviderFailureKind;
  readonly operation: string;
  readonly modelId: string | null;
  readonly statusCode: number | null;
  readonly requestId: string | null;
  readonly retryAfterMs: number | null;
  readonly retryable: boolean;
  readonly attempts: number;

  constructor(message: string, init: ProviderErrorInit) {
    super(message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = "ProviderError";
    this.kind = init.kind;
    this.operation = init.operation;
    this.modelId = init.modelId ?? null;
    this.statusCode = init.statusCode ?? null;
    this.requestId = init.requestId ?? null;
    this.retryAfterMs = init.retryAfterMs ?? null;
    this.retryable = init.retryable;
    this.attempts = init.attempts;
  }

  get inferenceStatus(): InferenceStatus {
    return this.kind === "timeout" ||
      this.kind === "unavailable" ||
      this.kind === "rate_limit" ||
      this.kind === "budget_exhausted"
      ? "DEGRADED"
      : "INCONCLUSIVE";
  }
}

export interface ErrorContext {
  operation: string;
  modelId: string | null;
  attempts: number;
  apiKey: string | null;
}

function stringField(value: unknown, key: string): string | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = (value as Record<string, unknown>)[key];
  return typeof candidate === "string" && candidate.length > 0 ? candidate : null;
}

function numberField(value: unknown, key: string): number | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = (value as Record<string, unknown>)[key];
  return typeof candidate === "number" && Number.isFinite(candidate)
    ? candidate
    : null;
}

export function redactSecret(message: string, secret: string | null): string {
  if (secret === null || secret.length === 0) return message;
  return message.split(secret).join("[redacted]");
}

function make(
  error: unknown,
  context: ErrorContext,
  kind: ProviderFailureKind,
  retryable: boolean,
  retryAfterMs: number | null = null,
): ProviderError {
  const rawMessage =
    error instanceof Error && error.message.length > 0
      ? error.message
      : error instanceof Error
        ? error.name
        : String(error);
  const statusCode = numberField(error, "statusCode");
  const requestId = stringField(error, "requestId");
  const existingRetryAfter = numberField(error, "retryAfter");
  return new ProviderError(redactSecret(rawMessage, context.apiKey), {
    kind,
    operation: context.operation,
    modelId: context.modelId,
    statusCode,
    requestId,
    retryAfterMs: retryAfterMs ?? existingRetryAfter,
    retryable,
    attempts: context.attempts,
    cause: error,
  });
}

export function classifyProviderError(
  error: unknown,
  context: ErrorContext,
): ProviderError {
  if (error instanceof ProviderError) {
    return new ProviderError(redactSecret(error.message, context.apiKey), {
      kind: error.kind,
      operation: error.operation,
      modelId: error.modelId ?? context.modelId,
      statusCode: error.statusCode,
      requestId: error.requestId,
      retryAfterMs: error.retryAfterMs,
      retryable: error.retryable,
      attempts: context.attempts,
      cause: error.cause,
    });
  }

  if (error instanceof ConfigurationError) {
    return make(error, context, "configuration", false);
  }

  if (error instanceof RateLimitError) {
    return make(error, context, "rate_limit", true, error.retryAfter ?? null);
  }

  if (error instanceof InsufficientCreditsError || error instanceof SpendLimitError) {
    return make(error, context, "budget_exhausted", false);
  }

  if (error instanceof AccountInactiveError) {
    return make(error, context, "authorization", false);
  }

  if (error instanceof RelayUnavailableError) {
    return make(error, context, "unavailable", false);
  }

  if (error instanceof InputTooLongError) {
    return make(error, context, "invalid_request", false);
  }

  if (error instanceof IncompleteBatchError) {
    return make(error, context, "schema", false);
  }

  if (error instanceof RequestError) {
    const status = error.statusCode ?? numberField(error, "statusCode");
    if (status === 408) return make(error, context, "timeout", true);
    if (status === 429) {
      return make(error, context, "rate_limit", true, numberField(error, "retryAfter"));
    }
    if (status === 401) return make(error, context, "authentication", false);
    if (status === 403) return make(error, context, "authorization", false);
    if (status === 404) return make(error, context, "configuration", false);
    if (status === 422 || status === 400 || status === 413) {
      return make(error, context, "invalid_request", false);
    }
    return make(error, context, "invalid_request", false);
  }

  if (
    error instanceof ProvisioningError ||
    error instanceof LoraLoadingError ||
    error instanceof ModelLoadingError ||
    error instanceof ModelLoadFailedError ||
    error instanceof ResourceExhaustedError ||
    error instanceof AccountStateUnavailableError ||
    error instanceof EstimateUnroutableError
  ) {
    return make(error, context, "unavailable", true);
  }

  if (error instanceof ServerError) {
    return make(error, context, "unavailable", true);
  }

  if (error instanceof SIEConnectionError) {
    if (error.kind === "timeout") return make(error, context, "timeout", true);
    if (error.kind === "connect") return make(error, context, "unavailable", true);
    return make(error, context, "unavailable", false);
  }

  if (error instanceof PoolError) {
    return make(error, context, "configuration", false);
  }

  if (error instanceof SIEError) {
    return make(error, context, "unknown", false);
  }

  if (error instanceof TypeError) {
    return make(error, context, "configuration", false);
  }

  const name = error instanceof Error ? error.name : "";
  if (name === "AbortError" || name === "TimeoutError") {
    return make(error, context, "timeout", true);
  }

  return make(error, context, "unknown", false);
}
