// Async read-through cache with in-flight deduplication.
export function createCache(fetcher) {
  const values = new Map();
  const inflight = new Map();
  return {
    async load(key) {
      if (values.has(key)) return values.get(key);
      if (inflight.has(key)) return inflight.get(key);
      const pending = fetcher(key).then((value) => {
        values.set(key, value);
        return value;
      });
      inflight.set(key, pending);
      pending.then(() => inflight.delete(key), () => {});
      return pending;
    },
    invalidate() {
      values.clear();
      inflight.clear();
    },
    peek(key) {
      return values.get(key);
    },
  };
}
