import piexif from 'piexifjs';
import { binaryBytes, blobFromParts, crc32, encodeText, join, latin1, sizeOf, utf8 as text } from './bytes';
import { encodeCanvas } from './canvas-encoder';
import { extendedXmpGuid, isExifSegment, isExtendedXmpSegment, isXmpSegment, JPEG, jpegJumbfBoxes, jpegPacket, jpegSegments, jumbfInstance, mentionsCoordinates, renderingSegment, rewriteJpeg, XMP_HEADER } from './jpeg';
import { firstText, formatExifDate, isExifDateTag, normalizeExifDate, SUPPORTED_FORMATS_LABEL, textList } from './metadata-text';
import { emptyExif, encodeEntry, isEmptyExif, readExif, readNumber, tiffBlock, writeExif, type ExifBlock, type IfdName, type TiffTypeName } from './tiff';

export { crc32 } from './bytes';
export * from './metadata-text';

export interface NativeEdit { section: string; key: string; value?: any; remove?: boolean }

export function imageFormat(bytes: Uint8Array): string {
  if (bytes[0] === 255 && bytes[1] === 216) return 'image/jpeg';
  if (bytes[0] === 137 && text(bytes.subarray(1, 8)) === 'PNG\r\n\x1a\n') return 'image/png';
  if (text(bytes.subarray(0, 4)) === 'RIFF' && text(bytes.subarray(8, 12)) === 'WEBP') return 'image/webp';
  if (text(bytes.subarray(4, 8)) === 'ftyp') {
    const brands = text(bytes.subarray(8, 40));
    if (/avif|avis/.test(brands)) return 'image/avif';
    if (/heic|heix|hevc|hevx|mif1|msf1/.test(brands)) return 'image/heic';
  }
  if ((bytes[0] === 73 && bytes[1] === 73 && bytes[2] === 42) || (bytes[0] === 77 && bytes[1] === 77 && bytes[3] === 42)) return 'image/tiff';
  if (/^GIF8[79]a/.test(text(bytes.subarray(0, 6)))) return 'image/gif';
  throw new Error(`Unsupported or corrupt image header. Use ${SUPPORTED_FORMATS_LABEL}.`);
}
export function dataUrlToBlob(dataUrl: string): Blob {
  const [header, data] = dataUrl.split(',');
  if (!data) throw new Error('Invalid image data.');
  return new Blob([binaryBytes(atob(data)) as Uint8Array<ArrayBuffer>], { type: header.match(/:(.*?);/)?.[1] || 'image/jpeg' });
}
export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Could not read image data.'));
    reader.onabort = () => reject(new Error('Image read was cancelled.'));
    reader.readAsDataURL(blob);
  });
}

// ---------------------------------------------------------------- EXIF

export function ensureExifDicts(exif: piexif.IExifElement): piexif.IExifElement {
  for (const key of ['0th', 'Exif', 'GPS', 'Interop', '1st'] as const) exif[key] ||= {};
  return exif;
}
// exifr translates several tags to names that differ from the EXIF dictionary (or collide with another tag).
const nativeAliases: Record<string, string> = {
  ISO: 'ISOSpeedRatings', SerialNumber: 'BodySerialNumber', OwnerName: 'CameraOwnerName', LensInfo: 'LensSpecification',
  ModifyDate: 'DateTime', CreateDate: 'DateTimeDigitized', ExposureCompensation: 'ExposureBiasValue',
  FocalLengthIn35mmFormat: 'FocalLengthIn35mmFilm', ImageHeight: 'ImageLength', SubfileType: 'NewSubfileType',
  OldSubfileType: 'SubfileType', DNGLensInfo: 'LensInfo', PrintIM: 'PrintImageMatching', NumberofInks: 'NumberOfInks',
  'TIFF-EPStandardID': 'TIFFEPStandardID', Thresholding: 'Threshholding'
};
/** Tags added to EXIF after the dictionary was written. */
const NEWER_TAGS: Record<string, [number, TiffTypeName]> = { OffsetTime: [0x9010, 'Ascii'], OffsetTimeOriginal: [0x9011, 'Ascii'], OffsetTimeDigitized: [0x9012, 'Ascii'] };
const DICTIONARY: Record<IfdName, Record<number, { type: string }>> = { '0th': piexif.TAGS.Image, Exif: piexif.TAGS.Exif, GPS: piexif.TAGS.GPS, Interop: piexif.TAGS.Interop, '1st': piexif.TAGS.Image };

/**
 * EXIF ASCII tags are byte strings. ExifTool, exifr, and current OS viewers decode them as UTF-8,
 * so text is stored as UTF-8 bytes (one byte per character here). Latin-1 bytes would read back as U+FFFD.
 */
export function toSafeExifString(value = ''): string {
  let binary = '';
  for (const byte of encodeText(value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ''))) binary += String.fromCharCode(byte);
  return binary;
}
/** Encodes text for the EXIF UserComment field, which requires an 8-byte character-code prefix. UTF-16 follows the byte order of the block. */
export function encodeUserComment(value: unknown, littleEndian = false): string {
  const input = String(value ?? '');
  if (/^(ASCII\0{3}|UNICODE\0|JIS\0{5}|\0{8})/.test(input)) return input;
  if (/^[\x00-\x7f]*$/.test(input)) return `ASCII\0\0\0${input}`;
  let encoded = 'UNICODE\0';
  for (let index = 0; index < input.length; index++) {
    const unit = input.charCodeAt(index), high = String.fromCharCode(unit >> 8), low = String.fromCharCode(unit & 255);
    encoded += littleEndian ? low + high : high + low;
  }
  return encoded;
}
const utf16leBytes = (value: string) => {
  const bytes: number[] = [];
  for (let index = 0; index < value.length; index++) { const unit = value.charCodeAt(index); bytes.push(unit & 255, unit >> 8); }
  return [...bytes, 0, 0];
};
function encodeNativeValue(kind: string, key: string, value: any, littleEndian: boolean): any {
  if (kind === 'Ascii') return toSafeExifString(isExifDateTag(key) ? normalizeExifDate(value) : String(value ?? ''));
  if (kind === 'Undefined') {
    if (/^UserComment$/i.test(key)) return encodeUserComment(value, littleEndian);
    return ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : value;
  }
  // Windows Explorer XP* tags store UTF-16LE text as BYTE arrays.
  if (kind === 'Byte' && /^XP/.test(key) && typeof value === 'string') return utf16leBytes(value);
  const number = typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : value;
  const rational = (item: unknown) => typeof item === 'number' ? [Math.round(item * 1000000), 1000000] : item;
  if (kind === 'Rational' || kind === 'SRational') {
    // Large values keep an exact denominator of 1, because the fraction has to fit in 32 bits.
    if (typeof number === 'number') return Math.abs(number) < 2000 ? rational(number) : [Math.round(number), 1];
    if (Array.isArray(number) && number.every((item) => typeof item === 'number')) return number.map(rational);
  }
  if ((kind === 'Byte' || kind === 'Short' || kind === 'Long' || kind === 'SLong') && typeof number === 'number') return Math.round(number);
  return number;
}
/** Applies edits in place. Removals clear every directory that defines the tag; updates target the one that holds it. */
function applyNativeEdits(exif: ExifBlock, edits: NativeEdit[]): void {
  for (const edit of edits) {
    const name = nativeAliases[edit.key] || edit.key, newer = NEWER_TAGS[name];
    const targets = (edit.section === 'gps' ? [['GPS', piexif.GPSIFD]] : [['Exif', piexif.ExifIFD], ['0th', piexif.ImageIFD]]) as [IfdName, Record<string, number>][];
    const candidates: [IfdName, number, string][] = newer && edit.section === 'exif' ? [['Exif', newer[0], newer[1]]]
      : targets.filter(([, tags]) => tags[name] !== undefined).map(([ifd, tags]) => [ifd, tags[name], DICTIONARY[ifd][tags[name]]?.type]);
    if (!candidates.length) continue;
    if (edit.remove) { for (const [ifd, tag] of candidates) exif.ifds[ifd].delete(tag); continue; }
    const [ifd, tag, kind] = candidates.find(([section, id]) => exif.ifds[section].has(id)) ?? candidates[0];
    try { exif.ifds[ifd].set(tag, encodeEntry(kind as TiffTypeName, encodeNativeValue(kind, edit.key, edit.value, exif.littleEndian), exif.littleEndian)); }
    catch (error) { throw new Error(`${edit.key}: ${error instanceof Error ? error.message : 'Invalid value.'}`); }
  }
}
/** Clears the GPS directory and the places that can repeat it: MakerNotes, the embedded thumbnail, and tags this app cannot name. */
export function clearNativeLocation(exif: ExifBlock): void {
  exif.ifds.GPS.clear();
  exif.thumbnail = null; exif.ifds['1st'].clear();
  exif.ifds.Exif.delete(piexif.ExifIFD.MakerNote);
  for (const [ifd, entries] of Object.entries(exif.ifds)) for (const tag of [...entries.keys()]) if (!(tag in DICTIONARY[ifd as IfdName])) entries.delete(tag);
}
const EXIF_HEADER = encodeText('Exif\0\0');
const exifPacket = (exif: ExifBlock) => join([EXIF_HEADER, writeExif(exif)]);

// ---------------------------------------------------------------- PNG, WebP and GIF containers

const KNOWN_PNG = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'sBIT', 'bKGD', 'hIST', 'pHYs', 'sPLT', 'tIME', 'acTL', 'fcTL', 'fdAT', 'cICP', 'mDCV', 'cLLI', 'eXIf', 'tEXt', 'zTXt', 'iTXt']);
const RENDERING_PNG = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'sBIT', 'acTL', 'fcTL', 'fdAT', 'cICP', 'mDCV', 'cLLI']);
const RENDERING_WEBP = new Set(['VP8X', 'VP8 ', 'VP8L', 'ALPH', 'ANIM', 'ANMF', 'ICCP']);
const PNG_TEXT = new Set(['tEXt', 'zTXt', 'iTXt']);
export const PNG_XMP_KEY = 'XML:com.adobe.xmp';
/** Chunks defined by the PNG and WebP specifications. Anything else is checked for embedded provenance. */
export const isStandardChunk = (format: string, type: string) => format === 'image/png' ? KNOWN_PNG.has(type) : RENDERING_WEBP.has(type) || type === 'EXIF';
export const isPngText = (type: string) => PNG_TEXT.has(type);
/** Keyword of a PNG text chunk, or '' when it is missing or too long. */
export function pngTextKey(data: Uint8Array): string {
  const end = data.indexOf(0);
  return end >= 1 && end <= 79 ? latin1(data.subarray(0, end)) : '';
}
/** ImageMagick stores EXIF, IPTC and XMP blocks as hexadecimal text under these keywords. */
export const isRawProfileKey = (key: string) => /^raw profile type (?!icc|icm)/i.test(key);

export function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(data.length + 12), view = new DataView(chunk.buffer);
  view.setUint32(0, data.length); chunk.set(encodeText(type), 4); chunk.set(data, 8);
  view.setUint32(data.length + 8, crc32(chunk.subarray(4, data.length + 8)));
  return chunk;
}
const pngText = (key: string, value: string | Uint8Array) => pngChunk('iTXt', join([encodeText(key), new Uint8Array(5), typeof value === 'string' ? encodeText(value) : value]));
const MAX_PACKETS = 500000;
export interface ContainerPacket { type: string; data: Uint8Array; packet: Uint8Array }
export function containerPackets(bytes: Uint8Array): ContainerPacket[] {
  const format = imageFormat(bytes), packets: ContainerPacket[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (format === 'image/png') {
    let offset = 8;
    while (offset + 12 <= bytes.length) {
      const length = view.getUint32(offset);
      if (offset + length + 12 > bytes.length) throw new Error('Truncated PNG chunk.');
      const type = text(bytes.subarray(offset + 4, offset + 8));
      packets.push({ type, data: bytes.subarray(offset + 8, offset + 8 + length), packet: bytes.subarray(offset, offset + length + 12) });
      offset += length + 12;
      if (type === 'IEND') return packets;
      if (packets.length > MAX_PACKETS) throw new Error('The PNG image has too many chunks.');
    }
    throw new Error('Incomplete PNG image.');
  }
  if (format === 'image/webp') {
    const end = view.getUint32(4, true) + 8;
    if (end > bytes.length) throw new Error('Truncated WebP image.');
    let offset = 12;
    while (offset + 8 <= end) {
      const length = view.getUint32(offset + 4, true), next = offset + 8 + length + (length % 2);
      if (next > end) throw new Error('Truncated WebP chunk.');
      packets.push({ type: text(bytes.subarray(offset, offset + 4)), data: bytes.subarray(offset + 8, offset + 8 + length), packet: bytes.subarray(offset, next) });
      offset = next;
      if (packets.length > MAX_PACKETS) throw new Error('The WebP image has too many chunks.');
    }
  }
  return packets;
}
/** The native EXIF payload exactly as stored in the container, or null when there is none. */
export function nativeExifData(bytes: Uint8Array): Uint8Array | null {
  const format = imageFormat(bytes);
  if (format === 'image/jpeg') return jpegSegments(bytes).find((segment) => isExifSegment(segment) && !segment.afterScan)?.data ?? null;
  if (format === 'image/png' || format === 'image/webp') return containerPackets(bytes).find((packet) => packet.type === (format === 'image/png' ? 'eXIf' : 'EXIF'))?.data ?? null;
  return null;
}
/**
 * Exact UserComment bytes (as a binary string) and the TIFF byte order. exifr decodes this field as UTF-8,
 * which destroys UTF-16 text, so UNICODE comments must be read from the native block.
 */
export function readNativeUserComment(bytes: Uint8Array): { binary: string; littleEndian: boolean } | null {
  try {
    const data = nativeExifData(bytes);
    if (!data) return null;
    const exif = readExif(data), comment = exif.ifds.Exif.get(piexif.ExifIFD.UserComment);
    return comment ? { binary: Array.from(comment.bytes, (byte) => String.fromCharCode(byte)).join(''), littleEndian: exif.littleEndian } : null;
  } catch { return null; }
}
function webpChunk(type: string, data: Uint8Array): Uint8Array {
  const packet = new Uint8Array(8 + data.length + (data.length % 2));
  packet.set(encodeText(type)); new DataView(packet.buffer).setUint32(4, data.length, true); packet.set(data, 8);
  return packet;
}
function webpFile(chunks: Uint8Array[]): Uint8Array[] {
  const header = new Uint8Array(12);
  header.set(encodeText('RIFF')); new DataView(header.buffer).setUint32(4, sizeOf(chunks) + 4, true); header.set(encodeText('WEBP'), 8);
  return [header, ...chunks];
}
function rewriteWebp(bytes: Uint8Array, xmp?: Uint8Array, nativeExif?: Uint8Array | null): Uint8Array[] {
  const chunks = containerPackets(bytes).filter((packet) => RENDERING_WEBP.has(packet.type));
  let extended = chunks.find((p) => p.type === 'VP8X');
  if (!extended && (xmp || nativeExif)) {
    const frame = chunks.find((p) => p.type === 'VP8 ' || p.type === 'VP8L');
    if (!frame) throw new Error('WebP frame header unavailable.');
    const d = frame.data;
    const width = frame.type === 'VP8L' ? 1 + (((d[2] & 63) << 8) | d[1]) : ((d[7] << 8) | d[6]) & 0x3fff;
    const height = frame.type === 'VP8L' ? 1 + (((d[4] & 15) << 10) | (d[3] << 2) | (d[2] >> 6)) : ((d[9] << 8) | d[8]) & 0x3fff;
    const data = new Uint8Array(10); data[0] = frame.type === 'VP8L' && (d[4] & 16) ? 16 : 0;
    for (let i = 0; i < 3; i++) { data[4 + i] = ((width - 1) >>> (8 * i)) & 255; data[7 + i] = ((height - 1) >>> (8 * i)) & 255; }
    extended = { type: 'VP8X', data, packet: webpChunk('VP8X', data) }; chunks.unshift(extended);
  }
  if (extended) { const data = extended.data.slice(); data[0] = (data[0] & ~12) | (xmp ? 4 : 0) | (nativeExif ? 8 : 0); extended.packet = webpChunk('VP8X', data); }
  return webpFile([...chunks.map((p) => p.packet), ...(nativeExif ? [webpChunk('EXIF', nativeExif)] : []), ...(xmp ? [webpChunk('XMP ', xmp)] : [])]);
}
/**
 * Rebuilds a PNG or WebP file from its chunks. `map` returns the bytes to write for each chunk, or null to drop it.
 * WebP feature flags are updated to match the chunks that remain.
 */
export function rewriteContainerChunks(bytes: Uint8Array, map: (packet: ContainerPacket) => Uint8Array | null): Uint8Array[] {
  const format = imageFormat(bytes);
  const chunks = containerPackets(bytes).flatMap((packet) => { const out = map(packet); return out ? [{ type: packet.type, out }] : []; });
  if (format === 'image/png') return [bytes.subarray(0, 8), ...chunks.map((chunk) => chunk.out)];
  if (format !== 'image/webp') throw new Error('Chunk rewriting supports PNG and WebP.');
  const present = new Set(chunks.map((chunk) => chunk.type));
  return webpFile(chunks.map(({ type, out }) => {
    if (type !== 'VP8X') return out;
    const data = out.slice(8, 18);
    data[0] = (data[0] & ~(0x20 | 0x08 | 0x04)) | (present.has('ICCP') ? 0x20 : 0) | (present.has('EXIF') ? 0x08 : 0) | (present.has('XMP ') ? 0x04 : 0);
    return webpChunk('VP8X', data);
  }));
}

export interface GifBlock {
  kind: 'header' | 'image' | 'extension' | 'trailer';
  /** Extension label: 0xF9 graphic control, 0xFE comment, 0x01 plain text, 0xFF application. */
  label?: number;
  /** Application identifier and authentication code, for example "NETSCAPE2.0" or "XMP DataXMP". */
  app?: string;
  /** The complete block as stored. */
  packet: Uint8Array;
  /** Extension data with the sub-block lengths removed (after the application identifier). */
  payload?: Uint8Array;
}
const colorTableSize = (flags: number) => flags & 0x80 ? 3 * (1 << ((flags & 7) + 1)) : 0;
/** Splits a GIF into its blocks. Data after the trailer is not returned. */
export function gifBlocks(bytes: Uint8Array): GifBlock[] {
  if (bytes.length < 14 || imageFormat(bytes) !== 'image/gif') throw new Error('Corrupt GIF header.');
  let offset = 13 + colorTableSize(bytes[10]);
  const blocks: GifBlock[] = [{ kind: 'header', packet: bytes.subarray(0, offset) }];
  const subBlocks = (at: number, collect: boolean) => {
    const parts: Uint8Array[] = [];
    while (at < bytes.length) {
      const size = bytes[at];
      if (!size) return { end: at + 1, parts };
      if (collect) parts.push(bytes.subarray(at + 1, Math.min(bytes.length, at + 1 + size)));
      at += 1 + size;
    }
    throw new Error('Truncated GIF block.');
  };
  while (offset < bytes.length) {
    if (blocks.length > MAX_PACKETS) throw new Error('The GIF image has too many blocks.');
    const start = offset, introducer = bytes[offset];
    if (introducer === 0x3b) { blocks.push({ kind: 'trailer', packet: bytes.subarray(start, start + 1) }); return blocks; }
    if (introducer === 0x2c) {
      if (offset + 11 > bytes.length) throw new Error('Truncated GIF image.');
      // Image descriptor (10 bytes), local colour table, LZW minimum code size, then the data sub-blocks.
      const { end } = subBlocks(offset + 10 + colorTableSize(bytes[offset + 9]) + 1, false);
      blocks.push({ kind: 'image', packet: bytes.subarray(start, end) });
      offset = end;
      continue;
    }
    if (introducer === 0x21) {
      const label = bytes[offset + 1];
      const { end, parts } = subBlocks(offset + 2, true);
      const app = label === 0xff && parts[0]?.length === 11 ? text(parts[0]) : undefined;
      blocks.push({ kind: 'extension', label, app, packet: bytes.subarray(start, end), payload: join(app ? parts.slice(1) : parts) });
      offset = end;
      continue;
    }
    throw new Error('Corrupt GIF block.');
  }
  throw new Error('GIF trailer is missing.');
}
/** Application extensions that affect how a GIF plays or looks: animation looping and the ICC colour profile. */
export const isRenderingGifExtension = (block: GifBlock) => block.label === 0xf9 || block.label === 0x01
  || (block.label === 0xff && /^(?:NETSCAPE2\.0|ANIMEXTS1\.0|ICCRGBG1012)$/.test(block.app ?? ''));

// ---------------------------------------------------------------- MetaForge's XMP packet

const escapeXml = (value: unknown) => String(value ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);
/** Element text only needs these three. Quotes are common in the JSON snapshot, and escaping them would double its size. */
const escapeXmlText = (value: string) => value.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c]!);
const unescapeXml = (value: string) => value.replace(/&(lt|gt|amp|quot|apos);/g, (_, key: string) => ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" })[key]!);
const SNAPSHOT_OPEN = '<mf:Metadata>', SNAPSHOT_CLOSE = '</mf:Metadata>';
/** Start and end of the snapshot element. Plain searches keep this fast for packets with many unclosed tags. */
function snapshotRange(xml: string): { open: number; start: number; end: number; close: number } | null {
  const open = xml.indexOf(SNAPSHOT_OPEN), start = open + SNAPSHOT_OPEN.length, end = open < 0 ? -1 : xml.indexOf(SNAPSHOT_CLOSE, start);
  return end < 0 ? null : { open, start, end, close: end + SNAPSHOT_CLOSE.length };
}
export function withoutSnapshot(xml: string): string {
  const range = snapshotRange(xml);
  return range ? xml.slice(0, range.open) + xml.slice(range.close) : xml;
}
const xmpFingerprint = (xml: string) => crc32(encodeText(withoutSnapshot(xml)));
/** Fields MetaForge mirrors between IPTC and Dublin Core. External XMP edits make the snapshot copies stale. */
export const MIRRORED_SNAPSHOT_FIELDS: Record<string, string[]> = {
  iptc: ['Headline', 'ObjectName', 'Caption', 'Keywords', 'Byline', 'CopyrightNotice'],
  xmp: ['title', 'description', 'rights', 'creator', 'subject', 'altText']
};
export interface EmbeddedSnapshot {
  metadata: Record<string, any>;
  /** null when the snapshot predates integrity checks. */
  exifChanged: boolean | null;
  xmpChanged: boolean | null;
}
export function readEmbeddedSnapshot(bytes: Uint8Array): EmbeddedSnapshot | null {
  const format = imageFormat(bytes);
  let packets: Uint8Array[] = [];
  if (format === 'image/jpeg') packets = jpegSegments(bytes).filter((segment) => isXmpSegment(segment) && !segment.afterScan).map(({ data }) => data);
  else if (['image/png', 'image/webp'].includes(format)) packets = containerPackets(bytes).filter((p) => ['iTXt', 'XMP '].includes(p.type)).map((p) => p.data);
  for (const packet of packets) {
    const xml = text(packet), range = snapshotRange(xml);
    if (!range) continue;
    try {
      const raw = JSON.parse(unescapeXml(xml.slice(range.start, range.end)));
      if (!raw || Array.isArray(raw) || typeof raw !== 'object') continue;
      const metadata = Object.fromEntries(['exif', 'gps', 'iptc', 'xmp', 'pngChunks'].filter((key) => raw[key] && typeof raw[key] === 'object' && !Array.isArray(raw[key])).map((key) => [key, raw[key]]));
      const integrity = raw.integrity && typeof raw.integrity === 'object' ? raw.integrity : null;
      const native = nativeExifData(bytes);
      const open = xml.indexOf('<x:xmpmeta'), close = xml.lastIndexOf('</x:xmpmeta>');
      return {
        metadata,
        exifChanged: integrity && 'exif' in integrity ? (native ? crc32(native) : null) !== integrity.exif : null,
        xmpChanged: integrity && typeof integrity.xmp === 'number' && open >= 0 && close > open ? xmpFingerprint(xml.slice(open, close + '</x:xmpmeta>'.length)) !== integrity.xmp : null
      };
    } catch { /* Invalid optional packets must not hide native metadata. */ }
  }
  return null;
}
export function readEmbeddedMetadata(bytes: Uint8Array): Record<string, any> | null {
  return readEmbeddedSnapshot(bytes)?.metadata ?? null;
}
const snapshotSection = (key: string, value: Record<string, any>) => key !== 'exif' ? value : Object.fromEntries(Object.entries(value)
  .filter(([name, item]) => name !== 'MakerNote' && !ArrayBuffer.isView(item) && !(item instanceof ArrayBuffer))
  .map(([name, item]) => [name, item instanceof Date && !Number.isNaN(item.getTime()) ? formatExifDate(item) : item]));
const ULTRA_HDR_NS = { container: 'http://ns.google.com/photos/1.0/container/', item: 'http://ns.google.com/photos/1.0/container/item/', hdrgm: 'http://ns.adobe.com/hdr-gain-map/1.0/' };
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
interface XmpCarryOver { declarations: string; attributes: string; content: string }
/**
 * Ultra HDR markers in the primary XMP: hdrgm:Version and the GContainer directory that lists the gain map.
 * MetaForge writes its own XMP packet, so these are carried over verbatim to keep the gain map recognisable.
 */
function ultraHdrXmp(bytes: Uint8Array, extended: boolean): XmpCarryOver | null {
  const packet = jpegSegments(bytes).find((segment) => isXmpSegment(segment) && !segment.afterScan);
  if (!packet) return null;
  const xml = text(packet.data), reserved = new Set(['x', 'rdf', 'xml', 'dc', 'Iptc4xmpCore', 'mf']);
  const prefixOf = (uri: string) => {
    const prefix = xml.match(new RegExp(`xmlns:([A-Za-z][\\w.-]{0,40})="${escapeRegExp(uri)}"`))?.[1];
    return prefix && !reserved.has(prefix) ? prefix : undefined;
  };
  const container = prefixOf(ULTRA_HDR_NS.container), item = prefixOf(ULTRA_HDR_NS.item), hdrgm = prefixOf(ULTRA_HDR_NS.hdrgm);
  const version = hdrgm ? (xml.match(new RegExp(`\\s${escapeRegExp(hdrgm)}:Version="([^"<>&]{0,40})"`)) ?? xml.match(new RegExp(`<${escapeRegExp(hdrgm)}:Version>([^<&]{0,40})</`)))?.[1] : undefined;
  let directory: string | undefined;
  if (container) {
    const open = xml.indexOf(`<${container}:Directory>`), tag = `</${container}:Directory>`, close = open < 0 ? -1 : xml.indexOf(tag, open);
    if (close > 0) directory = xml.slice(open, close + tag.length);
  }
  // The directory is copied as it is, so it may only use prefixes that are declared again here.
  const allowed = new Set(['rdf', 'xml', container, item]);
  if (directory && [...directory.matchAll(/<\/?([\w.-]+):|\s([\w.-]+):[\w.-]+=/g)].some((match) => !allowed.has(match[1] ?? match[2]))) directory = undefined;
  // The main packet names the extended packet that belongs to it. Portrait photos keep their depth map there.
  const guid = extended ? extendedXmpGuid(bytes) : undefined;
  if (!version && !directory && !guid) return null;
  return {
    declarations: [guid && 'xmlns:xmpNote="http://ns.adobe.com/xmp/note/"', version && `xmlns:${hdrgm}="${ULTRA_HDR_NS.hdrgm}"`, directory && `xmlns:${container}="${ULTRA_HDR_NS.container}"`, directory && item && `xmlns:${item}="${ULTRA_HDR_NS.item}"`].filter(Boolean).join(' '),
    attributes: [version && `${hdrgm}:Version="${version}"`, guid && `xmpNote:HasExtendedXMP="${guid}"`].filter(Boolean).join(' '),
    content: directory ?? ''
  };
}
/** XMP fields that can outgrow a packet: previews, and lists that grow with every save. They are the first to go when space runs out. */
const BULKY_FIELDS = ['Thumbnails', 'DocumentAncestors', 'History', 'Pantry', 'Ingredients', 'Manifest'];
/** A JPEG packet holds 64 KB. Bulky XMP fields are left out of an oversized snapshot, so the edit itself can still be saved. */
function fittingXmpPacket(raw: Record<string, any>, nativeExif: Uint8Array | null, carry: XmpCarryOver | null): Uint8Array {
  const limit = 65533 - XMP_HEADER.length, xmp = { ...raw.xmp };
  let packet = xmpPacket(raw, nativeExif, carry);
  const size = (key: string) => JSON.stringify(xmp[key])?.length ?? 0;
  const order = Object.keys(xmp).filter((key) => size(key) > 1000).sort((a, b) => Number(BULKY_FIELDS.includes(b)) - Number(BULKY_FIELDS.includes(a)) || size(b) - size(a));
  for (const key of order) {
    if (packet.length <= limit) break;
    delete xmp[key];
    packet = xmpPacket({ ...raw, xmp }, nativeExif, carry);
  }
  return packet;
}
function xmpPacket(raw: Record<string, any>, nativeExif: Uint8Array | null, carry: XmpCarryOver | null = null): Uint8Array {
  const iptc = raw.iptc || {}, exif = raw.exif || {}, xmp = raw.xmp || {};
  // GPS stays in native EXIF only, so removing it with other tools cannot leave a copy behind in this packet.
  const snapshot = Object.fromEntries(['exif', 'iptc', 'xmp', 'pngChunks'].filter((key) => raw[key] && typeof raw[key] === 'object').map((key) => [key, snapshotSection(key, raw[key])]));
  // Empty elements are omitted: readers would otherwise report blank values (or the language tag) as content.
  const alt = (name: string, ...candidates: unknown[]) => { const value = firstText(...candidates); return value ? `<dc:${name}><rdf:Alt><rdf:li xml:lang="x-default">${escapeXml(value)}</rdf:li></rdf:Alt></dc:${name}>` : ''; };
  const list = (name: string, container: 'Seq' | 'Bag', ...candidates: unknown[]) => {
    const values = textList(candidates.find((candidate) => textList(candidate).length));
    return values.length ? `<dc:${name}><rdf:${container}>${values.map((value) => `<rdf:li>${escapeXml(value)}</rdf:li>`).join('')}</rdf:${container}></dc:${name}>` : '';
  };
  const altText = firstText(xmp.altText);
  const meta = (content: string) => `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:Iptc4xmpCore="http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/" xmlns:mf="https://metaforge.local/ns/1.0/"${carry?.declarations ? ` ${carry.declarations}` : ''}${carry?.attributes ? ` ${carry.attributes}` : ''}>${carry?.content ?? ''}${alt('title', iptc.Headline, iptc.ObjectName, xmp.title)}${alt('description', iptc.Caption, xmp.description, exif.ImageDescription)}${alt('rights', exif.Copyright, iptc.CopyrightNotice, xmp.rights)}${list('creator', 'Seq', exif.Artist, iptc.Byline, xmp.creator)}${list('subject', 'Bag', iptc.Keywords, xmp.subject)}${altText ? `<Iptc4xmpCore:AltTextAccessibility>${escapeXml(altText)}</Iptc4xmpCore:AltTextAccessibility>` : ''}${SNAPSHOT_OPEN}${content}${SNAPSHOT_CLOSE}</rdf:Description></rdf:RDF></x:xmpmeta>`;
  // Fingerprints let a later import detect whether another tool changed native EXIF or the visible XMP fields.
  const integrity = { exif: nativeExif ? crc32(nativeExif) : null, xmp: xmpFingerprint(meta('')) };
  return encodeText(`<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>${meta(escapeXmlText(JSON.stringify({ ...snapshot, integrity })))}<?xpacket end="w"?>`);
}

// ---------------------------------------------------------------- Writing and cleaning

const load = async (blob: Blob) => { const bytes = new Uint8Array(await blob.arrayBuffer()); return { blob, bytes, format: imageFormat(bytes) }; };

/**
 * Rewrites the native EXIF block (JPEG APP1, PNG eXIf, WebP EXIF) in place. The compressed image is passed through.
 * Files without native EXIF are returned as they are.
 */
export async function rewriteNativeExif(blob: Blob, transform: (exif: ExifBlock) => void): Promise<Blob> {
  const source = await load(blob), { bytes, format } = source, current = nativeExifData(bytes);
  if (!current) return blob;
  const exif = readExif(current);
  transform(exif);
  const parts = format === 'image/jpeg'
    ? rewriteJpeg(bytes, (segment) => !isExifSegment(segment), isEmptyExif(exif) ? [] : [jpegPacket(JPEG.APP1, exifPacket(exif))])
    : rewriteContainerChunks(bytes, (packet) => packet.type === 'eXIf' ? pngChunk('eXIf', writeExif(exif)) : packet.type === 'EXIF' ? webpChunk('EXIF', writeExif(exif)) : packet.packet);
  return blobFromParts(parts, format, source);
}

export interface WriteOptions {
  /**
   * False for privacy cleaning. It drops everything whose contents this app cannot check: secondary images, vendor
   * segments, previews, unknown chunks, and Content Credentials that repeat coordinates.
   */
  keepSecondaryImages?: boolean;
  /** Set by every cleaning step: drops PNG text that could not be read, and extended XMP. Edits keep both. */
  dropUnreadable?: boolean;
}
/** Writes metadata into a copy of the image. The compressed image is passed through unchanged. */
export async function writeMetadataToBlob(blob: Blob, raw: Record<string, any>, edits?: NativeEdit | NativeEdit[], options: WriteOptions = {}): Promise<Blob> {
  const source = await load(blob), { bytes, format } = source, privacy = options.keepSecondaryImages === false, cleaning = privacy || options.dropUnreadable === true;
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(format)) throw new Error('Tag writing supports JPEG, PNG, and WebP. Export JSON for this format, or sanitize a copy to PNG first.');
  const native = (Array.isArray(edits) ? edits : edits ? [edits] : []).filter((edit) => ['exif', 'gps'].includes(edit.section));
  const current = nativeExifData(bytes);
  let exif = current;
  // JPEG files get an EXIF block when they have none. PNG and WebP files keep new tags in XMP, as before.
  if (native.length && (current || (format === 'image/jpeg' && native.some((edit) => !edit.remove)))) {
    const block = current ? readExif(current) : emptyExif();
    applyNativeEdits(block, native);
    exif = format === 'image/jpeg' ? exifPacket(block) : writeExif(block);
  }
  if (format === 'image/jpeg') {
    const located = new Set(privacy ? [...jpegJumbfBoxes(bytes)].filter(([, box]) => mentionsCoordinates(box)).map(([instance]) => instance) : []);
    const xmp = fittingXmpPacket(raw, exif, privacy ? null : ultraHdrXmp(bytes, !cleaning)), replaced = exif !== current;
    const insert = [...(replaced && exif ? [jpegPacket(JPEG.APP1, exif)] : []), jpegPacket(JPEG.APP1, join([encodeText(XMP_HEADER), xmp]))];
    return blobFromParts(rewriteJpeg(bytes, (segment) => {
      const { marker, data, afterScan } = segment;
      if (isExtendedXmpSegment(segment)) return !cleaning;
      if (marker === JPEG.APP1) return isExifSegment(segment) && !replaced && (!privacy || data === current);
      if (marker === JPEG.APP13) return false;
      if (!privacy) return true;
      if (marker === JPEG.COM) return !afterScan;
      if (marker === JPEG.APP11 && jumbfInstance(data) >= 0) return !located.has(jumbfInstance(data));
      return renderingSegment(segment);
    }, insert, { secondaryImages: !privacy }), format, source);
  }
  if (format === 'image/webp') return blobFromParts(rewriteWebp(bytes, xmpPacket(raw, exif), exif), format, source);

  const texts: Record<string, unknown> = raw.pngChunks || {}, unreadable = new Set<string>(raw.pngUnreadable ?? []), stored = new Set<string>();
  const parts = rewriteContainerChunks(bytes, ({ type, data, packet }) => {
    if (type === 'IEND') return null;
    if (type === 'eXIf') return exif === current ? packet : pngChunk('eXIf', exif!);
    if (isPngText(type)) {
      const key = pngTextKey(data);
      if (key === PNG_XMP_KEY) return null;
      // Text is copied as it is stored, so compressed text stays compressed and repeated keywords all survive.
      if (Object.hasOwn(texts, key)) { stored.add(key); return packet; }
      return unreadable.has(key) && !cleaning ? packet : null;
    }
    // A lowercase first letter marks chunks a viewer can ignore.
    if (privacy && !KNOWN_PNG.has(type) && /^[a-z]/.test(type)) return type === 'caBX' && !mentionsCoordinates(data) ? packet : null;
    return packet;
  });
  const added = Object.entries(texts).filter(([key]) => key !== PNG_XMP_KEY && !stored.has(key)).map(([key, value]) => pngText(key, String(value)));
  return blobFromParts([...parts, ...added, pngText(PNG_XMP_KEY, xmpPacket(raw, exif)), pngChunk('IEND', new Uint8Array(0))], format, source);
}

let convertImage: ((blob: Blob) => Promise<Blob>) | null = null;
/** Workers have no <img> decoder for HEIC and TIFF, so they hand conversions to the page. */
export const setImageConverter = (converter: typeof convertImage) => { convertImage = converter; };
export async function sanitizeViaCanvas(blob: Blob, mimeType = 'image/png', quality = 0.95): Promise<Blob> {
  if (convertImage) return convertImage(blob);
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob), image = new Image();
    const timer = setTimeout(() => { URL.revokeObjectURL(url); reject(new Error('Image decoding timed out.')); }, 20000);
    const cleanup = () => { clearTimeout(timer); URL.revokeObjectURL(url); };
    image.onerror = () => { cleanup(); reject(new Error('This browser cannot decode this format. Convert it to PNG or JPEG first.')); };
    image.onload = async () => {
      try {
        if (!image.naturalWidth || image.naturalWidth * image.naturalHeight > 64000000) throw new Error('Browser conversion supports images up to 64 megapixels.');
        const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) throw new Error('Image conversion is unavailable. No changes were made.');
        context.drawImage(image, 0, 0);
        const converted = await encodeCanvas(canvas, mimeType, quality);
        // Releases the pixels now instead of at the next garbage collection.
        canvas.width = canvas.height = 0;
        resolve(converted);
      } catch (error) { reject(error); }
      finally { cleanup(); }
    };
    image.src = url;
  });
}

/**
 * Lossless clean. Keeps the compressed image and what decides how it looks: colour profile, colour transform, transparency,
 * animation, and, for rotated JPEGs, a minimal EXIF block that holds only the orientation. HEIC, AVIF and TIFF files
 * cannot be rewritten here and are converted to PNG.
 */
export async function stripAllMetadataFromBlob(blob: Blob): Promise<Blob> {
  const source = await load(blob), { bytes, format } = source;
  if (format === 'image/jpeg') {
    let orientation = 1;
    // Unreadable EXIF has no orientation to keep.
    try { const native = nativeExifData(bytes); if (native) { const exif = readExif(native); orientation = readNumber(exif, exif.ifds['0th'].get(piexif.ImageIFD.Orientation)) ?? 1; } } catch { orientation = 1; }
    const minimal = emptyExif();
    if (orientation > 1 && orientation <= 8) minimal.ifds['0th'].set(piexif.ImageIFD.Orientation, encodeEntry('Short', orientation, false));
    return blobFromParts(rewriteJpeg(bytes, renderingSegment, isEmptyExif(minimal) ? [] : [jpegPacket(JPEG.APP1, exifPacket(minimal))]), format, source);
  }
  if (format === 'image/png') return blobFromParts(rewriteContainerChunks(bytes, ({ type, packet }) => RENDERING_PNG.has(type) ? packet : null), format, source);
  if (format === 'image/webp') return blobFromParts(rewriteWebp(bytes), format, source);
  if (format === 'image/gif') return blobFromParts(gifBlocks(bytes).filter((block) => block.kind !== 'extension' || isRenderingGifExtension(block)).map((block) => block.packet), format, source);
  return sanitizeViaCanvas(blob);
}
/** Fallback for files whose metadata cannot be edited in place. Keeps camera EXIF without the location, and drops every other packet. */
export async function stripGpsFromBlob(blob: Blob): Promise<Blob> {
  const source = await load(blob), { bytes, format } = source;
  if (format !== 'image/jpeg') return stripAllMetadataFromBlob(blob);
  const insert: Uint8Array[] = [];
  try {
    const native = nativeExifData(bytes);
    if (native) { const exif = readExif(native); clearNativeLocation(exif); if (!isEmptyExif(exif)) insert.push(jpegPacket(JPEG.APP1, exifPacket(exif))); }
  } catch { /* An EXIF block that cannot be read cannot be checked for a location either, so it is removed. */ }
  return blobFromParts(rewriteJpeg(bytes, renderingSegment, insert), format, source);
}
export { tiffBlock };
