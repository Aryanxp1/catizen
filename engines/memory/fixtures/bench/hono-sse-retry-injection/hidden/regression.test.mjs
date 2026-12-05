import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SSEStreamingApi, streamSSE } from '../index.js';

describe('writeSSE retry field injection regression', () => {
  it('rejects newline in retry field', async () => {
    const api = new SSEStreamingApi();
    await assert.rejects(
      api.writeSSE({ data: 'hello', retry: '1000\ndata: injected' }),
      Error,
    );
    assert.equal(api.readAll(), '');
  });

  it('rejects carriage return in retry field', async () => {
    const api = new SSEStreamingApi();
    await assert.rejects(
      api.writeSSE({ data: 'hello', retry: '1000\revent: injected' }),
      Error,
    );
    assert.equal(api.readAll(), '');
  });

  it('still accepts valid integer retry values', async () => {
    const out = await streamSSE(async (stream) => {
      await stream.writeSSE({ data: 'hello', retry: 1500 });
    });
    assert.equal(out, 'data: hello\nretry: 1500\n\n');
  });
});
