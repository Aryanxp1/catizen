import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTtlLruCache } from '../index.js';

describe('update recency and expiration regression', () => {
  it('moves an updated key to most-recently-used instead of evicting it first', () => {
    const cache = createTtlLruCache({ max: 2, ttlMs: 1000, now: () => 0 });
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('a', 10);
    cache.set('c', 3);

    assert.deepEqual(cache.keys(), ['a', 'c']);
    assert.equal(cache.get('a'), 10);
    assert.equal(cache.get('b'), undefined);
    assert.equal(cache.get('c'), 3);
  });

  it('resets the expiration deadline when an existing key is updated', () => {
    let time = 0;
    const cache = createTtlLruCache({ max: 2, ttlMs: 100, now: () => time });
    cache.set('a', 1);

    time = 60;
    cache.set('a', 2);

    time = 120;
    assert.equal(cache.get('a'), 2, 'updated value should still be live after the old deadline');

    time = 160;
    assert.equal(cache.get('a'), undefined, 'updated value should expire after the refreshed deadline');
  });

  it('revives an expired key when it is set again', () => {
    let time = 0;
    const cache = createTtlLruCache({ max: 2, ttlMs: 100, now: () => time });
    cache.set('a', 1);

    time = 150;
    cache.set('a', 2);
    assert.equal(cache.get('a'), 2);
  });

  it('still evicts the oldest distinct key and expires untouched keys', () => {
    let time = 0;
    const cache = createTtlLruCache({ max: 2, ttlMs: 100, now: () => time });
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);

    assert.deepEqual(cache.keys(), ['b', 'c']);
    assert.equal(cache.get('a'), undefined);

    time = 100;
    assert.equal(cache.get('b'), undefined);
    assert.equal(cache.get('c'), undefined);
  });
});
