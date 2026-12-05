import { HttpClientError } from './errors.js';

export function parseTimeoutBudget(config) {
  if (config.timeout === undefined || config.timeout === null) {
    return 0;
  }
  const timeout = Number.parseInt(config.timeout, 10);
  if (Number.isNaN(timeout)) {
    throw new HttpClientError('error trying to parse `config.timeout` to int', 'ERR_BAD_OPTION_VALUE', config);
  }
  return timeout;
}

export function resolveEffectiveTimeout(config) {
  if (typeof config.deadline === 'number' && config.timeout === undefined) {
    return config.deadline - Date.now();
  }
  return parseTimeoutBudget(config);
}
