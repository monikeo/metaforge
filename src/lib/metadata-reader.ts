import exifr from 'exifr';
import type { AiProvenanceReport, AiWorkflowInfo, MetaFile, PrivacyRiskReport } from './types';
import { analyzePrivacyRisks } from './privacy-rules';
import { isPromptKey, scanAiProvenance, type Region } from './ai-provenance';
import { bytesOf, encodeText, inflateBytes, join, latin1, utf8 } from './bytes';
import { heifMetadata } from './heif';
import { isExifSegment, isIccSegment, JPEG, jpegPacket, jpegSegments, jpegXmpPackets } from './jpeg';
import { buildMetaFile, checkImageSize } from './meta-file';
import { imageFormat, containerPackets, gifBlocks, isPngText, isRawProfileKey, MIRRORED_SNAPSHOT_FIELDS, nativeExifData, PNG_XMP_KEY, pngChunk, pngTextKey, readEmbeddedSnapshot, readNativeUserComment } from './metadata-writer';
import { readExif, tiffBlock, TYPE_SIZE, writeExif } from './tiff';
import { parseXmp } from './xmp';

/** Largest text, XMP packet and EXIF block that is read. Larger ones are reported as unreadable rather than skipped silently. */
const TEXT_LIMIT = 8 * 1024 * 1024, EXIF_LIMIT = 4 * 1024 * 1024;

/**
 * EXIF UserComment starts with an 8-byte character code. exifr returns the raw bytes as a string,
 * so UNICODE comments (used by Stable Diffusion WebUI for JPEG parameters) arrive as interleaved NUL bytes.
 */
export function decodeUserComment(value: unknown, littleEndian?: boolean): unknown {
  let bytes: number[];
  if (typeof value === 'string') {
    if (!/^(ASCII\0{3}|UNICODE\0|JIS\0{5}|\0{8})/.test(value)) return value;
    bytes = Array.from(value, (character) => character.charCodeAt(0) & 255);
  } else if (value instanceof Uint8Array || (Array.isArray(value) && value.every((item) => Number.isInteger(item)))) {
    bytes = Array.from(value as ArrayLike<number>);
  } else return value;
  const prefix = String.fromCharCode(...bytes.slice(0, 8));
  const body = bytes.slice(8);
  if (prefix === 'UNICODE\0') {
    if (body.length % 2) body.push(0);
    const view = new DataView(new Uint8Array(body).buffer);
    const latin = (little: boolean) => {
      const found: number[] = [];
      for (let at = 0; at < body.length; at += 2) { const unit = view.getUint16(at, little); if (unit && unit < 256) found.push(unit); }
      return found;
    };
    // The text follows the byte order of the TIFF header, as the EXIF spec intends, unless Latin text shows that it was written
    // the other way round. Common characters such as 一 (U+4E00), 最 (U+6700) and the wide space (U+3000) look like a single
    // letter or zero when their bytes are swapped, so only spaces, punctuation, other digits, or a majority count.
    const stored = !!littleEndian, other = latin(!stored);
    const swapped = other.length > latin(stored).length && (other.some((unit) => unit < 0x4e && unit !== 0x30) || other.length * 4 > body.length);
    const encoding = stored !== swapped ? 'utf-16le' : 'utf-16be';
    try { return new TextDecoder(encoding).decode(new Uint8Array(body)).replace(/\0+$/, ''); } catch { return value; }
  }
  if (prefix.startsWith('ASCII') || prefix === '\0'.repeat(8)) return new TextDecoder().decode(new Uint8Array(body)).replace(/\0+$/, '');
  return value;
}

/** UTF-16 text without a single zero byte (Chinese, Khmer) does not show its byte order, so it has to come from the EXIF block. */
const isUnicodeComment = (value: unknown) => typeof value === 'string' ? value.startsWith('UNICODE') : value instanceof Uint8Array && latin1(value.subarray(0, 7)) === 'UNICODE';

interface PngTextContent {
  /** Text by keyword. The values of a repeated keyword are joined, so none is hidden behind the last one. */
  text: Record<string, string>;
  /** Keywords whose text is damaged or too large to read. */
  unreadable: string[];
  /** XMP packets, and whether they were compressed (compressed packets cannot be searched in the file itself). */
  xmp: { xml: string; compressed: boolean }[];
}
async function readPngText(bytes: Uint8Array): Promise<PngTextContent> {
  const content: PngTextContent = { text: Object.create(null), unreadable: [], xmp: [] };
  for (const { type, data } of containerPackets(bytes)) {
    if (!isPngText(type)) continue;
    const key = pngTextKey(data), start = key.length + 1;
    if (!key) continue;
    try {
      let value: Uint8Array = data.subarray(start), compressed = type === 'zTXt';
      if (type === 'zTXt') value = data[start] === 0 ? data.subarray(start + 1) : new Uint8Array(0);
      if (type === 'iTXt') {
        // Compression flag, compression method, language tag, translated keyword, then the text.
        const languageEnd = data.indexOf(0, start + 2), translatedEnd = languageEnd < 0 ? -1 : data.indexOf(0, languageEnd + 1);
        if (translatedEnd < 0) continue;
        compressed = data[start] === 1;
        value = data.subarray(translatedEnd + 1);
      }
      if (compressed) value = await inflateBytes(value, TEXT_LIMIT);
      else if (value.length > TEXT_LIMIT) throw new Error('PNG text exceeds the reading limit.');
      if (key === PNG_XMP_KEY) { content.xmp.push({ xml: utf8(value), compressed }); continue; }
      const decoded = type === 'iTXt' || type === 'zTXt' ? utf8(value) : latin1(value);
      content.text[key] = key in content.text ? `${content.text[key]}\n${decoded}` : decoded;
    } catch { if (!content.unreadable.includes(key)) content.unreadable.push(key); }
  }
  return content;
}
export async function parsePngTextChunks(file: Blob): Promise<Record<string, string>> {
  const bytes = await bytesOf(file);
  return imageFormat(bytes) === 'image/png' ? (await readPngText(bytes)).text : {};
}
/** Decodes an ImageMagick "Raw profile type …" value: the profile name, its length, then hexadecimal bytes. */
export function decodeRawProfile(value: string): Uint8Array {
  const [, , ...lines] = value.trim().split('\n'), hex = lines.join('').replace(/[^0-9a-f]/gi, '');
  const digit = (index: number) => { const code = hex.charCodeAt(index); return code < 58 ? code - 48 : (code | 32) - 87; };
  return Uint8Array.from({ length: hex.length >> 1 }, (_, index) => (digit(index * 2) << 4) | digit(index * 2 + 1));
}

const EXIFR_OPTIONS = { tiff: true, icc: true, iptc: true, jfif: true, ihdr: true, exif: true, gps: true, makerNote: true, userComment: true, translateKeys: true, reviveValues: true, translateValues: false, sanitize: false, mergeOutput: false };
interface ExifrParser {
  chunk: { getUint16(offset: number): number; getUint32(offset: number): number; getUint8Array(offset: number, length: number): Uint8Array };
  parseMluc(offset: number): unknown;
  parseTag(offset: number, tag: number, block: string): unknown;
}
const exifrParser = (type: string) => (exifr as unknown as { segmentParsers: Map<string, { prototype: ExifrParser }> }).segmentParsers.get(type)!.prototype;
/*
 * exifr trusts the number of translated names in a colour profile, so a forged number would keep it busy for minutes and
 * fill the memory. Real profiles have about 40.
 */
const iccParser = exifrParser('icc'), readTranslations = iccParser.parseMluc;
iccParser.parseMluc = function (this: ExifrParser, offset: number) {
  const count = this.chunk.getUint32(offset + 8);
  if (count > 256 || (count > 1 && this.chunk.getUint32(offset + 12) < 12)) throw new Error('The colour profile is damaged.');
  return readTranslations.call(this, offset);
};
/*
 * Photoshop stores IPTC in TIFF files as a list of whole numbers. exifr expects bytes: a list made it give up on the whole
 * file, and it took a single number for the size of a block to create. The stored bytes are the same for every type, so
 * the three blocks inside a TIFF directory are always read as bytes.
 */
const EMBEDDED_BLOCKS = new Set([0x02bc /* XMP */, 0x83bb /* IPTC */, 0x8773 /* ICC */]), tiffParser = exifrParser('tiff'), readTag = tiffParser.parseTag;
tiffParser.parseTag = function (this: ExifrParser, offset: number, tag: number, block: string) {
  const size = block === 'ifd0' && EMBEDDED_BLOCKS.has(tag) ? (TYPE_SIZE[this.chunk.getUint16(offset + 2)] ?? 0) * this.chunk.getUint32(offset + 4) : 0;
  return size ? this.chunk.getUint8Array(size <= 4 ? offset + 8 : this.chunk.getUint32(offset + 8), size) : readTag.call(this, offset, tag, block);
};
interface ParsedBlocks { blocks: Record<string, any>; /** exifr lists its errors in the result instead of throwing them. */ failed: boolean }
async function parseBlocks(bytes: Uint8Array, options: object = { xmp: false }): Promise<ParsedBlocks> {
  const { errors, ...blocks } = await exifr.parse(bytes.slice().buffer as ArrayBuffer, { ...EXIFR_OPTIONS, ...options }) ?? {};
  return { blocks, failed: Boolean(errors?.length) };
}
/** Parses an EXIF block after checking every count and offset. Damaged entries are left out, because following them could take forever. */
async function parseExifBlock(data: Uint8Array): Promise<{ raw: Record<string, any>; damaged: boolean }> {
  if (data.length > EXIF_LIMIT) return { raw: {}, damaged: true };
  try {
    const exif = readExif(data);
    const { blocks, failed } = await parseBlocks(exif.damaged ? writeExif(exif) : tiffBlock(data));
    return { raw: blocks, damaged: exif.damaged || failed };
  } catch { return { raw: {}, damaged: true }; }
}
/** Wraps blocks in a minimal JPEG, so exifr reads them without walking the whole file. */
const wrapJpeg = (segments: Uint8Array[]) => join([new Uint8Array([255, 0xd8]), ...segments, new Uint8Array([255, JPEG.EOI])]);
/** A colour profile split into as many JPEG segments as it needs. */
const iccSegments = (profile: Uint8Array) => { const size = 60000, count = Math.ceil(profile.length / size); return Array.from({ length: count }, (_, index) => jpegPacket(JPEG.APP2, join([encodeText('ICC_PROFILE\0'), new Uint8Array([index + 1, count]), profile.subarray(index * size, (index + 1) * size)]))); };
const photoshopSegment = (data: Uint8Array) => jpegPacket(JPEG.APP13, latin1(data.subarray(0, 9)) === 'Photoshop' ? data : join([encodeText('Photoshop 3.0\0'), data]));

type RawMetadata = Record<string, any>;
/** Adds blocks and fields that are missing, so the native values of the file always win. */
function fillMissing(target: RawMetadata, source: RawMetadata): void {
  for (const [key, value] of Object.entries(source)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && !ArrayBuffer.isView(value) && !(value instanceof Date)) target[key] = { ...value, ...target[key] };
    else target[key] ??= value;
  }
}
/** Merges an XMP packet: camera fields join the EXIF block, and every other namespace joins one xmp block. */
function mergeXmp(raw: RawMetadata, xml: string): void {
  const { tiff = {}, exif = {}, mf: _snapshot, ...namespaces } = parseXmp(xml);
  fillMissing(raw, { ...(Object.keys(tiff).length ? { ifd0: tiff } : {}), ...(Object.keys(exif).length ? { exif } : {}) });
  for (const fields of Object.values(namespaces)) raw.xmp = { ...fields, ...raw.xmp };
}

export function detectAiWorkflow(metadata: any, pngChunks: Record<string, string> = {}): AiWorkflowInfo {
  metadata = { ...metadata, ...metadata?.exif, ...metadata?.xmp };
  if (metadata.UserComment !== undefined) metadata.UserComment = decodeUserComment(metadata.UserComment);
  if (metadata.userComment !== undefined) metadata.userComment = decodeUserComment(metadata.userComment);
  // Combine all searchable strings
  const combined = {
    ...metadata,
    ...pngChunks,
    parameters: pngChunks.parameters || metadata?.parameters || metadata?.UserComment || metadata?.userComment || metadata?.ImageDescription || '',
    prompt: pngChunks.prompt || metadata?.prompt || '',
    workflow: pngChunks.workflow || metadata?.workflow || ''
  };

  const serialized = JSON.stringify(combined, (_key, value) => ArrayBuffer.isView(value) ? undefined : value);

  // 1. ComfyUI Detection
  const hasComfyPrompt = JSON.stringify(combined.prompt).includes('class_type') && JSON.stringify(combined.prompt).includes('inputs');
  const hasComfyWorkflow = typeof combined.workflow === 'string' && combined.workflow.includes('"nodes"');
  if (hasComfyPrompt || hasComfyWorkflow) {
    let promptExtract = '';
    let seedExtract = '';
    let stepsExtract: number | undefined;
    let samplerExtract: string | undefined;

    try {
      const parsedPrompt = typeof combined.prompt === 'string' ? JSON.parse(combined.prompt) : combined.prompt;
      if (parsedPrompt && typeof parsedPrompt === 'object') {
        for (const nodeId of Object.keys(parsedPrompt)) {
          const node = parsedPrompt[nodeId];
          if (node?.class_type?.includes('CLIPTextEncode') && node?.inputs?.text) {
            promptExtract += (promptExtract ? ' | ' : '') + node.inputs.text;
          }
          if (node?.inputs?.seed !== undefined) {
            seedExtract = String(node.inputs.seed);
          }
          if (node?.inputs?.steps !== undefined) {
            stepsExtract = Number(node.inputs.steps);
          }
          if (node?.inputs?.sampler_name) {
            samplerExtract = String(node.inputs.sampler_name);
          }
        }
      }
    } catch {
      // fallback regex
    }

    return {
      detected: true,
      type: 'ComfyUI',
      rawWorkflow: combined.workflow ? (typeof combined.workflow === 'string' ? combined.workflow : JSON.stringify(combined.workflow)) : typeof combined.prompt === 'string' ? combined.prompt : JSON.stringify(combined.prompt),
      prompt: promptExtract || 'ComfyUI Graph Node Network Detected',
      seed: seedExtract,
      steps: stepsExtract,
      sampler: samplerExtract
    };
  }

  // 2. Stable Diffusion / Automatic1111 / WebUI / Forge Detection
  const paramsStr = typeof combined.parameters === 'string' ? combined.parameters : serialized;
  const isSD = paramsStr.includes('Steps:') && paramsStr.includes('Sampler:');
  if (isSD) {
    let prompt = '';
    let negativePrompt = '';
    let steps: number | undefined;
    let sampler: string | undefined;
    let cfg: number | undefined;
    let seed: string | undefined;
    let model: string | undefined;

    if (typeof combined.parameters === 'string') {
      const negMatch = combined.parameters.match(/Negative prompt:\s*([\s\S]*?)(?=Steps:|$)/i);
      if (negMatch) {
        negativePrompt = negMatch[1].trim();
        prompt = combined.parameters.substring(0, negMatch.index).trim();
      } else {
        const stepsIdx = combined.parameters.indexOf('Steps:');
        if (stepsIdx !== -1) {
          prompt = combined.parameters.substring(0, stepsIdx).trim();
        }
      }

      const stepsMatch = combined.parameters.match(/Steps:\s*(\d+)/i);
      if (stepsMatch) steps = parseInt(stepsMatch[1], 10);

      const samplerMatch = combined.parameters.match(/Sampler:\s*([^,\n]+)/i);
      if (samplerMatch) sampler = samplerMatch[1].trim();

      const cfgMatch = combined.parameters.match(/CFG scale:\s*([\d.]+)/i);
      if (cfgMatch) cfg = parseFloat(cfgMatch[1]);

      const seedMatch = combined.parameters.match(/Seed:\s*(\d+)/i);
      if (seedMatch) seed = seedMatch[1].trim();

      const modelMatch = combined.parameters.match(/Model:\s*([^,\n]+)/i);
      if (modelMatch) model = modelMatch[1].trim();
    }

    return {
      detected: true,
      type: 'Stable Diffusion',
      rawWorkflow: combined.parameters || serialized,
      prompt: prompt || 'Stable Diffusion Generation Parameters',
      negativePrompt,
      steps,
      sampler,
      cfg,
      seed,
      model
    };
  }

  // 3. Midjourney Detection
  if (serialized.includes('--v ') || serialized.includes('--ar ') || serialized.includes('Midjourney')) {
    return {
      detected: true,
      type: 'Midjourney',
      rawWorkflow: serialized,
      prompt: typeof combined.Description === 'string' ? combined.Description : undefined
    };
  }

  return {
    detected: false,
    type: 'None',
    rawWorkflow: null
  };
}

export interface MetadataScan {
  format: string;
  rawMetadata: MetaFile['rawMetadata'];
  aiWorkflow: AiWorkflowInfo;
  aiProvenance: AiProvenanceReport;
  privacyReport: PrivacyRiskReport;
}

/**
 * Reads and analyses an image's metadata without decoding the picture: AI labels, AI workflow, and privacy findings.
 * Runs in a worker for the app, and again on every cleaned file to verify what will be downloaded.
 */
export async function scanImageMetadata(file: Blob): Promise<MetadataScan> {
  const bytes = await bytesOf(file);
  if (!bytes.length) throw new Error('The image is empty.');
  const format = imageFormat(bytes), embedded = readEmbeddedSnapshot(bytes);
  const raw: RawMetadata = {}, unpacked: Region[] = [], xmpPackets: string[] = [];
  let warning = '', png: PngTextContent | null = null;
  const warn = (message: string) => { warning ||= message; };
  const UNREADABLE = 'Some metadata blocks could not be read. Sanitize the image before sharing it.';
  const addBlocks = async (data: Uint8Array, options?: object) => {
    const { blocks, failed } = await parseBlocks(data, options);
    if (failed) warn(UNREADABLE);
    fillMissing(raw, blocks);
    return blocks;
  };
  const addExif = async (data: Uint8Array) => {
    const parsed = await parseExifBlock(data);
    if (parsed.damaged) warn('Some EXIF entries are damaged and were skipped. Sanitize the image before sharing it.');
    fillMissing(raw, parsed.raw);
  };
  let native: Uint8Array | null = null;
  try {
    native = nativeExifData(bytes);
    if (native) await addExif(native);
    if (format === 'image/jpeg') {
      const segments = jpegSegments(bytes), blocks = segments.filter((segment) => (segment.marker === JPEG.APP0 || segment.marker === JPEG.APP13 || isIccSegment(segment)) && !segment.afterScan);
      if (blocks.length) await addBlocks(wrapJpeg(blocks.map(({ start, end }) => bytes.subarray(start, end))));
      // Readers only use the first EXIF block. Others can still give away a location or a serial number.
      for (const segment of segments) if (isExifSegment(segment) && segment.data !== native) await addExif(segment.data);
      xmpPackets.push(...jpegXmpPackets(bytes));
    } else if (format === 'image/png') {
      png = await readPngText(bytes);
      const head = containerPackets(bytes).filter((packet) => packet.type === 'IHDR' || packet.type === 'iCCP').map((packet) => packet.packet);
      await addBlocks(join([bytes.subarray(0, 8), ...head, pngChunk('IEND', new Uint8Array(0))])).catch(() => {});
      for (const { xml, compressed } of png.xmp) { xmpPackets.push(xml); if (compressed) unpacked.push({ location: 'PNG XMP chunk', data: encodeText(xml), kind: 'xmp' }); }
      for (const [key, value] of Object.entries(png.text)) {
        if (!isRawProfileKey(key)) continue;
        const profile = decodeRawProfile(value), start = latin1(profile.subarray(0, 28));
        unpacked.push({ location: `PNG “${key}”`, data: profile, kind: 'xmp' });
        if (/xmp$/i.test(key)) xmpPackets.push(utf8(profile));
        else if (start.startsWith('http://ns.adobe.com/xap/1.0/')) xmpPackets.push(utf8(profile.subarray(29)));
        else if (/(?:iptc|8bim)$/i.test(key)) { if (profile.length < 65000) await addBlocks(wrapJpeg([photoshopSegment(profile)])); }
        else await addExif(profile);
      }
    } else if (format === 'image/webp') {
      for (const packet of containerPackets(bytes)) if (packet.type === 'XMP ') xmpPackets.push(utf8(packet.data));
    } else if (format === 'image/gif') {
      // GIF XMP is stored as plain text in front of a 258-byte trailer.
      for (const block of gifBlocks(bytes)) if (block.app === 'XMP DataXMP') xmpPackets.push(utf8(block.packet.subarray(14, Math.max(14, block.packet.length - 258))));
    } else if (format === 'image/heic' || format === 'image/avif') {
      const { exif, xmp, icc, damaged } = heifMetadata(bytes);
      if (damaged) warn(UNREADABLE);
      for (const block of exif) await addExif(block);
      native = exif[0] ?? null;
      for (const packet of xmp) xmpPackets.push(utf8(packet));
      if (icc?.length) await addBlocks(wrapJpeg(iccSegments(icc)));
    } else {
      const { xmp } = await addBlocks(bytes, { xmp: { parse: false } });
      delete raw.xmp;
      if (xmp) xmpPackets.push(typeof xmp === 'string' ? xmp : utf8(xmp));
    }
  } catch { warn(UNREADABLE); }
  for (const xml of xmpPackets) {
    try { if (xml.length > TEXT_LIMIT) throw new Error('XMP exceeds the reading limit.'); mergeXmp(raw, xml); }
    catch { warn('Some XMP metadata could not be read. Sanitize the image before sharing it.'); }
  }
  if (png?.unreadable.length) warn('Some PNG text is damaged or too large to read. Sanitize the image before sharing it.');

  raw.exif = { ...raw.ifd0, ...raw.exif };
  delete raw.ifd0;
  const nativeComment = isUnicodeComment(raw.exif.UserComment) ? readNativeUserComment(native) : null;
  if (nativeComment) raw.exif.UserComment = decodeUserComment(nativeComment.binary, nativeComment.littleEndian);
  for (const block of [raw.exif, raw]) {
    for (const key of ['UserComment', 'userComment']) if (block?.[key] !== undefined) block[key] = decodeUserComment(block[key]);
  }
  if (nativeComment && raw.userComment !== undefined) raw.userComment = raw.exif.UserComment;
  const nativeMetadata = structuredClone(raw);
  if (embedded) {
    const { metadata, exifChanged, xmpChanged } = embedded;
    // Another tool rewrote the visible XMP fields after MetaForge saved them, so those native values win.
    if (xmpChanged) for (const [section, fields] of Object.entries(MIRRORED_SNAPSHOT_FIELDS)) for (const field of fields) delete metadata[section]?.[field];
    for (const key of Object.keys(metadata)) {
      if (exifChanged && (key === 'exif' || key === 'gps')) continue;
      raw[key] = { ...raw[key], ...metadata[key] };
    }
  }
  const pngChunks = png?.text ?? {};
  if (Object.keys(pngChunks).length) raw.pngChunks = pngChunks;
  if (png?.unreadable.length) raw.pngUnreadable = png.unreadable;

  const privacyReport = analyzePrivacyRisks(raw, nativeMetadata);
  if (warning) privacyReport.inspectionWarning = warning;
  // A keyword that only AI tools use counts even when its text cannot be read.
  const unread = (png?.unreadable ?? []).filter(isPromptKey).map((key) => [key, '(could not be read)']);
  return {
    format, rawMetadata: raw, privacyReport,
    aiWorkflow: detectAiWorkflow(raw, pngChunks),
    // AI labels and provenance: C2PA manifests, IPTC source types, prompts, generator names.
    aiProvenance: scanAiProvenance(bytes, unread.length ? { ...raw, pngChunks: { ...pngChunks, ...Object.fromEntries(unread) } } : raw, unpacked)
  };
}

/** Reads an image on the page. The app uses the same steps through its workers. */
export async function parseDeepMetadata(file: File): Promise<MetaFile> {
  checkImageSize(file);
  return buildMetaFile(file, await scanImageMetadata(file));
}
