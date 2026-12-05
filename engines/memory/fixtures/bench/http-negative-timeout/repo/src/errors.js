export class HttpClientError extends Error {
  constructor(message, code, config, request) {
    super(message);
    this.name = 'HttpClientError';
    this.code = code;
    this.config = config;
    this.request = request;
  }
}

export function createTimeoutError(timeout, config, request) {
  const clarify = Boolean(config?.transitional?.clarifyTimeoutError);
  const code = clarify ? 'ETIMEDOUT' : 'ECONNABORTED';
  const message = config?.timeoutErrorMessage || `timeout of ${timeout}ms exceeded`;
  return new HttpClientError(message, code, config, request);
}
