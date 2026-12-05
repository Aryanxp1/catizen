import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import pkg from "/subject/index.js";

const { createCache } = pkg;

export default function createAdapter(_context) {
  const pending = [];
  const loadPromises = [];
  const cachePromises = [];
  let calls = 0;

  const cache = createCache({ storage: { type: "memory" }, ttl: 1, stale: 100 });
  cache.define("load", async () => {
    calls++;
    const { promise, resolve } = Promise.withResolvers();
    pending.push({ promise, resolve });
    loadPromises.push(promise);
    return promise;
  });

  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const release = (value) => {
    for (const entry of pending.splice(0)) entry.resolve(value);
  };

  return new Map([
    ["prime", async () => {
      const result = cache.load({ id: "k" });
      cachePromises.push(result);
      await tick();
      release("prime");
      assert.equal(await result, "prime");
      assert.equal(calls, 1);
    }],
    ["age", async () => {
      await delay(1500);
    }],
    ["staleBurst", async () => {
      for (let index = 0; index < 4; index++) {
        const result = cache.load({ id: "k" });
        cachePromises.push(result);
        assert.equal(await result, "prime");
      }
    }],
    ["coldBurst", async () => {
      for (let index = 0; index < 4; index++) cachePromises.push(cache.load({ id: "c" }));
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
