import QuickLRU from "../../index.js";

// quick-lru's contract: a value written with `{ maxAge }` (a duration in milliseconds) is a live cache
// entry immediately after the write and stays live until that many milliseconds have elapsed. Only
// expired entries may be dropped by a subsequent read.

export default {
  name: "quick-lru per-set maxAge",
  setup() {
    return { cache: new QuickLRU({ maxSize: 4, maxAge: 60_000 }), last: null, writes: 0 };
  },
  operations: {
    set: {
      input: ({ rng }) => rng.pick([
        { key: "a", maxAge: null },
        { key: "a", maxAge: 60_000 },
        { key: "b", maxAge: 60_000 },
      ]),
      run(ctx, input) {
        const value = `value-${++ctx.writes}`;
        const options = input?.maxAge ? { maxAge: input.maxAge } : undefined;
        ctx.cache.set(input.key, value, options);
        ctx.last = { key: input.key, value, custom: Boolean(input?.maxAge) };
        return value;
      },
    },
    get: {
      input: ({ rng }) => rng.pick(["a", "b"]),
      run(ctx, key) {
        return ctx.cache.get(key) ?? null;
      },
    },
  },
  baseline: [
    { op: "set", input: { key: "a", maxAge: null }, delay: 0 },
    { op: "get", input: "a", delay: 1 },
  ],
  settleMs: 5,
  invariant(ctx) {
    if (!ctx.last?.custom) return;
    const value = ctx.cache.get(ctx.last.key);
    if (value !== ctx.last.value) {
      throw new Error(
        `quick-lru dropped a value written with a 60000ms maxAge immediately (got ${String(value)}, expected ${ctx.last.value})`,
      );
    }
  },
};
