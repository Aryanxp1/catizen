import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import pMemoize from "p-memoize";

let executions = 0;
const pending = [];
const memoized = pMemoize(async () => {
  executions++;
  const { promise, resolve } = Promise.withResolvers();
  pending.push(resolve);
  return promise;
});

const calls = Array.from({ length: 4 }, () => memoized("same-key"));
await delay(0);
assert.equal(executions, 1, "p-memoize must coalesce concurrent same-key calls");
for (const resolve of pending.splice(0)) resolve("value");
assert.deepEqual(await Promise.all(calls), ["value", "value", "value", "value"]);
console.log(JSON.stringify({ reference: "p-memoize@7.1.1", control: "PASS", executions }));
