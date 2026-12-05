import pTimeout from "../../index.js";

// p-timeout's contract: if the input settles before the deadline the wrapper settles with it; if the
// deadline wins the wrapper rejects with a TimeoutError. (Healthy baseline package.)

export default {
  name: "p-timeout outcomes",
  setup() {
    return { records: [] };
  },
  operations: {
    resolves: {
      run(ctx) {
        const record = { kind: "resolves", status: "pending", value: null, error: null };
        ctx.records.push(record);
        return pTimeout(Promise.resolve("ok"), { milliseconds: 50 }).then(
          (value) => {
            record.status = "fulfilled";
            record.value = value;
          },
          (error) => {
            record.status = "rejected";
            record.error = String(error?.name ?? error);
          },
        );
      },
    },
    timesOut: {
      run(ctx) {
        const record = { kind: "timesOut", status: "pending", value: null, error: null };
        ctx.records.push(record);
        return pTimeout(new Promise(() => {}), { milliseconds: 5 }).then(
          (value) => {
            record.status = "fulfilled";
            record.value = value;
          },
          (error) => {
            record.status = "rejected";
            record.error = String(error?.name ?? error);
          },
        );
      },
    },
  },
  baseline: [
    { op: "resolves", delay: 0 },
    { op: "timesOut", delay: 0 },
  ],
  settleMs: 80,
  invariant(ctx) {
    for (const record of ctx.records) {
      if (record.status === "pending") throw new Error(`p-timeout ${record.kind} never settled`);
      if (record.kind === "resolves" && (record.status !== "fulfilled" || record.value !== "ok")) {
        throw new Error(`p-timeout rejected a promise that resolved before the deadline (${record.status}: ${record.error})`);
      }
      if (record.kind === "timesOut" && (record.status !== "rejected" || record.error !== "TimeoutError")) {
        throw new Error(`p-timeout did not reject a hung promise with TimeoutError (got ${record.status}: ${record.error})`);
      }
    }
  },
};
