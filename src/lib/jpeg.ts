import { indexOfBytes, join, latin1, sizeOf, utf8 } from './bytes';

export interface JpegSegment {
  marker: number;
  data: Uint8Array;
  /** Position of the whole segment, including the marker. For a scan, `end` is after its compressed data. */
  start: number;
  end: number;
  /** Stored after the first scan, where readers rarely look but metadata can still sit. */
  afterScan: boolean;
}
interface JpegLayout { segments: JpegSegment[]; /** Position of the end marker, and the first byte after it. */ endMarker: number; end: number; error?: string }

export const JPEG = { SOS: 0xda, EOI: 0xd9, COM: 0xfe, APP0: 0xe0, APP1: 0xe1, APP2: 0xe2, APP11: 0xeb, APP13: 0xed, APP14: 0xee } as const;
/** Segments that can follow a scan: tables for the next scan, the next scan itself, comments, and application data. */
const AFTER_SCAN = new Set([0xc4, 0xcc, 0xda, 0xdb, 0xdc, 0xdd, 0xfe, ...Array.from({ length: 16 }, (_, index) => 0xe0 + index)]);

/** End of the compressed data that starts at `from`: the position of the next real marker, or -1. */
function scanEnd(bytes: Uint8Array, from: number): number {
  for (let index = bytes.indexOf(255, from); index >= 0 && index + 1 < bytes.length; index = bytes.indexOf(255, index + 1)) {
    const next = bytes[index + 1];
    // Stuffed zeros, restart markers and fill bytes belong to the compressed data.
    if (next === 0 || next === 255 || (next >= 0xd0 && next <= 0xd7)) continue;
    if (next === JPEG.EOI) return index;
    if (!AFTER_SCAN.has(next)) continue;
    const length = (bytes[index + 2] << 8) | bytes[index + 3], after = index + 2 + length;
    // In damaged files a marker can be chance data. A real segment ends inside the file, in front of another marker.
    if (length >= 2 && after < bytes.length && (next === JPEG.SOS || bytes[after] === 255)) return index;
  }
  return -1;
}

const layouts = new WeakMap<Uint8Array, JpegLayout>();
/** Splits a JPEG into segments, following every scan of progressive files. The result is cached for the same byte array. */
export function jpegLayout(bytes: Uint8Array): JpegLayout {
  const cached = layouts.get(bytes);
  if (cached) return cached;
  const layout: JpegLayout = { segments: [], endMarker: -1, end: -1, error: 'Incomplete JPEG image.' };
  layouts.set(bytes, layout);
  let offset = 2, afterScan = false;
  while (offset + 1 < bytes.length) {
    const start = offset;
    if (bytes[offset] !== 255) { layout.error = 'Corrupt JPEG marker.'; break; }
    while (bytes[offset] === 255) offset++;
    const marker = bytes[offset++];
    if (marker === JPEG.EOI) { layout.endMarker = start; layout.end = offset; delete layout.error; break; }
    const length = (bytes[offset] << 8) | bytes[offset + 1];
    if (!(length >= 2) || offset + length > bytes.length) { layout.error = 'Truncated JPEG packet.'; break; }
    const data = bytes.subarray(offset + 2, offset + length);
    let end = offset + length;
    if (marker === JPEG.SOS) {
      end = scanEnd(bytes, end);
      if (end < 0) { layout.error = 'JPEG end marker is missing.'; break; }
    }
    layout.segments.push({ marker, data, start, end, afterScan });
    if (marker === JPEG.SOS) afterScan = true;
    offset = end;
  }
  return layout;
}
export const jpegSegments = (bytes: Uint8Array) => jpegLayout(bytes).segments;
/** Bytes appended after the image: secondary images, motion-photo video, or anything else. */
export const jpegTrailer = (bytes: Uint8Array) => { const { end } = jpegLayout(bytes); return end < 0 ? new Uint8Array(0) : bytes.subarray(end); };

const startsWith = (data: Uint8Array, prefix: string) => { for (let index = 0; index < prefix.length; index++) if (data[index] !== prefix.charCodeAt(index)) return false; return data.length >= prefix.length; };
export const isExifSegment = ({ marker, data }: JpegSegment) => marker === JPEG.APP1 && startsWith(data, 'Exif\0');
export const XMP_HEADER = 'http://ns.adobe.com/xap/1.0/\0';
const EXTENDED_XMP_HEADER = 'http://ns.adobe.com/xmp/extension/\0';
export const isXmpSegment = ({ marker, data }: JpegSegment) => marker === JPEG.APP1 && startsWith(data, XMP_HEADER);
export const isExtendedXmpSegment = ({ marker, data }: JpegSegment) => marker === JPEG.APP1 && startsWith(data, EXTENDED_XMP_HEADER);
const isMpfSegment = ({ marker, data }: JpegSegment) => marker === JPEG.APP2 && startsWith(data, 'MPF\0');
export const isIccSegment = ({ marker, data }: JpegSegment) => marker === JPEG.APP2 && startsWith(data, 'ICC_PROFILE\0');

export function jpegPacket(marker: number, data: Uint8Array): Uint8Array {
  if (data.length > 65533) throw new Error('Metadata exceeds the JPEG packet limit (64 KB). Shorten the tag content.');
  return join([new Uint8Array([255, marker, (data.length + 2) >> 8, (data.length + 2) & 255]), data]);
}

/** Identifier that links extended XMP to the main packet. */
export function extendedXmpGuid(bytes: Uint8Array): string | undefined {
  const segment = jpegSegments(bytes).find((item) => isExtendedXmpSegment(item) && !item.afterScan);
  const guid = segment && latin1(segment.data.subarray(EXTENDED_XMP_HEADER.length, EXTENDED_XMP_HEADER.length + 32));
  return guid && /^[0-9A-Fa-f]{32}$/.test(guid) ? guid : undefined;
}

/** The XMP packets of a JPEG as text: the main packet, then extended XMP reassembled from its numbered chunks. */
export function jpegXmpPackets(bytes: Uint8Array): string[] {
  const packets: string[] = [], extended = new Map<string, { offset: number; data: Uint8Array }[]>();
  for (const segment of jpegSegments(bytes)) {
    if (isXmpSegment(segment)) packets.push(utf8(segment.data.subarray(XMP_HEADER.length)));
    else if (isExtendedXmpSegment(segment) && segment.data.length > 75) {
      // Header, GUID (32 bytes), full length (4), offset of this chunk (4), then the text.
      const at = EXTENDED_XMP_HEADER.length, guid = latin1(segment.data.subarray(at, at + 32));
      const offset = new DataView(segment.data.buffer, segment.data.byteOffset + at + 36, 4).getUint32(0);
      extended.set(guid, [...(extended.get(guid) ?? []), { offset, data: segment.data.subarray(at + 40) }]);
    }
  }
  for (const chunks of extended.values()) packets.push(utf8(join(chunks.sort((a, b) => a.offset - b.offset).map((chunk) => chunk.data))));
  return packets;
}

// ---------------------------------------------------------------- JUMBF boxes (C2PA Content Credentials, JPEG XT, JPEG 360)

/** Box instance number of a JUMBF segment, or -1 when the segment holds something else. */
export const jumbfInstance = (data: Uint8Array) => data[0] === 0x4a && data[1] === 0x50 && data.length >= 16 ? (data[2] << 8) | data[3] : -1;
/** APP11 JUMBF packets: "JP", box instance (2 bytes), sequence (4 bytes), then the box. Packets after the first repeat the box header. */
export function jpegJumbfBoxes(bytes: Uint8Array): Map<number, Uint8Array> {
  const groups = new Map<number, Uint8Array[]>();
  for (const { marker, data } of jpegSegments(bytes)) {
    const instance = marker === JPEG.APP11 ? jumbfInstance(data) : -1;
    if (instance < 0) continue;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength), sequence = view.getUint32(4);
    const headerSize = sequence > 1 ? (view.getUint32(8) === 1 ? 16 : 8) : 0;
    const group = groups.get(instance);
    if (group) group.push(data.subarray(8 + headerSize)); else groups.set(instance, [data.subarray(8 + headerSize)]);
  }
  return new Map([...groups].map(([instance, parts]) => [instance, join(parts)]));
}
const COORDINATE_NAMES = ['atitude', 'ATITUDE'].map((name) => Uint8Array.from(name, (character) => character.charCodeAt(0)));
/** Content Credentials can repeat the camera's EXIF, including the location. */
export const mentionsCoordinates = (data: Uint8Array) => COORDINATE_NAMES.some((name) => indexOfBytes(data, name) >= 0);

// ---------------------------------------------------------------- Rewriting

const isLeading = (segment: JpegSegment) => segment.marker === JPEG.APP0 || isExifSegment(segment);
/**
 * What a decoder needs to show the image: tables, frames and scans, the JFIF header, the Adobe colour transform, and the
 * ICC profile. JFIF and Adobe headers are cut to their defined length, because JFIF can carry an uncompressed preview.
 */
export function renderingSegment(segment: JpegSegment): boolean | Uint8Array {
  const { marker, data } = segment;
  if (marker < JPEG.APP0) return true;
  if (marker === JPEG.APP0 && startsWith(data, 'JFIF\0')) return data.length <= 14 ? true : jpegPacket(marker, join([data.subarray(0, 12), new Uint8Array(2)]));
  if (marker === JPEG.APP14 && startsWith(data, 'Adobe')) return data.length <= 12 ? true : jpegPacket(marker, data.subarray(0, 12));
  return isIccSegment(segment);
}

/**
 * Updates a Multi-Picture Format index (CIPA DC-007) after the primary image changed size. Entry offsets are relative to
 * the TIFF header inside the index. Returns false when the index cannot be read or an entry does not point at an image.
 */
function patchMpfIndex(segment: Uint8Array, tiff: number, shift: number, primarySize: number, source: Uint8Array, sourceTiff: number): boolean {
  if (tiff + 8 > segment.length) return false;
  const view = new DataView(segment.buffer, segment.byteOffset, segment.byteLength), little = segment[tiff] === 0x49 && segment[tiff + 1] === 0x49;
  if (!little && !(segment[tiff] === 0x4d && segment[tiff + 1] === 0x4d)) return false;
  const ifd = tiff + view.getUint32(tiff + 4, little);
  if (ifd + 2 > segment.length) return false;
  for (let index = 0, count = view.getUint16(ifd, little); index < count; index++) {
    const entry = ifd + 2 + index * 12;
    if (entry + 12 > segment.length) return false;
    if (view.getUint16(entry, little) !== 0xb002) continue;
    const images = Math.floor(view.getUint32(entry + 4, little) / 16), table = tiff + view.getUint32(entry + 8, little);
    if (!images || table + images * 16 > segment.length) return false;
    for (let image = 0; image < images; image++) {
      const record = table + image * 16, offset = view.getUint32(record + 8, little);
      // The primary image has offset 0; only its size changes.
      if (offset === 0) { view.setUint32(record + 4, primarySize, little); continue; }
      const position = sourceTiff + offset;
      if (offset + shift <= 0 || source[position] !== 0xff || source[position + 1] !== 0xd8) return false;
      view.setUint32(record + 8, offset + shift, little);
    }
    return true;
  }
  return false;
}

/**
 * Rewrites the segments of a JPEG while the compressed image is passed through. `keep` returns true, false, or a replacement.
 * Inserted segments follow the leading JFIF/EXIF segments, which some decoders expect first.
 *
 * Data after the primary image is dropped unless `secondaryImages` is set and a Multi-Picture Format index describes it
 * (Ultra HDR gain maps, camera preview images). Then the images are kept and the index is updated for the new primary size.
 * Privacy cleaning leaves it unset, because secondary images can carry their own metadata.
 */
export function rewriteJpeg(bytes: Uint8Array, keep: (segment: JpegSegment) => boolean | Uint8Array, insert: Uint8Array[] = [], options: { secondaryImages?: boolean } = {}): Uint8Array[] {
  const layout = jpegLayout(bytes);
  if (layout.end < 0) throw new Error(layout.error);
  const parts = [bytes.subarray(0, 2)];
  let pending = insert, mpf: { part: number; tiff: number; sourceTiff: number } | null = null;
  const flush = () => { parts.push(...pending); pending = []; };
  for (const segment of layout.segments) {
    const kept = segment.marker === JPEG.SOS || keep(segment), isIndex = isMpfSegment(segment);
    if (!kept || (isIndex && mpf)) continue;
    if (!isLeading(segment)) flush();
    const packet = kept === true ? bytes.subarray(segment.start, segment.end) : kept;
    // The TIFF header of the index follows "MPF\0".
    if (isIndex) mpf = { part: parts.length, tiff: packet.length - segment.data.length + 4, sourceTiff: segment.end - segment.data.length + 4 };
    parts.push(packet);
  }
  flush();
  parts.push(bytes.subarray(layout.endMarker, layout.end));
  if (!mpf) return parts;
  // Without the images it describes, the index would point past the end of the file.
  const index = mpf, trailing = bytes.subarray(layout.end), withoutIndex = () => parts.filter((_, position) => position !== index.part);
  if (!options.secondaryImages) return withoutIndex();
  if (!trailing.length) return parts;
  const primarySize = sizeOf(parts), tiff = sizeOf(parts.slice(0, index.part)) + index.tiff, segment = parts[index.part].slice();
  if (!patchMpfIndex(segment, index.tiff, (primarySize - layout.end) - (tiff - index.sourceTiff), primarySize, bytes, index.sourceTiff)) return withoutIndex();
  parts[index.part] = segment; parts.push(trailing);
  return parts;
}
