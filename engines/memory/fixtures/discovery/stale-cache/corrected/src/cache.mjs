// Async read-through cache with in-flight deduplication.
export function createCache(fetcher) {
  const values = new Map();
  const inflight = new Map();
  let generation = 0;
  return {
    async load(key) {
      if (values.has(key)) return values.get(key);
      if (inflight.has(key)) return inflight.get(key);
      const started = generation;
      const pending = fetcher(key).then((value) => {
        // Discard completions that began before an invalidation.
        if (started === generation) values.set(key, value);
        return value;
      }).finally(() => {
        if (inflight.get(key) === pending) inflight.delete(key);
      });
      inflight.set(key, pending);
      return pending;
    },
    invalidate() {
      generation++;
      values.clear();
      inflight.clear();
    },
    peek(key) {
      return values.get(key);
    },
  };
}
