import type { ZipCleanOptions, ZipCleanReport } from './zip-report';
import { ZipCancelledError } from './zip-report';

/*
 * The connection to the Windows desktop app (desktop/), which shows these pages with a native engine behind them.
 * Every call to it is in this file. Files that look or act differently in the app compare the build setting themselves, because
 * the texts and controls of the other version are only removed from the bundle when the comparison is in the same file.
 */
const isDesktop = process.env.NEXT_PUBLIC_DESKTOP === '1';
/** Where settings and unsaved edits live, for texts. */
export const THIS_PLACE = isDesktop ? 'this app' : 'this browser';
export const THIS_WINDOW = isDesktop ? 'this window' : 'this browser tab';

/** A file or folder on disk that the user dropped or chose. The page only gets a number for it, never access to the disk. */
export interface DiskItem { id: number; name: string; folder: string; kind: 'image' | 'zip' | 'folder' | 'other' }
export interface DiskResult { report: ZipCleanReport; saved: DiskItem | null }

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  try { return await invoke<T>(command, args); }
  catch (error) { throw error instanceof Error ? error : new Error(String(error)); }
}

interface NativeWindow { chrome: { webview: { postMessageWithAdditionalObjects: (message: string, objects: File[]) => void } } }
let nextRequest = 1, nextJob = 1;
/**
 * Finds the files and folders behind file objects from a drop or a file dialog. Objects that were made by a page, such as a
 * pasted picture, have no place on disk and are missing from the result.
 */
export async function diskItems(files: File[]): Promise<DiskItem[]> {
  if (!files.length) return [];
  const send = (objects: File[]) => {
    const request = nextRequest++;
    // Tauri listens to the same messages. It has to be able to read this one as a call, or WebView2 passes it to nobody else.
    // Without its key, Tauri then ignores the call.
    const message = { files: request, cmd: '', callback: 0, error: 0, payload: null, __TAURI_INVOKE_KEY__: '' };
    (window as unknown as NativeWindow).chrome.webview.postMessageWithAdditionalObjects(JSON.stringify(message), objects);
    return request;
  };
  let requests: number[];
  try { requests = [send(files)]; }
  // One object without a place on disk makes the browser refuse all of them, so the others are sent one by one.
  catch { requests = files.flatMap((file) => { try { return [send([file])]; } catch { return []; } }); }
  const items: DiskItem[] = [];
  for (const request of requests) items.push(...await call<DiskItem[]>('picked', { request }));
  return items;
}
export const chooseFolder = (title: string) => call<DiskItem | null>('choose_folder', { title });

export interface DiskCallbacks { signal?: AbortSignal; onStep?: (step: { done: number; total: number; current: string }) => void }
/** Cleans copies of one archive, one folder, or a group of files. The originals stay as they are. */
export async function cleanOnDisk(items: DiskItem[], output: DiskItem | null, options: ZipCleanOptions, { signal, onStep }: DiskCallbacks = {}): Promise<DiskResult> {
  const { Channel } = await import('@tauri-apps/api/core');
  const job = nextJob++, steps = new Channel<{ done: number; total: number; current: string }>();
  steps.onmessage = (step) => onStep?.(step);
  let isRunning = true;
  // Right after the start, the app may not know the job yet. Then it is told again.
  const cancel = async () => { while (isRunning && !await call<boolean>('cancel', { job }).catch(() => true)) await new Promise((resolve) => setTimeout(resolve, 10)); };
  if (signal?.aborted) throw new ZipCancelledError();
  signal?.addEventListener('abort', cancel, { once: true });
  try { return await call<DiskResult>('clean', { job, items: items.map((item) => item.id), output: output?.id ?? null, options, onStep: steps }); }
  catch (error) { throw signal?.aborted ? new ZipCancelledError() : error; }
  finally { isRunning = false; signal?.removeEventListener('abort', cancel); }
}
export const showInFolder = (item: DiskItem) => call<void>('show_in_folder', { item: item.id });

/** The right-click menu of Explorer cleans without this window, with the options that were chosen here. */
export const rememberOptions = (options: ZipCleanOptions) => call<void>('remember_options', { options });
/** Closing the window asks first while something would be lost. */
export const setBusy = (busy: boolean) => call<void>('set_busy', { busy });

/** `found` is a newer version on GitHub, with its changes as plain text. */
export interface UpdateStatus { version: string; canUpdate: boolean; automatic: boolean; found: { version: string; notes: string } | null }
export const updateStatus = () => call<UpdateStatus>('update_status');
/** Without `asked`, GitHub is only contacted once a day at most, and not at all when the user turned that off. */
export const checkForUpdates = (asked: boolean) => call<UpdateStatus>('check_for_updates', { asked });
export const setAutomaticUpdates = (automatic: boolean) => call<void>('set_automatic_updates', { automatic });
/** Downloads and installs the version that was found, which ends the app. Returns when the user would rather keep it open. */
export async function installUpdate(onStep: (step: { done: number; total: number | null }) => void): Promise<void> {
  const { Channel } = await import('@tauri-apps/api/core');
  const steps = new Channel<{ done: number; total: number | null }>();
  steps.onmessage = onStep;
  await call('install_update', { onStep: steps });
}

/** Stands for a key in Windows Credential Manager. The key itself never comes back to the page. */
export const SAVED_KEY = 'saved-in-windows';
export const hasKey = () => call<boolean>('has_key');
export const saveKey = (key: string) => call<void>('save_key', { key });
export const askGemini = (request: { model: string; prompt: string; mimeType: string; image: string }) => call<{ status: number; answer: any }>('analyze', request);
