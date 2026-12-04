import assert from "node:assert/strict";
import test from "node:test";
import {
  InsufficientCreditsError,
  RateLimitError,
  RequestError,
  SIEConnectionError,
  ServerError,
} from "@superlinked/sie-sdk";
import {
  classifyProviderError,
  ProviderError,
  redactSecret,
} from "../src/index.ts";

const baseContext = {
  operation: "embed",
  modelId: "BAAI/bge-m3",
  attempts: 1,
  apiKey: "secret-key",
};

test("classifies rate limits as retryable with retry guidance", () => {
  const error = classifyProviderError(
    new RateLimitError("slow down", { retryAfter: 750, requestId: "req-1" }),
    { ...baseContext, attempts: 2 },
  );
  assert.equal(error.kind, "rate_limit");
  assert.equal(error.retryable, true);
  assert.equal(error.retryAfterMs, 750);
  assert.equal(error.requestId, "req-1");
  assert.equal(error.attempts, 2);
  assert.equal(error.inferenceStatus, "DEGRADED");
});

test("classifies authentication and validation failures as nonretryable", () => {
  const auth = classifyProviderError(new RequestError("bad key", "AUTH", 401), baseContext);
  assert.equal(auth.kind, "authentication");
  assert.equal(auth.retryable, false);
  assert.equal(auth.inferenceStatus, "INCONCLUSIVE");

  const validation = classifyProviderError(
    new RequestError("bad body", "VALIDATION_ERROR", 422),
    baseContext,
  );
  assert.equal(validation.kind, "invalid_request");
  assert.equal(validation.retryable, false);
});

test("classifies server and connection failures as retryable", () => {
  const server = classifyProviderError(new ServerError("boom", "INTERNAL", 503), baseContext);
  assert.equal(server.kind, "unavailable");
  assert.equal(server.retryable, true);

  const timeout = classifyProviderError(new SIEConnectionError("timed out", "timeout"), baseContext);
  assert.equal(timeout.kind, "timeout");
  assert.equal(timeout.retryable, true);

  const dns = classifyProviderError(new SIEConnectionError("bad dns", "other"), baseContext);
  assert.equal(dns.kind, "unavailable");
  assert.equal(dns.retryable, false);
});

test("classifies insufficient credits as a terminal budget failure", () => {
  const error = classifyProviderError(
    new InsufficientCreditsError("no credits", { requestId: "req-pay" }),
    baseContext,
  );
  assert.equal(error.kind, "budget_exhausted");
  assert.equal(error.retryable, false);
  assert.equal(error.requestId, "req-pay");
  assert.equal(error.inferenceStatus, "DEGRADED");
});

test("redacts the configured API key from provider messages", () => {
  assert.equal(redactSecret("key secret-key rejected", "secret-key"), "key [redacted] rejected");
  const error = classifyProviderError(new Error("key secret-key rejected"), baseContext);
  assert.equal(error.message.includes("secret-key"), false);
  assert.equal(error.message.includes("[redacted]"), true);
});

test("preserves an existing typed provider error and records the attempt", () => {
  const original = new ProviderError("upstream down", {
    kind: "unavailable",
    operation: "rerank",
    modelId: "reranker",
    retryable: true,
    attempts: 1,
  });
  const classified = classifyProviderError(original, { ...baseContext, attempts: 3 });
  assert.equal(classified.kind, "unavailable");
  assert.equal(classified.operation, "rerank");
  assert.equal(classified.modelId, "reranker");
  assert.equal(classified.attempts, 3);
  assert.equal(classified.retryable, true);
});
