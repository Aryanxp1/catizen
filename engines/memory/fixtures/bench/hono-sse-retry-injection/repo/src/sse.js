import { StreamingApi } from './stream.js';

export class SSEStreamingApi extends StreamingApi {
  async writeSSE(message) {
    const data = message.data
      .split(/\r\n|\r|\n/)
      .map((line) => `data: ${line}`)
      .join('\n');

    const parts = [data];

    if (message.event) {
      if (/[\r\n]/.test(message.event)) {
        throw new Error('Invalid SSE field "event": line breaks are not allowed');
      }
      parts.push(`event: ${message.event}`);
    }

    if (message.id) {
      if (/[\r\n]/.test(message.id)) {
        throw new Error('Invalid SSE field "id": line breaks are not allowed');
      }
      parts.push(`id: ${message.id}`);
    }

    if (message.retry !== undefined) {
      parts.push(`retry: ${message.retry}`);
    }

    await this.write(`${parts.join('\n')}\n\n`);
  }
}

export async function streamSSE(callback) {
  const api = new SSEStreamingApi();
  try {
    await callback(api);
  } finally {
    await api.close();
  }
  return api.readAll();
}
