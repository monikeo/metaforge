import { runImageTask, type ImageTask } from './image-tasks';
import { setImageConverter } from './metadata-writer';

/** Messages between the page and its image workers. */
export type WorkerRequest = { id: number; task: ImageTask } | { convert: number; blob?: Blob; error?: string };
export type WorkerReply = { id: number; result: unknown } | { id: number; error: string } | { id: number; progress: unknown } | { convert: number; blob: Blob };

const scope = self as unknown as { postMessage(message: WorkerReply): void; onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null };

// HEIC, AVIF and TIFF files are drawn on the page, because only <img> can decode everything the browser supports.
const conversions = new Map<number, { resolve: (blob: Blob) => void; reject: (error: Error) => void }>();
let nextConversion = 1;
setImageConverter((blob) => new Promise((resolve, reject) => {
  const convert = nextConversion++;
  conversions.set(convert, { resolve, reject });
  scope.postMessage({ convert, blob });
}));

scope.onmessage = async ({ data }) => {
  if ('convert' in data) {
    const pending = conversions.get(data.convert);
    conversions.delete(data.convert);
    if (data.blob) pending?.resolve(data.blob); else pending?.reject(new Error(data.error ?? 'The image could not be converted.'));
    return;
  }
  const { id, task } = data;
  let reported = 0;
  try {
    const result = await runImageTask(task, {
      onProgress: (progress) => {
        // Thousands of small files would otherwise flood the page with messages.
        if (progress.phase === 'cleaning' && performance.now() - reported < 100) return;
        reported = performance.now();
        scope.postMessage({ id, progress });
      }
    });
    scope.postMessage({ id, result });
  } catch (error) { scope.postMessage({ id, error: error instanceof Error ? error.message : 'The image could not be processed.' }); }
};
