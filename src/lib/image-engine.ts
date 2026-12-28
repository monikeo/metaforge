import type { ImageTask, TaskCallbacks, TaskResult } from './image-tasks';
import type { WorkerReply, WorkerRequest } from './image-worker';
import { ZipCancelledError, type ZipProgress } from './zip-report';

/*
 * Runs image tasks in workers, so reading and rewriting files never blocks the page.
 *
 * Every task has a time limit. A file that is built to keep a parser busy ends with an error for that file, and its worker
 * is replaced; the page and the rest of the queue carry on. Without worker support, tasks run on the page.
 */

interface Job { task: ImageTask; callbacks: TaskCallbacks; resolve: (result: any) => void; reject: (error: Error) => void }
interface Slot { worker: Worker; job: (Job & { id: number; timer?: ReturnType<typeof setTimeout> }) | null; answered: boolean }

/** Reading a photo takes milliseconds. This allows for 100 MB files on slow phones. */
const IMAGE_TIMEOUT = 60000;
/** ZIP cleaning reports every file, so this is the longest a single file may take. */
const ZIP_TIMEOUT = 120000;
const TIMEOUT_MESSAGE = 'This file took too long to process and was stopped. It may be damaged.';

/** An idle worker keeps its memory and every image it has seen until it is stopped. Starting one again takes a moment. */
const IDLE_TIMEOUT = 4000;

const slots: Slot[] = [], waiting: Job[] = [];
let nextId = 1, workersFail = false, idleTimer: ReturnType<typeof setTimeout> | undefined;
function stopWhenIdle(): void {
  clearTimeout(idleTimer);
  if (slots.some((slot) => slot.job)) return;
  idleTimer = setTimeout(() => { for (const slot of slots.splice(0)) slot.worker.terminate(); }, IDLE_TIMEOUT);
}
const supportsWorkers = () => !workersFail && typeof Worker !== 'undefined' && typeof window !== 'undefined';
/** How many files can be worked on at once. One core stays free for the page. */
export const engineCapacity = () => supportsWorkers() ? Math.min(3, Math.max(1, (navigator.hardwareConcurrency || 2) - 1)) : 1;

const runHere = async ({ task, callbacks, resolve, reject }: Job) => {
  try { const { runImageTask } = await import('./image-tasks'); resolve(await runImageTask(task, callbacks)); }
  catch (error) { reject(error instanceof Error ? error : new Error('The image could not be processed.')); }
};

function release(slot: Slot, terminate = false): void {
  if (slot.job?.timer) clearTimeout(slot.job.timer);
  slot.job = null;
  if (terminate) { slot.worker.terminate(); slots.splice(slots.indexOf(slot), 1); }
  dispatch();
  stopWhenIdle();
}
function startTimer(slot: Slot): void {
  const { job } = slot;
  if (!job) return;
  clearTimeout(job.timer);
  job.timer = setTimeout(() => { job.reject(new Error(TIMEOUT_MESSAGE)); release(slot, true); }, job.task.kind === 'clean-zip' || job.task.kind === 'zip-images' ? ZIP_TIMEOUT : IMAGE_TIMEOUT);
}
async function convert(slot: Slot, id: number, blob: Blob): Promise<void> {
  const reply = (message: WorkerRequest) => { if (slots.includes(slot)) slot.worker.postMessage(message); };
  try { const { sanitizeViaCanvas } = await import('./metadata-writer'); reply({ convert: id, blob: await sanitizeViaCanvas(blob) }); }
  catch (error) { reply({ convert: id, error: error instanceof Error ? error.message : 'The image could not be converted.' }); }
}

function createSlot(): Slot | null {
  let worker: Worker;
  try { worker = new Worker(new URL('./image-worker.ts', import.meta.url)); }
  catch { workersFail = true; return null; }
  const slot: Slot = { worker, job: null, answered: false };
  worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
    slot.answered = true;
    if ('convert' in data) { void convert(slot, data.convert, data.blob); return; }
    const { job } = slot;
    if (!job || job.id !== data.id) return;
    if ('progress' in data) { startTimer(slot); job.callbacks.onProgress?.(data.progress as ZipProgress); return; }
    if ('error' in data) job.reject(new Error(data.error)); else job.resolve(data.result);
    release(slot);
  };
  worker.onerror = (event) => {
    event.preventDefault();
    const { job, answered } = slot;
    // A worker that never answered could not be loaded. The page takes over instead of failing every file.
    if (!answered) workersFail = true;
    if (job) { if (answered) job.reject(new Error('The image could not be processed.')); else void runHere(job); }
    release(slot, true);
  };
  slots.push(slot);
  return slot;
}

function dispatch(): void {
  while (waiting.length) {
    if (!supportsWorkers()) { void runHere(waiting.shift()!); continue; }
    const slot = slots.find((item) => !item.job) ?? (slots.length < engineCapacity() ? createSlot() : null);
    if (!slot) { if (supportsWorkers()) return; continue; }
    // Thumbnails wait until nothing else does, so scrolling never slows an import or a batch job.
    const [job] = waiting.splice(Math.max(0, waiting.findIndex(({ task }) => task.kind !== 'thumbnail')), 1);
    clearTimeout(idleTimer);
    slot.job = { ...job, id: nextId++ };
    startTimer(slot);
    slot.worker.postMessage({ id: slot.job.id, task: job.task } satisfies WorkerRequest);
  }
}

export function runTask<T extends ImageTask>(task: T, callbacks: TaskCallbacks = {}): Promise<TaskResult<T>> {
  return new Promise((resolve, reject) => {
    const { signal } = callbacks, job: Job = { task, callbacks, resolve, reject };
    if (signal?.aborted) { reject(new ZipCancelledError()); return; }
    signal?.addEventListener('abort', () => {
      const queued = waiting.indexOf(job);
      if (queued >= 0) { waiting.splice(queued, 1); reject(new ZipCancelledError()); return; }
      // Stopping the worker cancels at once, even in the middle of a large file.
      const slot = slots.find((item) => item.job?.reject === reject);
      if (slot) { reject(new ZipCancelledError()); release(slot, true); }
    }, { once: true });
    waiting.push(job);
    dispatch();
  });
}

/** Starts one worker while the page is idle, so the first import does not wait for it. */
export function warmUpEngine(): void {
  if (supportsWorkers() && !slots.length) createSlot();
}
