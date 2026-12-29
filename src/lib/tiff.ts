import { join } from './bytes';

/*
 * Reads and rewrites EXIF blocks (TIFF structure) without interpreting them more than an edit needs.
 *
 * Every entry is kept as raw bytes, so tags this app does not know (time zones, newer EXIF versions, vendor tags) survive
 * an edit, and the byte order stays as the camera wrote it. Each count and offset is checked against the block size first:
 * a forged count is skipped instead of being allocated.
 */

export type IfdName = '0th' | 'Exif' | 'GPS' | 'Interop' | '1st';
export interface TiffEntry { type: number; count: number; bytes: Uint8Array; /** Position in the source block, for values stored outside the directory. */ offset?: number }
export interface ExifBlock {
  littleEndian: boolean;
  ifds: Record<IfdName, Map<number, TiffEntry>>;
  thumbnail: Uint8Array | null;
  /** True when entries were skipped because they point outside the block or have an unknown type. */
  damaged: boolean;
}

/** Bytes per value for each TIFF type. */
export const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4 };
const POINTERS = { exif: 0x8769, gps: 0x8825, interop: 0xa005 };
const THUMBNAIL_OFFSET = 0x0201, THUMBNAIL_LENGTH = 0x0202;
/** Directory and strip offsets that would point nowhere once the block is rebuilt. They only occur in raw and TIFF files. */
const UNSUPPORTED_POINTERS = [0x014a, 0x0111, 0x0144];
const MAKER_NOTE = 0x927c;
const MAX_ENTRIES = 1000;

export const emptyExif = (): ExifBlock => ({ littleEndian: false, ifds: { '0th': new Map(), Exif: new Map(), GPS: new Map(), Interop: new Map(), '1st': new Map() }, thumbnail: null, damaged: false });

const hasExifPrefix = (data: Uint8Array) => data[0] === 0x45 && data[1] === 0x78 && data[2] === 0x69 && data[3] === 0x66 && data[4] === 0 && data[5] === 0;
/** The TIFF block without the "Exif\0\0" prefix that JPEG (and some PNG and WebP writers) put in front of it. */
export const tiffBlock = (data: Uint8Array) => hasExifPrefix(data) ? data.subarray(6) : data;

export function readExif(data: Uint8Array): ExifBlock {
  const block = tiffBlock(data), exif = emptyExif();
  exif.littleEndian = block[0] === 0x49 && block[1] === 0x49;
  if (block.length < 8 || (!exif.littleEndian && !(block[0] === 0x4d && block[1] === 0x4d))) throw new Error('The EXIF block is damaged.');
  const view = new DataView(block.buffer, block.byteOffset, block.byteLength), little = exif.littleEndian;
  const readIfd = (offset: number, target: Map<number, TiffEntry>): number => {
    if (offset < 8 || offset + 2 > block.length) { exif.damaged = true; return 0; }
    const count = view.getUint16(offset, little);
    if (count > MAX_ENTRIES || offset + 2 + count * 12 > block.length) { exif.damaged = true; return 0; }
    for (let index = 0; index < count; index++) {
      const at = offset + 2 + index * 12, tag = view.getUint16(at, little), type = view.getUint16(at + 2, little), values = view.getUint32(at + 4, little);
      const size = (TYPE_SIZE[type] ?? 0) * values;
      if (!size) { if (!TYPE_SIZE[type]) exif.damaged = true; continue; }
      const position = size <= 4 ? at + 8 : view.getUint32(at + 8, little);
      if (position + size > block.length) { exif.damaged = true; continue; }
      if (!target.has(tag)) target.set(tag, { type, count: values, bytes: block.subarray(position, position + size), ...(size > 4 ? { offset: position } : {}) });
    }
    const next = offset + 2 + count * 12;
    return next + 4 <= block.length ? view.getUint32(next, little) : 0;
  };
  const follow = (source: Map<number, TiffEntry>, tag: number, target: Map<number, TiffEntry>) => {
    const pointer = readNumber(exif, source.get(tag));
    source.delete(tag);
    if (pointer !== undefined) readIfd(pointer, target);
  };
  const { ifds } = exif, first = readIfd(view.getUint32(4, little), ifds['0th']);
  follow(ifds['0th'], POINTERS.exif, ifds.Exif);
  follow(ifds['0th'], POINTERS.gps, ifds.GPS);
  follow(ifds.Exif, POINTERS.interop, ifds.Interop);
  for (const tag of UNSUPPORTED_POINTERS) ifds['0th'].delete(tag);
  if (first) {
    readIfd(first, ifds['1st']);
    const offset = readNumber(exif, ifds['1st'].get(THUMBNAIL_OFFSET)), length = readNumber(exif, ifds['1st'].get(THUMBNAIL_LENGTH));
    if (offset !== undefined && length && offset + length <= block.length) exif.thumbnail = block.subarray(offset, offset + length);
    // Uncompressed thumbnails use strips; without a JPEG thumbnail the directory describes nothing that is kept.
    if (!exif.thumbnail) ifds['1st'].clear();
  }
  return exif;
}

/** The first value of an integer entry. */
export function readNumber(exif: ExifBlock, entry: TiffEntry | undefined): number | undefined {
  if (!entry) return undefined;
  const view = new DataView(entry.bytes.buffer, entry.bytes.byteOffset, entry.bytes.byteLength);
  if (entry.type === 1 || entry.type === 7) return view.getUint8(0);
  if (entry.type === 3) return view.getUint16(0, exif.littleEndian);
  if (entry.type === 4 || entry.type === 13) return view.getUint32(0, exif.littleEndian);
  return undefined;
}

export type TiffValue = Uint8Array | string | number | number[] | [number, number][];
export type TiffTypeName = 'Byte' | 'Ascii' | 'Short' | 'Long' | 'Rational' | 'Undefined' | 'SLong' | 'SRational';
const TYPE_CODES: Record<TiffTypeName, number> = { Byte: 1, Ascii: 2, Short: 3, Long: 4, Rational: 5, Undefined: 7, SLong: 9, SRational: 10 };
const RANGES: Record<string, [number, number]> = { Byte: [0, 255], Short: [0, 65535], Long: [0, 4294967295], SLong: [-2147483648, 2147483647] };
const mismatch = () => new Error('A tag value does not match its EXIF format. Check numbers, dates, and lists, then try again.');

/** Encodes a value as a TIFF entry. Strings hold one byte per character. */
export function encodeEntry(type: TiffTypeName, value: TiffValue, littleEndian: boolean): TiffEntry {
  const code = TYPE_CODES[type];
  if (type === 'Ascii' || type === 'Undefined') {
    const source = value instanceof Uint8Array ? value : typeof value === 'string' ? Uint8Array.from(value, (character) => character.charCodeAt(0) & 255)
      : Array.isArray(value) && value.every((item) => typeof item === 'number') ? Uint8Array.from(value as number[]) : null;
    if (!source) throw mismatch();
    const bytes = type === 'Ascii' && source[source.length - 1] !== 0 ? join([source, new Uint8Array(1)]) : source;
    return { type: code, count: bytes.length, bytes };
  }
  const rational = type === 'Rational' || type === 'SRational';
  const values = rational ? (Array.isArray(value) && Array.isArray(value[0]) ? value : [value]) as unknown[] : (Array.isArray(value) ? value : value instanceof Uint8Array ? Array.from(value) : [value]) as unknown[];
  const flat = rational ? values.flatMap((pair) => Array.isArray(pair) && pair.length === 2 ? pair : [NaN]) : values;
  const [low, high] = RANGES[type === 'Rational' ? 'Long' : type === 'SRational' ? 'SLong' : type];
  if (!flat.length || flat.some((item) => typeof item !== 'number' || !Number.isInteger(item) || item < low || item > high)) throw mismatch();
  const width = type === 'Byte' ? 1 : type === 'Short' ? 2 : 4, bytes = new Uint8Array(flat.length * width), view = new DataView(bytes.buffer);
  (flat as number[]).forEach((item, index) => {
    if (width === 1) view.setUint8(index, item);
    else if (width === 2) view.setUint16(index * 2, item, littleEndian);
    else if (low < 0) view.setInt32(index * 4, item, littleEndian);
    else view.setUint32(index * 4, item, littleEndian);
  });
  return { type: code, count: values.length, bytes };
}

const even = (value: number) => value + (value % 2);
/**
 * Writes the block. MakerNotes hold offsets relative to the start of the original block, so they go back to their original
 * position when it is still free; other applications can then keep reading lens and focus data after an edit.
 */
export function writeExif(exif: ExifBlock): Uint8Array {
  const { littleEndian, thumbnail } = exif, long = (value: number) => encodeEntry('Long', value, littleEndian);
  const main = new Map(exif.ifds['0th']), detail = new Map(exif.ifds.Exif), first = new Map(exif.ifds['1st']);
  const wanted: [Map<number, TiffEntry>, boolean][] = [[main, true], [detail, detail.size > 0 || exif.ifds.Interop.size > 0], [exif.ifds.GPS, exif.ifds.GPS.size > 0], [exif.ifds.Interop, exif.ifds.Interop.size > 0], [first, Boolean(thumbnail) && first.size > 0]];
  const [, [, hasDetail], [, hasGps], [, hasInterop], [, hasFirst]] = wanted;
  // Placeholders reserve the directory entries; their values are set once every position is known.
  if (hasDetail) main.set(POINTERS.exif, long(0));
  if (hasGps) main.set(POINTERS.gps, long(0));
  if (hasInterop) detail.set(POINTERS.interop, long(0));
  if (hasFirst) { first.set(THUMBNAIL_OFFSET, long(0)); first.set(THUMBNAIL_LENGTH, long(thumbnail!.length)); }

  const note = detail.get(MAKER_NOTE), reserved = note?.offset !== undefined && note.bytes.length > 4 ? { from: note.offset, to: even(note.offset + note.bytes.length) } : null;
  let cursor = 8, limit = 8;
  const allocate = (size: number) => {
    // A block that would overlap the reserved MakerNote position continues after it.
    if (reserved && cursor < reserved.to && cursor + size > reserved.from) cursor = reserved.to;
    const at = cursor;
    cursor = even(cursor + size); limit = Math.max(limit, cursor);
    return at;
  };
  const placed = wanted.filter(([, present]) => present).map(([entries]) => ({ entries, at: 0, values: new Map<number, number>() }));
  for (const ifd of placed) ifd.at = allocate(6 + ifd.entries.size * 12);
  const noteFits = reserved !== null && placed.every((ifd) => ifd.at >= reserved.to || ifd.at + 6 + ifd.entries.size * 12 <= reserved.from) && reserved.from >= 8;
  for (const { entries, values } of placed) for (const [tag, entry] of entries) {
    if (entry.bytes.length <= 4) continue;
    if (noteFits && entry === note) { values.set(tag, reserved!.from); limit = Math.max(limit, reserved!.to); } else values.set(tag, allocate(entry.bytes.length));
  }
  const thumbnailAt = hasFirst ? allocate(thumbnail!.length) : 0;
  const at = (entries: Map<number, TiffEntry>) => placed.find((ifd) => ifd.entries === entries)!.at;
  if (hasDetail) main.set(POINTERS.exif, long(at(detail)));
  if (hasGps) main.set(POINTERS.gps, long(at(exif.ifds.GPS)));
  if (hasInterop) detail.set(POINTERS.interop, long(at(exif.ifds.Interop)));
  if (hasFirst) first.set(THUMBNAIL_OFFSET, long(thumbnailAt));

  const out = new Uint8Array(limit), view = new DataView(out.buffer);
  out.set(littleEndian ? [0x49, 0x49] : [0x4d, 0x4d]); view.setUint16(2, 42, littleEndian); view.setUint32(4, at(main), littleEndian);
  for (const { entries, at: start, values } of placed) {
    view.setUint16(start, entries.size, littleEndian);
    [...entries].sort(([a], [b]) => a - b).forEach(([tag, entry], index) => {
      const record = start + 2 + index * 12;
      view.setUint16(record, tag, littleEndian); view.setUint16(record + 2, entry.type, littleEndian); view.setUint32(record + 4, entry.count, littleEndian);
      const position = values.get(tag);
      if (position === undefined) out.set(entry.bytes, record + 8);
      else { view.setUint32(record + 8, position, littleEndian); out.set(entry.bytes, position); }
    });
    view.setUint32(start + 2 + entries.size * 12, entries === main && hasFirst ? at(first) : 0, littleEndian);
  }
  if (hasFirst) out.set(thumbnail!, thumbnailAt);
  return out;
}
export const isEmptyExif = (exif: ExifBlock) => !exif.thumbnail && Object.values(exif.ifds).every((entries) => !entries.size);
