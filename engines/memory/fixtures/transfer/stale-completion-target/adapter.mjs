import assert from "node:assert/strict";
import { InfiniteQueryObserver, QueryClient } from "/query-core/build/modern/index.js";

// Binds the unchanged fixtures/cases/swr-4355-stale-page/vaccine.json operations to
// @tanstack/query-core 5.108.4. The page cache is the infinite query data for one key;
// observePage reads its first page. Each queryFn invocation is a controlled deferred
// so the vaccine can resolve overlapping revalidations in a chosen order.
const key = ["catizen", "swr-4355", "pages"];
// One macrotask lets the library's microtask and timer-batched notifications settle.
const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

export default function createAdapter(_context) {
  const fetches = [];
  const refetches = [];
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  // The page already exists in the infinite cache before any revalidation starts; without
  // existing data, TanStack deduplicates a second call instead of superseding the first.
  queryClient.setQueryData(key, { pages: ["initial"], pageParams: [0] });
  const observer = new InfiniteQueryObserver(queryClient, {
    queryKey: key,
    queryFn: () => {
      const { promise, resolve } = Promise.withResolvers();
      fetches.push({ promise, resolve });
      return promise;
    },
    initialPageParam: 0,
    getNextPageParam: () => undefined,
    retry: false,
    gcTime: Infinity,
  });

  // refetch() defaults to cancelRefetch: true, which cancels the running fetch before
  // starting a new one. The promise is kept so rejections from cancelled fetches are handled.
  const start = () => {
    refetches.push(observer.refetch().catch(() => {}));
  };

  return new Map([
    ["startPair", async () => {
      start();
      await flush();
      assert.equal(fetches.length, 1);
      start();
      await flush();
      assert.equal(fetches.length, 2);
    }],
    ["startSingle", async () => {
      start();
      await flush();
      assert.equal(fetches.length, 1);
    }],
    ["resolveNewer", async () => {
      fetches[1].resolve("fresh");
      await flush();
    }],
    ["resolveOlder", async () => {
      fetches[0].resolve("stale");
      await flush();
    }],
    ["resolveFresh", async () => {
      fetches[0].resolve("fresh");
      await flush();
    }],
    ["observePage", () => {
      const data = queryClient.getQueryData(key);
      assert.ok(data && Array.isArray(data.pages));
      return data.pages[0];
    }],
  ]);
}
