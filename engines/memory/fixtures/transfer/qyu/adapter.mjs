import assert from "node:assert/strict";
import { Qyu } from "/qyu/dist/esm/index.js";

export default function createAdapter(context) {
  const queue = new Qyu({ concurrency: 1 });
  let release;
  let outcome = "pending";
  let aborted = false;
  let taskRan = false;

  return new Map([
    ["occupy", async () => {
      let started;
      const startedPromise = new Promise((resolve) => { started = resolve; });
      const blocker = new Promise((resolve) => { release = resolve; });
      context.track(queue.add({ fn: () => { started(); return blocker; } }));
      await startedPromise;
    }],
    ["enqueue", (alreadyAborted) => {
      aborted = alreadyAborted;
      const controller = new AbortController();
      if (alreadyAborted) controller.abort();
      context.track(queue.add({
        fn: () => {
          taskRan = true;
          return "control-queued-value";
        },
        signal: controller.signal,
      }).then(
        (value) => { outcome = value; },
        (error) => { outcome = error.name; },
      ));
    }],
    ["release", () => release()],
    ["observe", () => {
      if (aborted) assert.equal(taskRan, false);
      return outcome;
    }],
  ]);
}
