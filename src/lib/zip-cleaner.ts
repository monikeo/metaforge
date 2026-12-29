import type { AiCleanLevel } from './types';
import { scanImageMetadata, type MetadataScan } from './metadata-reader';
import { cleaningProblem, removeAiMetadataFromBlob } from './metadata-cleaner';
import { imageFormat } from './metadata-writer';
import { generatorIn, packetHasAiLabel, textMentionsAi } from './ai-provenance';
import { holdBytes, utf8 } from './bytes';
import { entryData, fromDosTime, openZip, peekZipEntry, readZipEntry, ZipFormatError, ZipWriter, type ZipEntry, type ZipSource } from './zip-archive';
import { cleanedArchiveName, isZipName, ZIP_LIMITS, ZIP_OUTCOMES, ZipCancelledError, type ZipCleanOptions, type ZipCleanResult, type ZipEntryResult, type ZipLimits, type ZipOutcome, type ZipProgress } from './zip-report';

export * from './zip-report';

/*
 * Cleans a ZIP archive of images and returns a new archive with the same folders and file names.
 *
 * Every image is scanned, cleaned at the chosen level, and scanned again; only verified results go into the new
 * archive. Images without AI metadata and other files are copied as they are stored, without unpacking them again.
 * Operating-system files and AI sidecar files (prompts, captions, workflows, XMP) are left out when those options are
 * on. Nested archives are cleaned the same way. Everything runs in the browser, one file at a time.
 */

export interface ZipCleanCallbacks {
  signal?: AbortSignal;
  onProgress?: (progress: ZipProgress) => void;
  /** Lower limits, for tests. */
  limits?: Partial<ZipLimits>;
}
/** A limit for the whole archive was exceeded, so no result can be produced. */
class ZipLimitError extends Error {}

const IMAGE_NAME = /\.(?:jpe?g|jfif|png|apng|webp|avif|tiff?|heic|heif|gif)$/i;
const SIDECAR_NAME = /\.(?:txt|json|xmp|caption|yaml|yml|toml)$/i;
const TEXT_NAME = /\.(?:txt|json|xmp|caption|yaml|yml|toml|md|csv|xml|html?)$/i;
const SYSTEM_FILE = /(?:^|\/)(?:__MACOSX(?:\/|$)|\.DS_Store$|\._[^/]*$|Thumbs\.db$|ehthumbs\.db$|desktop\.ini$|\.Spotlight-V100(?:\/|$)|\.Trashes(?:\/|$)|\.fseventsd(?:\/|$))/i;
const EXTENSION: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const MAX_TEXT = 8 * 1024 * 1024;

export const isSystemFile = (path: string) => SYSTEM_FILE.test(path);
const isZipData = (bytes: Uint8Array) => bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 3 || bytes[2] === 5) && (bytes[3] === 4 || bytes[3] === 6);
const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'Unknown error.';
const megabytes = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;
const withoutExtension = (path: string) => path.replace(/\.[^./]+$/, '');
const fileNameOf = (path: string) => path.split('/').pop()!;
const formatOf = (bytes: Uint8Array) => { try { return imageFormat(bytes); } catch { return ''; } };

/** A relative path inside the archive: forward slashes, no drive letters, leading slashes, "." or ".." segments. */
export function safeEntryPath(name: string): string {
  return name.replace(/\\/g, '/').replace(/^[a-z]:/i, '').split('/')
    .map((segment) => segment.replace(/[\x00-\x1f]/g, '').trim())
    .filter((segment) => segment && segment !== '.' && segment !== '..').join('/');
}

const throwIfAborted = (signal?: AbortSignal) => { if (signal?.aborted) throw new ZipCancelledError(); };
const inWorker = 'WorkerGlobalScope' in globalThis;
let lastPause = 0;
/** Lets the browser handle input when the cleaner runs on the page itself. Pausing after every small file would dominate the run time. */
async function breathe(): Promise<void> {
  if (inWorker || performance.now() - lastPause < 16) return;
  await new Promise((resolve) => setTimeout(resolve, 0));
  lastPause = performance.now();
}

interface Context {
  options: ZipCleanOptions;
  limits: ZipLimits;
  signal?: AbortSignal;
  onProgress?: (progress: ZipProgress) => void;
  entries: ZipEntryResult[];
  files: number;
  bytes: number;
  done: number;
}

async function loadZip(blob: Blob, name: string, context: Context): Promise<ZipSource> {
  let zip: ZipSource;
  try { zip = await openZip(blob, context.limits.entries * 3); }
  catch (error) {
    if (error instanceof RangeError && !(error instanceof ZipFormatError)) throw tooManyFiles(context.limits);
    throw new Error(`${name} is not a ZIP archive or is damaged.`);
  }
  if (zip.entries.some((entry) => entry.encrypted && !entry.dir)) throw new Error(`${name} is password-protected. Remove the password and try again.`);
  context.files += zip.entries.filter((entry) => !entry.dir).length;
  if (context.files > context.limits.entries) throw tooManyFiles(context.limits);
  return zip;
}
const tooManyFiles = (limits: ZipLimits) => new ZipLimitError(`The archive holds more than ${limits.entries.toLocaleString('en-US')} files. Split it into smaller archives.`);

/** Unpacks one entry within the limits for this file and for the whole archive. */
function readEntry(zip: ZipSource, entry: ZipEntry, limit: number, context: Context): Promise<Uint8Array> {
  if (entry.size > limit) return Promise.reject(new Error(`Larger than ${megabytes(limit)}.`));
  let size = 0;
  return readZipEntry(zip, entry, (bytes) => {
    size += bytes; context.bytes += bytes;
    if (context.bytes > context.limits.totalBytes) throw new ZipLimitError(`The archive expands to more than ${megabytes(context.limits.totalBytes)}. Split it into smaller archives.`);
    if (size > limit) throw new Error(`Larger than ${megabytes(limit)}.`);
  });
}
/** A nested archive as a Blob. Stored archives are used in place; compressed ones are unpacked first. */
const nestedBlob = async (zip: ZipSource, entry: ZipEntry, context: Context) => entry.method === 0 ? entryData(zip, entry)
  : new Blob([await readEntry(zip, entry, context.limits.otherBytes, context) as Uint8Array<ArrayBuffer>]);

interface CleanAttempt { blob: Blob; problem: string | null }
async function cleanOnce(source: Blob, scan: MetadataScan, level: AiCleanLevel, keepAttribution: boolean): Promise<CleanAttempt> {
  try {
    const blob = await removeAiMetadataFromBlob(source, scan.rawMetadata, { level, keepAttribution });
    // The written bytes are parsed again, so this checks exactly what goes into the archive.
    return { blob, problem: cleaningProblem(await scanImageMetadata(blob), level) };
  } catch (error) { return { blob: source, problem: errorMessage(error).replace(/\.$/, '') }; }
}

/** What to write for an entry: new content, the entry exactly as it is stored, or nothing. */
interface EntryOutput { data?: Blob; copy?: boolean; output?: string; result: ZipEntryResult }

async function cleanImage(bytes: Uint8Array, format: string, path: string, label: string, context: Context): Promise<EntryOutput> {
  const source = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: format });
  holdBytes(source, bytes);
  let scan: MetadataScan;
  try { scan = await scanImageMetadata(source); }
  catch (error) { return { result: { path: label, outcome: 'failed', markers: [], before: bytes.length, note: `Could not be read: ${errorMessage(error)}` } }; }
  const report = scan.aiProvenance, unreadable = Boolean(scan.rawMetadata.pngUnreadable);
  const base = { path: label, markers: report.signals.map((signal) => signal.label), ...(report.generator ? { generator: report.generator } : {}), before: bytes.length };
  const { level, keepAttribution, escalate } = context.options;
  // Nothing to remove at this level: the entry goes into the new archive as it is stored.
  if (level === 'ai' && report.status === 'CLEAN' && !unreadable) return { copy: true, output: path, result: { ...base, outcome: 'clean', after: bytes.length } };
  let attempt = await cleanOnce(source, scan, level, keepAttribution), outcome: ZipOutcome = 'cleaned';
  let note = unreadable ? 'Text that could not be read was removed.' : undefined;
  if (attempt.problem && escalate && level !== 'all') {
    note = `${attempt.problem}, so all metadata was removed.`;
    // The lighter levels keep creator and copyright, so the fallback does too (unless they name an AI tool).
    attempt = await cleanOnce(source, scan, 'all', true);
    outcome = 'stripped';
  }
  if (attempt.problem) return { result: { ...base, outcome: 'failed', note: `${attempt.problem}. Left out of the cleaned copy.` } };
  const converted = attempt.blob.type && attempt.blob.type !== format;
  // HEIC, AVIF and TIFF are converted to PNG; the file name follows the new format.
  const output = converted ? `${withoutExtension(path)}.${EXTENSION[attempt.blob.type] ?? 'png'}` : path;
  if (converted) note = [note, `Converted to ${(EXTENSION[attempt.blob.type] ?? 'png').toUpperCase()}.`].filter(Boolean).join(' ');
  return { data: attempt.blob, output, result: { ...base, outcome, after: attempt.blob.size, ...(note ? { note } : {}) } };
}

/** Text files that sit next to an image ("photo.txt", "photo.json", "photo.png.xmp") describe that image. */
const isSidecarOf = (path: string, imageKeys: Set<string>) => SIDECAR_NAME.test(path) && imageKeys.has(withoutExtension(path).toLowerCase());
function textCarriesAi(bytes: Uint8Array, xmp: boolean): boolean {
  if (packetHasAiLabel(bytes, xmp ? 'xmp' : 'text')) return true;
  const text = utf8(bytes);
  return textMentionsAi(text) || Boolean(generatorIn(text));
}

async function cleanEntry(zip: ZipSource, entry: ZipEntry, path: string, label: string, depth: number, imageKeys: Set<string>, context: Context): Promise<EntryOutput> {
  const { options, limits } = context;
  if (options.dropSystemFiles && isSystemFile(path)) return { result: { path: label, outcome: 'removed', markers: [], before: entry.size, note: 'Operating-system file.' } };
  const failed = (error: unknown): EntryOutput => {
    if (error instanceof ZipLimitError || error instanceof ZipCancelledError) throw error;
    return { result: { path: label, outcome: 'failed', markers: [], before: entry.size, note: errorMessage(error) } };
  };
  try {
    // The first bytes decide what the file is, so its name does not have to be right.
    const head = await peekZipEntry(zip, entry), format = formatOf(head);
    if (format && (entry.size <= limits.imageBytes || IMAGE_NAME.test(path))) return await cleanImage(await readEntry(zip, entry, limits.imageBytes, context), format, path, label, context);

    if (isZipData(head) || isZipName(path)) {
      if (depth + 1 > limits.depth) return { copy: true, output: path, result: { path: label, outcome: 'kept', markers: [], before: entry.size, after: entry.size, note: 'Nested too deeply to inspect. Kept unchanged.' } };
      const nested = await cleanArchive(await loadZip(await nestedBlob(zip, entry, context), fileNameOf(path), context), `${label}/`, depth + 1, context);
      return { data: nested, output: path, result: { path: label, outcome: 'archive', markers: [], before: entry.size, after: nested.size } };
    }

    const kept: EntryOutput = { copy: true, output: path, result: { path: label, outcome: 'kept', markers: [], before: entry.size, after: entry.size } };
    if (!TEXT_NAME.test(path) || entry.size > MAX_TEXT) return kept;
    const bytes = await readEntry(zip, entry, MAX_TEXT, context);
    const xmp = /\.xmp$/i.test(path), sidecar = isSidecarOf(path, imageKeys), ai = textCarriesAi(bytes, xmp);
    if (options.dropAiSidecars && sidecar && (ai || (xmp && options.level === 'all'))) {
      return { result: { path: label, outcome: 'removed', markers: ai ? ['AI text in a sidecar file'] : [], before: bytes.length, note: ai ? 'Sidecar file with AI metadata (prompt, caption, workflow or XMP).' : 'XMP sidecar file (Everything level).' } };
    }
    if (ai) kept.result.note = sidecar ? 'Sidecar file mentions AI. Kept because sidecar removal is off.' : 'Mentions AI. Kept because it is not an image sidecar file.';
    return kept;
  } catch (error) { return failed(error); }
}

async function cleanArchive(zip: ZipSource, prefix: string, depth: number, context: Context): Promise<Blob> {
  const out = new ZipWriter(), files = zip.entries.filter((entry) => !entry.dir);
  const paths = files.map((entry) => safeEntryPath(entry.name));
  const imageKeys = new Set(paths.filter((path) => IMAGE_NAME.test(path)).flatMap((path) => [path.toLowerCase(), withoutExtension(path).toLowerCase()]));
  // Original names keep priority. A converted file, or a second file with the same path, only takes a name nothing else uses.
  const reserved = new Set(paths.map((path) => path.toLowerCase())), written = new Set<string>();
  const unique = (path: string, original: string) => {
    let candidate = path;
    for (let suffix = 2; written.has(candidate.toLowerCase()) || (candidate !== original && reserved.has(candidate.toLowerCase())); suffix++) candidate = path.replace(/(\.[^./]+)?$/, `-${suffix}$1`);
    written.add(candidate.toLowerCase());
    return candidate;
  };
  for (const entry of zip.entries) {
    throwIfAborted(context.signal);
    const path = safeEntryPath(entry.name);
    if (!path) continue;
    if (entry.dir) {
      if (!(context.options.dropSystemFiles && isSystemFile(`${path}/`)) && !written.has(`${path.toLowerCase()}/`)) { written.add(`${path.toLowerCase()}/`); out.folder(path, entry.time); }
      continue;
    }
    const label = prefix + path;
    context.onProgress?.({ phase: 'cleaning', done: context.done, total: context.files, current: label, percent: 0 });
    const { data, copy, output, result } = await cleanEntry(zip, entry, path, label, depth, imageKeys, context);
    if (output && (data || copy)) {
      const name = unique(output, path);
      if (data) await out.add(name, data, entry.time); else await out.copy(name, zip, entry);
      result.output = prefix + name;
    }
    context.entries.push(result);
    context.done++;
    await breathe();
  }
  return out.finish();
}

const newContext = (options: ZipCleanOptions, callbacks: ZipCleanCallbacks): Context =>
  ({ options, limits: { ...ZIP_LIMITS, ...callbacks.limits }, signal: callbacks.signal, onProgress: callbacks.onProgress, entries: [], files: 0, bytes: 0, done: 0 });
function checkArchiveSize(source: Blob, name: string, limits: ZipLimits): void {
  if (!source.size) throw new Error(`${name} is empty.`);
  if (source.size > limits.archiveBytes) throw new Error(`${name} is larger than ${megabytes(limits.archiveBytes)}. Split it into smaller archives.`);
}

export async function cleanZipArchive(source: Blob, name: string, options: ZipCleanOptions, callbacks: ZipCleanCallbacks = {}): Promise<ZipCleanResult> {
  const context = newContext(options, callbacks);
  checkArchiveSize(source, name, context.limits);
  throwIfAborted(callbacks.signal);
  const zip = await loadZip(source, name, context), blob = await cleanArchive(zip, '', 0, context), output = cleanedArchiveName(name);
  throwIfAborted(callbacks.signal);
  callbacks.onProgress?.({ phase: 'packaging', done: context.done, total: context.files, current: output, percent: 100 });
  // Browsers assemble a Blob with thousands of parts in the background. Reading its end waits for that here, because the
  // first use on the page would otherwise freeze it for that long.
  await blob.slice(-1).arrayBuffer();
  const counts = Object.fromEntries(ZIP_OUTCOMES.map((outcome) => [outcome, 0])) as Record<ZipOutcome, number>;
  for (const entry of context.entries) counts[entry.outcome]++;
  const images = context.entries.filter((entry) => ['cleaned', 'stripped', 'clean'].includes(entry.outcome) || (entry.outcome === 'failed' && IMAGE_NAME.test(entry.path)));
  // No archive comment is written: the original one is reported instead of copied.
  const comment = zip.comment.trim();
  return {
    blob, name: output,
    report: {
      source: name, output, level: options.level, entries: context.entries, counts,
      images: images.length, aiImages: images.filter((entry) => entry.markers.length).length,
      ...(comment ? { archiveComment: comment } : {}),
      bytesBefore: source.size, bytesAfter: blob.size
    }
  };
}

export interface ExtractOptions { maxFiles: number; /** Unpacked size after which no more images are taken. */ maxBytes?: number; signal?: AbortSignal; limits?: Partial<ZipLimits> }
/** Images inside an archive (and archives inside it), for importing into the image queue. System files are skipped. */
export async function extractZipImages(source: Blob, name: string, options: ExtractOptions): Promise<{ files: File[]; skipped: number; notes: string[] }> {
  const context = newContext({ level: 'ai', keepAttribution: true, escalate: true, dropSystemFiles: true, dropAiSidecars: true }, options);
  checkArchiveSize(source, name, context.limits);
  const files: File[] = [], notes: string[] = [];
  let skipped = 0, room = options.maxBytes ?? Infinity;
  const walk = async (zip: ZipSource, prefix: string, depth: number) => {
    for (const entry of zip.entries) {
      throwIfAborted(options.signal);
      const path = safeEntryPath(entry.name);
      if (entry.dir || !path || isSystemFile(path)) continue;
      const nested = isZipName(path);
      if (files.length >= options.maxFiles || (!IMAGE_NAME.test(path) && !nested) || (!nested && entry.size > room)) { skipped++; continue; }
      try {
        if (nested) {
          if (depth + 1 > context.limits.depth) throw new Error('Nested too deeply to open.');
          await walk(await loadZip(await nestedBlob(zip, entry, context), path, context), `${prefix}${path}/`, depth + 1);
          continue;
        }
        const bytes = await readEntry(zip, entry, Math.min(room, context.limits.imageBytes), context), type = imageFormat(bytes);
        room -= bytes.length;
        files.push(new File([bytes as Uint8Array<ArrayBuffer>], fileNameOf(path), { type, lastModified: fromDosTime(entry.time).getTime() || Date.now() }));
      } catch (error) {
        if (error instanceof ZipLimitError || error instanceof ZipCancelledError) throw error;
        skipped++;
        notes.push(`${prefix}${path}: ${errorMessage(error)}`);
      }
      await breathe();
    }
  };
  await walk(await loadZip(source, name, context), '', 0);
  return { files, skipped, notes };
}
