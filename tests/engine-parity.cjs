/*
 * Runs the web engine (src/lib) and the native engine (engine/) on the same images and compares everything they report and
 * every byte they write. No network calls.
 *
 *   node tests/engine-parity.cjs [generated images] [damaged variants of each image] [seed]
 *
 * The files are the ones the other test suites use, collected while those suites run, images and ZIP archives with random
 * contents from tests/engine-samples.cjs, and damaged variants of all of them.
 */
const { spawn, spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), zlib = require('node:zlib');
const { buildDir, env } = require('../scripts/native.cjs');
const { sampler } = require('./engine-samples.cjs');

const [mode, ...parameters] = process.argv.slice(2);
const root = path.join(__dirname, '..'), work = path.join(buildDir, 'parity'), png = path.join(__dirname, 'fixtures/image.png');

/** Loads the TypeScript sources as the browser would run them. */
function loadWebEngine() {
  const ts = require('typescript');
  require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8').replaceAll('import.meta.url', '__filename'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, filename);
  // Browsers read "latin1" as windows-1252. Node.js may not.
  const Decoder = global.TextDecoder;
  const table = Array.from({ length: 256 }, (_, byte) => String.fromCharCode(byte));
  [...'€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ'].forEach((character, index) => { table[128 + index] = character; });
  global.TextDecoder = class extends Decoder {
    constructor(label, options) { super(label, options); this.single = label === 'latin1'; }
    decode(data) { return this.single ? Array.from(data ?? [], (byte) => table[byte]).join('') : super.decode(data); }
  };
  // exifr has a separate code path for Node.js.
  const versions = Object.getOwnPropertyDescriptor(process, 'versions');
  Object.defineProperty(process, 'versions', { ...versions, value: {} });
  require('exifr');
  Object.defineProperty(process, 'versions', versions);
}

// ---------------------------------------------------------------- Child: collect the images of a test suite

async function collect(suite, folder) {
  loadWebEngine();
  const reader = require('../src/lib/metadata-reader.ts'), scan = reader.scanImageMetadata;
  reader.scanImageMetadata = async (blob) => {
    const bytes = Buffer.from(await blob.arrayBuffer());
    if (bytes.length && bytes.length < 2e6) fs.writeFileSync(path.join(folder, `${crypto.createHash('sha1').update(bytes).digest('hex').slice(0, 16)}.bin`), bytes);
    return scan(blob);
  };
  const zip = require('../src/lib/zip-cleaner.ts'), clean = zip.cleanZipArchive;
  zip.cleanZipArchive = async (blob, name, options, callbacks) => {
    const bytes = Buffer.from(await blob.arrayBuffer());
    if (bytes.length < 2e6) fs.writeFileSync(path.join(folder, `${crypto.createHash('sha1').update(bytes).digest('hex').slice(0, 16)}.zip`), bytes);
    return clean(blob, name, options, callbacks);
  };
  process.argv.splice(2);
  require(`./${suite}.cjs`);
}

// ---------------------------------------------------------------- Child: run the web engine

const EDITS = [['strip-all', { kind: 'strip-all' }], ['social', { kind: 'social' }], ['remove-gps', { kind: 'remove-gps' }], ['remove-serials', { kind: 'remove-serials' }],
  ['ai', { kind: 'remove-ai', level: 'ai', keepAttribution: true }], ['private', { kind: 'remove-ai', level: 'private', keepAttribution: true }], ['private-anonymous', { kind: 'remove-ai', level: 'private', keepAttribution: false }],
  ['all', { kind: 'remove-ai', level: 'all', keepAttribution: true }], ['all-anonymous', { kind: 'remove-ai', level: 'all', keepAttribution: false }]];

const ZIP_OPTIONS = [{ level: 'ai', keepAttribution: true, escalate: true, dropSystemFiles: true, dropAiSidecars: true }, { level: 'private', keepAttribution: false, escalate: false, dropSystemFiles: false, dropAiSidecars: false }, { level: 'all', keepAttribution: false, escalate: true, dropSystemFiles: true, dropAiSidecars: true }];

function loadEdits() {
  loadWebEngine();
  // Stands in for the image decoder: every converted picture becomes the same PNG.
  const converted = new Blob([fs.readFileSync(png)], { type: 'image/png' }), context = new Proxy({}, { get: () => () => undefined });
  global.Image = class { set src(_value) { this.naturalWidth = 16; this.naturalHeight = 12; queueMicrotask(() => this.onload?.()); } };
  global.document = { createElement: () => ({ getContext: () => context, toBlob: (callback) => callback(converted) }) };
  return require('../src/lib/image-tasks.ts').runImageTask;
}
async function web(folder, part, parts) {
  const run = loadEdits();
  const { cleanZipArchive } = require('../src/lib/zip-cleaner.ts');
  const mine = (extension) => fs.readdirSync(folder).filter((name) => name.endsWith(extension)).filter((_, index) => index % parts === part);
  for (const name of mine('.zip')) for (const [index, options] of ZIP_OPTIONS.entries()) {
    let out;
    try {
      const { blob, report } = await cleanZipArchive(new Blob([fs.readFileSync(path.join(folder, name))]), name, options), bytes = Buffer.from(await blob.arrayBuffer());
      out = { crc: zlib.crc32(bytes), report };
    } catch (error) { out = { error: error.message }; }
    fs.writeFileSync(path.join(folder, `${name}-${index}.web.json`), JSON.stringify(out));
  }
  const files = mine('.bin');
  for (const name of files) {
    const blob = new Blob([fs.readFileSync(path.join(folder, name))]), out = {};
    try {
      out.scan = await run({ kind: 'scan', blob });
      out.edits = {};
      for (const [key, edit] of EDITS) {
        try {
          const { blob: edited, scan } = await run({ kind: 'edit', blob, raw: out.scan.rawMetadata, edit, own: false });
          const bytes = Buffer.from(await edited.arrayBuffer());
          out.edits[key] = { size: bytes.length, crc: zlib.crc32(bytes), scan };
        } catch (error) { out.edits[key] = { error: error.message }; }
      }
    } catch (error) { out.error = error.message; }
    fs.writeFileSync(path.join(folder, name.replace('.bin', '.web.json')), JSON.stringify(out));
  }
}

// ---------------------------------------------------------------- Damaged variants

/** The same variants on every run. */
function random(seed) {
  let state = seed >>> 0;
  return (limit) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return Math.floor((state / 2 ** 32) * limit); };
}
function damage(source, next) {
  const bytes = Buffer.from(source), area = Math.min(bytes.length, next(3) ? 1500 : bytes.length), at = next(area);
  switch (next(6)) {
    case 0: for (let count = 1 + next(4); count; count--) bytes[next(area)] = next(256); return bytes;
    case 1: bytes[at] = [0, 1, 127, 128, 255][next(5)]; return bytes;
    // Forged counts, sizes and offsets.
    case 2: { const value = [0, 1, 0x7fffffff, 0xffffffff, bytes.length, 0x01000000][next(6)]; if (at + 4 <= bytes.length) { if (next(2)) bytes.writeUInt32LE(value >>> 0, at); else bytes.writeUInt32BE(value >>> 0, at); } return bytes; }
    case 3: return bytes.subarray(0, 1 + next(bytes.length));
    case 4: { const size = 1 + next(40); return Buffer.concat([bytes.subarray(0, at), bytes.subarray(Math.min(bytes.length, at + size))]); }
    default: { const size = 1 + next(40); return Buffer.concat([bytes.subarray(0, at + size), bytes.subarray(at)]); }
  }
}

// ---------------------------------------------------------------- Comparison

const child = (...args) => new Promise((resolve, reject) => {
  const process_ = spawn(process.execPath, [__filename, ...args.map(String)], { cwd: root, env: { ...process.env, TZ: 'UTC' }, stdio: ['ignore', 'ignore', 'pipe'] });
  let problems = '';
  process_.stderr.on('data', (data) => { problems += data; });
  process_.on('exit', (code) => { if (code) reject(new Error(`${args.join(' ')} ended with ${code}\n${problems.slice(-1500)}`)); else resolve(); });
});
/** The first place where two results differ. */
function difference(a, b, at = '') {
  // Text that is cut inside an emoji ends with half a character, which only JavaScript can store.
  if (Object.is(a, b) || (typeof a === 'string' && a.toWellFormed() === b)) return null;
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) { const found = difference(a[key], b[key], `${at}.${key}`); if (found) return found; }
    // The order of fields matters where they are written into files again.
    return !at.includes('.rawMetadata') || Object.keys(a).join() === Object.keys(b).join() ? null : `${at}: order of ${Object.keys(a).join()} / ${Object.keys(b).join()}`;
  }
  const show = (value) => (JSON.stringify(value) ?? 'missing').slice(0, 160);
  return `${at}: web ${show(a)} / native ${show(b)}`;
}

async function main() {
  const generated = Number(mode ?? 400), variants = Number(parameters[0] ?? 1), next = random(Number(parameters[1] ?? 1)), started = Date.now();
  const build = spawnSync('cargo', ['build', '--release', '--example', 'parity', '--manifest-path', 'engine/Cargo.toml', '--quiet'], { cwd: root, env, stdio: 'inherit' });
  assert.equal(build.status, 0, 'the native engine builds');
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });
  // The suites end with an exit code of their own; a failing check there is reported by `npm test`.
  await Promise.all(['regression', 'hardening'].map((suite) => child('collect', suite, work).catch(() => undefined)));
  for (const name of fs.readdirSync(path.join(__dirname, 'fixtures'))) fs.copyFileSync(path.join(__dirname, 'fixtures', name), path.join(work, `${name}.bin`));
  const sample = sampler(next);
  for (let index = 0; index < generated; index++) fs.writeFileSync(path.join(work, `sample${index}.bin`), sample.image());
  for (let index = 0; index < generated / 4; index++) fs.writeFileSync(path.join(work, `sample${index}.zip`), sample.archive());
  const images = fs.readdirSync(work).sort();
  for (const name of images) {
    const source = fs.readFileSync(path.join(work, name));
    for (let index = 0; index < variants; index++) fs.writeFileSync(path.join(work, name.replace(/(?=\.\w+$)/, `-${index}`)), damage(source, next));
  }
  const parts = Math.max(1, Math.min(8, os.cpus().length - 2)), native = path.join(env.CARGO_TARGET_DIR, 'release/examples', process.platform === 'win32' ? 'parity.exe' : 'parity');
  await Promise.all([
    ...Array.from({ length: parts }, (_, part) => child('web', work, part, parts)),
    new Promise((resolve, reject) => { spawn(native, [work, png], { stdio: ['ignore', 'ignore', 'ignore'] }).on('exit', (code) => { if (code) reject(new Error(`The native engine ended with ${code}`)); else resolve(); }); })
  ]);
  const names = fs.readdirSync(work).filter((name) => name.endsWith('.bin')), problems = [];
  let edits = 0, refused = 0, slowest = [0, ''];
  for (const name of names) {
    const [webResult, nativeResult] = ['web', 'rust'].map((engine) => JSON.parse(fs.readFileSync(path.join(work, name.replace('.bin', `.${engine}.json`)), 'utf8')));
    if (nativeResult.milliseconds > slowest[0]) slowest = [nativeResult.milliseconds, name];
    delete nativeResult.milliseconds;
    if (webResult.error) refused++; else edits += EDITS.length;
    const found = difference(webResult, nativeResult);
    if (found) problems.push(`${name}${found}`);
  }
  const archives = fs.readdirSync(work).filter((name) => /\.zip-\d\.web\.json$/.test(name));
  let refusedArchives = 0, entries = 0;
  for (const name of archives) {
    const [webResult, nativeResult] = [name, name.replace('.web.', '.rust.')].map((file) => JSON.parse(fs.readFileSync(path.join(work, file), 'utf8')));
    if (webResult.error) refusedArchives++; else entries += webResult.report.entries.length;
    const found = difference(webResult, nativeResult);
    if (found) problems.push(`${name}${found}`);
  }
  // One example of each kind.
  const kinds = new Map(problems.map((problem) => [problem.replace(/^[^.]+|\d+|: web.*$/gs, ''), problem]));
  for (const problem of [...kinds.values()].slice(0, 40)) console.error(`DIFFERENT ${problem}`);
  console.log(`${names.length + archives.length - problems.length}/${names.length + archives.length} results are the same in both engines (${names.length} images with ${edits} edits, ${refused} refused by both, ${archives.length} runs on archives with ${entries} files, ${refusedArchives} refused by both, slowest file ${slowest[0]} ms: ${slowest[1]}) in ${Math.round((Date.now() - started) / 1000)} s`);
  process.exit(problems.length ? 1 : 0);
}

const run = mode === 'collect' ? collect(...parameters) : mode === 'web' ? web(parameters[0], Number(parameters[1]), Number(parameters[2])) : main();
run.catch((error) => { console.error(error); process.exit(1); });
