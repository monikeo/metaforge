import { join, latin1 } from './bytes';

/*
 * Finds the metadata inside HEIC and AVIF files. Both keep EXIF and XMP as "items" listed in one table and located by
 * another, and an item may be split up or stored inside the header. Every size and offset is checked against the file.
 */

interface Box { type: string; data: Uint8Array }
export interface HeifMetadata {
  exif: Uint8Array[];
  xmp: Uint8Array[];
  icc: Uint8Array | null;
  /** True when the file lists metadata that could not be read, so it must not be reported as clean. */
  damaged: boolean;
}

/** Real files hold a handful of metadata items. More, or larger, ones are reported as unreadable. */
const MAX_ITEMS = 32, MAX_EXTENTS = 256, MAX_ITEM_BYTES = 8 * 1024 * 1024;

const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function* boxes(bytes: Uint8Array): Generator<Box> {
  const view = viewOf(bytes);
  for (let at = 0; at + 8 <= bytes.length;) {
    let size = view.getUint32(at), header = 8;
    if (size === 1 && at + 16 <= bytes.length) { size = Number(view.getBigUint64(at + 8)); header = 16; }
    // Size zero means "up to the end of the file".
    else if (size === 0) size = bytes.length - at;
    if (size < header || at + size > bytes.length) return;
    yield { type: latin1(bytes.subarray(at + 4, at + 8)), data: bytes.subarray(at + header, at + size) };
    at += size;
  }
}
const child = (bytes: Uint8Array | undefined, type: string) => { if (bytes) for (const box of boxes(bytes)) if (box.type === type) return box.data; return undefined; };

/** Reads fields one after another, and throws at the end of the data instead of returning undefined. */
class Cursor {
  private view: DataView;
  constructor(bytes: Uint8Array, public at = 0) { this.view = viewOf(bytes); }
  uint(size: number): number {
    const at = this.at;
    this.at += size;
    if (size === 0) return 0;
    if (size === 2) return this.view.getUint16(at);
    if (size === 4) return this.view.getUint32(at);
    if (size === 8) return Number(this.view.getBigUint64(at));
    throw new RangeError('Unknown field size.');
  }
}

/** The items that hold metadata, by item number. */
function metadataItems(table: Uint8Array): Map<number, 'exif' | 'xmp'> {
  const items = new Map<number, 'exif' | 'xmp'>();
  for (const { type, data } of boxes(table.subarray(table[0] ? 8 : 6))) {
    if (type !== 'infe' || data[0] < 2) continue;
    const idSize = data[0] === 2 ? 2 : 4, id = new Cursor(data, 4).uint(idSize), kind = 4 + idSize + 2, name = latin1(data.subarray(kind, kind + 4));
    if (name === 'Exif') items.set(id, 'exif');
    // "mime" items name their content type after a free-text item name.
    else if (name === 'mime' && latin1(data.subarray(kind + 4, kind + 600)).split('\0')[1] === 'application/rdf+xml') items.set(id, 'xmp');
  }
  return items;
}

/** Collects the parts of the wanted items. The parts of all other items are skipped without being read. */
function locateItems(table: Uint8Array, wanted: Map<number, unknown>, file: Uint8Array, header: Uint8Array | undefined): Map<number, Uint8Array | null> {
  const found = new Map<number, Uint8Array | null>(), version = table[0], cursor = new Cursor(table, 6);
  const offsetSize = table[4] >> 4, lengthSize = table[4] & 15, baseSize = table[5] >> 4, indexSize = version ? table[5] & 15 : 0, idSize = version === 2 ? 4 : 2;
  for (let left = cursor.uint(idSize); left > 0 && found.size < wanted.size; left--) {
    const id = cursor.uint(idSize), inHeader = version ? cursor.uint(2) & 15 : 0;
    cursor.uint(2);
    const base = cursor.uint(baseSize), count = cursor.uint(2), next = cursor.at + count * (indexSize + offsetSize + lengthSize);
    if (wanted.has(id) && !found.has(id)) {
      const source = inHeader === 0 ? file : inHeader === 1 ? header : undefined, parts: Uint8Array[] = [];
      let size = 0, complete = Boolean(source) && count > 0 && count <= MAX_EXTENTS;
      for (let index = 0; complete && index < count; index++) {
        cursor.uint(indexSize);
        const start = base + cursor.uint(offsetSize), length = cursor.uint(lengthSize) || source!.length - start;
        size += length;
        if (length <= 0 || start + length > source!.length || size > MAX_ITEM_BYTES) complete = false;
        else parts.push(source!.subarray(start, start + length));
      }
      found.set(id, complete ? parts.length === 1 ? parts[0] : join(parts) : null);
    }
    cursor.at = next;
  }
  return found;
}

const startsTiff = (bytes: Uint8Array, at: number) => (bytes[at] === 0x49 && bytes[at + 1] === 0x49) || (bytes[at] === 0x4d && bytes[at + 1] === 0x4d);
/** EXIF items start with the distance to the TIFF header. Some writers leave the distance out or count it differently. */
function exifBlock(item: Uint8Array): Uint8Array | null {
  const start = item.length > 8 ? [4 + viewOf(item).getUint32(0), 4, 10, 0, 6].find((at) => at + 8 <= item.length && startsTiff(item, at)) : undefined;
  return start === undefined ? null : item.subarray(start);
}

export function heifMetadata(bytes: Uint8Array): HeifMetadata {
  const result: HeifMetadata = { exif: [], xmp: [], icc: null, damaged: false };
  // The version field comes before the boxes inside "meta".
  const meta = child(bytes, 'meta')?.subarray(4), items = child(meta, 'iinf'), locations = child(meta, 'iloc');
  // "prof" and "rICC" carry a colour profile. The other kinds only name a colour space.
  for (const { type, data } of boxes(child(child(meta, 'iprp'), 'ipco') ?? new Uint8Array(0))) if (type === 'colr' && /^(?:prof|rICC)/.test(latin1(data.subarray(0, 4)))) result.icc ??= data.subarray(4);
  if (!items) return result;
  try {
    const wanted = metadataItems(items);
    if (!wanted.size) return result;
    if (!locations || wanted.size > MAX_ITEMS) return { ...result, damaged: true };
    const found = locateItems(locations, wanted, bytes, child(meta, 'idat'));
    for (const [id, kind] of wanted) {
      const item = found.get(id), data = item && (kind === 'exif' ? exifBlock(item) : item);
      if (data) result[kind].push(data); else result.damaged = true;
    }
  } catch { result.damaged = true; }
  return result;
}
