import pLimit from "../../index.js";

// p-limit's contract: at most `concurrency` tasks run at once, every accepted task runs exactly once,
// and once all returned promises settle no task is still running. (Healthy baseline package.)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default {
  name: "p-limit concurrency bound",
  setup() {
    const ctx = { limit: pLimit(3), active: 0, maxActive: 0, started: 0, completed: 0 };
    return ctx;
  },
  operations: {
    task: {
      async run(ctx) {
        return ctx.limit(async () => {
          ctx.active++;
          ctx.started++;
          ctx.maxActive = Math.max(ctx.maxActive, ctx.active);
          await sleep(15);
          ctx.active--;
          ctx.completed++;
          return ctx.started;
        });
      },
    },
    taskThatRejects: {
      async run(ctx) {
        try {
          await ctx.limit(async () => {
            ctx.active++;
            ctx.started++;
            ctx.maxActive = Math.max(ctx.maxActive, ctx.active);
            await sleep(10);
            ctx.active--;
            ctx.completed++;
            throw new Error("expected task failure");
          });
        } catch {
          // The failure is the point of this operation; only the bookkeeping above matters.
        }
      },
    },
  },
  baseline: [
    { op: "task", delay: 0 },
    { op: "task", delay: 0 },
    { op: "task", delay: 0 },
    { op: "task", delay: 0 },
    { op: "taskThatRejects", delay: 1 },
  ],
  settleMs: 80,
  invariant(ctx) {
    if (ctx.maxActive > 3) throw new Error(`p-limit ran ${ctx.maxActive} tasks with concurrency 3`);
    if (ctx.active !== 0) throw new Error(`p-limit left ${ctx.active} tasks running after all promises settled`);
    if (ctx.completed !== ctx.started) throw new Error(`p-limit started ${ctx.started} tasks but completed ${ctx.completed}`);
  },
};
