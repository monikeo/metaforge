/** Byte helpers shared by the format modules. */

const encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();
const latin1Decoder = new TextDecoder('latin1');
export const encodeText = (value: string) => encoder.encode(value);
export const utf8 = (bytes: Uint8Array) => utf8Decoder.decode(bytes);
export const latin1 = (bytes: Uint8Array) => latin1Decoder.decode(bytes);
/** Bytes of a string whose characters are all below 256. */
export const binaryBytes = (value: string) => Uint8Array.from(value, (character) => character.charCodeAt(0));

export const sizeOf = (parts: Uint8Array[]) => parts.reduce((size, part) => size + part.length, 0);
export function join(parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(sizeOf(parts));
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.length; }
  return result;
}

export function indexOfBytes(haystack: Uint8Array, needle: Uint8Array, from = 0): number {
  if (!needle.length) return -1;
  for (let index = haystack.indexOf(needle[0], from); index >= 0 && index <= haystack.length - needle.length; index = haystack.indexOf(needle[0], index + 1)) {
    let matched = true;
    for (let offset = 1; offset < needle.length; offset++) if (haystack[index + offset] !== needle[offset]) { matched = false; break; }
    if (matched) return index;
  }
  return -1;
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (0xedb88320 & -(value & 1));
  return value;
});
/** CRC-32 as used by PNG and ZIP. Pass the previous result as `seed` to continue over several blocks. */
export function crc32(bytes: Uint8Array, seed = 0): number {
  let crc = ~seed;
  for (let index = 0; index < bytes.length; index++) crc = CRC_TABLE[(crc ^ bytes[index]) & 255] ^ (crc >>> 8);
  return ~crc >>> 0;
}

/** Shorter ranges are copied: a reference costs more than the bytes it saves. */
const SHARED_RANGE = 16 * 1024;
/**
 * Assembles a file from parts. Long ranges that come unchanged from the source become slices of the source blob, which
 * browsers store by reference, so an edited photo and its undo history share one copy of the image data.
 */
export function blobFromParts(parts: Uint8Array[], type: string, source: { blob: Blob; bytes: Uint8Array }): Blob {
  const out: BlobPart[] = [];
  let start = 0, end = 0;
  const flush = () => {
    if (end > start) out.push(end - start >= SHARED_RANGE ? source.blob.slice(start, end) : source.bytes.subarray(start, end) as Uint8Array<ArrayBuffer>);
    start = end = 0;
  };
  for (const part of parts) {
    if (!part.length) continue;
    if (part.buffer !== source.bytes.buffer) { flush(); out.push(part as Uint8Array<ArrayBuffer>); continue; }
    const from = part.byteOffset - source.bytes.byteOffset;
    if (end > start && end === from) { end += part.length; continue; }
    flush();
    start = from; end = from + part.length;
  }
  flush();
  return new Blob(out, { type });
}

/** Inflates zlib or raw DEFLATE data, stopping once the output passes `limit`, so a small file cannot fill the memory. */
export async function inflateBytes(bytes: Uint8Array, limit: number, format: CompressionFormat = 'deflate'): Promise<Uint8Array> {
  const reader = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream(format)).getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return join(parts);
      size += value.length;
      if (size > limit) throw new Error(`Compressed data exceeds the ${Math.round(limit / 1024 / 1024)} MB limit.`);
      parts.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
}
