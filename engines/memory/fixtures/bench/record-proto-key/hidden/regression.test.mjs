import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { compileRecord, parseRecord, s } from '../index.js';

describe('coerced and transformed __proto__ record key regression', () => {
  it('prevents prototype replacement when keySchema produces an object with toString() === "__proto__"', () => {
    const objectKeySchema = s.any().transform((val) => ({
      toString() {
        return String(val);
      },
    }));

    const entries = [['__proto__', { polluted: true }]];
    let threw = false;
    let out;
    try {
      out = parseRecord(objectKeySchema, s.any(), entries);
    } catch {
      threw = true;
    }

    if (!threw) {
      assert.equal(Object.getPrototypeOf(out), Object.prototype);
      assert.equal(out.polluted, undefined);
    }
  });

  it('prevents prototype replacement in compileRecord when key transform produces "__proto__"', () => {
    const prefixStripper = s.string().transform((val) => val.replace(/^unsafe:/, ''));
    const fast = compileRecord(prefixStripper, s.any());
    const entries = [['unsafe:__proto__', { polluted: true }]];

    let threw = false;
    let out;
    try {
      out = fast(entries);
    } catch {
      threw = true;
    }

    if (!threw) {
      assert.equal(Object.getPrototypeOf(out), Object.prototype);
      assert.equal(out.polluted, undefined);
    }
  });
});
