import PQueue from "../../dist/index.js";

// p-queue's contract: `add(fn, { signal })` rejects with the abort reason if the signal aborts before
// the task starts, and a task aborted while it is still waiting is removed from the queue immediately.
// It must never start, and it must not wait for an unrelated running task to finish before rejecting.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default {
  name: "p-queue queued abort",
  setup() {
    const ctx = { queue: new PQueue({ concurrency: 1 }), executed: 0, aborted: null, abortAt: 0, blockerFinishedAt: 0, now: () => performance.now() };
    return ctx;
  },
  operations: {
    fill: {
      async run(ctx) {
        await ctx.queue.add(async () => {
          await sleep(120);
          ctx.blockerFinishedAt = ctx.now();
        });
      },
    },
    enqueueAbortable: {
      run(ctx) {
        const controller = new AbortController();
        const entry = { controller, settledAt: null, rejected: false, reason: null, executed: false, started: false, aborted: false, abortedWhileQueued: false };
        ctx.aborted = entry;
        entry.promise = ctx.queue
          .add(
            async () => {
              entry.started = true;
              entry.executed = true;
              ctx.executed++;
              return "ran";
            },
            { signal: controller.signal },
          )
          .then(
            () => {
              entry.settledAt = ctx.now();
            },
            (error) => {
              entry.settledAt = ctx.now();
              entry.rejected = true;
              entry.reason = String(error?.name ?? error);
            },
          );
        return entry.promise;
      },
    },
    abort: {
      run(ctx) {
        if (ctx.aborted && !ctx.aborted.controller.signal.aborted) {
          ctx.aborted.aborted = true;
          ctx.aborted.abortedWhileQueued = !ctx.aborted.started;
          ctx.abortAt = ctx.now();
          ctx.aborted.controller.abort();
        }
      },
    },
    enqueuePlain: {
      async run(ctx) {
        await ctx.queue.add(async () => {
          ctx.executed++;
          await sleep(10);
        });
      },
    },
  },
  baseline: [
    { op: "abort", delay: 0 },
    { op: "fill", delay: 0 },
    { op: "enqueueAbortable", delay: 0 },
    { op: "enqueuePlain", delay: 20 },
  ],
  settleMs: 60,
  invariant(ctx) {
    const entry = ctx.aborted;
    if (!entry?.abortedWhileQueued) return;
    if (entry.executed) throw new Error("a task aborted while queued still executed");
    const abortedWhileRunning = ctx.blockerFinishedAt > 0 && ctx.abortAt < ctx.blockerFinishedAt;
    if (!abortedWhileRunning) return;
    if (entry.settledAt == null) throw new Error("an aborted queued task never settled even after the running task finished");
    if (!entry.rejected) throw new Error("an aborted queued task resolved instead of rejecting with the abort reason");
    if (entry.settledAt >= ctx.blockerFinishedAt) {
      throw new Error(
        `aborting a queued task did not reject until the running task finished (queued task waited ${Math.round(entry.settledAt - ctx.abortAt)}ms after abort)`,
      );
    }
  },
};
