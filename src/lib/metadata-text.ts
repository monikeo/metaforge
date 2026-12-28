/** Text and date helpers for metadata values. Kept apart from the format code, so pages can use them without loading it. */

export const SUPPORTED_FORMATS_LABEL = 'JPEG, PNG, WebP, AVIF, HEIC, TIFF, or GIF';

/** EXIF stores local wall-clock time as "YYYY:MM:DD HH:MM:SS". */
export function formatExifDate(date: Date): string {
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  return `${pad(date.getFullYear(), 4)}:${pad(date.getMonth() + 1)}:${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
export const isExifDateTag = (key: string) => /^(DateTime(Original|Digitized)?|CreateDate|ModifyDate)$/i.test(key);
/** Accepts EXIF, ISO 8601 (with or without a zone), date-only input, and Date objects. */
export function normalizeExifDate(value: unknown): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new Error('Enter dates as YYYY:MM:DD HH:MM:SS.');
    return formatExifDate(value);
  }
  const input = String(value ?? '').trim().replace(/^"(.*)"$/, '$1').trim();
  if (/^\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}$/.test(input)) return input;
  const match = input.match(/^(\d{4})[-:/](\d{2})[-:/](\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/i);
  if (!match) throw new Error('Enter dates as YYYY:MM:DD HH:MM:SS.');
  if (match[7]) {
    const instant = new Date(input);
    if (!Number.isNaN(instant.getTime())) return formatExifDate(instant);
  }
  return `${match[1]}:${match[2]}:${match[3]} ${match[4] || '00'}:${match[5] || '00'}:${match[6] || '00'}`;
}

/** Text from plain strings, numbers, XMP language alternatives ({ lang, value }), or lists of those. */
export function metadataText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : formatExifDate(value);
  if (Array.isArray(value)) {
    const preferred = value.find((item) => item && typeof item === 'object' && (item as Record<string, unknown>).lang === 'x-default');
    return preferred ? metadataText(preferred) : value.map(metadataText).filter(Boolean).join(', ');
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return metadataText(record.value ?? record['x-default'] ?? '');
  }
  return '';
}
/** The first candidate that holds non-blank text. */
export const firstText = (...candidates: unknown[]) => candidates.map((candidate) => metadataText(candidate).trim()).find(Boolean) ?? '';
export const textList = (value: unknown): string[] => (Array.isArray(value) ? value.map(metadataText) : [metadataText(value)]).map((item) => item.trim()).filter(Boolean);

/** Title, caption, alt text and keywords as other sections store them. */
export function seoFromRaw(raw: Record<string, any>) {
  const keywords = [raw.iptc?.Keywords, raw.xmp?.subject].map(textList).find((list) => list.length) ?? [];
  return {
    title: firstText(raw.iptc?.Headline, raw.iptc?.ObjectName, raw.xmp?.title, raw.xmp?.Headline),
    caption: firstText(raw.iptc?.Caption, raw.xmp?.description, raw.exif?.ImageDescription),
    altText: firstText(raw.xmp?.altText, raw.xmp?.AltTextAccessibility),
    keywords: [...new Set(keywords)]
  };
}
