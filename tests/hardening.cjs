/* Tests for private data that must not survive cleaning, edits that must not lose data, and files built to break the app. No network calls. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const zlib = require('node:zlib');
const ts = require('typescript');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8').replaceAll('import.meta.url', '__filename'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, filename);
global.FileReader = class { readAsDataURL(blob) { blob.arrayBuffer().then((buffer) => { this.result = `data:${blob.type};base64,${Buffer.from(buffer).toString('base64')}`; this.onload?.(); }).catch((error) => this.onerror?.(error)); } };
global.Image = class { set src(_value) { this.naturalWidth = 16; this.naturalHeight = 12; queueMicrotask(() => this.onload?.()); } };
const writer = require('../src/lib/metadata-writer.ts');
const reader = require('../src/lib/metadata-reader.ts');
const { removeAiMetadataFromBlob, cleaningProblem } = require('../src/lib/metadata-cleaner.ts');
const { useMetaForgeStore: store, renameFromTemplate, safeFilename, validatePreset } = require('../src/lib/store.ts');
const { cleanZipArchive, extractZipImages, zipReportCsv } = require('../src/lib/zip-cleaner.ts');
const { buildMetadataCsv } = require('../src/lib/catalog-export.ts');
const piexif = require('piexifjs');
const exifr = require('exifr');
const JSZip = require('jszip');

const tests = [], test = (name, run) => tests.push({ name, run });
const S = () => store.getState();
const jpg = fs.readFileSync(`${__dirname}/fixtures/image.jpg`), png = fs.readFileSync(`${__dirname}/fixtures/image.png`), webp = fs.readFileSync(`${__dirname}/fixtures/image.webp`);
const bytesOf = async (blob) => Buffer.from(await blob.arrayBuffer());
const blobOf = (bytes, type = 'image/jpeg') => new Blob([bytes], { type });
const parse = async (blob, name = 'x') => reader.parseDeepMetadata(new File([blob], name, { type: blob.type }));
const segment = (marker, data) => Buffer.concat([Buffer.from([255, marker, (data.length + 2) >> 8, (data.length + 2) & 255]), Buffer.from(data)]);
const jpegWith = (...segments) => blobOf(Buffer.concat([jpg.subarray(0, 2), ...segments, jpg.subarray(2)]));
const beforeEnd = (extra) => blobOf(Buffer.concat([jpg.subarray(0, -2), extra, jpg.subarray(-2)]));
const pngWith = (...chunks) => blobOf(Buffer.concat([png.subarray(0, -12), ...chunks.map((chunk) => Buffer.from(chunk)), png.subarray(-12)]), 'image/png');
const textChunk = (key, value) => writer.pngChunk('tEXt', Buffer.concat([Buffer.from(`${key}\0`), Buffer.from(value)]));
const xmp = (properties) => `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/" xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/" xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#" xmlns:GImage="http://ns.google.com/photos/1.0/image/">${properties}</rdf:Description></rdf:RDF></x:xmpmeta>`;
const xmpSegment = (properties) => segment(225, Buffer.concat([Buffer.from('http://ns.adobe.com/xap/1.0/\0'), Buffer.from(xmp(properties))]));
const AI_SOURCE = '<Iptc4xmpExt:DigitalSourceType>http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia</Iptc4xmpExt:DigitalSourceType>';

/** Builds a little-endian EXIF block from raw entries: [tag, type, bytes, forged count]. */
const SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1 };
const tiff = (main, detail = [], gps = []) => {
  const build = (entries, at) => {
    const table = Buffer.alloc(6 + entries.length * 12), extra = []; table.writeUInt16LE(entries.length); let next = at + table.length;
    entries.forEach(([tag, type, value, forged], index) => {
      const record = 2 + index * 12; table.writeUInt16LE(tag, record); table.writeUInt16LE(type, record + 2); table.writeUInt32LE(forged ?? value.length / SIZES[type], record + 4);
      if (value.length <= 4 && !forged) value.copy(table, record + 8); else { table.writeUInt32LE(next, record + 8); const padded = Buffer.concat([value, Buffer.alloc(value.length % 2)]); extra.push(padded); next += padded.length; }
    });
    return Buffer.concat([table, ...extra]);
  };
  const detailAt = Buffer.alloc(4), gpsAt = Buffer.alloc(4), entries = () => [...main, [0x8769, 4, detailAt], [0x8825, 4, gpsAt]];
  detailAt.writeUInt32LE(8 + build(entries(), 8).length); const second = build(detail, detailAt.readUInt32LE()); gpsAt.writeUInt32LE(detailAt.readUInt32LE() + second.length);
  return Buffer.concat([Buffer.from([0x49, 0x49, 42, 0, 8, 0, 0, 0]), build(entries(), 8), second, build(gps, gpsAt.readUInt32LE())]);
};
const ascii = (value) => Buffer.from(`${value}\0`), short = (value) => Buffer.from([value & 255, value >> 8]);
const degrees = (value) => { const out = Buffer.alloc(24); [Math.floor(value), Math.floor(value * 60 % 60), Math.round(value * 3600 % 60)].forEach((part, index) => { out.writeUInt32LE(part, index * 8); out.writeUInt32LE(1, index * 8 + 4); }); return out; };
const GPS = [[1, 2, ascii('S')], [2, 5, degrees(42.88)], [3, 2, ascii('E')], [4, 5, degrees(147.32)]];
const exifSegment = (block) => segment(225, Buffer.concat([Buffer.from('Exif\0\0'), block]));
const rawTags = async (blob) => exifr.parse(await bytesOf(blob), { tiff: true, exif: true, translateKeys: false, translateValues: false, reviveValues: false, mergeOutput: true });
const clean = async (blob, level, keepAttribution = true) => { const scan = await reader.scanImageMetadata(blob); return removeAiMetadataFromBlob(blob, scan.rawMetadata, { level, keepAttribution }); };
const verified = async (blob, level) => cleaningProblem(await reader.scanImageMetadata(blob), level) === null;
const stripGps = async (blob, name = 'gps.jpg') => { S().clearFiles(); await S().addFiles([new File([blob], name, { type: blob.type })]); assert.equal(await S().stripGps(S().files[0].id), true); return S().files[0]; };

// ---------------------------------------------------------------- Private data

test('Everything: no planted text survives in any JPEG, PNG or WebP metadata carrier', async () => {
  const mark = (place) => Buffer.from(`LEAK<${place}>`);
  const jfif = segment(224, Buffer.concat([Buffer.from('JFIF\0'), Buffer.from([1, 2, 1, 0, 72, 0, 72, 3, 1]), Buffer.from('LEAK<JFI>')]));
  const start = jpg[3] === 0xe0 ? 4 + jpg.readUInt16BE(4) : 2;
  const carriers = [jfif, segment(224, Buffer.concat([Buffer.from('JFXX\0\x10'), mark('jfxx')])), exifSegment(tiff([[0x010f, 2, ascii('LEAK<make>')], [0xc4a5, 7, mark('vendor tag')]], [[0x927c, 7, mark('maker note')]], GPS)),
    exifSegment(tiff([[0x010f, 2, ascii('LEAK<second exif>')]])), xmpSegment('<dc:title>LEAK&lt;xmp&gt;</dc:title><photoshop:City>LEAK city</photoshop:City>'),
    ...[1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15].map((app) => segment(224 + app, Buffer.concat([Buffer.from(app === 2 ? 'FPXR\0' : 'VENDOR\0'), mark(`app${app}`)]))),
    segment(226, Buffer.concat([Buffer.from('FPXR\0'), mark('flashpix')])), segment(238, Buffer.concat([Buffer.from('Adobe'), Buffer.alloc(7), mark('adobe')])), segment(254, mark('comment'))];
  const after = [segment(254, mark('late comment')), segment(225, Buffer.concat([Buffer.from('Exif\0\0'), mark('late exif')])), segment(230, mark('late app6'))];
  const source = blobOf(Buffer.concat([jpg.subarray(0, 2), ...carriers, jpg.subarray(start, -2), ...after, jpg.subarray(-2), mark('trailer')]));
  assert.equal((await bytesOf(source)).toString('latin1').match(/LEAK/g).length >= 24, true, 'the fixture carries every marker');
  for (const [name, run] of [['Everything', () => clean(source, 'all', false)], ['Strip all', () => writer.stripAllMetadataFromBlob(source)]]) assert.deepEqual((await bytesOf(await run())).toString('latin1').match(/LEAK[^\0]{0,20}/g) ?? [], [], name);
  const chunks = pngWith(textChunk('Comment', 'LEAK a'), writer.pngChunk('zTXt', Buffer.concat([Buffer.from('Author\0\0'), zlib.deflateSync(Buffer.from('LEAK b'))])), writer.pngChunk('eXIf', tiff([[0x010f, 2, ascii('LEAK c')]])), writer.pngChunk('tIME', Buffer.from('LEAK<d>')), writer.pngChunk('prVt', mark('private chunk')), writer.pngChunk('sPLT', Buffer.from('LEAK e\0')));
  assert.equal((await bytesOf(await clean(blobOf(Buffer.concat([await bytesOf(chunks), mark('trailer')]), 'image/png'), 'all', false))).includes('LEAK'), false, 'PNG');
  assert.deepEqual(writer.containerPackets(new Uint8Array(await bytesOf(await clean(chunks, 'all', false)))).map((packet) => packet.type).filter((type) => !['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'sRGB', 'cHRM', 'sBIT', 'iCCP'].includes(type)), [], 'only rendering chunks remain');
  const riff = (type, data) => { const out = Buffer.alloc(8 + data.length + data.length % 2); out.write(type); out.writeUInt32LE(data.length, 4); data.copy(out, 8); return out; };
  const container = Buffer.concat([webp, riff('EXIF', tiff([[0x010f, 2, ascii('LEAK w')]])), riff('XMP ', Buffer.from(xmp('<dc:title>LEAK x</dc:title>'))), riff('PRIV', mark('webp'))]); container.writeUInt32LE(container.length - 8, 4);
  assert.equal((await bytesOf(await clean(blobOf(container, 'image/webp'), 'all', false))).includes('LEAK'), false, 'WebP');
});
test('Location & device: serial numbers in vendor segments, previews and second EXIF blocks are removed, not just unreported', async () => {
  const preview = Buffer.from('PREVIEW-BASE64-'.repeat(8000));
  const source = jpegWith(exifSegment(tiff([[0x010f, 2, ascii('GoPro')]])), exifSegment(tiff([[0x010f, 2, ascii('GoPro')]], [[0xa431, 2, ascii('SN-SECOND')]])), segment(230, Buffer.from('GoPro\0CASN SN-VENDOR')), segment(236, Buffer.from('PictureInfo SN-OLYMPUS')),
    segment(237, Buffer.from('Photoshop 3.0\x008BIM\x04\x0c\0\0\0\0\0\x10SN-THUMB-PREVIEW')), segment(254, Buffer.from('SN-COMMENT')));
  assert.equal((await reader.scanImageMetadata(source)).privacyReport.hasDeviceSerial, true, 'the second EXIF block is inspected');
  const result = await clean(source, 'private'), bytes = await bytesOf(result);
  assert.deepEqual(bytes.toString('latin1').match(/SN-[A-Z]+/g) ?? [], []);assert.equal(await verified(result, 'private'), true);
  assert.equal((await parse(result)).rawMetadata.exif.Make, 'GoPro', 'camera data stays');
  const embedded = await clean(pngWith(writer.pngChunk('iTXt', Buffer.concat([Buffer.from('XML:com.adobe.xmp\0\0\0\0\0'), Buffer.from(xmp(`<GImage:Data>${preview}</GImage:Data><dc:title>Kept</dc:title><photoshop:City>Hobart</photoshop:City>`))]))), 'private');
  assert.equal((await bytesOf(embedded)).includes('PREVIEW-BASE64'), false, 'an embedded original photo is removed');assert.equal((await parse(embedded)).seoData.title, 'Kept');
});
test('Strip GPS also covers Content Credentials, ImageMagick profiles, vendor segments and extended XMP', async () => {
  const credentials = segment(235, Buffer.concat([Buffer.from('JP\0\x01\0\0\0\x01\0\0\0\x5ajumb', 'latin1'), Buffer.from('\0\0\0\x20jumdc2pa\0\x11\0\x10\x80\0\0\xaa\0\x38\x9b\x71\x03c2pa\0', 'latin1'), Buffer.from('stds.exif{"exif:GPSLatitude":"42,52.93S"}')]));
  const file = await stripGps(jpegWith(exifSegment(tiff([[0x010f, 2, ascii('Leica')]], [], GPS)), credentials, segment(230, Buffer.from('GoPro\0GPS5 42,52.93S'))));
  assert.equal((await bytesOf(file.modifiedBlob)).includes('42,52.93S'), false);assert.equal(file.rawMetadata.exif.Make, 'Leica');
  const block = tiff([[0x0131, 2, ascii('Lightroom')], [0x013b, 2, ascii('Ana')]], [], GPS);
  const profile = writer.pngChunk('zTXt', Buffer.concat([Buffer.from('Raw profile type exif\0\0'), zlib.deflateSync(Buffer.from(`\nexif\n${String(block.length).padStart(8)}\n${block.toString('hex').replace(/(.{72})/g, '$1\n')}\n`))]));
  const scan = await reader.scanImageMetadata(pngWith(profile));assert.equal(scan.privacyReport.hasGps, true, 'the hexadecimal EXIF block is read');assert.ok(Math.abs(scan.rawMetadata.gps.latitude + 42.88) < 0.001);
  const cleaned = await stripGps(pngWith(profile, textChunk('Title', 'Harbour')), 'im.png');assert.equal(cleaned.privacyReport.hasGps, false);
  assert.equal(cleaned.rawMetadata.pngChunks['Raw profile type exif'], undefined);assert.equal(cleaned.rawMetadata.pngChunks.Title, 'Harbour');assert.equal(cleaned.rawMetadata.exif.Artist, 'Ana', 'the rest of the profile is kept');
});
test('AI markers hidden in compressed XMP, hexadecimal profiles, repeated keywords and oversized text are found and removed', async () => {
  const hex = (name, text) => textChunk(`Raw profile type ${name}`, `\n${name}\n${text.length}\n${Buffer.from(text).toString('hex')}\n`);
  const cases = {
    'compressed XMP': [writer.pngChunk('iTXt', Buffer.concat([Buffer.from('XML:com.adobe.xmp\0\x01\0\0\0'), zlib.deflateSync(Buffer.from(xmp(AI_SOURCE)))]))],
    'XMP profile': [hex('xmp', xmp(AI_SOURCE))],
    'repeated keyword': [textChunk('Comment', 'a cat\nSteps: 20, Sampler: Euler'), textChunk('Comment', 'holiday')],
    'workflow over 2 MB': [textChunk('workflow', JSON.stringify({ nodes: [], pad: 'x'.repeat(2.2 * 1048576) }))],
    'unreadable workflow': [writer.pngChunk('zTXt', Buffer.from('workflow\0\0not compressed'))]
  };
  for (const [name, chunks] of Object.entries(cases)) {
    const source = pngWith(...chunks, textChunk('Title', 'Koi'));assert.notEqual((await reader.scanImageMetadata(source)).aiProvenance.status, 'CLEAN', `${name}: detected`);
    const result = await clean(source, 'ai'), after = await reader.scanImageMetadata(result);assert.equal(after.aiProvenance.status, 'CLEAN', `${name}: removed`);assert.equal(after.rawMetadata.pngChunks.Title, 'Koi', `${name}: other text kept`);
  }
  const unread = pngWith(writer.pngChunk('zTXt', Buffer.from('Notes\0\0not compressed')));
  const zip = new JSZip(); zip.file('a.png', await bytesOf(unread));
  const { report } = await cleanZipArchive(new Blob([await zip.generateAsync({ type: 'uint8array' })]), 'a.zip', { level: 'ai', keepAttribution: true, escalate: true, dropSystemFiles: true, dropAiSidecars: true });
  assert.equal(report.entries[0].outcome, 'cleaned', 'text that cannot be checked is not passed off as clean');assert.match(report.entries[0].note, /could not be read/);
  const late = beforeEnd(segment(254, Buffer.from('Generated with DALL-E 3')));assert.equal((await reader.scanImageMetadata(late)).aiProvenance.status, 'TRACES', 'comment after the image data');assert.equal((await bytesOf(await clean(late, 'ai'))).includes('DALL-E'), false);
});

// ---------------------------------------------------------------- Data that edits must keep

/** Builds a HEIC or AVIF container around metadata items. Real writers differ in versions, base offsets, split items and items kept inside the header. */
const u16 = (value) => { const out = Buffer.alloc(2); out.writeUInt16BE(value); return out; }, u32 = (value) => { const out = Buffer.alloc(4); out.writeUInt32BE(value); return out; };
const box = (type, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([u32(body.length + 8), Buffer.from(type), body]); };
const heif = (items, { brand = 'heic', version = 0, base = false, split = 1, inHeader = false } = {}) => {
  const id = (value) => version === 2 ? u32(value) : u16(value), full = (number) => Buffer.from([number, 0, 0, 0]);
  const infos = items.map(([kind], index) => box('infe', full(version === 2 ? 3 : 2), id(index + 1), u16(0), Buffer.from(kind === 'xmp' ? 'mime\0application/rdf+xml\0' : 'Exif\0')));
  const bodies = items.map(([kind, data]) => kind === 'xmp' ? Buffer.from(data) : Buffer.concat([u32(6), Buffer.from('Exif\0\0'), data])), head = box('ftyp', Buffer.from(`${brand}\0\0\0\0mif1${brand}`));
  const meta = (start) => {
    let at = start;
    const entries = bodies.map((body, index) => {
      const step = Math.ceil(body.length / split), origin = base ? at : 0, extents = Array.from({ length: split }, (_, part) => Buffer.concat([u32(at + part * step - origin), u32(Math.min(step, body.length - part * step))]));
      at += body.length;
      return Buffer.concat([id(index + 1), ...(version ? [u16(inHeader ? 1 : 0)] : []), u16(0), u32(origin), u16(split), ...extents]);
    });
    return box('meta', full(0), box('hdlr', full(0), Buffer.from('\0\0\0\0pict'), Buffer.alloc(13)), box('iinf', full(0), u16(items.length), ...infos), box('iloc', full(version), Buffer.from([0x44, 0x40]), version === 2 ? u32(items.length) : u16(items.length), ...entries), ...(inHeader ? [box('idat', ...bodies)] : []));
  };
  return blobOf(Buffer.concat([head, meta(inHeader ? 0 : head.length + meta(0).length + 8), ...(inHeader ? [] : [box('mdat', ...bodies)])]), `image/${brand}`);
};
test('AVIF and HEIC: location, author, serial numbers and AI labels are found in every layout', async () => {
  const camera = tiff([[0x010f, 2, ascii('Sony')], [0x013b, 2, ascii('Heif Artist')]], [[0xa431, 2, ascii('SN-HEIF')]], GPS), labels = xmp(`${AI_SOURCE}<dc:title>Heif title</dc:title>`);
  for (const layout of [{}, { base: true }, { version: 1, base: true, split: 3 }, { version: 2, split: 2 }, { version: 1, inHeader: true }, { brand: 'avif', base: true }]) {
    const scan = await reader.scanImageMetadata(heif([['exif', camera], ['xmp', labels]], layout)), name = JSON.stringify(layout);
    assert.equal(scan.privacyReport.hasGps, true, `location: ${name}`); assert.equal(scan.privacyReport.hasDeviceSerial, true, `serial number: ${name}`);
    assert.equal(scan.rawMetadata.exif.Artist, 'Heif Artist', name); assert.equal(scan.rawMetadata.xmp?.title, 'Heif title', name);
    assert.ok(scan.aiProvenance.signals.some((signal) => signal.kind === 'SOURCE_TYPE'), `AI label: ${name}`); assert.equal(scan.privacyReport.inspectionWarning, undefined, name);
  }
  const located = await reader.scanImageMetadata(heif([['xmp', xmp('<exif:GPSLatitude>42,52.8S</exif:GPSLatitude><exif:GPSLongitude>147,19.2E</exif:GPSLongitude>')]])); assert.equal(located.privacyReport.hasGps, true, 'location that is only in XMP');
  // Written by libheif, which uses base offsets.
  const real = await reader.scanImageMetadata(blobOf(fs.readFileSync(`${__dirname}/fixtures/image.avif`), 'image/avif')); assert.equal(real.rawMetadata.exif.Artist, 'Fixture Artist'); assert.equal(real.privacyReport.hasGps, true);
});
test('Metadata that cannot be read is reported instead of being called clean', async () => {
  const good = tiff([[0x010f, 2, ascii('Sony')]], [], GPS), bytes = await bytesOf(heif([['exif', good]])), outside = Buffer.from(bytes);
  outside.writeUInt32BE(0x7fffffff, bytes.indexOf('iloc') + 4 + 4 + 2 + 2 + 2 + 2 + 4 + 2);
  for (const [name, blob] of [['item outside the file', blobOf(outside, 'image/heic')], ['item that is not EXIF', heif([['exif', Buffer.from('not a camera block at all')]])], ['TIFF directory outside the file', blobOf(Buffer.concat([Buffer.from([0x49, 0x49, 42, 0, 255, 255, 0, 0]), Buffer.alloc(40)]), 'image/tiff')]]) {
    const scan = await reader.scanImageMetadata(blob).catch((error) => assert.fail(`${name}: ${error.message}`)); assert.match(scan.privacyReport.inspectionWarning ?? '', /could not be read|damaged/, name);
  }
  // Tables that claim millions of pieces, boxes without a size and boxes that contain themselves.
  const iloc = (count, piece) => box('iloc', Buffer.from([0, 0, 0, 0, 0, 0]), u16(65535), ...Array.from({ length: count }, () => piece)), info = box('iinf', Buffer.alloc(4), u16(1), box('infe', Buffer.from([2, 0, 0, 0]), u16(9), u16(0), Buffer.from('Exif\0')));
  for (const [name, body] of [['65,535 empty pieces per item', [info, iloc(60000, Buffer.concat([u16(9), u16(0), u16(65535)]))]], ['boxes of size zero', [info, Buffer.alloc(200000)]], ['no table', [info]]]) {
    const started = Date.now(); await reader.scanImageMetadata(blobOf(Buffer.concat([box('ftyp', Buffer.from('heic\0\0\0\0mif1heic')), box('meta', Buffer.alloc(4), ...body)]), 'image/heic'));
    assert.ok(Date.now() - started < 1000, `${name} took ${Date.now() - started} ms`);
  }
});
test('Editing one tag keeps time zones, vendor tags, byte order, MakerNote position and the image data', async () => {
  const note = Buffer.from('MAKERNOTE-DATA-'.repeat(20));
  const block = tiff([[0x010f, 2, ascii('Apple')], [0x0112, 3, short(6)], [0x4746, 3, short(5)], [0xc4a5, 7, Buffer.from('PrintIM-DATA')]], [[0x9003, 2, ascii('2026:08:14 19:42:10')], [0x9010, 2, ascii('+10:00')], [0x9011, 2, ascii('+10:00')], [0x927c, 7, note], [0xa460, 3, short(2)]], GPS);
  const source = jpegWith(exifSegment(block)), edited = await writer.writeMetadataToBlob(source, { exif: { Artist: 'Ana Ávila', Copyright: '© Ana' } }, [{ section: 'exif', key: 'Artist', value: 'Ana Ávila' }, { section: 'exif', key: 'Copyright', value: '© Ana' }]);
  const before = await rawTags(source), after = await rawTags(edited), bytes = await bytesOf(edited);
  for (const [tag, value] of Object.entries(before)) assert.deepEqual(after[tag], value, `tag 0x${Number(tag).toString(16)}`);
  assert.equal(after[0x013b], 'Ana Ávila');
  const position = (buffer) => { const at = buffer.indexOf('Exif\0\0') + 6; return buffer.indexOf(note, at) - at; };assert.equal(position(bytes), position(await bytesOf(source)), 'MakerNotes use offsets from the start of the block');
  assert.equal(bytes.subarray(bytes.indexOf('Exif\0\0') + 6).toString('latin1', 0, 2), 'II');
  assert.deepEqual(bytes.subarray(bytes.indexOf(Buffer.from([255, 218]))), (await bytesOf(source)).subarray((await bytesOf(source)).indexOf(Buffer.from([255, 218]))));
  assert.equal(piexif.load(bytes.toString('binary'))['0th'][piexif.ImageIFD.Orientation], 6, 'other EXIF readers accept the block');
  // An edit made by a second program, and an edit of the edit, must both stay readable.
  const twice = await writer.writeMetadataToBlob(edited, { exif: { Artist: 'B' } }, { section: 'exif', key: 'OffsetTimeOriginal', value: '+11:00' });assert.equal((await rawTags(twice))[0x9011], '+11:00');assert.equal((await rawTags(twice))[0xa460], 2);
});
test('XMP from other programs is decoded, and photos with extended XMP or long edit histories can still be edited', async () => {
  const lightroom = await parse(jpegWith(xmpSegment('<dc:title><rdf:Alt><rdf:li xml:lang="x-default">Tom &amp; Jerry &#x2014; &lt;007&gt;</rdf:li></rdf:Alt></dc:title><dc:subject><rdf:Bag><rdf:li>R&amp;D</rdf:li><rdf:li>1984</rdf:li></rdf:Bag></dc:subject>')));
  assert.equal(lightroom.seoData.title, 'Tom & Jerry — <007>');assert.deepEqual(lightroom.seoData.keywords, ['R&D', '1984']);
  const guid = 'A'.repeat(32), big = Buffer.from(xmp(`<GImage:Data>${'QUJD'.repeat(30000)}</GImage:Data>`)), parts = [];
  for (let offset = 0; offset < big.length; offset += 60000) { const head = Buffer.alloc(8); head.writeUInt32BE(big.length); head.writeUInt32BE(offset, 4); parts.push(segment(225, Buffer.concat([Buffer.from(`http://ns.adobe.com/xmp/extension/\0${guid}`), head, big.subarray(offset, offset + 60000)]))); }
  S().clearFiles();await S().addFiles([new File([jpegWith(xmpSegment('<dc:title>Portrait</dc:title>'), ...parts)], 'portrait.jpg', { type: 'image/jpeg' })]);
  assert.equal(await S().updateTag(S().files[0].id, 'iptc', 'Headline', 'New title'), true);
  const bytes = await bytesOf(S().files[0].modifiedBlob);assert.ok(bytes.includes(`HasExtendedXMP="${guid}"`), 'the link to the extended packet is kept');assert.ok(bytes.includes('QUJD'.repeat(1000)), 'the portrait data is kept');assert.equal(S().files[0].seoData.title, 'New title');
  const history = Array.from({ length: 300 }, (_, index) => `<rdf:li stEvt:action="saved" stEvt:instanceID="xmp.iid:${index}-1111-2222-3333-444455556666" stEvt:when="2026-08-14T19:42:10+10:00" stEvt:softwareAgent="Adobe Photoshop 25.0 (Windows)" stEvt:changed="/"/>`).join('');
  await S().addFiles([new File([jpegWith(xmpSegment(`<xmpMM:History><rdf:Seq>${history}</rdf:Seq></xmpMM:History><photoshop:City>Hobart</photoshop:City>`))], 'photoshop.jpg', { type: 'image/jpeg' })]);
  assert.equal(await S().updateTag(S().files[1].id, 'iptc', 'Headline', 'Edited'), true);assert.equal(S().files[1].rawMetadata.xmp.City, 'Hobart');
});
test('Presets leave blank fields alone, and names keep everything but the image extension', async () => {
  S().clearFiles();const tagged = await writer.writeMetadataToBlob(blobOf(jpg), { iptc: { Keywords: ['harbour', 'dawn'] }, exif: { Artist: 'Ana' } }, { section: 'exif', key: 'Artist', value: 'Ana' });
  await S().addFiles([new File([tagged], 'k.jpg', { type: 'image/jpeg' })]);
  S().createPreset({ name: 'Copyright only', category: 'Custom', description: '', tags: { copyright: '(c) Me', artist: ' ', keywords: [] }, stripGps: false, stripSerials: false });
  await S().applyPreset(S().presets.at(-1).id, [S().files[0].id]);assert.deepEqual(S().files[0].seoData.keywords, ['harbour', 'dawn']);assert.equal(S().files[0].rawMetadata.exif.Artist, 'Ana');assert.equal(S().files[0].rawMetadata.exif.Copyright, '(c) Me');
  assert.deepEqual(validatePreset({ name: 'Imported', category: 'Custom', stripGps: true, stripSerials: false, tags: { keywords: [' '], artist: '' } }).tags, {});
  assert.equal(safeFilename('Client shoot v1.2', 'image/jpeg'), 'Client shoot v1.2.jpg');assert.equal(safeFilename('IMG_1.JPEG', 'image/jpeg'), 'IMG_1.jpg');assert.equal(safeFilename('scan.tiff', 'image/png'), 'scan.png');
  assert.equal(safeFilename('invoice\u202Egpj.exe', 'image/jpeg'), 'invoicegpj.exe.jpg', 'direction marks cannot hide the real ending');assert.equal(safeFilename('con.v2', 'image/png'), 'image-con.v2.png');assert.equal(safeFilename('...', 'image/png'), 'image.png');
});
test('File names use the date of the computer, not the date in London', () => {
  const zone = process.env.TZ, file = { name: 'a.jpg', type: 'image/jpeg', seoData: {}, rawMetadata: {} };
  try {
    // One of these is on another date than UTC at any time of day.
    for (const TZ of ['Pacific/Kiritimati', 'Etc/GMT+12']) {
      process.env.TZ = TZ; const now = new Date(), expected = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
      assert.equal(renameFromTemplate(file, '{date}', 0), `${expected}.jpg`, TZ);
    }
  } finally { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; }
});
test('Actions with nothing to do say so', async () => {
  S().clearFiles();await S().addFiles([new File([png], 'plain.png', { type: 'image/png' })]);
  assert.equal(await S().stripAllGps(), true);assert.equal(S().toasts.at(-1).title, 'No GPS Found');
  S().clearFiles();S().exportAllMetadataJson();assert.equal(S().toasts.at(-1).title, 'Export Failed');assert.match(S().toasts.at(-1).description, /Import images/);
});
test('The first edit makes the image independent of the file on disk, and undo entries share its data', async () => {
  S().clearFiles();const body = Buffer.concat([jpg.subarray(0, 2), segment(254, Buffer.from('ORIGINAL')), jpg.subarray(2)]);let available = true;
  const file = new File([body], 'disk.jpg', { type: 'image/jpeg' }), read = file.arrayBuffer.bind(file);file.arrayBuffer = () => available ? read() : Promise.reject(new Error('NotReadableError'));
  await S().addFiles([file]);const id = S().files[0].id;assert.equal(await S().updateTag(id, 'iptc', 'Headline', 'One'), true);available = false;
  assert.equal(S().files[0].inMemory, true);assert.equal(await S().updateTag(id, 'iptc', 'Headline', 'Two'), true);
  await S().restoreHistory(id, S().files[0].history.at(-2).id);assert.ok((await bytesOf(S().files[0].modifiedBlob)).includes('ORIGINAL'), 'the original can be restored without the file');
});
test('Restoring a version keeps its inspection warning', async () => {
  S().clearFiles();await S().addFiles([new File([pngWith(writer.pngChunk('zTXt', Buffer.from('Comment\0\0not compressed')))], 'w.png', { type: 'image/png' })]);
  const id = S().files[0].id;assert.match(S().files[0].privacyReport.inspectionWarning, /could not|too large|damaged/);await S().stripAllMetadata(id);assert.equal(S().files[0].privacyReport.inspectionWarning, undefined);
  await S().restoreHistory(id, S().files[0].history[0].id);assert.match(S().files[0].privacyReport.inspectionWarning, /damaged/);
});
test('Imports can be cancelled, and keep the images that were already added', async () => {
  S().clearFiles();const Previous = global.Image;let seen = 0;
  global.Image = class { set src(_value) { this.naturalWidth = 16; this.naturalHeight = 12; if (++seen === 2) S().cancelBatch(); queueMicrotask(() => this.onload?.()); } };
  try { assert.equal(await S().addFiles(Array.from({ length: 6 }, (_, index) => new File([png], `${index}.png`, { type: 'image/png' }))), false); } finally { global.Image = Previous; }
  assert.deepEqual(S().files.map((file) => file.name), ['0.png', '1.png']);assert.equal(S().toasts.at(-1).title, 'Import Cancelled');assert.equal(S().isProcessing, false);assert.equal(S().isImporting, false);
});

// ---------------------------------------------------------------- Files built to break the app

test('Forged and runaway metadata is read in bounded time and stays cleanable', async () => {
  const xmpChunk = (body) => pngWith(writer.pngChunk('iTXt', Buffer.concat([Buffer.from('XML:com.adobe.xmp\0\0\0\0\0'), Buffer.from(body)])));
  const comment = [0x9286, 7, Buffer.concat([Buffer.from('UNICODE\0'), Buffer.from('hi')])];
  const cases = {
    'EXIF count of 200 million': jpegWith(exifSegment(tiff([[0x010f, 2, ascii('Evil')], [0x013b, 1, Buffer.alloc(8), 2e8]], [comment]))),
    'EXIF count of 4 billion': jpegWith(exifSegment(tiff([[0x010f, 2, ascii('Evil')], [0x013b, 3, Buffer.alloc(8), 4294967295]], [comment]))),
    'EXIF directory outside the block': jpegWith(exifSegment(Buffer.concat([Buffer.from([0x49, 0x49, 42, 0, 255, 255, 255, 127]), Buffer.alloc(20)]))),
    'unclosed snapshots': xmpChunk('<mf:Metadata>'.repeat(115000)), 'unclosed packets': xmpChunk(`<mf:Metadata>{}</mf:Metadata>${'<x:xmpmeta '.repeat(136000)}`),
    'deeply nested lists': xmpChunk(xmp(`<dc:subject><rdf:Bag>${'<rdf:li>'.repeat(180000)}`)), 'half a prompt, repeated': pngWith(textChunk('Comment', `${'Steps: 1, '.repeat(150000)} sampler: `)),
    'text that inflates to 60 MB': pngWith(writer.pngChunk('zTXt', Buffer.concat([Buffer.from('Comment\0\0'), zlib.deflateSync(Buffer.alloc(60 * 1048576, 65))])))
  };
  for (const [name, blob] of Object.entries(cases)) {
    const started = Date.now(), scan = await reader.scanImageMetadata(blob);
    for (const level of ['private', 'all']) assert.equal(await verified(await removeAiMetadataFromBlob(blob, scan.rawMetadata, { level, keepAttribution: true }), level), true, `${name}: ${level}`);
    assert.ok(Date.now() - started < 4000, `${name} took ${Date.now() - started} ms`);
  }
  const damaged = await reader.scanImageMetadata(cases['EXIF count of 200 million']);assert.equal(damaged.rawMetadata.exif.Make, 'Evil', 'intact tags are still read');assert.match(damaged.privacyReport.inspectionWarning, /damaged/);
});
test('Large binary camera data does not slow reading or cleaning', async () => {
  const notes = Buffer.alloc(60000, 7), photo = jpegWith(exifSegment(tiff([[0x010f, 2, ascii('Sony')]], [[0x927c, 7, notes], [0xa431, 2, ascii('SN-1')]], GPS)));
  // Counts the property names looked at, because a time limit would depend on the machine.
  const { entries } = Object; let looked = 0; Object.entries = (value) => { const list = entries(value); looked += list.length; return list; };
  let scan; try { scan = await reader.scanImageMetadata(photo); } finally { Object.entries = entries; }
  assert.equal(scan.privacyReport.hasGps, true); assert.equal(scan.privacyReport.hasDeviceSerial, true); assert.equal(scan.rawMetadata.exif.MakerNote.length, 60000);
  assert.ok(looked < 2000, `looked at ${looked} entries`);
});
test('Randomly damaged images never hang, and cleaning them either works or reports an error', async () => {
  let seed = 7;const random = (limit) => (seed = (seed * 48271) % 2147483647) % limit;
  const samples = [[await bytesOf(jpegWith(exifSegment(tiff([[0x010f, 2, ascii('Sony')]], [[0x9286, 7, Buffer.from('UNICODE\0a')]], GPS)), xmpSegment(`${AI_SOURCE}<dc:title>T</dc:title>`))), 'image/jpeg'], [await bytesOf(pngWith(textChunk('parameters', 'Steps: 2, Sampler: E'))), 'image/png'], [webp, 'image/webp'], [await bytesOf(heif([['exif', tiff([[0x010f, 2, ascii('Sony')]], [], GPS)], ['xmp', xmp(AI_SOURCE)]], { version: 1, base: true, split: 2 })), 'image/heic']];
  for (let round = 0; round < 240; round++) {
    const [source, type] = samples[round % samples.length], bytes = Buffer.from(source);for (let hit = 0; hit <= random(4); hit++) bytes[4 + random(bytes.length - 4)] = random(256);
    const blob = blobOf(random(5) ? bytes : bytes.subarray(0, 20 + random(bytes.length - 20)), type), started = Date.now();
    try { const scan = await reader.scanImageMetadata(blob);for (const level of ['ai', 'all']) await removeAiMetadataFromBlob(blob, scan.rawMetadata, { level, keepAttribution: true }); } catch (error) { assert.ok(error instanceof Error && error.message, `round ${round}`); }
    assert.ok(Date.now() - started < 2000, `round ${round} took ${Date.now() - started} ms`);
  }
});
test('Spreadsheet exports neutralize formulas at the start of a cell and after a semicolon', () => {
  const file = (title) => ({ name: 'a.jpg', type: '', size: 1, seoData: { title }, rawMetadata: {}, privacyReport: { hasGps: false, issues: [] }, aiWorkflow: {} });
  const cell = (title) => buildMetadataCsv([file(title)]).split('\r\n')[1].slice('a.jpg,,,,1,'.length);
  for (const text of ['=1+1', '+1', '-1+1', '@SUM(A1)', '\t=1', '\n=1', '\uFF1D1+1', ' =1']) assert.match(cell(text), /^"?'/, JSON.stringify(text));
  assert.ok(cell('x;=HYPERLINK("http://e")').startsWith(`"x;'=HYPER`));assert.ok(cell('a; -b;- c').startsWith("\"a; '-b;- c\""), 'a dash used as punctuation stays');assert.ok(cell('Lake at dawn').startsWith('Lake at dawn,'));
  assert.ok(zipReportCsv({ entries: [{ path: 'x;@SUM(1).jpg', outcome: 'clean', markers: [], before: 1 }] }).includes("x;'@SUM(1).jpg"));
});

// ---------------------------------------------------------------- ZIP archives

const OPTIONS = { level: 'ai', keepAttribution: true, escalate: true, dropSystemFiles: true, dropAiSidecars: true };
/** A ZIP written by hand, for names and records that JSZip would correct. */
const rawZip = (entries, prefix = Buffer.alloc(0)) => {
  const crc = (data) => zlib.crc32 ? zlib.crc32(data) : writer.crc32(data), local = [], central = [];let offset = prefix.length;
  for (const { name, data, stored = data, method = 0, flags = 0, size = data.length } of entries) {
    const shared = Buffer.alloc(26);shared.writeUInt16LE(20);shared.writeUInt16LE(flags, 2);shared.writeUInt16LE(method, 4);shared.writeUInt32LE(0x5d0e9d45, 6);shared.writeUInt32LE(crc(data), 10);shared.writeUInt32LE(stored.length, 14);shared.writeUInt32LE(size, 18);shared.writeUInt16LE(name.length, 22);
    local.push(Buffer.from('PK\x03\x04'), shared, name, stored);
    const end = Buffer.alloc(14);end.writeUInt32LE(offset - prefix.length, 10);central.push(Buffer.from('PK\x01\x02\x14\0', 'latin1'), shared, end, name);offset += 30 + name.length + stored.length;
  }
  const directory = Buffer.concat(central), tail = Buffer.alloc(22);tail.write('PK\x05\x06');tail.writeUInt16LE(entries.length, 8);tail.writeUInt16LE(entries.length, 10);tail.writeUInt32LE(directory.length, 12);tail.writeUInt32LE(offset - prefix.length, 16);
  return new Blob([Buffer.concat([prefix, ...local, directory, tail])]);
};
const open = async (blob) => JSZip.loadAsync(await bytesOf(blob), { checkCRC32: true });
test('ZIP cleaning keeps old file names, repeated paths and self-extracting archives, and copies other files unopened', async () => {
  const labeled = await bytesOf(jpegWith(segment(254, Buffer.from('Generated with DALL-E 3'))));
  const { blob, report } = await cleanZipArchive(rawZip([
    { name: Buffer.from([0x63, 0x61, 0x66, 0x82, 0x2e, 0x6a, 0x70, 0x67]), data: labeled }, { name: Buffer.from('a/x.png'), data: png }, { name: Buffer.from('a/./x.png'), data: labeled },
    { name: Buffer.from('clip.mov'), data: Buffer.alloc(3 * 1048576, 7) }
  ], Buffer.from('MZ self-extracting stub')), 'old.zip', OPTIONS, { limits: { otherBytes: 1048576 } });
  const out = await open(blob);assert.deepEqual(Object.keys(out.files).sort(), ['a/x-2.png', 'a/x.png', 'café.jpg', 'clip.mov'].sort());
  assert.equal((await out.file('café.jpg').async('nodebuffer')).includes('DALL-E'), false);assert.deepEqual(await out.file('a/x.png').async('nodebuffer'), png);assert.equal((await out.file('clip.mov').async('nodebuffer')).length, 3 * 1048576);
  assert.deepEqual(report.entries.map((entry) => entry.outcome), ['cleaned', 'clean', 'cleaned', 'kept']);
  const unusual = await cleanZipArchive(rawZip([{ name: Buffer.from('odd.bin'), data: Buffer.from('zstd'), method: 93 }]), 'odd.zip', OPTIONS);
  assert.equal(unusual.report.entries[0].outcome, 'kept', 'a compression method this app cannot read is copied as it is');assert.ok((await bytesOf(unusual.blob)).includes('zstd'));
});
test('ZIP entries keep their contents wherever they fall in the read-ahead blocks, stored or compressed', async () => {
  const zip = new JSZip(), expected = {}; let seed = 11; const noise = (length) => Buffer.from(Uint8Array.from({ length }, () => (seed = (seed * 48271) % 2147483647) & 255));
  [100, 3 * 1048576, 1048570, 7, 5 * 1048576, 0, 4 * 1048576, 65536, 9 * 1048576, 1].forEach((length, index) => { const name = `data/${index}.bin`, data = index % 2 ? noise(length) : Buffer.alloc(length, index); expected[name] = data; zip.file(name, data, { compression: index % 3 ? 'DEFLATE' : 'STORE' }); });
  const labelled = await bytesOf(jpegWith(xmpSegment(AI_SOURCE))), padded = Buffer.concat([labelled.subarray(0, -2), Buffer.alloc(5 * 1048576, 90), labelled.subarray(-2)]);
  for (const [name, data, compression] of [['a.jpg', labelled, 'STORE'], ['b.jpg', padded, 'STORE'], ['c.jpg', padded, 'DEFLATE'], ['d.jpg', labelled, 'DEFLATE']]) zip.file(name, data, { compression });
  const source = new Blob([await zip.generateAsync({ type: 'nodebuffer' })]), result = await cleanZipArchive(source, 'mixed.zip', { level: 'ai', keepAttribution: true, escalate: true, dropSystemFiles: true, dropAiSidecars: true });
  const out = await JSZip.loadAsync(await bytesOf(result.blob), { checkCRC32: true });
  for (const [name, data] of Object.entries(expected)) assert.ok(data.equals(await out.file(name).async('nodebuffer')), name);
  for (const name of ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg']) { const data = await out.file(name).async('nodebuffer'); assert.equal(data.includes('trainedAlgorithmicMedia'), false, name); assert.ok(data.length > (/[bc]/.test(name[0]) ? 5 * 1048576 : 100), name); }
  assert.equal(result.report.counts.cleaned, 4);
});
test('ZIP cleaning refuses damaged files one by one, and hostile archives as a whole', async () => {
  const flipped = Buffer.from(png);flipped[flipped.length - 20] ^= 255;
  const bomb = zlib.deflateRawSync(Buffer.concat([png, Buffer.alloc(8 * 1048576)]));
  const { report } = await cleanZipArchive(rawZip([{ name: Buffer.from('flipped.png'), data: png, stored: flipped }, { name: Buffer.from('bomb.png'), data: png, stored: bomb, method: 8, size: 90 }, { name: Buffer.from('ok.png'), data: png }]), 'x.zip', OPTIONS, { limits: { imageBytes: 1048576 } });
  assert.deepEqual(report.entries.map((entry) => entry.outcome), ['failed', 'failed', 'clean']);assert.match(report.entries[0].note, /checksum/);assert.match(report.entries[1].note, /Larger than 1 MB/);
  await assert.rejects(() => cleanZipArchive(rawZip([{ name: Buffer.from('bomb.png'), data: png, stored: bomb, method: 8, size: 90 }]), 'x.zip', OPTIONS, { limits: { totalBytes: 1048576 } }), /expands to more than 1 MB/);
  const many = await bytesOf(rawZip([{ name: Buffer.from('ok.png'), data: png }]));many.writeUInt16LE(65000, many.length - 12);await assert.rejects(() => cleanZipArchive(new Blob([many]), 'many.zip', OPTIONS, { limits: { entries: 100 } }), /more than 100 files/);
  await assert.rejects(() => cleanZipArchive(rawZip([{ name: Buffer.from('secret.png'), data: png, flags: 1 }]), 'locked.zip', OPTIONS), /password-protected/);
});
test('Comments in Chinese and Khmer are read in the byte order of the file, so AI prompts in them are found', async () => {
  // In UTF-16, one byte of 开, 一 and 最 is zero, as in Latin letters of the other byte order.
  for (const comment of ['夕阳下的城市', 'ភ្នំពេញ', '开始画一只最大的猫', '一只猫']) for (const swapped of [false, true]) {
    const text = Buffer.from(comment, 'utf16le'), block = tiff([[0x010f, 2, ascii('Sony')]], [[0x9286, 7, Buffer.concat([Buffer.from('UNICODE\0'), swapped ? text.swap16() : text])]]);
    const { exif } = (await reader.scanImageMetadata(jpegWith(exifSegment(block)))).rawMetadata;
    if (swapped) assert.notEqual(exif.UserComment, undefined); else assert.equal(exif.UserComment, comment, 'follows the little-endian file');
  }
  const swappedPrompt = Buffer.from('一只猫, 1girl, Steps: 20', 'utf16le').swap16(), mixed = await reader.scanImageMetadata(jpegWith(exifSegment(tiff([], [[0x9286, 7, Buffer.concat([Buffer.from('UNICODE\0'), swappedPrompt])]]))));
  assert.equal(mixed.rawMetadata.exif.UserComment, '一只猫, 1girl, Steps: 20', 'Latin text shows that the other byte order was used');
  const prompt = `夕阳下的城市，${'山川河流'.repeat(40)}\nNegative prompt: 模糊\nSteps: 20, Sampler: Euler a, Seed: 5`, source = jpegWith(exifSegment(tiff([], [[0x9286, 7, Buffer.concat([Buffer.from('UNICODE\0'), Buffer.from(prompt, 'utf16le')])]])));
  const scan = await reader.scanImageMetadata(source);assert.equal(scan.rawMetadata.exif.UserComment, prompt);assert.equal(scan.aiProvenance.status, 'TRACES');assert.equal(await verified(await clean(source, 'ai'), 'ai'), true);
});
test('A colour profile with a forged number of translations is reported, not followed', async () => {
  const profile = (count, size = 12) => {
    const icc = Buffer.alloc(400);icc.writeUInt32BE(400, 0);icc.write('acsp', 36);icc.writeUInt32BE(1, 128);icc.write('desc', 132);icc.writeUInt32BE(200, 136);icc.writeUInt32BE(60, 140);
    icc.write('mluc', 200);icc.writeUInt32BE(count, 208);icc.writeUInt32BE(size, 212);icc.write('enUS', 216);icc.writeUInt32BE(4, 220);icc.writeUInt32BE(28, 224);icc.write('\0P\0' + '3', 228);
    return jpegWith(segment(226, Buffer.concat([Buffer.from('ICC_PROFILE\0\x01\x01'), icc])));
  };
  const good = await reader.scanImageMetadata(profile(1));assert.equal(good.rawMetadata.icc.ProfileDescription, 'P3');assert.equal(good.privacyReport.inspectionWarning, undefined);
  for (const [count, size] of [[100000, 0], [100000, 12], [2, 4]]) assert.match((await reader.scanImageMetadata(profile(count, size))).privacyReport.inspectionWarning ?? '', /could not be read/, `${count} entries of ${size} bytes`);
});
test('IPTC that Photoshop stores as whole numbers in TIFF files is read, and a forged count is not followed', async () => {
  const iptc = Buffer.from([0x1c, 2, 105, 0, 5, ...Buffer.from('Hello'), 0x1c, 2, 80, 0, 3, ...Buffer.from('Ann')]);
  const photo = blobOf(tiff([[0x010f, 2, ascii('Cam')], [0x83bb, 4, iptc]], [], GPS), 'image/tiff');
  const scan = await reader.scanImageMetadata(photo);
  assert.equal(scan.privacyReport.inspectionWarning, undefined);
  assert.equal(scan.rawMetadata.iptc.Headline, 'Hello');assert.equal(scan.rawMetadata.iptc.Byline, 'Ann');assert.equal(scan.rawMetadata.exif.Make, 'Cam');assert.equal(scan.privacyReport.hasGps, true);
  // One number means four bytes of IPTC, and not a block of that many bytes.
  const started = Date.now(), forged = await reader.scanImageMetadata(blobOf(tiff([[0x010f, 2, ascii('Cam')], [0x83bb, 4, Buffer.from([0, 0, 0, 24])]]), 'image/tiff'));
  assert.equal(forged.rawMetadata.exif.Make, 'Cam');assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
});
test('XMP fields are read whatever their prefix is called, and a forged size of an XMP block is not followed', async () => {
  const labelled = await reader.scanImageMetadata(jpegWith(segment(225, Buffer.concat([Buffer.from('http://ns.adobe.com/xap/1.0/\0'), Buffer.from(xmp('<valueOf:City>Hobart</valueOf:City><dc:toString>Text</dc:toString>'))]))));
  assert.equal(labelled.rawMetadata.xmp.City, 'Hobart');assert.equal(labelled.rawMetadata.xmp.toString, 'Text');
  const started = Date.now(), forged = await reader.scanImageMetadata(blobOf(tiff([[0x010f, 2, ascii('Cam')], [0x02bc, 4, Buffer.from([0, 0, 0, 6])]]), 'image/tiff'));
  assert.equal(forged.rawMetadata.exif.Make, 'Cam');assert.equal(forged.privacyReport.inspectionWarning, undefined);assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
});
test('PNG text named like a built-in property opens and is cleaned like any other text', async () => {
  for (const key of ['constructor', '__proto__', 'hasOwnProperty', 'toString']) {
    const source = pngWith(textChunk(key, 'Made with Midjourney'), textChunk('Title', 'Kept')), scan = await reader.scanImageMetadata(source);
    assert.equal(scan.aiProvenance.status, 'TRACES', key);const result = await clean(source, 'ai');assert.equal(await verified(result, 'ai'), true);
    const text = await reader.parsePngTextChunks(result);assert.equal(Object.hasOwn(text, key), false, key);assert.equal(text.Title, 'Kept');
  }
  assert.equal((await reader.scanImageMetadata(jpegWith(xmpSegment('<Iptc4xmpExt:DigitalSourceType>constructor</Iptc4xmpExt:DigitalSourceType>')))).aiProvenance.status, 'CLEAN', 'an unknown source type is not an AI label');
});
test('Importing a ZIP stops at the free space in the queue', async () => {
  const zip = rawZip(Array.from({ length: 6 }, (_, index) => ({ name: Buffer.from(`${index}.png`), data: Buffer.concat([png, Buffer.alloc(1048576)]) })));
  const { files, skipped } = await extractZipImages(zip, 'a.zip', { maxFiles: 500, maxBytes: 2.5 * 1048576 });assert.equal(files.length, 2);assert.equal(skipped, 4);
});
test('Exported ZIPs open in other programs and keep names and contents', async () => {
  S().clearFiles();const saved = [], { ZipWriter } = require('../src/lib/zip-archive.ts'), finish = ZipWriter.prototype.finish;
  await S().addFiles([new File([png], 'é.png', { type: 'image/png' }), new File([png], 'é.png', { type: 'image/png' }), new File([jpg], 'b.jpg', { type: 'image/jpeg' })]);
  ZipWriter.prototype.finish = function () { const blob = finish.call(this); saved.push(blob); return blob; };try { await S().exportAllZip(); } finally { ZipWriter.prototype.finish = finish; }
  const out = await open(saved[0]);assert.deepEqual(Object.keys(out.files), ['metaforge_export/é.png', 'metaforge_export/é-2.png', 'metaforge_export/b.jpg']);
  assert.deepEqual(await out.file('metaforge_export/é-2.png').async('nodebuffer'), png);// ZIP times are local. JSZip reads them as UTC, so its parts are put back together here.
  const date = out.file('metaforge_export/b.jpg').date;assert.ok(Math.abs(new Date(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes()).getTime() - Date.now()) < 120000);
});

(async () => {
  const only = process.argv[2];let failures = 0, ran = 0;
  for (const { name, run } of tests) { if (only && !name.includes(only)) continue;ran++;try { await run();console.log(`PASS ${name}`); } catch (error) { failures++;console.error(`FAIL ${name}\n${error.stack.split('\n').slice(0, 14).join('\n')}`); } }
  console.log(`${ran - failures}/${ran} passed`);process.exit(failures ? 1 : 0);
})();
