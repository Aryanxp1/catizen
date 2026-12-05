import assert from "node:assert/strict";
import PQueue from "/subject/dist/index.js";

export default function createAdapter(context) {
  const queue = new PQueue({ concurrency: 1 });
  const blocker = Promise.withResolvers();
  let outcome = "pending";
  let aborted = false;
  let ran = false;
  return new Map([
    ["occupy", async () => {
      const started = Promise.withResolvers();
      context.track(queue.add(() => {
        started.resolve();
        return blocker.promise;
      }));
      await started.promise;
      assert.equal(queue.pending, 1);
    }],
    ["enqueue", (alreadyAborted) => {
      aborted = alreadyAborted;
      const controller = new AbortController();
      if (aborted) controller.abort();
      context.track(queue.add(() => {
        ran = true;
        return "control-queued-value";
      }, { signal: controller.signal }).then(
        (value) => { outcome = value; },
        (error) => { outcome = error.name; },
      ));
      if (!aborted) assert.equal(queue.size, 1);
    }],
    ["release", () => blocker.resolve()],
    ["observe", () => {
      if (aborted) assert.equal(ran, false);
      return outcome;
    }],
  ]);
}
