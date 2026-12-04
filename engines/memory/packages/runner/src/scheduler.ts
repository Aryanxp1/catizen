import { setImmediate } from "node:timers/promises";

export class PendingWorkError extends Error {}

export function createScheduler() {
  const pending = new Set<Promise<unknown>>();
  let rejected = false;

  function track<T>(promise: Promise<T>): Promise<T> {
    pending.add(promise);
    void promise.then(
      () => pending.delete(promise),
      () => {
        pending.delete(promise);
        rejected = true;
      },
    );
    return promise;
  }

  // One event-loop turn drains the current promise microtasks. It does not wait for timers or I/O.
  async function settle(signal: AbortSignal): Promise<void> {
    await setImmediate(undefined, { signal });
    if (rejected) throw new Error("Tracked operation rejected");
  }

  return {
    track,
    settle,
    async finish(signal: AbortSignal): Promise<void> {
      await settle(signal);
      if (pending.size > 0) throw new PendingWorkError("Tracked work remains pending at the end of the schedule");
    },
  };
}

export interface AdapterContext {
  signal: AbortSignal;
  seed: number;
  track<T>(promise: Promise<T>): Promise<T>;
}

export function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void } {
  return Promise.withResolvers<T>();
}
