import { crc32, encodeText, heldBytes, join, releaseBytes } from './bytes';

/*
 * Reads and writes ZIP archives through Blobs. Entries are read one at a time from the source file, and unchanged entries
 * are copied into the new archive as slices of it, so a large archive never has to fit in memory.
 */

export interface ZipEntry {
  /** Path as stored, decoded to text. */
  name: string;
  dir: boolean;
  method: number;
  crc: number;
  compressedSize: number;
  /** Size the archive claims. The real size is only known after reading. */
  size: number;
  /** Last change in the packed DOS format, copied as it is so no time zone conversion can shift it. */
  time: number;
  encrypted: boolean;
  offset: number;
}
export interface ZipSource { blob: Blob; entries: ZipEntry[]; comment: string; window?: { start: number; bytes: Uint8Array } }

const LOCAL = 0x04034b50, CENTRAL = 0x02014b50, END = 0x06054b50, END64 = 0x06064b50, LOCATOR64 = 0x07064b50;
const UTF8_FLAG = 0x0800, STORE = 0, DEFLATE = 8, UNSET32 = 0xffffffff;
/** Names without the UTF-8 flag use this code page (older Windows and DOS tools). */
const CP437 = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
function decodeName(bytes: Uint8Array): string {
  // Many tools write UTF-8 without setting the flag, and CP437 text is almost never valid UTF-8 by chance.
  try { return strictUtf8.decode(bytes); }
  catch { return Array.from(bytes, (byte) => byte < 128 ? String.fromCharCode(byte) : CP437[byte - 128]).join(''); }
}
const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const readRange = async (blob: Blob, start: number, end: number) => new Uint8Array(await blob.slice(start, end).arrayBuffer());
/** Entries follow each other in the file, so reading ahead serves many small ones with a single read. */
const WINDOW = 4 * 1024 * 1024;
async function readAhead(source: ZipSource, start: number, end: number): Promise<Uint8Array> {
  end = Math.min(end, source.blob.size);
  const { window } = source;
  if (window && start >= window.start && end <= window.start + window.bytes.length) return window.bytes.subarray(start - window.start, end - window.start);
  if (end - start > WINDOW) return readRange(source.blob, start, end);
  const bytes = await readRange(source.blob, start, start + WINDOW);
  source.window = { start, bytes };
  return bytes.subarray(0, Math.max(0, end - start));
}

export class ZipFormatError extends Error {}
const damaged = () => new ZipFormatError('not a ZIP archive or is damaged');

/** Reads the directory of an archive. `maxEntries` is checked before the directory itself is read. */
export async function openZip(blob: Blob, maxEntries: number): Promise<ZipSource> {
  const tailStart = Math.max(0, blob.size - 65557), tail = await readRange(blob, tailStart, blob.size), tailView = viewOf(tail);
  let end = tail.length - 22;
  while (end >= 0 && !(tailView.getUint32(end, true) === END && end + 22 + tailView.getUint16(end + 20, true) <= tail.length)) end--;
  if (end < 0) throw damaged();
  let count = tailView.getUint16(end + 10, true), size = tailView.getUint32(end + 12, true), offset = tailView.getUint32(end + 16, true);
  let directoryEnd = tailStart + end;
  if (end >= 20 && tailView.getUint32(end - 20, true) === LOCATOR64) {
    const at = Number(tailView.getBigUint64(end - 12, true)), record = await readRange(blob, at, at + 56), view = viewOf(record);
    if (record.length < 56 || view.getUint32(0, true) !== END64) throw damaged();
    count = Number(view.getBigUint64(32, true)); size = Number(view.getBigUint64(40, true)); offset = Number(view.getBigUint64(48, true));
    directoryEnd = at;
  }
  if (count > maxEntries) throw new RangeError('too many entries');
  // Self-extracting archives put a program in front, which shifts every recorded position by the same amount.
  const shift = directoryEnd - size - offset;
  if (shift < 0 || size > blob.size) throw damaged();
  const directory = await readRange(blob, offset + shift, directoryEnd), view = viewOf(directory), entries: ZipEntry[] = [];
  for (let at = 0; entries.length < count;) {
    if (at + 46 > directory.length || view.getUint32(at, true) !== CENTRAL) throw damaged();
    const flags = view.getUint16(at + 8, true), nameLength = view.getUint16(at + 28, true), extraLength = view.getUint16(at + 30, true);
    const next = at + 46 + nameLength + extraLength + view.getUint16(at + 32, true);
    if (next > directory.length) throw damaged();
    const nameBytes = directory.subarray(at + 46, at + 46 + nameLength);
    let name = decodeName(nameBytes), compressedSize = view.getUint32(at + 20, true), entrySize = view.getUint32(at + 24, true), local = view.getUint32(at + 42, true);
    for (let extra = at + 46 + nameLength; extra + 4 <= at + 46 + nameLength + extraLength;) {
      const id = view.getUint16(extra, true), length = view.getUint16(extra + 2, true), body = extra + 4;
      if (body + length > directory.length) break;
      if (id === 0x0001) {
        let field = body;
        const wide = (value: number) => { if (value !== UNSET32 || field + 8 > body + length) return value; field += 8; return Number(view.getBigUint64(field - 8, true)); };
        entrySize = wide(entrySize); compressedSize = wide(compressedSize); local = wide(local);
      }
      // Info-ZIP Unicode path: the correct name next to one in a local code page.
      if (id === 0x7075 && length > 5 && view.getUint32(body + 1, true) === crc32(nameBytes)) name = decodeName(directory.subarray(body + 5, body + length));
      extra = body + length;
    }
    entries.push({
      name, dir: /[\\/]$/.test(name) || (view.getUint32(at + 38, true) & 0x10) !== 0 && entrySize === 0,
      method: view.getUint16(at + 10, true), time: view.getUint32(at + 12, true), crc: view.getUint32(at + 16, true),
      compressedSize, size: entrySize, encrypted: (flags & 1) !== 0, offset: local + shift
    });
    at = next;
  }
  const commentLength = tailView.getUint16(end + 20, true);
  return { blob, entries, comment: decodeName(tail.subarray(end + 22, end + 22 + commentLength)) };
}

/** Where the stored (possibly compressed) bytes of an entry start and end. */
async function entryRange(source: ZipSource, entry: ZipEntry): Promise<[number, number]> {
  const header = await readAhead(source, entry.offset, entry.offset + 30), view = viewOf(header);
  if (header.length < 30 || view.getUint32(0, true) !== LOCAL) throw new Error('The file is damaged (its header is missing).');
  const start = entry.offset + 30 + view.getUint16(26, true) + view.getUint16(28, true);
  if (start + entry.compressedSize > source.blob.size) throw new Error('The file is damaged (it is cut off).');
  return [start, start + entry.compressedSize];
}
/** The stored bytes of an entry, as a slice of the archive. */
export const entryData = async (source: ZipSource, entry: ZipEntry) => source.blob.slice(...await entryRange(source, entry));

/** Feeds compressed bytes in small pieces: a decompressor unpacks a whole piece at once, however large the result is. */
function pieces(bytes: Uint8Array): ReadableStream<Uint8Array<ArrayBuffer>> {
  let at = 0;
  return new ReadableStream({ pull(controller) {
    if (at < bytes.length) controller.enqueue(bytes.slice(at, at += 32 * 1024)); else controller.close();
  } }, { highWaterMark: 0 });
}
async function inflate(source: ZipSource, entry: ZipEntry, bytes = entry.compressedSize) {
  const [start, end] = await entryRange(source, entry), stop = Math.min(end, start + bytes);
  const data = stop - start <= WINDOW ? pieces(await readAhead(source, start, stop)) : source.blob.slice(start, stop).stream();
  return data.pipeThrough(new DecompressionStream('deflate-raw')).getReader();
}
/** The first bytes of an entry, enough to recognise its file type. Empty when the entry cannot be unpacked that far. */
export async function peekZipEntry(source: ZipSource, entry: ZipEntry): Promise<Uint8Array> {
  if (entry.method !== DEFLATE) {
    const [start, end] = await entryRange(source, entry);
    return entry.method === STORE ? readAhead(source, start, Math.min(end, start + 64)) : new Uint8Array(0);
  }
  const reader = await inflate(source, entry, 1024);
  try { return (await reader.read()).value ?? new Uint8Array(0); } catch { return new Uint8Array(0); }
  finally { await reader.cancel().catch(() => {}); }
}

/**
 * Unpacks an entry. `count` receives the size of every chunk as it arrives and throws when a limit is passed: sizes in the
 * directory can be forged, so a decompression bomb is stopped by what it produces and not by what it claims.
 */
export async function readZipEntry(source: ZipSource, entry: ZipEntry, count: (bytes: number) => void): Promise<Uint8Array> {
  const changed = () => new Error('The file is damaged (its checksum does not match).');
  if (entry.method === STORE) {
    count(entry.compressedSize);
    const bytes = (await readAhead(source, ...await entryRange(source, entry))).slice();
    if (crc32(bytes) !== entry.crc) throw changed();
    return bytes;
  }
  if (entry.method !== DEFLATE) throw new Error('The file uses a compression method this app does not support.');
  const reader = await inflate(source, entry), parts: Uint8Array[] = [];
  let crc = 0;
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try { chunk = await reader.read(); } catch { throw new Error('The file is damaged (it cannot be unpacked).'); }
      if (chunk.done) break;
      count(chunk.value.length);
      crc = crc32(chunk.value, crc);
      parts.push(chunk.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  if (crc !== entry.crc) throw changed();
  return join(parts);
}

const dosTime = (date: Date) => ((((Math.max(1980, date.getFullYear()) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()) << 16 | (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1)) >>> 0;
export const fromDosTime = (time: number) => new Date(((time >>> 25) & 127) + 1980, ((time >>> 21) & 15) - 1, (time >>> 16) & 31, (time >>> 11) & 31, (time >>> 5) & 63, (time & 31) * 2);

/** Builds an archive as a Blob of parts. Everything written is stored as given, so photos are not compressed twice. */
export class ZipWriter {
  private parts: BlobPart[] = [];
  private directory: Uint8Array[] = [];
  private size = 0;
  private count = 0;
  private record(name: string, time: number, method: number, crc: number, compressedSize: number, size: number, data: Blob | null): void {
    const encoded = encodeText(name), header = new Uint8Array(30 + encoded.length), local = viewOf(header);
    if (this.size + compressedSize > UNSET32 || this.count >= 65535) throw new Error('The archive is too large to write.');
    const shared = (view: DataView, at: number) => {
      view.setUint16(at, 20, true); view.setUint16(at + 2, UTF8_FLAG, true); view.setUint16(at + 4, method, true); view.setUint32(at + 6, time, true);
      view.setUint32(at + 10, crc, true); view.setUint32(at + 14, compressedSize, true); view.setUint32(at + 18, size, true); view.setUint16(at + 22, encoded.length, true);
    };
    local.setUint32(0, LOCAL, true); shared(local, 4); header.set(encoded, 30);
    const central = new Uint8Array(46 + encoded.length), view = viewOf(central);
    view.setUint32(0, CENTRAL, true); view.setUint16(4, 20, true); shared(view, 6);
    view.setUint32(38, name.endsWith('/') ? 0x10 : 0, true); view.setUint32(42, this.size, true); central.set(encoded, 46);
    this.directory.push(central);
    this.parts.push(header as Uint8Array<ArrayBuffer>);
    if (data) this.parts.push(data);
    this.size += header.length + compressedSize; this.count++;
  }
  folder(name: string, time = dosTime(new Date())): void { this.record(name.replace(/\/*$/, '/'), time, STORE, 0, 0, 0, null); }
  /** Adds new content. */
  async add(name: string, data: Blob, time = dosTime(new Date())): Promise<void> {
    const content = heldBytes(data);
    let crc = content ? crc32(content) : 0;
    if (!content) {
      const reader = data.stream().getReader();
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) crc = crc32(chunk.value, crc);
    }
    releaseBytes(data);
    this.record(name, time, STORE, crc, data.size, data.size, data);
  }
  /** Copies an entry of another archive without unpacking it. */
  async copy(name: string, source: ZipSource, entry: ZipEntry): Promise<void> {
    this.record(name, entry.time, entry.method, entry.crc, entry.compressedSize, entry.size, await entryData(source, entry));
  }
  finish(): Blob {
    const directory = join(this.directory), end = new Uint8Array(22), view = viewOf(end);
    view.setUint32(0, END, true); view.setUint16(8, this.count, true); view.setUint16(10, this.count, true);
    view.setUint32(12, directory.length, true); view.setUint32(16, this.size, true);
    return new Blob([...this.parts, directory as Uint8Array<ArrayBuffer>, end], { type: 'application/zip' });
  }
}
