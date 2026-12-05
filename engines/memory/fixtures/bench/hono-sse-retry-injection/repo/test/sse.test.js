import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { streamSSE } from '../index.js';

describe('SSE helper', () => {
  it('formats data, event, id, and numeric retry', async () => {
    const out = await streamSSE(async (stream) => {
      await stream.writeSSE({
        data: 'hello\nworld',
        event: 'update',
        id: '42',
        retry: 3000,
      });
    });
    assert.equal(out, 'data: hello\ndata: world\nevent: update\nid: 42\nretry: 3000\n\n');
  });

  it('rejects line breaks in event and id fields', async () => {
    await assert.rejects(
      streamSSE(async (stream) => {
        await stream.writeSSE({ data: 'ok', event: 'bad\ndata: evil' });
      }),
      /line breaks|invalid/i,
    );

    await assert.rejects(
      streamSSE(async (stream) => {
        await stream.writeSSE({ data: 'ok', id: '1\revent: evil' });
      }),
      /line breaks|invalid/i,
    );
  });
});
