import assert from "node:assert/strict";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import { createStaleWhileRevalidateCache } from "/swr/dist/index.mjs";

// Binds the unchanged fixtures/cases/async-deduplication/vaccine.json operations to
// stale-while-revalidate-cache 3.4.2. The vaccine's ttl 1 s and stale window 100 s map to
// minTimeToStale 1000 ms and maxTimeToLive 100000 ms. Storage is the in-memory Map below.
function memoryStorage() {
  const values = new Map();
  return {
    getItem: async (key) => (values.has(key) ? values.get(key) : null),
    setItem: async (key, value) => { values.set(key, value); },
    removeItem: async (key) => { values.delete(key); },
  };
}

export default function createAdapter(_context) {
  const pending = [];
  const loadPromises = [];
  const cachePromises = [];
  let calls = 0;

  const swr = createStaleWhileRevalidateCache({
    storage: memoryStorage(),
    minTimeToStale: 1000,
    maxTimeToLive: 100000,
  });
  const load = () => {
    calls++;
    const { promise, resolve } = Promise.withResolvers();
    pending.push(resolve);
    loadPromises.push(promise);
    return promise;
  };
  const release = (value) => {
    for (const resolve of pending.splice(0)) resolve(value);
  };

  return new Map([
    ["prime", async () => {
      const result = swr("k", load);
      cachePromises.push(result);
      await tick();
      assert.equal(calls, 1);
      release("prime");
      const { status, value } = await result;
      assert.equal(status, "miss");
      assert.equal(value, "prime");
      assert.equal(calls, 1);
    }],
    ["age", async () => {
      await delay(1500);
    }],
    ["staleBurst", async () => {
      for (let index = 0; index < 4; index++) {
        const result = swr("k", load);
        cachePromises.push(result);
        const { status, value } = await result;
        // Each call must be served the stale value; a stale status is the precondition
        // for a background refresh, so anything else is an inconclusive run.
        assert.equal(status, "stale");
        assert.equal(value, "prime");
      }
    }],
    ["coldBurst", async () => {
      for (let index = 0; index < 4; index++) cachePromises.push(swr("c", load));
      await tick();
    }],
    ["observeCalls", () => calls],
    ["observeRefresh", () => calls - 1],
    ["release", () => {
      release("refreshed");
    }],
    ["drain", async () => {
      await Promise.allSettled([...cachePromises, ...loadPromises]);
      await tick();
    }],
  ]);
}
