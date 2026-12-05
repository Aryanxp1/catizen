import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { StreamingApi } from '../index.js';

describe('StreamingApi', () => {
  it('writes chunks and rejects writes after close', async () => {
    const api = new StreamingApi();
    await api.writeln('first');
    await api.write('second');
    assert.equal(api.readAll(), 'first\nsecond');
    await api.close();
    await assert.rejects(api.write('third'), /closed/);
  });
});
