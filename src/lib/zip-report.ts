import type { AiCleanLevel } from './types';
import { csvCell } from './csv';

const isDesktop = process.env.NEXT_PUBLIC_DESKTOP === '1';

/** Options, limits and results of ZIP cleaning. Kept apart from the cleaner, so pages can show them without loading it. */

export interface ZipCleanOptions {
  level: AiCleanLevel;
  keepAttribution: boolean;
  /** When a marker survives the chosen level, remove all metadata from that image (losslessly) rather than leave it out. */
  escalate: boolean;
  /** Leave out __MACOSX folders, AppleDouble "._" files, .DS_Store, Thumbs.db and desktop.ini. */
  dropSystemFiles: boolean;
  /** Leave out prompt, caption, workflow and XMP files that belong to an image and carry AI metadata. */
  dropAiSidecars: boolean;
}
export type ZipBehaviour = Omit<ZipCleanOptions, 'level' | 'keepAttribution'>;
export const DEFAULT_ZIP_BEHAVIOUR: ZipBehaviour = { escalate: true, dropSystemFiles: true, dropAiSidecars: true };

export const ZIP_LIMITS = {
  /** Size of the archive itself. */
  archiveBytes: 1024 * 1024 * 1024,
  /** Files across the archive and any nested archives. */
  entries: 10000,
  /** Uncompressed bytes across all files, which also stops decompression bombs. */
  totalBytes: 2 * 1024 * 1024 * 1024,
  imageBytes: 100 * 1024 * 1024,
  otherBytes: 512 * 1024 * 1024,
  /** Archives inside archives. */
  depth: 3
};
export type ZipLimits = typeof ZIP_LIMITS;

/**
 * cleaned: AI metadata removed and verified. stripped: all metadata removed after the chosen level left a marker behind.
 * clean: no AI metadata, copied byte for byte. kept: another file, copied unchanged. removed: left out on purpose
 * (system or AI sidecar file). failed: could not be cleaned, left out. archive: a nested archive, cleaned entry by entry.
 */
export type ZipOutcome = 'cleaned' | 'stripped' | 'clean' | 'kept' | 'removed' | 'failed' | 'archive';
export const ZIP_OUTCOMES: ZipOutcome[] = ['cleaned', 'stripped', 'clean', 'kept', 'removed', 'failed', 'archive'];
export const ZIP_OUTCOME_LABELS: Record<ZipOutcome, string> = {
  cleaned: 'Cleaned', stripped: 'Fully stripped', clean: 'Already clean', kept: 'Kept as is', removed: 'Removed', failed: 'Left out', archive: 'Nested ZIP'
};

export interface ZipEntryResult {
  /** Path in the source archive. Entries of nested archives are prefixed with the archive's path. */
  path: string;
  /** Path in the cleaned archive. Absent when the file was left out. */
  output?: string;
  outcome: ZipOutcome;
  /** AI markers found before cleaning. */
  markers: string[];
  generator?: string;
  before: number;
  after?: number;
  note?: string;
}
export interface ZipCleanReport {
  source: string;
  output: string;
  level: AiCleanLevel;
  entries: ZipEntryResult[];
  counts: Record<ZipOutcome, number>;
  images: number;
  /** Images that carried AI labels or AI metadata. */
  aiImages: number;
  /** The archive comment, which other tools can use to record how the files were made. Never copied. */
  archiveComment?: string;
  bytesBefore: number;
  bytesAfter: number;
}
export interface ZipCleanResult { blob: Blob; name: string; report: ZipCleanReport }
export interface ZipProgress { phase: 'cleaning' | 'packaging'; done: number; total: number; current: string; percent: number }

/** Thrown when the user cancels. */
export class ZipCancelledError extends Error { constructor() { super('Cleaning was cancelled.'); this.name = 'ZipCancelledError'; } }

const withoutExtension = (path: string) => path.replace(/\.[^./]+$/, '');
/** "photos.zip" → "photos-clean.zip". */
export const cleanedArchiveName = (name: string) => `${withoutExtension(name.split(/[\\/]/).pop() || 'archive') || 'archive'}-clean.zip`;
export const isZipName = (name: string) => /\.zip$/i.test(name);
export const isZipFile = (file: { name: string; type: string }) => isZipName(file.name) || /^application\/(?:x-)?zip(?:-compressed)?$/i.test(file.type);

/** "12 cleaned · 40 already clean · 2 left out", in the order people care about. */
export function summarizeZipReport(report: ZipCleanReport): string {
  const { counts } = report;
  const parts = [
    counts.cleaned && `${counts.cleaned} cleaned`,
    counts.stripped && `${counts.stripped} fully stripped`,
    counts.clean && `${counts.clean} already clean`,
    counts.kept && `${counts.kept} other file${counts.kept === 1 ? '' : 's'} kept`,
    counts.archive && `${counts.archive} nested ZIP${counts.archive === 1 ? '' : 's'}`,
    counts.removed && `${counts.removed} removed`,
    counts.failed && `${counts.failed} left out`
  ].filter(Boolean);
  return parts.length ? `${parts.join(' · ')}.` : 'The archive was empty.';
}
/** A spreadsheet of what happened to every file. */
export function zipReportCsv(report: ZipCleanReport): string {
  const rows: unknown[][] = [['File', 'Result', isDesktop ? 'Saved as' : 'In cleaned ZIP as', 'AI markers found', 'AI tool', 'Bytes before', 'Bytes after', 'Note'],
    ...report.entries.map((entry) => [entry.path, ZIP_OUTCOME_LABELS[entry.outcome], entry.output ?? '', entry.markers, entry.generator ?? '', entry.before, entry.after ?? '', entry.note ?? ''])];
  return `\uFEFF${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}
