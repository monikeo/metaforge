/*
 * Drives the real Windows app: its window, files dropped from disk, the right-click mode and the command line.
 *
 *   node tests/desktop-app.cjs [folder with MetaForge.exe and metaforge-cli.exe]
 *
 * Without a folder it takes the release build of scripts/desktop.cjs. The app runs with a storage folder of its own, and
 * the settings of an installed copy are put back afterwards. ONLY=<text> runs the checks whose name contains the text.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const JSZip = require('jszip');
const { chromium } = require('playwright');
const { env: native } = require('../scripts/native.cjs');
const { wait, until, powershell, answerDialog, appData } = require('./desktop-helpers.cjs');

const folder = path.resolve(process.argv[2] || path.join(native.CARGO_TARGET_DIR, 'release'));
const app = path.join(folder, 'MetaForge.exe'), cli = path.join(folder, 'metaforge-cli.exe');
const only = process.env.ONLY || '', port = 9333;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'metaforge-desktop-'));
const settings = path.join(appData, 'cleaning-options.json'), updates = path.join(appData, 'updates.json');

const jpg = fs.readFileSync(path.join(__dirname, 'fixtures', 'image.jpg'));
const comment = Buffer.from('Generated with DALL-E 3');
const labelled = Buffer.concat([jpg.subarray(0, 2), Buffer.from([255, 254, 0, comment.length + 2]), comment, jpg.subarray(2)]);
const isClean = (bytes) => !bytes.includes('DALL-E') && bytes.equals(jpg);
let folders = 0;
/** Writes files into a new folder and returns its path. */
const disk = (files) => {
  const root = path.join(work, `case ${++folders}`);
  for (const [name, data] of Object.entries(files)) { const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); }
  return root;
};
const zipOf = async (files) => { const zip = new JSZip(); for (const [name, data] of Object.entries(files)) zip.file(name, data); return zip.generateAsync({ type: 'nodebuffer' }); };
const list = (root) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/')).sort();

const checks = [];
const check = (name, run) => { if (name.includes(only)) checks.push([name, run]); };
const appChecks = [];
const inApp = (name, run) => { if (name.includes(only)) appChecks.push([name, run]); };

/* ---------------------------------------------------------------- Window */

inApp('window: every page opens, and nothing on it is blocked or fails', async ({ page, errors }) => {
  assert.equal(await page.evaluate(() => location.origin), 'http://tauri.localhost');
  for (const link of ['/about', '/tutorial', '/']) {
    await page.goto(`http://tauri.localhost${link}`); await page.waitForLoadState('load'); await page.waitForTimeout(500);
    assert.ok(await page.locator('h1').first().innerText());
    assert.ok(await page.evaluate(() => [...document.fonts].some((font) => font.status === 'loaded')), 'fonts are loaded');
  }
  assert.deepEqual(errors, []);
});

inApp('window: the page has no way to the disk, the shell or other servers', async ({ page }) => {
  const tried = await page.evaluate(async () => {
    const attempt = async (run) => { try { await run(); return 'allowed'; } catch (error) { return String(error?.message ?? error); } };
    const { invoke } = window.__TAURI_INTERNALS__;
    return {
      server: await attempt(() => fetch('https://example.com/')),
      gemini: await attempt(() => fetch('https://generativelanguage.googleapis.com/')),
      picture: await new Promise((resolve) => { const image = new Image(); image.onload = () => resolve('allowed'); image.onerror = () => resolve('blocked'); image.src = 'https://www.google.com/favicon.ico'; }),
      inline: await new Promise((resolve) => { const script = document.createElement('script'); script.textContent = 'window.injected = true'; document.head.append(script); setTimeout(() => resolve(window.injected ? 'allowed' : 'blocked'), 100); }),
      unknown: await attempt(() => invoke('clean', { job: 900, items: [4000], output: null, options: {}, onStep: '__CHANNEL__:1' })),
      window: await attempt(() => invoke('plugin:window|create', { options: { label: 'other', url: 'https://example.com' } })),
      event: await attempt(() => invoke('plugin:webview|create_webview_window', { options: { label: 'other' } })),
      path: await attempt(() => invoke('plugin:path|resolve_directory', { directory: 1 })),
      update: await attempt(() => invoke('plugin:updater|check'))
    };
  });
  assert.match(tried.unknown, /not known any more/);
  for (const [name, result] of Object.entries(tried)) assert.notEqual(result, 'allowed', name);
  // Another site cannot be opened in the window either.
  await page.evaluate(() => { location.href = 'https://example.com/'; }); await page.waitForTimeout(800);
  assert.equal(await page.evaluate(() => location.origin), 'http://tauri.localhost');
});

/** Chooses files from the disk in a file input. Playwright would send their contents instead, without a place on disk. */
const choose = async ({ page, session }, label, paths) => {
  await page.getByLabel(label).first().evaluate((input) => { window.chosenInput = input; });
  const { result } = await session.send('Runtime.evaluate', { expression: 'window.chosenInput' });
  await session.send('DOM.setFileInputFiles', { files: [paths].flat(), objectId: result.objectId });
};
const ON_DISK = 'Choose ZIP archives or photos';
/** Drops real files and folders from the disk on an element. */
const drop = async ({ page, session }, selector, paths) => {
  await page.locator(selector).scrollIntoViewIfNeeded();
  const box = await page.locator(selector).boundingBox(), x = box.x + box.width / 2, y = box.y + box.height / 2;
  const data = { items: [], files: paths, dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop']) await session.send('Input.dispatchDragEvent', { type, x, y, data });
};
const openCleaner = async (page) => { await page.goto('http://tauri.localhost/?view=ai-labels'); await page.getByRole('heading', { name: 'Clean files on this PC' }).waitFor(); };
const finished = (page, name) => page.locator('li', { has: page.getByText(name, { exact: true }) }).getByRole('button', { name: 'Show in folder' }).waitFor({ timeout: 30000 });

inApp('files: a chosen photo is cleaned next to the original', async (context) => {
  const { page } = context;
  await openCleaner(page);
  const root = disk({ 'Ünïcode фото 写真.jpg': labelled });
  await choose(context, ON_DISK, path.join(root, 'Ünïcode фото 写真.jpg'));
  await finished(page, 'Ünïcode фото 写真-clean.jpg');
  assert.deepEqual(list(root), ['Ünïcode фото 写真-clean.jpg', 'Ünïcode фото 写真.jpg']);
  assert.ok(isClean(fs.readFileSync(path.join(root, 'Ünïcode фото 写真-clean.jpg'))));
  assert.ok(fs.readFileSync(path.join(root, 'Ünïcode фото 写真.jpg')).equals(labelled), 'the original is unchanged');
});

inApp('files: a folder, a ZIP and photos dropped together become three results', async (context) => {
  const { page } = context;
  await openCleaner(page);
  const root = disk({ 'Holiday 2024/a.jpg': labelled, 'Holiday 2024/deep/er/b.jpg': jpg, 'Holiday 2024/notes.docx': 'text', 'set.zip': await zipOf({ 'x/1.jpg': labelled, 'readme.txt': 'hello' }), '1.jpg': labelled, '2.jpg': labelled });
  await drop(context, '[data-zip-dropzone]', ['Holiday 2024', 'set.zip', '1.jpg', '2.jpg'].map((name) => path.join(root, name)));
  for (const name of ['Holiday 2024-clean', 'set-clean.zip', 'Cleaned']) await finished(page, name);
  assert.deepEqual(list(root).filter((name) => /clean/i.test(name)), ['Cleaned/1.jpg', 'Cleaned/2.jpg', 'Holiday 2024-clean/a.jpg', 'Holiday 2024-clean/deep/er/b.jpg', 'Holiday 2024-clean/notes.docx', 'set-clean.zip']);
  assert.ok(isClean(fs.readFileSync(path.join(root, 'Holiday 2024-clean', 'a.jpg'))));
  const zip = await JSZip.loadAsync(fs.readFileSync(path.join(root, 'set-clean.zip')));
  assert.ok(isClean(await zip.file('x/1.jpg').async('nodebuffer')));
  await page.getByRole('button', { name: 'Show files in Holiday 2024-clean' }).click();
  await page.getByText('Had: ').first().waitFor();
});

inApp('files: 20,000 photos in one ZIP can be cancelled, and nothing is left behind', async (context) => {
  const { page } = context;
  await openCleaner(page);
  const zip = new JSZip(); for (let i = 0; i < 20000; i++) zip.file(`p/${i}.jpg`, labelled);
  const root = disk({ 'many.zip': await zip.generateAsync({ type: 'nodebuffer' }) });
  // Pressed by the page itself, as soon as the button is there. The job takes less than a second.
  await page.evaluate(() => { const timer = setInterval(() => { const button = [...document.querySelectorAll('#main-content button')].find((item) => item.textContent.trim() === 'Cancel'); if (button) { clearInterval(timer); button.click(); } }, 5); });
  await choose(context, ON_DISK, path.join(root, 'many.zip'));
  await page.getByText('Cleaning Cancelled').waitFor();
  assert.deepEqual(list(root), ['many.zip']);
  // And the next run is not affected.
  await choose(context, ON_DISK, path.join(root, 'many.zip'));
  await finished(page, 'many-clean.zip');
  await page.getByText('20000 cleaned').first().waitFor();
  assert.deepEqual(list(root), ['many-clean.zip', 'many.zip']);
});

inApp('files: one Cancel ends a whole queue, at any moment', async (context) => {
  const { page } = context;
  const content = await zipOf(Object.fromEntries(Array.from({ length: 300 }, (_, index) => [`p/${index}.jpg`, labelled])));
  const names = Array.from({ length: 30 }, (_, index) => `set ${index}.zip`), saved = [];
  // Before the native side knows the job, which is held back for that, and at moments when one job ends and the next starts.
  for (const [job, delay, isHeld] of [[1, 0, true], [2, 0, true], [1, 0], [1, 40], [1, 60], [2, 1], [2, 45], [2, 65], [3, 50], [3, 70]]) {
    await openCleaner(page);
    const root = disk(Object.fromEntries(names.map((name) => [name, content])));
    await page.evaluate(([job, delay, isHeld]) => {
      const { fetch } = window; let sent = 0;
      // On a fast PC, later jobs have already started at that moment, and a small one can end before Cancel reaches it. Only what was sent before may be saved.
      const press = () => {
        const before = sent; window.mayBeSaved = before; window.sentLater = () => sent - before;
        [...document.querySelectorAll('#main-content button')].find((item) => item.textContent.trim() === 'Cancel').click();
      };
      window.fetch = async (input, init) => {
        if (/\/clean$/.test(input.url ?? input) && ++sent === job) { setTimeout(press, delay); if (isHeld) await new Promise((resolve) => setTimeout(resolve, 80)); }
        return fetch(input, init);
      };
    }, [job, delay, isHeld]);
    await choose(context, ON_DISK, names.map((name) => path.join(root, name)));
    await page.getByText('Cleaning Cancelled').waitFor({ timeout: 8000 }).catch(() => { throw new Error(`Cancel ${delay} ms after the start of job ${job} was missed: ${list(root).length - names.length} copies`); });
    const copies = list(root).length - names.length; saved.push(copies);
    const { mayBeSaved, sentLater } = await page.evaluate(() => ({ mayBeSaved: window.mayBeSaved, sentLater: window.sentLater() }));
    assert.equal(sentLater, 0, 'no job starts after Cancel'); assert.ok(copies <= mayBeSaved, `${copies} copies, but only ${mayBeSaved} jobs had started before Cancel`);
    await wait(150); assert.equal(list(root).length - names.length, copies, 'nothing goes on in the background');
  }
  return `copies that were finished before: ${saved.join(', ')}`;
});

inApp('files: problems are explained in the list, and the rest is still cleaned', async (context) => {
  const { page } = context;
  await openCleaner(page);
  const root = disk({ 'good.jpg': labelled, 'broken.jpg': labelled.subarray(0, 60), 'nothing.zip': 'not a ZIP' });
  await choose(context, ON_DISK, ['good.jpg', 'broken.jpg'].map((name) => path.join(root, name)));
  await finished(page, 'Cleaned');
  await page.getByText('1 file could not be cleaned and is not in the result').first().waitFor();
  assert.deepEqual(list(path.join(root, 'Cleaned')), ['good.jpg']);
  await choose(context, ON_DISK, path.join(root, 'nothing.zip'));
  await page.getByText('nothing.zip Could Not Be Cleaned').waitFor();
});

inApp('files: pictures without a place on disk are skipped, and the others are cleaned', async ({ page, session }) => {
  await openCleaner(page);
  const root = disk({ 'real.jpg': labelled });
  // The same as dropping a file from Explorer together with a picture that a web page made.
  await page.evaluate(() => { const input = document.createElement('input'); input.type = 'file'; document.body.append(window.chosenInput = input); });
  const { result } = await session.send('Runtime.evaluate', { expression: 'window.chosenInput' });
  await session.send('DOM.setFileInputFiles', { files: [path.join(root, 'real.jpg')], objectId: result.objectId });
  const dropObjects = (real) => page.evaluate((withReal) => {
    const data = new DataTransfer(); data.items.add(new File(['made up'], 'made-up.jpg', { type: 'image/jpeg' }));
    if (withReal) data.items.add(window.chosenInput.files[0]);
    document.querySelector('[data-zip-dropzone]').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
  }, real);
  await dropObjects(false); await page.getByText('Nothing to Clean').waitFor();
  await dropObjects(true); await finished(page, 'real-clean.jpg');
  assert.deepEqual(list(root), ['real-clean.jpg', 'real.jpg']);
});

inApp('studio: images are read, cleaned and saved to the downloads folder', async ({ page, session }) => {
  await page.goto('http://tauri.localhost/');
  const root = disk({ 'studio.jpg': labelled }), downloads = path.join(work, 'downloads');
  fs.mkdirSync(downloads);
  await session.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads }).catch(() => session.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads }));
  await page.getByLabel('Choose image files').first().setInputFiles(path.join(root, 'studio.jpg'));
  await page.getByRole('button', { name: 'Privacy Shield' }).click(); await page.getByRole('button', { name: 'Strip All Metadata' }).click();
  await page.getByText('Metadata Removed').first().waitFor();
  await page.getByRole('button', { name: 'Download image', exact: true }).click();
  const file = await until('download', () => fs.readdirSync(downloads).find((name) => name.endsWith('.jpg')));
  assert.equal(fs.readFileSync(path.join(downloads, file)).includes('DALL-E'), false);
});

inApp('key: is kept by Windows, never by the page', async ({ page }) => {
  const saved = () => page.evaluate(() => window.__TAURI_INTERNALS__.invoke('has_key'));
  if (await saved()) return 'skipped, because a key is already saved on this PC';
  // Not a real key. It is made up here and deleted again below.
  const key = `test-key-${Date.now()}`;
  await page.goto('http://tauri.localhost/');
  const menu = page.getByRole('dialog', { name: 'Command menu' });
  const open = async () => { await until('the menu opens', async () => { await page.keyboard.press('Control+k'); return menu.waitFor({ timeout: 1000 }).then(() => true, () => false); }); await menu.getByRole('option', { name: /Gemini API Key/ }).first().click(); await page.getByLabel('Gemini API key').waitFor(); };
  try {
    await open(); await page.getByText('Windows Credential Manager').waitFor();
    await page.getByLabel('Gemini API key').fill(key); await page.getByRole('button', { name: 'Save Configuration' }).click();
    await until('the key is saved', saved);
    const visible = await page.evaluate(() => JSON.stringify({ ...localStorage }) + document.documentElement.outerHTML);
    assert.equal(visible.includes(key), false, 'the key is not in the page or its storage');
    await page.reload(); await page.waitForTimeout(800);
    await open(); assert.equal(await page.getByLabel('Gemini API key').inputValue(), '');
    await page.getByRole('button', { name: 'Clear Key' }).click();
    await until('the key is deleted', async () => !await saved());
  } finally { await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('save_key', { key: '' })); }
});

inApp('closing: asks first while images are loaded, and leaves nothing unfinished', async (context) => {
  const { page, pid } = context;
  await page.goto('http://tauri.localhost/');
  const root = disk({ 'open.jpg': jpg });
  await page.getByLabel('Choose image files').first().setInputFiles(path.join(root, 'open.jpg'));
  await page.getByRole('group', { name: 'open.jpg', exact: true }).first().waitFor(); await page.waitForTimeout(300);
  const close = () => powershell(`(Get-Process -Id ${pid}).CloseMainWindow()`);
  close(); assert.match(answerDialog(pid, 'Keep open'), /images in the list/);
  await wait(300); assert.equal(await page.evaluate(() => 1), 1, 'the window is still there');
  // Closing in the middle of several jobs.
  const zip = new JSZip(); for (let i = 0; i < 20000; i++) zip.file(`p/${i}.jpg`, labelled);
  const content = await zip.generateAsync({ type: 'nodebuffer' }), names = Array.from({ length: 12 }, (_, index) => `many ${index}.zip`);
  const many = disk(Object.fromEntries(names.map((name) => [name, content])));
  await openCleaner(page);
  await choose(context, ON_DISK, names.map((name) => path.join(many, name)));
  await page.locator('#main-content').getByRole('button', { name: 'Cancel' }).waitFor(); close();
  assert.match(answerDialog(pid, 'Close'), /any job that is running/);
  await until('the app ends', () => { try { process.kill(pid, 0); return false; } catch { return true; } });
  const finishedJobs = list(many).filter((name) => !names.includes(name));
  for (const name of finishedJobs) assert.match(name, /^many \d+-clean\.zip$/);
  if (finishedJobs.length) assert.equal(Object.keys((await JSZip.loadAsync(fs.readFileSync(path.join(many, finishedJobs.at(-1))))).files).filter((name) => name.endsWith('.jpg')).length, 20000);
  return `${finishedJobs.length} of ${names.length} archives were finished before closing`;
});

/* ---------------------------------------------------------------- Without a window */

check('right-click: several selected files become one job with one summary', async () => {
  const root = disk({ 'a.jpg': labelled, 'b.jpg': labelled, 'c.jpg': labelled, 'Set/d.jpg': labelled, 'Set/broken.jpg': labelled.subarray(0, 60) });
  const started = ['a.jpg', 'b.jpg', 'c.jpg', 'Set'].map((name) => spawn(app, ['--clean', path.join(root, name)], { stdio: 'ignore' }));
  const ended = started.map((child) => new Promise((resolve) => child.on('exit', resolve)));
  const alive = () => started.filter((child) => child.exitCode === null);
  await until('one process is left', () => alive().length === 1);
  const text = answerDialog(alive()[0].pid, 'Close');
  assert.match(text, /3 cleaned/); assert.match(text, /Set-clean/); assert.match(text, /1 left out/); assert.match(text, /broken\.jpg/); assert.match(text, /originals are unchanged/);
  await Promise.all(ended);
  assert.deepEqual(list(root).filter((name) => /clean/i.test(name)), ['Cleaned/a.jpg', 'Cleaned/b.jpg', 'Cleaned/c.jpg', 'Set-clean/d.jpg']);
});

check('right-click: uses the options that were chosen in the window', async () => {
  const kept = fs.existsSync(settings) ? fs.readFileSync(settings) : null;
  try {
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify({ level: 'all', keepAttribution: false }));
    const root = disk({ 'scan.tiff': fs.readFileSync(path.join(__dirname, 'fixtures', 'image.tiff')) });
    const child = spawn(app, ['--clean', path.join(root, 'scan.tiff')], { stdio: 'ignore' });
    assert.match(answerDialog(child.pid, 'Close'), /All metadata was removed/);
    assert.deepEqual(list(root), ['scan-clean.png', 'scan.tiff']);
    assert.equal(fs.readFileSync(path.join(root, 'scan-clean.png')).includes('Fixture Artist'), false);
  } finally { if (kept) fs.writeFileSync(settings, kept); else fs.rmSync(settings, { force: true }); }
});

check('command line: cleans, reports and explains itself', async () => {
  const run = (...args) => { const { status, stdout, stderr } = spawnSync(cli, args, { encoding: 'utf8' }); return { status, stdout, stderr }; };
  const root = disk({ 'in/a.jpg': labelled, 'in/b.jpg': jpg, 'set.zip': await zipOf({ '1.jpg': labelled }), 'bad.jpg': labelled.subarray(0, 60) });
  const cleaned = run('clean', path.join(root, 'in'), path.join(root, 'set.zip'), '--to', path.join(root, 'out'));
  assert.equal(cleaned.status, 0, cleaned.stderr); assert.match(cleaned.stdout, /1 cleaned, 1 already clean/);
  assert.deepEqual(list(path.join(root, 'out')), ['in-clean/a.jpg', 'in-clean/b.jpg', 'set-clean.zip']);
  const json = run('clean', path.join(root, 'in'), '--json', '--level', 'private');
  const { saved, report } = JSON.parse(json.stdout);
  assert.equal(saved, path.join(root, 'in-clean')); assert.equal(report.level, 'private'); assert.equal(report.counts.failed, 0); assert.equal(report.entries.length, 2);
  const scanned = run('scan', path.join(root, 'in', 'a.jpg'), path.join(root, 'in', 'b.jpg'), '--json').stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(scanned.map(({ scan }) => scan.aiProvenance.signals.length), [1, 0]);
  const failed = run('clean', path.join(root, 'bad.jpg')); assert.equal(failed.status, 1); assert.match(failed.stdout, /left out: bad\.jpg - Truncated JPEG packet\. Left out of the cleaned copy\./);
  for (const wrong of [['clean'], ['clean', 'x', '--level', 'most'], ['clean', path.join(root, 'missing.jpg')], ['clean', path.join(root, 'in'), '--unknown'], ['paint']]) assert.equal(run(...wrong).status, 2, wrong.join(' '));
  assert.match(run('--help').stdout, /metaforge-cli clean/);
  assert.equal(run('--version').stdout.trim(), `metaforge-cli ${require('../package.json').version}`);
});

(async () => {
  for (const file of [app, cli]) if (!fs.existsSync(file)) { console.error(`${file} does not exist. Run "npm run desktop:build" first.`); process.exit(2); }
  let failed = 0;
  const perform = async (name, run) => {
    const started = Date.now();
    try { const note = await run(); console.log(`PASS ${name}${note ? ` (${note})` : ''} [${((Date.now() - started) / 1000).toFixed(1)} s]`); }
    catch (error) { failed++; console.log(`FAIL ${name}\n${String(error?.stack ?? error).split('\n').slice(0, 12).join('\n')}`); }
  };
  const kept = [settings, updates].map((file) => [file, fs.existsSync(file) ? fs.readFileSync(file) : null]);
  let child;
  try {
    // This test is not about updates, so it does not have to contact GitHub.
    fs.mkdirSync(appData, { recursive: true }); fs.writeFileSync(updates, JSON.stringify({ automatic: false }));
    if (appChecks.length) {
      child = spawn(app, [], { stdio: 'ignore', env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: path.join(work, 'webview'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` } });
      const browser = await until('the window opens', () => chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null));
      const page = await until('the page loads', () => browser.contexts()[0]?.pages().find((item) => item.url().startsWith('http://tauri.localhost')));
      page.setDefaultTimeout(15000);
      page.on('dialog', (dialog) => { void dialog.accept(); });
      const errors = []; page.on('pageerror', (error) => errors.push(String(error))); page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
      const session = await page.context().newCDPSession(page);
      for (const [name, run] of appChecks) await perform(name, () => run({ page, session, errors, pid: child.pid }));
      await browser.close().catch(() => {});
    }
    for (const [name, run] of checks) await perform(name, run);
  } finally {
    if (child && child.exitCode === null) { child.kill(); await wait(800); }
    for (const [file, content] of kept) if (content) fs.writeFileSync(file, content); else fs.rmSync(file, { force: true });
    try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { console.log(`Could not delete ${work}`); }
  }
  console.log(`${appChecks.length + checks.length - failed} of ${appChecks.length + checks.length} checks passed`);
  process.exit(failed ? 1 : 0);
})();
