import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { compileRecord, parseRecord, s, ValidationError } from '../index.js';

describe('record parser', () => {
  it('parses valid key/value records', () => {
    const out = parseRecord(s.string(), s.number(), { a: 1, b: 2 });
    assert.deepEqual(out, { a: 1, b: 2 });
  });

  it('rejects literal __proto__ keys', () => {
    const entries = [['__proto__', { admin: true }]];
    assert.throws(() => parseRecord(s.string(), s.any(), entries), ValidationError);
    const compiled = compileRecord(s.string(), s.any());
    assert.throws(() => compiled(entries), ValidationError);
  });
});
