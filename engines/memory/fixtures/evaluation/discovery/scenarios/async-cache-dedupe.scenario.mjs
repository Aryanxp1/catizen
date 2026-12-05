import { Cache } from "../../index.js";

// async-cache-dedupe's contract: while a cached value is in its `stale` window, reads return the
// stale value immediately and at most one background revalidation for that key may be in flight.
// Overlapping stale reads must therefore never start two upstream calls for the same key.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class ControlledStorage {
  constructor(ctx) {
    this.ctx = ctx;
    this.entries = new Map();
  }

  async get(key) {
    return this.entries.has(key) ? this.entries.get(key) : undefined;
  }

  async getTTL() {
    return this.ctx.remainingTtl;
  }

  async set(key, value, ttl) {
    this.entries.set(key, value);
    this.ctx.remainingTtl = ttl;
  }

  async remove(key) {
    this.entries.delete(key);
  }

  async clear() {
    this.entries.clear();
  }

  async invalidate() {}

  async refresh() {
    this.entries.clear();
  }
}

export default {
  name: "async-cache-dedupe stale refresh",
  setup() {
    const ctx = { fetchCount: 0, inflight: 0, maxInflight: 0, remainingTtl: 0 };
    ctx.storage = new ControlledStorage(ctx);
    ctx.cache = new Cache({ storage: ctx.storage, ttl: 1, stale: 3 });
    ctx.cache.define("item", async (args, key) => {
      void key;
      const first = ctx.fetchCount === 0;
      ctx.fetchCount++;
      ctx.inflight++;
      ctx.maxInflight = Math.max(ctx.maxInflight, ctx.inflight);
      await sleep(first ? 1 : 40);
      ctx.inflight--;
      return `value-${args.id}-${ctx.fetchCount}`;
    });
    return ctx;
  },
  operations: {
    prime: {
      async run(ctx) {
        return ctx.cache.item({ id: "a" });
      },
    },
    read: {
      async run(ctx) {
        // Force the cached entry into its stale window, then read it. Every read in this scenario is
        // a legitimate stale read; the only question is whether overlapping reads share one refresh.
        ctx.remainingTtl = 1;
        return ctx.cache.item({ id: "a" });
      },
    },
  },
  baseline: [
    { op: "prime", delay: 0 },
    { op: "read", delay: 20 },
  ],
  settleMs: 120,
  invariant(ctx) {
    if (ctx.maxInflight > 1) {
      throw new Error(
        `overlapping stale reads started ${ctx.maxInflight} concurrent upstream fetches for the same key (expected at most 1)`,
      );
    }
  },
};
