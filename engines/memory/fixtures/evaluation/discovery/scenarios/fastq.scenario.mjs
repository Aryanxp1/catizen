import fastqueue from "../../queue.js";

// fastq's contract: the worker pool never runs more than `concurrency` jobs at once, `running()`
// reports how many workers are busy (never negative), and `abort()` only settles queued tasks. It
// must not disturb the bookkeeping for the job that is currently running.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default {
  name: "fastq abort queued tasks",
  setup() {
    const ctx = { active: 0, maxActive: 0, started: 0, completed: 0 };
    ctx.queue = fastqueue((_job, done) => {
      ctx.active++;
      ctx.started++;
      ctx.maxActive = Math.max(ctx.maxActive, ctx.active);
      sleep(30).then(() => {
        ctx.active--;
        ctx.completed++;
        done();
      });
    }, 1);
    return ctx;
  },
  operations: {
    push: {
      run(ctx) {
        return new Promise((resolve) => {
          ctx.queue.push({}, (error) => {
            resolve(error ? { ok: false, error: String(error.message ?? error) } : { ok: true });
          });
        });
      },
    },
    abort: {
      run(ctx) {
        ctx.queue.abort();
      },
    },
  },
  baseline: [
    { op: "abort", delay: 0 },
    { op: "push", delay: 0 },
    { op: "push", delay: 0 },
    { op: "push", delay: 0 },
    { op: "push", delay: 15 },
  ],
  settleMs: 60,
  invariant(ctx) {
    if (ctx.maxActive > ctx.queue.concurrency) {
      throw new Error(`fastq ran ${ctx.maxActive} workers concurrently with concurrency ${ctx.queue.concurrency}`);
    }
    if (ctx.queue.running() < 0) {
      throw new Error(`fastq's running() counter went negative after abort (${ctx.queue.running()})`);
    }
  },
};
