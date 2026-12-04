/**
 * The schedule executor runs inside an isolated child process (and inside emitted regression tests),
 * so it is kept as plain JavaScript source. One definition serves both, which keeps a minimized
 * counterexample replaying exactly the way it was discovered.
 *
 * Scenario module contract (ESM, default export):
 *   {
 *     name: string,
 *     setup({ faults, rng }) => ctx,            // wrap dependencies with faults.wrap("name", fn)
 *     operations: { [op]: { run(ctx, input, signal), input?({ rng }) } },
 *     invariant(ctx, { results, trace, schedule }),   // throw to report a violation
 *     baseline?: Array<{ op, input? }>,         // starting schedule (default: every operation once)
 *     faultPoints?: string[],                   // names passed to faults.wrap
 *     teardown?(ctx), settleMs?: number
 *   }
 */
export const EXECUTOR_SOURCE = String.raw`
function catizenRng(seed) {
  let state = (seed >>> 0) || 1;
  const next = () => { state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0; return state / 4294967296; };
  return { next, int: (n) => Math.floor(next() * n), pick: (items) => items[Math.floor(next() * items.length)] };
}
function catizenSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (!ms) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  });
}
function catizenSafe(value) {
  try { const text = JSON.stringify(value); return text === undefined ? null : JSON.parse(text.length > 2000 ? "null" : text); } catch { return String(value); }
}
async function catizenExecute(scenario, schedule) {
  const trace = [];
  const calls = {};
  let injecting = true;
  const faults = {
    wrap(name, fn) {
      return async (...args) => {
        const index = (calls[name] = (calls[name] ?? 0) + 1) - 1;
        // Faults apply only while the schedule runs, never to the invariant's own probes.
        const plan = injecting ? (schedule.faults?.[name] ?? [])[index] ?? null : null;
        trace.push({ t: "call", name, index, plan });
        if (plan?.delay) await catizenSleep(plan.delay);
        if (plan?.reject) throw Object.assign(new Error("injected " + name + " failure #" + index), { injected: true });
        return fn(...args);
      };
    },
  };
  const rng = catizenRng(schedule.seed ?? 1);
  const ctx = await scenario.setup({ faults, rng });
  const settled = await Promise.allSettled(schedule.events.map(async (event, index) => {
    await catizenSleep(event.delay ?? 0);
    const operation = scenario.operations[event.op];
    if (!operation) throw new Error("unknown operation " + event.op);
    const controller = new AbortController();
    if (event.abortAfter != null) setTimeout(() => controller.abort(new Error("injected abort")), event.abortAfter);
    trace.push({ t: "start", index, op: event.op });
    try {
      const value = await operation.run(ctx, event.input, controller.signal);
      trace.push({ t: "end", index, op: event.op, ok: true });
      return value;
    } catch (error) {
      trace.push({ t: "end", index, op: event.op, ok: false, error: String(error?.message ?? error) });
      throw error;
    }
  }));
  await catizenSleep(scenario.settleMs ?? 10);
  const results = settled.map((item) => item.status === "fulfilled"
    ? { ok: true, value: catizenSafe(item.value) }
    : { ok: false, error: String(item.reason?.message ?? item.reason) });
  injecting = false;
  let violation = null;
  try { await scenario.invariant(ctx, { results, trace, schedule }); }
  catch (error) { violation = String(error?.message ?? error).slice(0, 500); }
  try { await scenario.teardown?.(ctx); } catch {}
  return { violation, results, trace };
}
`;

/** Child-process entry point: argv = [scenario path, schedule JSON path]. */
export const DRIVER_SOURCE = `${EXECUTOR_SOURCE}
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [scenarioPath, schedulePath] = process.argv.slice(2);
const schedule = JSON.parse(readFileSync(schedulePath, "utf8"));
const loaded = await import(pathToFileURL(scenarioPath).href);
const scenario = loaded.default ?? loaded;
if (process.argv.includes("--describe")) {
  const operations = Object.fromEntries(Object.entries(scenario.operations).map(([name, op]) => [name, { hasInput: typeof op.input === "function" }]));
  const rng = catizenRng(schedule.seed ?? 1);
  const samples = {};
  for (const [name, op] of Object.entries(scenario.operations)) {
    if (typeof op.input !== "function") continue;
    samples[name] = Array.from({ length: 8 }, () => catizenSafe(op.input({ rng })));
  }
  process.stdout.write("\\n@@CATIZEN@@" + JSON.stringify({ name: scenario.name ?? "scenario", operations, samples,
    baseline: scenario.baseline ?? null, faultPoints: scenario.faultPoints ?? [] }) + "\\n");
  process.exit(0);
}
const outcome = await catizenExecute(scenario, schedule);
process.stdout.write("\\n@@CATIZEN@@" + JSON.stringify({ violation: outcome.violation, trace: outcome.trace.slice(0, 200) }) + "\\n");
process.exit(0);
`;
