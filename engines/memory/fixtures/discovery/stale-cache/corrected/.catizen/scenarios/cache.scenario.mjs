import { createCache } from "../../src/cache.mjs";

// The backing store changes on every write; the cache must never keep a value older than the store,
// and a transient fetch failure must not poison later loads.
export default {
  name: "read-through cache",
  faultPoints: ["net"],
  setup({ faults }) {
    const db = { version: 0 };
    const net = faults.wrap("net", async (key, version) => `${key}@${version}`);
    const cache = createCache(async (key) => net(key, db.version));
    return { db, cache };
  },
  operations: {
    load: { input: ({ rng }) => rng.pick(["a", "b"]), run: (ctx, key) => ctx.cache.load(key) },
    write: { run: (ctx) => { ctx.db.version++; ctx.cache.invalidate(); } },
  },
  baseline: [{ op: "load", input: "a" }, { op: "load", input: "b" }],
  async invariant(ctx) {
    for (const key of ["a", "b"]) {
      const cached = ctx.cache.peek(key);
      if (cached !== undefined && cached !== `${key}@${ctx.db.version}`) {
        throw new Error(`stale value ${cached} cached after the store moved to version ${ctx.db.version}`);
      }
    }
    try {
      await ctx.cache.load("a");
    } catch (error) {
      throw new Error(`load keeps failing after a transient error: ${error.message}`);
    }
  },
};
