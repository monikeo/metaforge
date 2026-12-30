import { create } from 'zustand';
import { persist, type PersistStorage } from 'zustand/middleware';
import { useShallow } from 'zustand/react/shallow';
import {
  MetaFile,
  SeoMetadata,
  AppView,
  MetadataPreset,
  BatchJob,
  ToastMessage,
  MetadataHistoryItem,
  AiCleanLevel
} from './types';
import { engineCapacity, runTask } from './image-engine';
import type { ImageEdit, TaskCallbacks } from './image-tasks';
import { buildMetaFile, checkImageSize } from './meta-file';
import { isExifDateTag, normalizeExifDate, seoFromRaw, SUPPORTED_FORMATS_LABEL } from './metadata-text';
import type { NativeEdit } from './metadata-writer';
import { localDate } from './format';
import { ZipWriter } from './zip-archive';
import { DEFAULT_ZIP_BEHAVIOUR, summarizeZipReport, zipReportCsv, ZipCancelledError, type ZipBehaviour, type ZipCleanOptions, type ZipCleanReport } from './zip-report';
import { analyzePrivacyRisks } from './privacy-rules';
import { workspaceHref, workspaceView } from './navigation';
import { DEFAULT_GEMINI_MODEL, normalizeGeminiModel } from './ai-models';
import { buildMetadataCsv, metadataJson } from './catalog-export';
import { saveAs } from 'file-saver';
import { chooseFolder, cleanOnDisk, diskItems, saveKey, SAVED_KEY, showInFolder, type DiskItem } from './desktop';

const isDesktop = process.env.NEXT_PUBLIC_DESKTOP === '1';

const DEFAULT_PRESETS: MetadataPreset[] = [
  {
    id: 'preset-seo-web',
    name: 'Website SEO & Discovery',
    category: 'SEO',
    description: 'Optimize for search crawlers while stripping physical GPS coordinates.',
    tags: {
      copyright: '© 2026 All Rights Reserved',
      credit: 'Web Publishing Media',
      keywords: ['seo', 'optimized', 'web-ready', 'digital-asset']
    },
    stripGps: true,
    stripSerials: false,
    filenameTemplate: '{title}-web'
  },
  {
    id: 'preset-photographer',
    name: 'Pro Photographer Attribution',
    category: 'Photography',
    description: 'Retains camera telemetry, stamps copyright and creator, scrubs exact GPS location.',
    tags: {
      artist: 'Lead Photographer',
      copyright: '© 2026 Professional Photography Studio',
      credit: 'Editorial Media'
    },
    stripGps: true,
    stripSerials: false,
    filenameTemplate: '{artist}-{title}'
  },
  {
    id: 'preset-ecommerce',
    name: 'E-Commerce Product Catalog',
    category: 'E-commerce',
    description: 'Strips camera serials and GPS, injects product catalog tags and alt descriptions.',
    tags: {
      copyright: '© 2026 Store Catalog',
      keywords: ['product', 'retail', 'e-commerce', 'catalog']
    },
    stripGps: true,
    stripSerials: true,
    filenameTemplate: 'prod-{counter}'
  },
  {
    id: 'preset-social-opsec',
    name: 'Social Media Privacy Shield',
    category: 'Privacy',
    description: 'Maximal sanitization: purges GPS, body serials, host OS names, and MakerNotes.',
    tags: {
      copyright: 'Public Domain / Anonymous'
    },
    stripGps: true,
    stripSerials: true,
    filenameTemplate: 'clean-{date}'
  }
];
export const BUILT_IN_PRESET_IDS = DEFAULT_PRESETS.map((preset) => preset.id);
const AI_CLEAN_LEVELS: AiCleanLevel[] = ['ai', 'private', 'all'];
/**
 * `source` is the archive on disk: unchanged files in the cleaned copy are read from it while downloading.
 * The desktop app saves the copy itself, so its results have a place on disk instead.
 */
export type ZipResultItem = { id: string; createdAt: number; name: string; report: ZipCleanReport } & ({ blob: Blob; source: Blob; saved?: undefined } | { saved: DiskItem | null; blob?: undefined });
type CleanedFiles = ZipResultItem extends infer Item ? Item extends unknown ? Omit<Item, 'id' | 'createdAt'> : never : never;
/** One archive, or in the desktop app also a folder or a group of files, that is cleaned as one job. */
interface CleanWork { name: string; label: string; clean: (options: ZipCleanOptions, callbacks: TaskCallbacks) => Promise<CleanedFiles> }
/** Cleaned archives stay in memory for downloading again; older ones are released. */
const ZIP_RESULTS_KEPT = isDesktop ? 20 : 3;
/** Import limits, shown in the sidebar and enforced when adding files. */
export const QUEUE_LIMITS = { files: 500, bytes: 256 * 1024 * 1024 } as const;

interface FilterOptions {
  format: string;
  seoStatus: string;
  privacyStatus: string;
  aiStatus: string;
}

export interface MetaForgeState {
  // Navigation & Views
  currentView: AppView;
  setCurrentView: (view: AppView) => void;

  // Files
  files: MetaFile[];
  activeFileId: string | null;
  selectedFileIds: string[];
  compareFileIds: [string | null, string | null];

  // Presets & Jobs
  presets: MetadataPreset[];
  batchJobs: BatchJob[];
  clearCompletedJobs: () => void;
  cancelBatch: () => void;

  // Toasts
  toasts: ToastMessage[];
  addToast: (toast: Omit<ToastMessage, 'id' | 'timestamp'>) => void;
  removeToast: (id: string) => void;

  // Command Palette
  isCommandPaletteOpen: boolean;
  setIsCommandPaletteOpen: (open: boolean) => void;

  // Filters & Search
  searchQuery: string;
  filterOptions: FilterOptions;
  setSearchQuery: (query: string) => void;
  setFilterOptions: (filters: Partial<FilterOptions>) => void;

  // Global Settings
  aiEnabled: boolean;
  geminiApiKey: string;
  selectedModel: string;
  isProcessing: boolean;
  /** True while files are being imported, which can be cancelled like a batch job. */
  isImporting: boolean;
  processingMessage: string;
  activeTab: 'inspector' | 'privacy' | 'seo' | 'hex' | 'workflow';
  isAiSettingsOpen: boolean;

  // Actions
  setAiEnabled: (enabled: boolean) => void;
  toggleAI: () => void;
  setApiKey: (key: string) => void;
  setSelectedModel: (model: string) => void;
  setActiveFile: (id: string | null) => void;
  setActiveTab: (tab: 'inspector' | 'privacy' | 'seo' | 'hex' | 'workflow') => void;
  setIsAiSettingsOpen: (open: boolean) => void;

  // Selection
  toggleSelectFile: (id: string) => void;
  selectAllFiles: () => void;
  clearSelection: () => void;
  setCompareFile: (slot: 0 | 1, id: string | null) => void;

  // File mutations
  addFiles: (newFiles: File[]) => Promise<boolean>;
  removeFile: (id: string) => void;
  /** Makes the small list preview of an image, once. */
  loadThumbnail: (id: string) => Promise<void>;
  clearFiles: () => void;

  // Metadata operations
  updateTag: (fileId: string, section: string, key: string, value: any) => Promise<boolean>;
  deleteTag: (fileId: string, section: string, key: string) => Promise<boolean>;
  stripGps: (fileId: string) => Promise<boolean>;
  stripAllGps: () => Promise<boolean>;
  stripAllMetadata: (fileId: string) => Promise<boolean>;
  stripAllMetadataBatch: () => Promise<boolean>;
  sanitizeForSocial: (fileId: string) => Promise<boolean>;
  batchSanitizeForSocial: () => Promise<boolean>;
  applyAiSeo: (fileId: string, seo: SeoMetadata, actor?: 'User' | 'AI') => void;
  writeSeoToMetadata: (fileId: string) => Promise<boolean>;
  batchGenerateSeo: (fileIds: string[], options?: { save?: boolean; skipComplete?: boolean }) => Promise<boolean>;

  // AI label removal
  aiCleanLevel: AiCleanLevel;
  aiKeepAttribution: boolean;
  setAiCleanOptions: (options: { level?: AiCleanLevel; keepAttribution?: boolean }) => void;
  removeAiLabels: (fileId: string) => Promise<boolean>;
  /** Without ids: every image that needs it (images with AI metadata for the "ai" level, all images otherwise). */
  batchRemoveAiLabels: (fileIds?: string[]) => Promise<boolean>;

  // ZIP archives: cleaned archive in, cleaned archive out, without using the image queue.
  zipBehaviour: ZipBehaviour;
  setZipBehaviour: (options: Partial<ZipBehaviour>) => void;
  /** Cleans each archive at the current AI cleaning level and downloads the cleaned copy. */
  cleanZipArchives: (archives: File[]) => Promise<boolean>;
  /** The latest cleaned archives (newest first), kept for this session so they can be downloaded again. */
  zipResults: ZipResultItem[];
  downloadZipResult: (id: string) => Promise<void>;
  downloadZipReport: (id: string) => void;
  /** Desktop app: cleans copies of files, folders and archives directly on disk, without the limits of the image list. */
  cleanDiskItems: (items: DiskItem[]) => Promise<boolean>;
  /** Desktop app: where cleaned copies are saved. Next to the originals when no folder is chosen. */
  outputFolder: DiskItem | null;
  chooseOutputFolder: () => Promise<void>;
  resetOutputFolder: () => void;
  removeZipResult: (id: string) => void;
  /** Adds the images inside archives to the queue. */
  importZipArchives: (archives: File[]) => Promise<boolean>;

  // Presets & Batch
  applyPreset: (presetId: string, targetFileIds: string[]) => Promise<boolean>;
  createPreset: (preset: Omit<MetadataPreset, 'id'>) => boolean;
  deletePreset: (id: string) => void;
  batchBulkEdit: (fileIds: string[], updates: { copyright?: string; artist?: string; keywords?: string[]; keywordMode?: 'append' | 'replace' }) => Promise<boolean>;
  batchRename: (fileIds: string[], template: string) => Promise<boolean>;

  // History
  restoreHistory: (fileId: string, historyId: string) => Promise<boolean>;

  renameFile: (fileId: string, newName: string) => void;

  // Export
  exportSingle: (fileId: string) => Promise<void>;
  exportAllZip: (fileIds?: string[]) => Promise<boolean>;
  exportMetadataJson: (fileId: string) => void;
  exportAllMetadataJson: () => void;
  exportMetadataCsv: () => void;
}

const uid = () => crypto.randomUUID();
const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'An unexpected error occurred. Try again.';
const clone = <T,>(value: T): T => structuredClone(value);
const blobOf = (file: MetaFile) => file.modifiedBlob || file.originalBlob;
const extension: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/avif': 'avif', 'image/heic': 'heic', 'image/tiff': 'tiff', 'image/gif': 'gif' };
const IMAGE_EXTENSION = /\.(?:jpe?g|jpe|jfif|pjpeg|png|apng|webp|avif|tiff?|heic|heif|gif)$/i;
export function safeFilename(name: string, type: string): string {
  // Direction marks are invisible and can make "gpj.exe" look like "exe.jpg".
  const visible = name.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').trim();
  const base = visible.replace(IMAGE_EXTENSION, '').slice(0, 180).replace(/[. ]+$/g, '').trim() || 'image';
  return `${/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(base) ? `image-${base}` : base}.${extension[type] || 'bin'}`;
}
const TEMPLATE_TOKENS = ['title', 'artist', 'date', 'counter'] as const;
export function renameFromTemplate(file: Pick<MetaFile, 'name' | 'type' | 'seoData' | 'rawMetadata'>, template: string, index: number): string {
  if (!template.trim()) throw new Error('Enter a filename template.');
  const slug = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'image';
  const tokens: Record<string, string> = {
    title: slug(file.seoData.title || file.name.replace(/\.[^.]+$/, '')),
    artist: slug(String(file.rawMetadata.exif?.Artist || file.rawMetadata.iptc?.Byline || 'creator')),
    date: localDate(), counter: String(index + 1).padStart(3, '0')
  };
  if (/\{(?!title\}|artist\}|date\}|counter\})[^}]*\}/.test(template)) throw new Error('Unknown template token. Use {title}, {artist}, {date}, or {counter}.');
  return safeFilename(template.replace(new RegExp(`\\{(${TEMPLATE_TOKENS.join('|')})\\}`, 'g'), (_, key: string) => tokens[key]), file.type);
}
export function validatePreset(value: unknown): Omit<MetadataPreset, 'id'> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Each preset must be an object.');
  const p = value as Record<string, any>;
  if (typeof p.name !== 'string' || !p.name.trim() || p.name.length > 100) throw new Error('Preset names must contain 1–100 characters.');
  if (!['SEO', 'Photography', 'E-commerce', 'Stock', 'Privacy', 'Custom'].includes(p.category)) throw new Error('Invalid preset category.');
  if (typeof p.stripGps !== 'boolean' || typeof p.stripSerials !== 'boolean') throw new Error('Preset privacy rules must be true or false.');
  const tags: MetadataPreset['tags'] = {};
  for (const key of ['artist', 'copyright', 'credit', 'headline', 'caption'] as const) {
    if (p.tags?.[key] !== undefined) {
      if (typeof p.tags[key] !== 'string' || p.tags[key].length > 4000) throw new Error(`Invalid preset ${key}.`);
      // A blank field means "leave this tag alone", as the preset card shows it.
      if (p.tags[key].trim()) tags[key] = p.tags[key];
    }
  }
  if (p.tags?.keywords !== undefined) {
    if (!Array.isArray(p.tags.keywords) || p.tags.keywords.length > 100 || p.tags.keywords.some((k: unknown) => typeof k !== 'string' || k.length > 200)) throw new Error('Preset keywords must be an array of up to 100 strings.');
    const keywords = [...new Set<string>(p.tags.keywords.map((k: string) => k.trim()).filter(Boolean))];
    if (keywords.length) tags.keywords = keywords;
  }
  if (p.filenameTemplate !== undefined && (typeof p.filenameTemplate !== 'string' || p.filenameTemplate.length > 180 || /\{(?!title\}|artist\}|date\}|counter\})[^}]*\}/.test(p.filenameTemplate))) throw new Error('Invalid filename template. Use {title}, {artist}, {date}, or {counter}.');
  return { name: p.name.trim(), category: p.category, description: typeof p.description === 'string' ? p.description.slice(0, 1000) : '', tags, stripGps: p.stripGps, stripSerials: p.stripSerials, filenameTemplate: p.filenameTemplate };
}
/** Metadata objects are replaced on every edit and never changed in place, so snapshots can share them. */
function snapshot(file: MetaFile, action: string, actor: MetadataHistoryItem['actor'] = 'User', source = file.originalBlob): MetadataHistoryItem {
  return { id: uid(), timestamp: Date.now(), actor, action, diffSummary: action, previousRaw: file.rawMetadata, previousBlob: file.modifiedBlob ?? source, previousSeo: clone(file.seoData), previousName: file.name };
}
const releaseUrls = (file: MetaFile, kept?: MetaFile) => {
  if (file.thumbnailUrl !== kept?.thumbnailUrl) URL.revokeObjectURL(file.thumbnailUrl);
  if (file.gridUrl && file.gridUrl !== kept?.gridUrl) URL.revokeObjectURL(file.gridUrl);
};
/** Browsers refuse to read a file that changed on disk after it was chosen. A download would then fail without a message. */
const isReadable = async (blob: Blob) => { try { await blob.slice(0, 1).arrayBuffer(); return true; } catch { return false; } };
const SOURCE_CHANGED = 'The original file was changed, moved, or deleted after it was added. Add it again.';

type RawMetadata = MetaFile['rawMetadata'];
/** Equivalent fields across EXIF, IPTC and Dublin Core. Writing one keeps the others consistent. */
const SYNCED_FIELDS = [
  [['iptc', 'Headline'], ['iptc', 'ObjectName'], ['xmp', 'title']],
  [['iptc', 'Caption'], ['xmp', 'description'], ['exif', 'ImageDescription']],
  [['exif', 'Artist'], ['iptc', 'Byline'], ['xmp', 'creator']],
  [['exif', 'Copyright'], ['iptc', 'CopyrightNotice'], ['xmp', 'rights']],
  [['iptc', 'Keywords'], ['xmp', 'subject']]
] as const;
const isEmptyValue = (value: unknown) => value === undefined || value === null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length);
/** Sets (or removes, for empty values) a field and its synced equivalents. Returns the native EXIF writes required. */
function setSynced(raw: RawMetadata, section: string, key: string, value: unknown, remove = isEmptyValue(value)): NativeEdit[] {
  const group = SYNCED_FIELDS.find((fields) => fields.some(([s, k]) => s === section && k.toLowerCase() === key.toLowerCase()));
  const edits: NativeEdit[] = [];
  for (const [s, k] of group ?? [[section, key] as const]) {
    raw[s] ||= {};
    if (remove) delete raw[s][k]; else raw[s][k] = value;
    if (s === 'exif' || s === 'gps') edits.push({ section: s, key: k, value, remove });
  }
  return edits;
}
const splitKeywords = (value: string) => [...new Set(value.split(/[,;\n]/).map((item) => item.trim()).filter(Boolean))];
/** Coerces editor input into the shape each tag expects. */
export function normalizeTagValue(section: string, key: string, value: unknown): unknown {
  if (section === 'exif' && isExifDateTag(key)) return normalizeExifDate(value);
  if (/^(Keywords|subject)$/i.test(key) && typeof value === 'string') return splitKeywords(value);
  return value;
}
function applySeoToRaw(raw: RawMetadata, seo: SeoMetadata): NativeEdit[] {
  const edits = [
    ...setSynced(raw, 'iptc', 'Headline', seo.title?.trim()),
    ...setSynced(raw, 'iptc', 'Caption', seo.caption?.trim()),
    ...setSynced(raw, 'iptc', 'Keywords', seo.keywords?.map((keyword) => keyword.trim()).filter(Boolean))
  ];
  setSynced(raw, 'xmp', 'altText', seo.altText?.trim());
  return edits;
}
const isFatalAiError = (error: unknown) => /Invalid Gemini API Key|rate limit|access denied|billing|model is unavailable|API Key is required/i.test(errorMessage(error));

const persistedStorage: PersistStorage<Partial<MetaForgeState>> = {
  getItem: (name) => {
    try { const value = localStorage.getItem(name); return value ? JSON.parse(value) : null; } catch { return null; }
  },
  setItem: (name, value) => {
    // Something can change before the saved settings are loaded, such as the workspace of a link. The defaults must not replace them.
    if (!useMetaForgeStore.persist.hasHydrated()) return;
    try { localStorage.setItem(name, JSON.stringify(value)); } catch { /* The current session still works when storage is unavailable. */ }
  },
  removeItem: (name) => { try { localStorage.removeItem(name); } catch { /* Storage may be disabled. */ } }
};
let operationQueue: Promise<unknown> = Promise.resolve();
/** The latest edit of an image that is not finished yet. A download waits for it. */
const pendingEdits = new Map<string, Promise<unknown>>();
let importGeneration = 0;
let activeBatch: { controller: AbortController; type: BatchJob['type'] } | null = null;
let cancelRequested = false;
let activeImport: { cancelled: boolean } | null = null;
const loadingThumbnails = new Set<string>();
/**
 * React keeps the previous render of every component, and with it the queue as it was: hundreds of megabytes after a
 * large batch. One more update replaces that copy, so removed images are really freed.
 */
let forgetTimer: ReturnType<typeof setTimeout> | undefined;
const forgetRemoved = () => {
  clearTimeout(forgetTimer);
  forgetTimer = setTimeout(() => useMetaForgeStore.setState((state) => ({ files: [...state.files] })), 100);
};

export const useMetaForgeStore = create<MetaForgeState>()(persist((set, get) => {
  const notify = (title: string, error: unknown) => get().addToast({ type: 'error', title, description: errorMessage(error) });
  const run = (message: string, task: () => Promise<boolean>): Promise<boolean> => {
    const result = operationQueue.then(async () => {
      set({ isProcessing: true, processingMessage: message });
      try { return await task(); }
      catch (error) { notify('Operation Failed', error); return false; }
      finally { set({ isProcessing: false, processingMessage: '' }); }
    });
    operationQueue = result.catch(() => false);
    return result;
  };
  const commit = (before: MetaFile, after: MetaFile, action: string, actor: MetadataHistoryItem['actor'] = 'User') => {
    const current = get().files.find((f) => f.id === before.id);
    if (!current) { releaseUrls({ ...after, gridUrl: null }); return false; }
    // Edits keep the pixels, so the small preview stays valid unless the format changed.
    after = { ...after, gridUrl: after.type === current.type ? current.gridUrl : undefined };
    releaseUrls(current, after);
    set((state) => ({ files: state.files.map((file) => {
      if (file.id !== before.id) return file;
      const draftChanges = Object.fromEntries(Object.entries(file.seoData || {}).filter(([key, value]) =>
        JSON.stringify(value) !== JSON.stringify(before.seoData?.[key as keyof SeoMetadata])
      ));
      return {
        ...after, id: before.id, isDirty: true,
        name: file.name !== before.name ? safeFilename(file.name, after.type) : after.name,
        seoData: { ...after.seoData, ...draftChanges },
        history: [snapshot(file, action, actor, after.originalBlob), ...file.history].slice(0, 50)
      };
    }) }));
    return true;
  };
  /**
   * Applies one change and returns the image as it will be downloaded, read again from the written bytes.
   * The first edit copies the source into memory. Later edits and the undo history then share its image data, and nothing
   * depends on the file on disk, which people often overwrite with the cleaned download.
   */
  const edit = async (file: MetaFile, change: ImageEdit): Promise<MetaFile> => {
    const { blob, scan, source } = await runTask({ kind: 'edit', blob: blobOf(file), raw: file.rawMetadata, edit: change, own: !file.inMemory });
    const parsed = await buildMetaFile(new File([blob], safeFilename(file.name, blob.type), { type: blob.type, lastModified: file.lastModified }), scan);
    return { ...file, ...parsed, id: file.id, originalBlob: source ?? file.originalBlob, inMemory: true, modifiedBlob: blob, history: file.history };
  };
  const mutate = (id: string, action: string, transform: (file: MetaFile) => Promise<MetaFile>) => {
    const result = run('Saving changes…', async () => {
      const file = get().files.find((f) => f.id === id);
      if (!file) throw new Error('This image is no longer in the queue.');
      if (!commit(file, await transform(file), action)) throw new Error('The image was removed before the operation finished.');
      get().addToast({ type: 'success', title: action });
      return true;
    });
    pendingEdits.set(id, result);
    void result.finally(() => { if (pendingEdits.get(id) === result) pendingEdits.delete(id); });
    return result;
  };
  const batch = (
    name: string, type: BatchJob['type'], ids: string[],
    transform: (file: MetaFile, index: number, signal: AbortSignal) => Promise<MetaFile>,
    actor: MetadataHistoryItem['actor'] = 'System', stopOn?: (error: unknown) => boolean
  ) => run(name, async () => {
    const targets = [...new Set(ids)].filter((id) => get().files.some((f) => f.id === id));
    if (!targets.length) throw new Error('Import or select images first.');
    const job: BatchJob = { id: uid(), name, type, status: 'RUNNING', total: targets.length, completed: 0, failed: 0, progress: 0, createdAt: Date.now(), errors: [] };
    set((state) => ({ batchJobs: [job, ...state.batchJobs].slice(0, 100) }));
    const controller = new AbortController();
    activeBatch = { controller, type }; cancelRequested = false;
    let stopped = '';
    try {
      for (const [index, id] of targets.entries()) {
        if (cancelRequested) break;
        const file = get().files.find((f) => f.id === id);
        try {
          if (!file) throw new Error('Image was removed from the queue.');
          if (!commit(file, await transform(file, index, controller.signal), name, actor)) throw new Error('Image was removed before processing finished.');
          job.completed++;
        } catch (error) {
          if (cancelRequested) break;
          job.failed++; job.errors.push(`${file?.name || id}: ${errorMessage(error)}`);
          // Credential and quota failures would repeat for every remaining image.
          if (stopOn?.(error)) { stopped = errorMessage(error); break; }
        }
        job.progress = Math.round(((index + 1) / targets.length) * 100);
        set((state) => ({ processingMessage: `${name}: ${index + 1}/${targets.length}`, batchJobs: state.batchJobs.map((j) => j.id === job.id ? { ...job, errors: [...job.errors] } : j) }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    } finally { if (activeBatch?.controller === controller) activeBatch = null; }
    const cancelled = cancelRequested; cancelRequested = false;
    const skipped = targets.length - job.completed - job.failed;
    if (skipped > 0) job.errors.push(`${skipped} image(s) were not processed${cancelled ? ' because the job was cancelled' : ''}.`);
    job.status = cancelled ? 'CANCELLED' : job.failed ? 'FAILED' : 'COMPLETED';
    set((state) => ({ batchJobs: state.batchJobs.map((j) => j.id === job.id ? { ...job, errors: [...job.errors] } : j) }));
    if (cancelled) get().addToast({ type: 'warning', title: `${name} cancelled`, description: `${job.completed}/${job.total} images were processed before cancelling.` });
    else get().addToast({ type: job.failed ? 'warning' : 'success', title: job.failed ? `${name}: ${job.failed} failed` : name, description: `${job.completed}/${job.total} images processed.${stopped ? ` Stopped: ${stopped}` : job.errors[0] ? ` ${job.errors[0]}` : ''}` });
    return job.status === 'COMPLETED';
  });
  const social = (file: MetaFile) => edit(file, { kind: 'social' });
  const removeGps = (file: MetaFile) => edit(file, { kind: 'remove-gps' });
  const removeSerials = (file: MetaFile) => edit(file, { kind: 'remove-serials' });
  const removeAi = (file: MetaFile) => edit(file, { kind: 'remove-ai', level: get().aiCleanLevel, keepAttribution: get().aiKeepAttribution });
  const stripAll = (file: MetaFile) => edit(file, { kind: 'strip-all' });
  /** Starts a cancellable job in the Batch Queue; `finish` records the outcome and releases the cancel control. */
  const startJob = (name: string, type: BatchJob['type']) => {
    const job: BatchJob = { id: uid(), name, type, status: 'RUNNING', total: 0, completed: 0, failed: 0, progress: 0, createdAt: Date.now(), errors: [] };
    const controller = new AbortController();
    activeBatch = { controller, type }; cancelRequested = false;
    const publish = () => set((state) => ({ batchJobs: state.batchJobs.map((j) => j.id === job.id ? { ...job, errors: [...job.errors] } : j) }));
    set((state) => ({ batchJobs: [job, ...state.batchJobs].slice(0, 100) }));
    return {
      job, signal: controller.signal, publish,
      finish: (status: BatchJob['status']) => {
        job.status = status;
        if (status === 'COMPLETED' || status === 'FAILED') job.progress = 100;
        publish();
        if (activeBatch?.controller === controller) activeBatch = null;
        cancelRequested = false;
      }
    };
  };
  const cleanFiles = (works: CleanWork[], things: string) => {
    if (!works.length) return Promise.resolve(false);
    return run(works.length === 1 ? `Cleaning ${works[0].name}…` : `Cleaning ${works.length} ${things}…`, async () => {
      // Fixed at the start, so all archives of a job are cleaned in the same way.
      const { aiCleanLevel: level, aiKeepAttribution: keepAttribution, zipBehaviour } = get(), options = { level, keepAttribution, ...zipBehaviour };
      const cancelledTitle = isDesktop ? 'Cleaning Cancelled' : 'ZIP Cleaning Cancelled';
      let ok = true, isCancelled = false;
      for (const [index, { name, label, clean }] of works.entries()) {
        // Cancel can arrive when an archive is already finished. That copy stays, and nothing else is started.
        if (isCancelled) {
          get().addToast({ type: 'warning', title: cancelledTitle, description: `${index} of ${works.length} ${things} were finished before cancelling.` });
          return false;
        }
        const { job, signal, publish, finish } = startJob(label, 'CLEAN_ZIP');
        let published = 0;
        try {
          const result = await clean(options, {
            signal,
            onProgress: ({ phase, done, total, current, percent }) => {
              job.total = total; job.completed = done;
              job.progress = phase === 'packaging' ? 95 + Math.floor(percent / 20) : total ? Math.min(95, Math.floor((done / total) * 95)) : 0;
              // Thousands of small files would otherwise re-render the page for every one of them.
              if (phase === 'cleaning' && Date.now() - published < 100) return;
              published = Date.now();
              set({ processingMessage: phase === 'packaging' ? `Packaging ${current}: ${Math.round(percent)}%` : `${name}: ${Math.min(done + 1, total)}/${total} · ${current.split('/').pop()}` });
              publish();
            }
          });
          const { report } = result, failures = report.entries.filter((entry) => entry.outcome === 'failed');
          job.total = report.entries.length; job.completed = report.entries.length - failures.length; job.failed = failures.length;
          job.errors = failures.map((entry) => `${entry.path}: ${entry.note ?? 'Could not be cleaned.'}`);
          finish(failures.length ? 'FAILED' : 'COMPLETED');
          set((state) => ({ zipResults: [{ id: uid(), createdAt: Date.now(), ...result }, ...state.zipResults].slice(0, ZIP_RESULTS_KEPT) }));
          if (failures.length) ok = false;
          // An archive with nothing left in it is not worth a download; the report explains why.
          if (!report.entries.some((entry) => entry.output)) {
            get().addToast({ type: 'error', title: `Nothing Left in ${name}`, description: `${summarizeZipReport(report)} Show the files in the list of ${isDesktop ? 'finished jobs' : 'cleaned archives'} for the reasons.` });
            continue;
          }
          if (result.blob) saveAs(result.blob, result.name);
          get().addToast({ type: failures.length ? 'warning' : 'success', title: failures.length ? `${result.name}: ${failures.length} file(s) left out` : `${result.name} is ready`, description: summarizeZipReport(report) });
        } catch (error) {
          const cancelled = error instanceof ZipCancelledError;
          job.errors.push(errorMessage(error));
          finish(cancelled ? 'CANCELLED' : 'FAILED');
          if (cancelled) {
            get().addToast({ type: 'warning', title: cancelledTitle, description: `Nothing was ${isDesktop ? 'saved' : 'downloaded'} for ${name}.` });
            return false;
          }
          notify(`${name} Could Not Be Cleaned`, error);
          ok = false;
        } finally { isCancelled = signal.aborted; }
      }
      return ok;
    });
  };
  const writeRaw = (file: MetaFile, raw: RawMetadata, edits: NativeEdit[] = []) => edit(file, { kind: 'write', metadata: raw, edits });
  const nothingToDo = (title: string, description: string) => { const empty = !get().files.length; get().addToast({ type: 'info', title: empty ? 'No Images' : title, description: empty ? 'Import images first.' : description }); return Promise.resolve(!empty); };
  const editTag = (id: string, section: string, key: string, value: any, remove = false) => mutate(id, remove ? 'Tag Deleted' : 'Tag Saved', async (file) => {
    if (!['exif', 'iptc', 'xmp', 'gps'].includes(section) || !key.trim() || ['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error('Invalid metadata section or tag name.');
    if (section === 'gps') throw new Error('Use Remove GPS to remove the complete location safely. Individual GPS edits are not supported.');
    const normalized = remove ? undefined : normalizeTagValue(section, key, value);
    const raw = clone(file.rawMetadata); raw[section] ||= {};
    if (remove) delete raw[section][key]; else raw[section][key] = normalized;
    const edits = setSynced(raw, section, key, normalized, remove);
    return writeRaw(file, raw, edits);
  });
  const exportFile = (content: string, type: string, name: string) => {
    try { saveAs(new Blob([content], { type }), name); }
    catch (error) { notify('Export Failed', error); }
  };
  const jsonRecord = (file: MetaFile) => ({ file: { name: file.name, size: file.size, type: file.type, width: file.width, height: file.height, lastModified: file.lastModified }, rawMetadata: file.rawMetadata, seoMetadata: file.seoData, privacyReport: file.privacyReport, aiWorkflow: file.aiWorkflow, aiProvenance: file.aiProvenance });
  const stopAiBatch = () => { if (activeBatch?.type === 'AI_SEO') get().cancelBatch(); };
  return {
    currentView: 'studio', setCurrentView: (view) => {
      const currentView = workspaceView(view);
      if (typeof window !== 'undefined' && window.location.pathname === '/') {
        const href = workspaceHref(currentView);
        if (window.location.pathname + window.location.search !== href) window.history.pushState(null, '', href);
      }
      set({ currentView });
    },
    files: [], activeFileId: null, selectedFileIds: [], compareFileIds: [null, null], presets: DEFAULT_PRESETS, batchJobs: [],
    clearCompletedJobs: () => set((state) => ({ batchJobs: state.batchJobs.filter((job) => job.status === 'RUNNING' || job.status === 'QUEUED') })),
    cancelBatch: () => {
      if (activeImport) activeImport.cancelled = true;
      if (!activeBatch) return;
      cancelRequested = true; activeBatch.controller.abort();
    },
    toasts: [],
    addToast: (toast) => {
      const id = uid();
      set((state) => ({ toasts: [...state.toasts.slice(-3), { ...toast, id, timestamp: Date.now() }] }));
      setTimeout(() => get().removeToast(id), toast.type === 'error' || toast.type === 'warning' ? 10000 : 4000);
    },
    removeToast: (id) => set((state) => ({ toasts: state.toasts.filter((t) => t.id !== id) })),
    isCommandPaletteOpen: false, setIsCommandPaletteOpen: (open) => set({ isCommandPaletteOpen: open }),
    searchQuery: '', filterOptions: { format: 'ALL', seoStatus: 'ALL', privacyStatus: 'ALL', aiStatus: 'ALL' },
    setSearchQuery: (query) => set({ searchQuery: query }), setFilterOptions: (filters) => set((state) => ({ filterOptions: { ...state.filterOptions, ...filters } })),
    aiEnabled: false, geminiApiKey: '', selectedModel: DEFAULT_GEMINI_MODEL, isProcessing: false, isImporting: false, processingMessage: '', activeTab: 'inspector', isAiSettingsOpen: false,
    setAiEnabled: (enabled) => { if (!enabled) stopAiBatch(); set({ aiEnabled: enabled }); },
    toggleAI: () => { if (get().aiEnabled) stopAiBatch(); set((state) => ({ aiEnabled: !state.aiEnabled })); },
    setApiKey: (key) => {
      if (!key.trim()) stopAiBatch();
      if (!isDesktop) { set({ geminiApiKey: key.trim() }); return; }
      if (key === SAVED_KEY) return;
      saveKey(key.trim()).then(() => set({ geminiApiKey: key.trim() ? SAVED_KEY : '' }), (error) => notify('API Key Could Not Be Saved', error));
    },
    setSelectedModel: (model) => set({ selectedModel: normalizeGeminiModel(model) }),
    setActiveFile: (id) => set({ activeFileId: get().files.some((f) => f.id === id) ? id : get().files[0]?.id || null }),
    setActiveTab: (tab) => set({ activeTab: tab }), setIsAiSettingsOpen: (open) => set({ isAiSettingsOpen: open }),
    toggleSelectFile: (id) => set((state) => ({ selectedFileIds: !state.files.some((f) => f.id === id) ? state.selectedFileIds : state.selectedFileIds.includes(id) ? state.selectedFileIds.filter((value) => value !== id) : [...state.selectedFileIds, id] })),
    selectAllFiles: () => set((state) => ({ selectedFileIds: state.files.map((f) => f.id) })), clearSelection: () => set({ selectedFileIds: [] }),
    setCompareFile: (slot, id) => set((state) => { const next: [string | null, string | null] = [...state.compareFileIds]; next[slot] = state.files.some((f) => f.id === id) ? id : null; return { compareFileIds: next }; }),
    addFiles: (files) => {
      const generation = importGeneration;
      return run(`Importing ${files.length} images…`, async () => {
        if (!files.length) return false;
        const errors: string[] = [], parsed: (MetaFile | null)[] = [], job = activeImport = { cancelled: false };
        let next = 0, shown = 0, imported = 0, updated = 0, count = get().files.length, bytes = get().files.reduce((size, item) => size + item.originalBlob.size, 0);
        const stopped = () => job.cancelled || generation !== importGeneration;
        // Images appear in the order they were chosen. Showing them in groups keeps the page from rendering the list for each one.
        const show = (force = false) => {
          if (!force && performance.now() - updated < 150) return;
          const ready: MetaFile[] = [];
          while (shown < parsed.length && parsed[shown] !== undefined) { const item = parsed[shown++]; if (item) ready.push(item); }
          updated = performance.now();
          set((state) => {
            if (!ready.length) return { processingMessage: `Imported ${imported}/${files.length} images…` };
            const combined = [...state.files, ...ready], first = state.compareFileIds[0] || combined[0]?.id || null;
            const second = state.compareFileIds[1] || combined.find((item) => item.id !== first)?.id || null;
            return { files: combined, activeFileId: state.activeFileId || ready[0].id, compareFileIds: [first, second], processingMessage: `Imported ${imported}/${files.length} images…` };
          });
        };
        const importNext = async (): Promise<void> => {
          while (next < files.length && !stopped()) {
            const index = next++, file = files[index];
            let reserved = false;
            try {
              checkImageSize(file);
              if (count >= QUEUE_LIMITS.files || bytes + file.size > QUEUE_LIMITS.bytes) throw new Error('The queue is limited to 500 images and 256 MB. Export and clear some images before importing more.');
              count++; bytes += file.size; reserved = true;
              const item = await buildMetaFile(file, await runTask({ kind: 'scan', blob: file }));
              if (generation !== importGeneration) { releaseUrls(item); return; }
              item.name = safeFilename(item.name, item.type);
              parsed[index] = item; imported++;
            } catch (error) {
              if (reserved) { count--; bytes -= file.size; }
              parsed[index] = null; errors[index] = `${file.name}: ${errorMessage(error)}`;
            }
            if (!stopped()) show();
          }
        };
        set({ isImporting: true });
        try { await Promise.all(Array.from({ length: Math.min(engineCapacity(), files.length) }, importNext)); }
        finally { activeImport = null; set({ isImporting: false }); }
        if (generation !== importGeneration) { for (const item of parsed.slice(shown)) if (item) releaseUrls(item); return false; }
        show(true);
        if (job.cancelled) { get().addToast({ type: 'warning', title: 'Import Cancelled', description: `${imported} of ${files.length} image(s) were added before cancelling.` }); return false; }
        // In the order the files were chosen, whichever finished first.
        const failed = errors.filter(Boolean), reasons = `${failed.slice(0, 3).join(' ')}${failed.length > 3 ? ` …and ${failed.length - 3} more.` : ''}`;
        get().addToast({ type: failed.length ? imported ? 'warning' : 'error' : 'success', title: failed.length ? 'Import Finished with Errors' : 'Files Imported', description: `${imported} image(s) imported.${failed.length ? ` ${failed.length} could not be added. ${reasons}` : ''}` });
        return !failed.length;
      });
    },
    loadThumbnail: async (id) => {
      const file = get().files.find((item) => item.id === id);
      if (!file || file.gridUrl !== undefined || loadingThumbnails.has(id)) return;
      loadingThumbnails.add(id);
      // Small files are shown as they are. HEIC and TIFF only decode in an <img>, and only in some browsers.
      const usable = file.size > 64 * 1024 && file.width && file.height && !['image/heic', 'image/tiff'].includes(file.type);
      const small = usable ? await runTask({ kind: 'thumbnail', blob: blobOf(file), portrait: file.width! <= file.height! }).catch(() => null) : null;
      loadingThumbnails.delete(id);
      if (!get().files.some((item) => item.id === id && item.gridUrl === undefined && item.type === file.type)) return;
      const gridUrl = small && URL.createObjectURL(small);
      set((state) => ({ files: state.files.map((item) => item.id === id ? { ...item, gridUrl } : item) }));
    },
    removeFile: (id) => {
      const file = get().files.find((f) => f.id === id); if (file) releaseUrls(file);
      set((state) => {
        const files = state.files.filter((f) => f.id !== id);
        const [left, right] = state.compareFileIds.map((value) => value === id ? null : value);
        const first = left ?? files.find((item) => item.id !== right)?.id ?? null;
        const compareFileIds: [string | null, string | null] = [first, right ?? files.find((item) => item.id !== first)?.id ?? null];
        return { files, activeFileId: state.activeFileId === id ? files[0]?.id || null : state.activeFileId, selectedFileIds: state.selectedFileIds.filter((value) => value !== id), compareFileIds };
      });
      forgetRemoved();
    },
    clearFiles: () => { importGeneration++; get().files.forEach((f) => releaseUrls(f)); set({ files: [], activeFileId: null, selectedFileIds: [], compareFileIds: [null, null], searchQuery: '' }); forgetRemoved(); },
    updateTag: (id, section, key, value) => editTag(id, section, key, value), deleteTag: (id, section, key) => editTag(id, section, key, undefined, true),
    stripGps: (id) => mutate(id, 'GPS Removed', removeGps),
    stripAllGps: () => {
      const targets = get().files.filter((f) => f.privacyReport.hasGps || f.privacyReport.inspectionWarning).map((f) => f.id);
      return targets.length ? batch('Batch GPS Removal', 'STRIP_GPS', targets, removeGps) : nothingToDo('No GPS Found', 'None of these images carry a location.');
    },
    stripAllMetadata: (id) => mutate(id, 'Metadata Removed', stripAll),
    stripAllMetadataBatch: () => batch('Batch Metadata Removal', 'SANITIZE_SOCIAL', get().files.map((f) => f.id), stripAll),
    sanitizeForSocial: (id) => mutate(id, 'Social Sanitization Complete', social),
    batchSanitizeForSocial: () => batch('Social Sanitization', 'SANITIZE_SOCIAL', get().files.map((f) => f.id), social),
    applyAiSeo: (id, seo, actor = 'User') => set((state) => ({ files: state.files.map((file) => file.id === id ? { ...file, seoData: { ...file.seoData, ...seo }, isDirty: true, history: actor === 'AI' ? [snapshot(file, 'Generated SEO draft', 'AI'), ...file.history].slice(0, 50) : file.history } : file) })),
    writeSeoToMetadata: (id) => mutate(id, 'SEO Saved to Image', async (file) => {
      const raw = clone(file.rawMetadata);
      return writeRaw(file, raw, applySeoToRaw(raw, file.seoData));
    }),
    batchGenerateSeo: (ids, options = {}) => {
      const { aiEnabled, geminiApiKey, selectedModel } = get();
      if (!aiEnabled || !geminiApiKey) {
        get().addToast({ type: 'error', title: 'AI Is Not Configured', description: 'Enable AI and add a Gemini API key in AI Settings first.' });
        return Promise.resolve(false);
      }
      const complete = (file: MetaFile) => Boolean(file.seoData.title && file.seoData.caption && file.seoData.altText && file.seoData.keywords?.length);
      const targets = options.skipComplete ? ids.filter((id) => { const file = get().files.find((item) => item.id === id); return file && !complete(file); }) : ids;
      if (!targets.length) {
        get().addToast({ type: 'info', title: 'Nothing to Generate', description: 'Every targeted image already has a title, caption, alt text, and keywords.' });
        return Promise.resolve(true);
      }
      return batch('AI SEO Generation', 'AI_SEO', targets, async (file, _index, signal) => {
        if (!get().aiEnabled) { cancelRequested = true; throw new Error('AI was disabled.'); }
        const { generateImageSeoMetadata } = await import('./ai-service');
        const result = await generateImageSeoMetadata(geminiApiKey, blobOf(file), selectedModel, signal);
        const seoData = { ...file.seoData, ...result };
        if (options.save === false) return { ...file, seoData };
        const raw = clone(file.rawMetadata);
        const written = await writeRaw(file, raw, applySeoToRaw(raw, seoData));
        return { ...written, seoData: { ...written.seoData, privacyFlags: result.privacyFlags } };
      }, 'AI', isFatalAiError);
    },
    aiCleanLevel: 'ai', aiKeepAttribution: true,
    setAiCleanOptions: ({ level, keepAttribution }) => set((state) => ({
      aiCleanLevel: level && AI_CLEAN_LEVELS.includes(level) ? level : state.aiCleanLevel,
      aiKeepAttribution: typeof keepAttribution === 'boolean' ? keepAttribution : state.aiKeepAttribution
    })),
    removeAiLabels: (id) => mutate(id, 'AI Labels Removed', removeAi),
    batchRemoveAiLabels: (ids) => {
      const { files, aiCleanLevel } = get();
      const candidates = ids?.length ? files.filter((file) => ids.includes(file.id)) : files;
      // The "ai" level only changes images that carry AI metadata. The other levels clean every image.
      const targets = candidates.filter((file) => aiCleanLevel !== 'ai' || file.aiProvenance.status !== 'CLEAN').map((file) => file.id);
      if (!targets.length) {
        get().addToast({ type: 'info', title: candidates.length ? 'No AI Labels Found' : 'No Images', description: candidates.length ? 'None of these images carry AI labels or AI metadata.' : 'Import images first.' });
        return Promise.resolve(Boolean(candidates.length));
      }
      return batch('AI Label Removal', 'REMOVE_AI', targets, removeAi);
    },
    zipBehaviour: DEFAULT_ZIP_BEHAVIOUR,
    setZipBehaviour: (options) => set((state) => ({
      zipBehaviour: { ...state.zipBehaviour, ...Object.fromEntries(Object.entries(options).filter(([key, value]) => key in DEFAULT_ZIP_BEHAVIOUR && typeof value === 'boolean')) }
    })),
    zipResults: [],
    cleanZipArchives: async (archives) => {
      if (isDesktop) {
        const items = await diskItems(archives);
        // Archives without a place on disk, such as one from another web page, are cleaned here like in the web version.
        if (items.length === archives.length) return get().cleanDiskItems(items);
      }
      return cleanFiles(archives.map((archive) => ({
        name: archive.name, label: `Clean ZIP: ${archive.name}`,
        clean: async (options, callbacks) => ({ source: archive, ...await runTask({ kind: 'clean-zip', blob: archive, name: archive.name, options }, callbacks) })
      })), 'ZIP archives');
    },
    cleanDiskItems: (items) => {
      const loose = items.filter((item) => item.kind !== 'zip' && item.kind !== 'folder');
      const groups = [...items.filter((item) => !loose.includes(item)).map((item) => [item]), ...(loose.length ? [loose] : [])];
      return cleanFiles(groups.map((group) => {
        const name = group.length === 1 ? group[0].name : `${group.length.toLocaleString('en-US')} files`;
        return {
          name, label: `Clean on disk: ${name}`,
          clean: async (options, { signal, onProgress }) => {
            const { report, saved } = await cleanOnDisk(group, get().outputFolder, options, { signal, onStep: (step) => onProgress?.({ phase: 'cleaning', percent: 0, ...step }) });
            return { name: report.output || name, report, saved };
          }
        };
      }), 'items');
    },
    outputFolder: null,
    chooseOutputFolder: async () => {
      try { const folder = await chooseFolder('Save cleaned copies in'); if (folder) set({ outputFolder: folder }); }
      catch (error) { notify('Folder Could Not Be Chosen', error); }
    },
    resetOutputFolder: () => set({ outputFolder: null }),
    downloadZipResult: async (id) => {
      const item = get().zipResults.find((result) => result.id === id);
      if (!item) return;
      if (!item.blob) {
        try { if (item.saved) await showInFolder(item.saved); }
        catch (error) { notify('Folder Could Not Be Opened', error); }
        return;
      }
      try { if (!await isReadable(item.source)) throw new Error('The original ZIP was changed, moved, or deleted, and the cleaned copy still reads unchanged files from it. Clean the ZIP again.'); saveAs(item.blob, item.name); }
      catch (error) { notify('Download Failed', error); }
    },
    downloadZipReport: (id) => {
      const item = get().zipResults.find((result) => result.id === id);
      if (item) exportFile(zipReportCsv(item.report), 'text/csv;charset=utf-8', `${item.name.replace(/\.[^.]+$/, '')}-report.csv`);
    },
    removeZipResult: (id) => set((state) => ({ zipResults: state.zipResults.filter((result) => result.id !== id) })),
    importZipArchives: async (archives) => {
      if (!archives.length) return false;
      const images: File[] = [];
      const read = await run(archives.length === 1 ? `Reading ${archives[0].name}…` : `Reading ${archives.length} ZIP archives…`, async () => {
        let skipped = 0;
        const notes: string[] = [];
        try {
          for (const archive of archives) {
            // Unpacking stops when the queue is full, so a large archive is never held in memory as a whole.
            const queued = [...get().files.map((file) => file.originalBlob), ...images];
            const result = await runTask({ kind: 'zip-images', blob: archive, name: archive.name, options: { maxFiles: Math.max(0, QUEUE_LIMITS.files - queued.length), maxBytes: Math.max(0, QUEUE_LIMITS.bytes - queued.reduce((size, blob) => size + blob.size, 0)) } });
            images.push(...result.files); skipped += result.skipped; notes.push(...result.notes);
          }
        } catch (error) { notify('ZIP Could Not Be Imported', error); return false; }
        if (!images.length) {
          get().addToast({ type: 'error', title: 'No Images in the ZIP', description: notes[0] ?? `Archives can hold ${SUPPORTED_FORMATS_LABEL} images.` });
          return false;
        }
        if (skipped) get().addToast({ type: 'info', title: 'Some ZIP Contents Skipped', description: `${skipped} file(s) were not images or did not fit in the queue.${notes[0] ? ` ${notes[0]}` : ''}` });
        return true;
      });
      // Queued after this operation, so it cannot run inside it.
      return read ? get().addFiles(images) : false;
    },
    applyPreset: (presetId, ids) => batch('Preset Applied', 'APPLY_PRESET', ids, async (file, index) => {
      const found = get().presets.find((p) => p.id === presetId); if (!found) throw new Error('Preset no longer exists.');
      const preset = validatePreset(found);
      let base = file;
      if (preset.category === 'Privacy' && preset.stripGps && preset.stripSerials) base = await social(file);
      else {
        if (preset.stripSerials) base = await removeSerials(file);
        if (preset.stripGps) {
          const previous = base;
          try { base = await removeGps(base); }
          finally { if (previous !== file) releaseUrls(previous, base); }
        }
      }
      try {
        const raw = clone(base.rawMetadata), edits: NativeEdit[] = [];
        if (preset.tags.artist !== undefined) edits.push(...setSynced(raw, 'exif', 'Artist', preset.tags.artist));
        if (preset.tags.copyright !== undefined) edits.push(...setSynced(raw, 'exif', 'Copyright', preset.tags.copyright));
        if (preset.tags.headline !== undefined) edits.push(...setSynced(raw, 'iptc', 'Headline', preset.tags.headline));
        if (preset.tags.caption !== undefined) edits.push(...setSynced(raw, 'iptc', 'Caption', preset.tags.caption));
        if (preset.tags.keywords !== undefined) edits.push(...setSynced(raw, 'iptc', 'Keywords', preset.tags.keywords));
        if (preset.tags.credit !== undefined) setSynced(raw, 'iptc', 'Credit', preset.tags.credit);
        const result = await writeRaw(base, raw, edits);
        if (preset.filenameTemplate) result.name = renameFromTemplate(result, preset.filenameTemplate, index);
        return result;
      } finally { if (base !== file) URL.revokeObjectURL(base.thumbnailUrl); }
    }, 'Preset'),
    createPreset: (preset) => {
      try { const validated = validatePreset(preset); set((state) => ({ presets: [...state.presets, { ...validated, id: uid() }] })); return true; }
      catch (error) { notify('Invalid Preset', error); return false; }
    },
    deletePreset: (id) => set((state) => ({ presets: state.presets.filter((p) => p.id !== id || BUILT_IN_PRESET_IDS.includes(p.id)) })),
    batchBulkEdit: (ids, updates) => {
      const keywords = updates.keywords?.map((keyword) => keyword.trim()).filter(Boolean);
      if (updates.artist === undefined && updates.copyright === undefined && keywords === undefined) {
        get().addToast({ type: 'warning', title: 'Nothing to Apply', description: 'Enter a copyright notice, an artist, or keywords first.' });
        return Promise.resolve(false);
      }
      return batch('Bulk Metadata Saved', 'APPLY_PRESET', ids, async (file) => {
        const raw = clone(file.rawMetadata), edits: NativeEdit[] = [];
        if (updates.artist !== undefined) edits.push(...setSynced(raw, 'exif', 'Artist', updates.artist));
        if (updates.copyright !== undefined) edits.push(...setSynced(raw, 'exif', 'Copyright', updates.copyright));
        if (keywords !== undefined) {
          const existing = updates.keywordMode === 'append' ? seoFromRaw(file.rawMetadata).keywords : [];
          edits.push(...setSynced(raw, 'iptc', 'Keywords', [...new Set([...existing, ...keywords])]));
        }
        return writeRaw(file, raw, edits);
      });
    },
    batchRename: (ids, template) => batch('Batch Rename', 'RENAME', ids, async (file, index) => ({ ...file, name: renameFromTemplate(file, template, index) })),
    restoreHistory: (id, historyId) => mutate(id, 'Version Restored', async (file) => {
      const record = file.history.find((h) => h.id === historyId);
      if (!record?.previousRaw || !record.previousBlob) throw new Error('This entry has no restorable snapshot.');
      const restored = await edit({ ...file, modifiedBlob: record.previousBlob, inMemory: true }, { kind: 'rescan' });
      const privacyReport = { ...analyzePrivacyRisks(record.previousRaw), ...(restored.privacyReport.inspectionWarning ? { inspectionWarning: restored.privacyReport.inspectionWarning } : {}) };
      return { ...restored, rawMetadata: record.previousRaw, seoData: clone(record.previousSeo || seoFromRaw(record.previousRaw)), name: record.previousName || file.name, privacyReport };
    }),
    renameFile: (id, name) => {
      const file = get().files.find((f) => f.id === id); if (!file || !name.trim()) return;
      commit(file, { ...file, name: safeFilename(name, file.type) }, 'File Renamed');
    },
    exportSingle: async (id) => {
      await pendingEdits.get(id);
      const file = get().files.find((f) => f.id === id);
      if (!file) return;
      try { if (!await isReadable(blobOf(file))) throw new Error(SOURCE_CHANGED); saveAs(blobOf(file), safeFilename(file.name, file.type)); }
      catch (error) { notify('Download Failed', error); }
    },
    exportAllZip: (ids) => run('Packaging ZIP archive…', async () => {
      const files = ids?.length ? get().files.filter((file) => ids.includes(file.id)) : [...get().files];
      if (!files.length) throw new Error('Import images before exporting.');
      const zip = new ZipWriter(), used = new Set<string>();
      for (const [index, file] of files.entries()) {
        const base = safeFilename(file.name, file.type); let name = base, suffix = 2;
        while (used.has(name.toLowerCase())) name = base.replace(/(\.[^.]+)$/, `-${suffix++}$1`);
        used.add(name.toLowerCase());
        if (!await isReadable(blobOf(file))) throw new Error(`${file.name}: ${SOURCE_CHANGED}`);
        await zip.add(`metaforge_export/${name}`, blobOf(file));
        if (index % 10 === 9) set({ processingMessage: `Packaging ZIP: ${index + 1}/${files.length} images` });
      }
      saveAs(zip.finish(), `metaforge_export_${localDate()}.zip`);
      get().addToast({ type: 'success', title: 'ZIP Export Complete', description: `${files.length} images packaged.` });
      return true;
    }),
    exportMetadataJson: (id) => { const file = get().files.find((f) => f.id === id); if (file) exportFile(metadataJson(jsonRecord(file)), 'application/json', `${file.name.replace(/\.[^.]+$/, '')}_metadata.json`); },
    exportAllMetadataJson: () => {
      if (!get().files.length) { notify('Export Failed', new Error('Import images before exporting.')); return; }
      exportFile(metadataJson(get().files.map(jsonRecord)), 'application/json', 'metaforge_catalog.json');
    },
    exportMetadataCsv: () => {
      if (!get().files.length) { notify('Export Failed', new Error('Import images before exporting.')); return; }
      exportFile(buildMetadataCsv(get().files), 'text/csv;charset=utf-8', `metaforge_catalog_${localDate()}.csv`);
    }
  };
}, {
  name: 'metaforge_storage_v2', storage: persistedStorage, skipHydration: true,
  partialize: (state) => ({ aiEnabled: state.aiEnabled, geminiApiKey: isDesktop ? '' : state.geminiApiKey, selectedModel: state.selectedModel, presets: state.presets, aiCleanLevel: state.aiCleanLevel, aiKeepAttribution: state.aiKeepAttribution, zipBehaviour: state.zipBehaviour }),
  merge: (persisted, current) => {
    const saved = persisted && typeof persisted === 'object' ? persisted as Partial<MetaForgeState> : {};
    const presets: MetadataPreset[] = [];
    for (const preset of Array.isArray(saved.presets) ? saved.presets : DEFAULT_PRESETS) {
      try { presets.push({ ...validatePreset(preset), id: typeof preset.id === 'string' ? preset.id : uid() }); } catch { /* Ignore invalid saved presets. */ }
    }
    const geminiApiKey = typeof saved.geminiApiKey === 'string' ? saved.geminiApiKey.trim() : '';
    const selectedModel = normalizeGeminiModel(saved.selectedModel);
    return {
      ...current, presets, aiEnabled: saved.aiEnabled === true, geminiApiKey, selectedModel: !isDesktop && !geminiApiKey && selectedModel.startsWith('gemini-2.5-') ? DEFAULT_GEMINI_MODEL : selectedModel,
      aiCleanLevel: AI_CLEAN_LEVELS.includes(saved.aiCleanLevel as AiCleanLevel) ? saved.aiCleanLevel as AiCleanLevel : current.aiCleanLevel,
      aiKeepAttribution: typeof saved.aiKeepAttribution === 'boolean' ? saved.aiKeepAttribution : current.aiKeepAttribution,
      zipBehaviour: Object.fromEntries(Object.entries(DEFAULT_ZIP_BEHAVIOUR).map(([key, fallback]) => {
        const value = (saved.zipBehaviour as Record<string, unknown> | undefined)?.[key];
        return [key, typeof value === 'boolean' ? value : fallback];
      })) as ZipBehaviour
    };
  }
}));

/** Subscribes to the named fields only, so unrelated updates (toasts, progress text) do not re-render the caller. */
export function useMetaForge<K extends keyof MetaForgeState>(...keys: K[]): Pick<MetaForgeState, K> {
  return useMetaForgeStore(useShallow((state: MetaForgeState) => {
    const picked = {} as Pick<MetaForgeState, K>;
    for (const key of keys) picked[key] = state[key];
    return picked;
  }));
}
