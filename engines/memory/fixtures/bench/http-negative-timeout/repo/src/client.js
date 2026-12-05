import { httpAdapter } from './adapters/http.js';

export async function request(config) {
  return httpAdapter({
    method: 'GET',
    ...config,
  });
}
