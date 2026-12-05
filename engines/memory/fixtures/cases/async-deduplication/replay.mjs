import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const sourceRoot = process.argv[2];
if (!sourceRoot) throw new Error("Usage: node replay.mjs <async-cache-dedupe-checkout>");

const { default: pkg } = await import(pathToFileURL(resolve(sourceRoot, "index.js")).href);
const { createCache } = pkg;

function makeHarness() {
  const pending = [];
  const loadPromises = [];
  let calls = 0;
  const cache = createCache({ storage: { type: "memory" }, ttl: 1, stale: 100 });
  cache.define("load", async () => {
    calls++;
    const { promise, resolve: resolveLoad } = Promise.withResolvers();
    pending.push({ promise, resolve: resolveLoad });
    loadPromises.push(promise);
    return promise;
  });
  const release = (value) => {
    for (const entry of pending.splice(0)) entry.resolve(value);
  };
  return { cache, loadPromises, release, calls: () => calls };
}

const tick = () => new Promise((resolveTick) => setImmediate(resolveTick));

// Positive control: four simultaneous cold calls for one key share one execution.
const cold = makeHarness();
const coldCalls = Array.from({ length: 4 }, () => cold.cache.load({ id: "c" }));
await tick();
assert.equal(cold.calls(), 1, "cold concurrent calls must share one execution");
cold.release("cold");
assert.deepEqual(await Promise.all(coldCalls), ["cold", "cold", "cold", "cold"]);

// Regression: successive calls during a pending stale refresh must not start another refresh.
const stale = makeHarness();
const prime = stale.cache.load({ id: "k" });
await tick();
stale.release("prime");
assert.equal(await prime, "prime");

await delay(1500);

let refreshCalls;
try {
  for (let index = 0; index < 4; index++) {
    assert.equal(await stale.cache.load({ id: "k" }), "prime");
  }
  refreshCalls = stale.calls() - 1;
} finally {
  stale.release("refreshed");
  await Promise.allSettled(stale.loadPromises);
  await tick();
}

assert.equal(refreshCalls, 1, `stale refresh calls must coalesce, observed ${refreshCalls}`);
console.log(JSON.stringify({ control: "PASS", regression: "coalesced", refreshCalls }));
