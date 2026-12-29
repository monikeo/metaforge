import type { AiCleanLevel, MetaFile } from './types';
import { holdBytes, holdingBytes } from './bytes';
import { cleaningProblem, removeAiMetadataFromBlob, withoutLocation } from './metadata-cleaner';
import { scanImageMetadata, type MetadataScan } from './metadata-reader';
import { clearNativeLocation, rewriteNativeExif, stripAllMetadataFromBlob, stripGpsFromBlob, writeMetadataToBlob, type NativeEdit } from './metadata-writer';
import { cleanZipArchive, extractZipImages, type ExtractOptions } from './zip-cleaner';
import type { ZipCleanOptions, ZipCleanResult, ZipProgress } from './zip-report';

/** Everything the app does to image files. Runs in a worker, or on the page where workers are unavailable. */
type RawMetadata = MetaFile['rawMetadata'];
export type ImageEdit =
  | { kind: 'strip-all' | 'social' | 'remove-gps' | 'remove-serials' | 'rescan' }
  | { kind: 'write'; metadata: RawMetadata; edits: NativeEdit[] }
  | { kind: 'remove-ai'; level: AiCleanLevel; keepAttribution: boolean };
export type ImageTask =
  | { kind: 'scan'; blob: Blob }
  | { kind: 'thumbnail'; blob: Blob; portrait: boolean }
  /** `own` copies the source into memory first, so later edits, undo and downloads do not depend on the file on disk. */
  | { kind: 'edit'; blob: Blob; raw: RawMetadata; edit: ImageEdit; own: boolean }
  | { kind: 'clean-zip'; blob: Blob; name: string; options: ZipCleanOptions }
  | { kind: 'zip-images'; blob: Blob; name: string; options: ExtractOptions };
export interface EditResult { blob: Blob; scan: MetadataScan; /** In-memory copy of the source, when `own` was set. */ source?: Blob }
export type TaskResult<T extends ImageTask> = T extends { kind: 'scan' } ? MetadataScan : T extends { kind: 'thumbnail' } ? Blob | null : T extends { kind: 'edit' } ? EditResult
  : T extends { kind: 'clean-zip' } ? ZipCleanResult : Awaited<ReturnType<typeof extractZipImages>>;
export interface TaskCallbacks { signal?: AbortSignal; onProgress?: (progress: ZipProgress) => void }

const finish = async (blob: Blob) => ({ blob, scan: await scanImageMetadata(blob) });
type Finished = Awaited<ReturnType<typeof finish>>;

async function sanitizeForSocial(blob: Blob, raw: RawMetadata): Promise<Finished> {
  const cleaned = await finish(await stripAllMetadataFromBlob(blob));
  const artist = raw.exif?.Artist || raw.iptc?.Byline, copyright = raw.exif?.Copyright || raw.iptc?.CopyrightNotice;
  // GIF, HEIC, AVIF and TIFF results have no block that attribution can be written to.
  if ((!artist && !copyright) || cleaned.blob.type === 'image/gif') return cleaned;
  return finish(await writeMetadataToBlob(cleaned.blob, { ...cleaned.scan.rawMetadata, exif: { ...(artist ? { Artist: artist } : {}), ...(copyright ? { Copyright: copyright } : {}) } }));
}

async function removeGps(blob: Blob, raw: RawMetadata): Promise<Finished> {
  // Remove only the location: native GPS (with the MakerNotes and thumbnail that can repeat it) and location fields in
  // XMP and IPTC. Titles, captions, keywords, and copyright stay.
  try {
    // Secondary JPEG images (camera previews, gain maps) can hold their own GPS, so they are not kept here.
    const located = await finish(await writeMetadataToBlob(await rewriteNativeExif(blob, clearNativeLocation), withoutLocation(raw), [], { keepSecondaryImages: false }));
    if (!located.scan.privacyReport.hasGps && !located.scan.privacyReport.inspectionWarning) return located;
  } catch { /* Formats that cannot be rewritten in place fall back to the cleaning below. */ }
  const cleaned = await finish(await stripGpsFromBlob(blob));
  // Coordinates can also be embedded in free-form EXIF comments.
  return cleaned.scan.privacyReport.hasGps ? finish(await stripAllMetadataFromBlob(blob)) : cleaned;
}

const isIdentifier = (key: string) => /serialnumber|ownername|makernote|imageuniqueid/i.test(key.replace(/[^a-z]/gi, ''));
function withoutIdentifiers(value: any): any {
  if (value instanceof Date || ArrayBuffer.isView(value)) return value;
  if (Array.isArray(value)) return value.map(withoutIdentifiers);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) => !isIdentifier(key)).map(([key, item]) => [key, withoutIdentifiers(item)]));
  if (typeof value === 'string' && /^\s*[\[{]/.test(value)) { try { return JSON.stringify(withoutIdentifiers(JSON.parse(value))); } catch { /* Plain text. */ } }
  return value;
}
async function removeSerials(blob: Blob, raw: RawMetadata): Promise<Finished> {
  const kept = withoutIdentifiers(raw);
  delete kept.pngChunks;
  const keys = new Set([...Object.keys(raw.exif || {}).filter(isIdentifier), 'BodySerialNumber', 'LensSerialNumber', 'CameraSerialNumber', 'CameraOwnerName', 'MakerNote', 'ImageUniqueID']);
  // Secondary JPEG images can repeat the serial numbers in their own EXIF, so they are not kept here.
  const result = await finish(await writeMetadataToBlob(blob, kept, [...keys].map((key) => ({ section: 'exif', key, remove: true })), { keepSecondaryImages: false }));
  if (result.scan.privacyReport.hasDeviceSerial || result.scan.privacyReport.inspectionWarning) throw new Error('Some device identifiers could not be removed safely. Use full social sanitization for this image.');
  return result;
}

async function removeAi(blob: Blob, raw: RawMetadata, level: AiCleanLevel, keepAttribution: boolean): Promise<Finished> {
  const result = await finish(await removeAiMetadataFromBlob(blob, raw, { level, keepAttribution }));
  // The cleaned file is parsed again, so this checks the bytes that will be downloaded.
  const problem = cleaningProblem(result.scan, level);
  if (problem) throw new Error(`${problem}. ${level === 'all' ? 'The image was left unchanged.' : 'Use the Everything level for this image.'}`);
  return result;
}

async function applyEdit(blob: Blob, raw: RawMetadata, edit: ImageEdit): Promise<Finished> {
  switch (edit.kind) {
    case 'rescan': return finish(blob);
    case 'strip-all': return finish(await stripAllMetadataFromBlob(blob));
    case 'social': return sanitizeForSocial(blob, raw);
    case 'remove-gps': return removeGps(blob, raw);
    case 'remove-serials': return removeSerials(blob, raw);
    case 'remove-ai': return removeAi(blob, raw, edit.level, edit.keepAttribution);
    case 'write': return finish(await writeMetadataToBlob(blob, edit.metadata, edit.edits));
  }
}

/** Short side of list thumbnails: 48 px on screens with up to three pixels per point. */
const THUMBNAIL_SIZE = 144;
/** A small preview for lists, or null when the browser cannot make one in a worker. */
async function makeThumbnail(blob: Blob, portrait: boolean): Promise<Blob | null> {
  if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') return null;
  try {
    const bitmap = await createImageBitmap(blob, { ...(portrait ? { resizeWidth: THUMBNAIL_SIZE } : { resizeHeight: THUMBNAIL_SIZE }), resizeQuality: 'medium' });
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
    bitmap.close();
    return await canvas.convertToBlob({ type: 'image/webp', quality: 0.8 });
  } catch { return null; }
}

export async function runImageTask<T extends ImageTask>(task: T, callbacks: TaskCallbacks = {}): Promise<TaskResult<T>> {
  const result = async () => {
    switch (task.kind) {
      case 'scan': return scanImageMetadata(task.blob);
      case 'thumbnail': return makeThumbnail(task.blob, task.portrait);
      case 'edit': {
        const content = await task.blob.arrayBuffer(), source = task.own ? new Blob([content], { type: task.blob.type }) : task.blob;
        holdBytes(source, new Uint8Array(content));
        return { ...await applyEdit(source, task.raw, task.edit), ...(task.own ? { source } : {}) };
      }
      case 'clean-zip': return cleanZipArchive(task.blob, task.name, task.options, callbacks);
      case 'zip-images': return extractZipImages(task.blob, task.name, { ...task.options, signal: callbacks.signal });
    }
  };
  return await holdingBytes(result) as TaskResult<T>;
}
