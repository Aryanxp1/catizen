import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { s, ValidationError } from '../index.js';

describe('primitive schemas', () => {
  it('validates strings, numbers, and transforms', () => {
    const trimmed = s.string().transform((v) => v.trim());
    assert.equal(trimmed.parse('  hello  '), 'hello');
    assert.equal(s.number().parse(42), 42);
    assert.throws(() => s.number().parse('42'), ValidationError);
  });
});
