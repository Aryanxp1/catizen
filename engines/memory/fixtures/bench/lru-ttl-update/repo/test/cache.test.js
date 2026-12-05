import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTtlLruCache } from '../index.js';

describe('TTL-LRU cache', () => {
  it('stores and retrieves values', () => {
    const cache = createTtlLruCache({ max: 2, ttlMs: 1000, now: () => 0 });
    cache.set('a', 1);
    assert.equal(cache.get('a'), 1);
    assert.equal(cache.get('missing'), undefined);
  });

  it('evicts the oldest distinct key at capacity', () => {
    const cache = createTtlLruCache({ max: 2, ttlMs: 1000, now: () => 0 });
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);
    assert.equal(cache.get('a'), undefined);
    assert.equal(cache.get('b'), 2);
    assert.equal(cache.get('c'), 3);
  });

  it('refreshes recency when a key is read', () => {
    const cache = createTtlLruCache({ max: 2, ttlMs: 1000, now: () => 0 });
    cache.set('a', 1);
    cache.set('b', 2);
    assert.equal(cache.get('a'), 1);
    cache.set('c', 3);
    assert.deepEqual(cache.keys(), ['a', 'c']);
  });

  it('expires untouched keys after the TTL', () => {
    let time = 0;
    const cache = createTtlLruCache({ max: 2, ttlMs: 100, now: () => time });
    cache.set('a', 1);
    time = 99;
    assert.equal(cache.get('a'), 1);
    time = 100;
    assert.equal(cache.get('a'), undefined);
  });
});
