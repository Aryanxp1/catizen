import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';

const sourceRoot = process.argv[2];
if (!sourceRoot) {
  throw new Error('Usage: node --import=tsx/esm replay.mjs <p-queue-checkout>');
}

const {default: PQueue} = await import(pathToFileURL(`${sourceRoot}/source/index.ts`));

// Positive control: ordinary queued work starts and settles after capacity is released.
const controlQueue = new PQueue({concurrency: 1});
let releaseControl;
let signalControlStarted;
const controlStarted = new Promise(resolve => { signalControlStarted = resolve; });
const firstControlTask = controlQueue.add(() => new Promise(resolve => {
  releaseControl = resolve;
  signalControlStarted();
}));
await controlStarted;
const controlledTask = controlQueue.add(() => 'control-queued-value');
assert.equal(controlQueue.size, 1, 'control task must be queued');
releaseControl('released');
assert.equal(await firstControlTask, 'released');
assert.equal(await controlledTask, 'control-queued-value');

// Regression: the only slot stays occupied, while the queued task is already aborted.
const queue = new PQueue({concurrency: 1});
let signalBlockerStarted;
const blockerStarted = new Promise(resolve => { signalBlockerStarted = resolve; });
const blocker = queue.add(() => new Promise(() => signalBlockerStarted()));
blocker.catch(() => {});
await blockerStarted;
assert.equal(queue.pending, 1, 'blocker must occupy the only slot');

const controller = new AbortController();
controller.abort();
let didRun = false;
const queued = queue.add(() => { didRun = true; }, {signal: controller.signal});
const outcome = await Promise.race([
  queued.then(() => 'resolved', error => error.name),
  new Promise(resolve => setImmediate(() => resolve('pending'))),
]);

assert.equal(didRun, false, 'aborted queued task must not run');
assert.equal(outcome, 'AbortError', 'aborted queued task must reject instead of staying pending');
console.log(JSON.stringify({control: 'PASS', regression: outcome, taskRan: didRun}));
