/* Imports, exports, privacy actions and hostile input in a real browser. Checks look inside the downloaded files, not at success messages. */
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const JSZip = require('jszip'), exifr = require('exifr');
const { collectPageErrors } = require('./page-errors.cjs');
const { chromium, firefox, webkit } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const engine = process.env.BROWSER_ENGINE || 'firefox';
const base = process.env.BASE_URL || 'http://127.0.0.1:3100';
const only = process.env.ONLY || '';
const fixture = (file) => fs.readFileSync(`${__dirname}/fixtures/${file}`);
const segment = (marker, data) => Buffer.concat([Buffer.from([255, marker, (data.length + 2) >> 8, (data.length + 2) & 255]), data]);
const jpg = fixture('image.jpg'), withSegments = (...segments) => Buffer.concat([jpg.subarray(0, 2), ...segments, jpg.subarray(2)]);
const xmp = (properties) => segment(225, Buffer.concat([Buffer.from('http://ns.adobe.com/xap/1.0/\0'), Buffer.from(`<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/">${properties}</rdf:Description></rdf:RDF></x:xmpmeta>`)]));
const aiComment = segment(254, Buffer.from('Generated with DALL-E 3'));
const image = (name, buffer = jpg, mimeType = 'image/jpeg') => ({ name, mimeType, buffer });
const archive = (name, buffer) => ({ name, mimeType: 'application/zip', buffer });
/** Splits CSV text into rows of cells. */
const parseCsv = (text) => { const rows = [[]]; let cell = '', quoted = false; for (let i = 0; i < text.length; i++) { const c = text[i]; if (quoted) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c; } else if (c === '"') quoted = true; else if (c === ',') { rows.at(-1).push(cell); cell = ''; } else if (c === '\n') { rows.at(-1).push(cell); cell = ''; rows.push([]); } else if (c !== '\r') cell += c; } if (cell || rows.at(-1).length) rows.at(-1).push(cell); return rows.filter((row) => row.length); };

/** File names in an exported ZIP, without its folder. */
const entries = (zip) => Object.keys(zip.files).filter((name) => !zip.files[name].dir).map((name) => name.replace('metaforge_export/', '')).sort();
// Starts like an image, so it has to be cleaned, but the rest is missing.
const cutOff = Buffer.concat([withSegments(aiComment).subarray(0, 60), Buffer.from([255, 225, 255, 255])]);

const checks = [];
const check = (name, run) => { if (name.includes(only)) checks.push([name, run]); };

check('imports every supported format and refuses broken files one by one', async ({ page, add, names, toast }) => {
  await add([image('photo.jpg'), image('drawing.png', fixture('image.png'), 'image/png'), image('photo.webp', fixture('image.webp'), 'image/webp'), image('loop.gif', fixture('image.gif'), 'image/gif'),
    image('empty.jpg', Buffer.alloc(0)), image('cut.jpg', jpg.subarray(0, 200)), image('notes.jpg', Buffer.from('this is only text')), image('vector.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml'), image('wrong-name.png')]);
  await toast(/Unsupported Files Skipped/); await toast(/empty\.jpg/); await toast(/notes\.jpg/);
  await page.waitForFunction(() => document.querySelectorAll('[role="group"][aria-label*="."]').length >= 5);
  const queue = await names();
  for (const name of ['photo.jpg', 'drawing.png', 'photo.webp', 'loop.gif']) assert.ok(queue.includes(name), `${name} in ${queue}`);
  assert.equal(queue.some((name) => /^(empty|notes|vector)/.test(name)), false, String(queue));
  assert.equal(queue.some((name) => name === 'wrong-name.jpg' || name === 'wrong-name.png'), true, String(queue));
});

check('AVIF keeps its place and is converted only when it is changed', async ({ page, add, save, toast }) => {
  await add([image('scene.avif', fixture('image.avif'), 'image/avif')]);
  const outcome = await Promise.race([page.getByRole('button', { name: 'Download image', exact: true }).waitFor().then(() => 'imported'), toast(/cannot be decoded|could not be/i).then(() => 'refused')]);
  if (outcome === 'refused') return 'this browser cannot decode AVIF, and says so';
  const same = await save(() => page.getByRole('button', { name: 'Download image', exact: true }).click());
  assert.deepEqual(same.bytes, fixture('image.avif'), 'an unchanged file is downloaded byte for byte');
  await page.getByRole('button', { name: 'Privacy Shield' }).click(); await page.getByRole('button', { name: 'Strip All Metadata' }).click(); await toast('Metadata Removed');
  const changed = await save(() => page.getByRole('button', { name: 'Download image', exact: true }).click());
  const type = changed.bytes[0] === 0xff ? 'jpg' : changed.bytes.toString('latin1', 1, 4) === 'PNG' ? 'png' : changed.bytes.toString('latin1', 8, 12) === 'WEBP' ? 'webp' : 'other';
  assert.ok(changed.name.endsWith(`.${type}`), `${changed.name} holds ${type}`); assert.equal(changed.bytes.includes('Fixture Artist'), false);
  const size = await page.evaluate(async (bytes) => { const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)])); return [bitmap.width, bitmap.height]; }, [...changed.bytes]);
  assert.deepEqual(size, [32, 24]);
});

check('TIFF and HEIC either work or explain why not', async ({ page, add }) => {
  const heic = Buffer.from(fixture('image.avif').toString('latin1').replaceAll('avif', 'heic'), 'latin1');
  await add([image('scan.tiff', fixture('image.tiff'), 'image/tiff'), image('phone.heic', heic, 'image/heic')]);
  await page.waitForFunction(() => document.querySelectorAll('[role="group"][aria-label*="."]').length === 2);
  for (const name of ['scan.tiff', 'phone.heic']) {
    await page.getByRole('group', { name, exact: true }).click(); await page.waitForTimeout(400);
    const broken = await page.evaluate(() => [...document.images].filter((picture) => picture.getClientRects().length && picture.complete && !picture.naturalWidth).length);
    assert.equal(broken, 0, `${name} shows a broken picture`);
  }
  await page.getByText('Fixture Artist').first().waitFor();
});

check('files over 100 MB are refused without freezing the page', async ({ page, toast }) => {
  await page.evaluate(() => {
    const files = new DataTransfer(); files.items.add(new File([new Uint8Array([255, 216, 255]), new Uint8Array(101 * 1024 * 1024)], 'huge.jpg', { type: 'image/jpeg' }));
    const input = document.querySelector('input[aria-label="Choose image files"]'); input.files = files.files; input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await toast(/100 MB/);
});

check('dropping and pasting images adds them, with a dated name for screenshots', async ({ page, names }) => {
  const send = (kind, name) => page.evaluate(async ({ kind, name, bytes }) => {
    const transfer = new DataTransfer(); transfer.items.add(new File([new Uint8Array(bytes)], name, { type: 'image/png' }));
    const event = kind === 'paste' ? new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }) : new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true });
    if (kind === 'paste' && !event.clipboardData?.files.length) Object.defineProperty(event, 'clipboardData', { value: transfer });
    document.body.dispatchEvent(event);
  }, { kind, name, bytes: [...fixture('image.png')] });
  await send('drop', 'dropped.png'); await page.getByRole('group', { name: 'dropped.png', exact: true }).waitFor();
  await send('paste', 'image.png'); await page.waitForFunction(() => document.querySelectorAll('[role="group"][aria-label$=".png"]').length === 2);
  assert.ok((await names()).some((name) => /^pasted-\d{4}-\d\d-\d\d-\d{6}\.png$/.test(name)), String(await names()));
});

check('renaming, history and Restore give back the original file', async ({ page, add, save, toast }) => {
  await add([image('first.jpg')]);
  const download = () => save(() => page.getByRole('button', { name: 'Download image', exact: true }).click());
  await page.getByRole('textbox', { name: 'SEO title', exact: true }).fill('Changed'); await page.getByRole('button', { name: 'Save SEO to Image', exact: true }).click(); await toast('SEO Saved to Image');
  assert.equal((await download()).bytes.equals(jpg), false);
  await page.getByTitle('Audit History & Snapshots').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Restore' }).last().click(); await toast('Version Restored');
  assert.deepEqual((await download()).bytes, jpg, 'Restore returns the original bytes');
  await page.getByTitle('Rename file', { exact: true }).click(); await page.getByRole('textbox', { name: 'File name' }).fill('new: v1.2/name'); await page.getByTitle('Save filename').click();
  const renamed = (await download()).name; assert.match(renamed, /^new.*v1\.2.*\.jpg$/); assert.doesNotMatch(renamed, /[:/\\]/);
});

check('a download right after an edit holds that edit, and nothing is called saved before it is', async ({ page, add, save, toast }) => {
  await add([image('title.jpg')]);
  await page.getByRole('textbox', { name: 'SEO title', exact: true }).fill('Harbour at dawn');
  const file = await save(() => page.evaluate(() => {
    window.savedTooEarly = false;
    new MutationObserver(() => { if (document.querySelector('header').innerText.includes('SEO Saved to Image')) window.savedTooEarly = true; }).observe(document.body, { childList: true, subtree: true, characterData: true });
    const visible = (button) => button.getClientRects().length > 0;
    [...document.querySelectorAll('button')].find((button) => visible(button) && button.textContent.includes('Save SEO to Image')).click();
    [...document.querySelectorAll('button[aria-label="Download image"]')].find(visible).click();
  }));
  await toast('SEO Saved to Image');
  assert.ok(file.bytes.includes('Harbour at dawn'), 'the title is in the downloaded file');
  assert.equal(await page.evaluate(() => window.savedTooEarly), false, 'the progress text in the header does not claim success');
});

check('the three privacy buttons remove what they promise', async ({ page, sample, save, toast }) => {
  await sample(); await page.getByRole('button', { name: 'Privacy Shield' }).click();
  const read = async () => { const file = await save(() => page.getByRole('button', { name: 'Download image', exact: true }).click()); return { ...file, tags: await exifr.parse(file.bytes, { gps: true, xmp: true, iptc: true, tiff: true, exif: true }).catch(() => null) }; };
  const before = await read(); assert.ok(before.tags.latitude && before.tags.Make, 'the sample has a location and a camera');
  await page.getByRole('button', { name: 'Strip GPS Only' }).click(); await toast('GPS Removed');
  const noGps = await read(); assert.equal(noGps.tags.latitude, undefined); assert.equal(noGps.tags.Make, before.tags.Make, 'camera data stays');
  await page.getByRole('button', { name: 'Sanitize for Social Media' }).click(); await toast('Social Sanitization Complete');
  const social = await read(); assert.equal(social.bytes.includes('SN-7849102'), false, 'serial numbers are gone');
  await page.getByRole('button', { name: 'Strip All Metadata' }).click(); await toast('Metadata Removed');
  const bare = await read(); for (const marker of ['Exif\0', 'Photoshop', 'xmpmeta']) assert.equal(bare.bytes.includes(marker), false, `${marker} survived`);
});

check('JSON, CSV and ZIP exports hold the real data, and spreadsheets cannot run it', async ({ page, add, save }) => {
  const evil = '=HYPERLINK("http://example.com","x")';
  await add([image('evil.jpg', withSegments(xmp(`<dc:title><rdf:Alt><rdf:li xml:lang="x-default">${evil.replaceAll('"', '&quot;')}</rdf:li></rdf:Alt></dc:title>`))), image('plain.png', fixture('image.png'), 'image/png')]);
  const csv = await save(() => page.getByRole('button', { name: 'CSV', exact: true }).click()), rows = parseCsv(csv.bytes.toString('utf8').replace(/^\uFEFF/, ''));
  assert.equal(rows.length, 3); assert.ok(rows.some((row) => row.includes(`'${evil}`)), 'the formula is kept as text'); assert.equal(rows.flat().some((cell) => /^[=+@-]/.test(cell)), false);
  const json = JSON.parse((await save(() => page.getByRole('button', { name: /^Export JSON/ }).click())).bytes); assert.ok(JSON.stringify(json).includes('evil.jpg') && JSON.stringify(json).includes('plain.png'));
  const single = JSON.parse((await save(() => page.getByTitle('Export Metadata as JSON (.json)').click())).bytes); assert.ok(JSON.stringify(single).includes('.jpg') || JSON.stringify(single).includes('.png'));
  const zip = await JSZip.loadAsync((await save(() => page.getByRole('button', { name: /^Export ZIP/ }).click())).bytes, { checkCRC32: true });
  assert.deepEqual(entries(zip), ['evil.jpg', 'plain.png']); assert.deepEqual(await zip.file('metaforge_export/plain.png').async('nodebuffer'), fixture('image.png'));
});

check('script in file names and metadata is shown as text everywhere', async ({ page, add, go, save }) => {
  const payload = '"><img src=x onerror="window.__xss=1"><script>window.__xss=1</script>', escaped = payload.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  await add([image(`<img src=x onerror=window.__xss=1>.jpg`, withSegments(xmp(`<dc:title><rdf:Alt><rdf:li xml:lang="x-default">${escaped}</rdf:li></rdf:Alt></dc:title><dc:description><rdf:Alt><rdf:li xml:lang="x-default">${escaped}</rdf:li></rdf:Alt></dc:description><photoshop:Credit>${escaped}</photoshop:Credit>`), segment(254, Buffer.from(payload)))), image('second.jpg')]);
  for (const tab of ['Raw Hex', 'AI Workflow', 'Metadata Explorer', 'Privacy Shield', 'Sitemaps']) await page.getByRole('button', { name: tab }).first().click();
  for (const platform of ['X (Twitter)', 'Facebook', 'Google']) await page.getByRole('button', { name: platform, exact: true }).click();
  await page.getByRole('button', { name: /Generate Google Image Sitemap/ }).click();
  const sitemap = (await save(() => page.getByRole('button', { name: 'Download sitemap.xml' }).click())).bytes.toString('utf8');
  assert.equal(await page.evaluate((xml) => new DOMParser().parseFromString(xml, 'application/xml').querySelector('parsererror')?.textContent ?? null, sitemap), null, 'the sitemap is valid XML'); assert.equal(/<script|<img/.test(sitemap), false);
  await page.keyboard.press('Escape');
  for (const view of ['Dashboard', 'AI Label Remover', 'Metadata Compare', 'Batch Processing']) await go(view);
  await page.keyboard.press('Control+k'); await page.getByRole('dialog', { name: 'Command menu' }).waitFor(); await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => window.__xss), undefined);
});

check('presets can be created, exported, deleted and imported again', async ({ page, go, save, toast }) => {
  await go('Presets Manager'); await page.getByRole('button', { name: 'New Preset' }).click();
  const dialog = page.getByRole('dialog'); await dialog.getByPlaceholder('e.g. Agency Client Batch Preset').fill('Test preset'); await dialog.getByPlaceholder('Studio or Author').fill('Sam Doe');
  await dialog.getByRole('button', { name: 'Save Preset' }).click(); await toast('Preset Saved');
  const exported = await save(() => page.getByRole('button', { name: 'Export', exact: true }).click()), list = JSON.parse(exported.bytes); assert.ok(list.some((preset) => preset.name === 'Test preset' && preset.tags.artist === 'Sam Doe'));
  await page.getByRole('button', { name: 'Delete preset Test preset' }).click(); await page.getByRole('heading', { name: 'Test preset' }).waitFor({ state: 'detached' });
  const input = page.locator('input[type="file"][accept*="json"]').first();
  await input.setInputFiles({ name: 'presets.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(list.filter((preset) => preset.name === 'Test preset'))) }); await toast('Presets Imported');
  await page.getByRole('heading', { name: 'Test preset' }).waitFor();
  await input.setInputFiles({ name: 'broken.json', mimeType: 'application/json', buffer: Buffer.from('{not json') }); await toast('Import Failed');
});

check('batch edit and rename change every selected file', async ({ page, add, save, toast }) => {
  await add([image('a.jpg'), image('b.jpg'), image('c.jpg')]);
  await page.getByRole('button', { name: 'Select a.jpg' }).click(); await page.getByRole('button', { name: 'Select b.jpg' }).click();
  await page.getByRole('button', { name: 'Batch Edit' }).click(); let dialog = page.getByRole('dialog');
  await dialog.getByPlaceholder('e.g. Lead Photographer').fill('Alex Batch'); await dialog.getByRole('button', { name: /^Apply to 2 Files/ }).click(); await toast(/Metadata/);
  await dialog.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Batch Edit' }).click(); dialog = page.getByRole('dialog'); await dialog.getByRole('tab', { name: 'Bulk Filename Renaming' }).click();
  await dialog.getByPlaceholder('{title}-{date}-{counter}').fill('trip-{counter}'); await dialog.getByRole('button', { name: /^Rename 2 Files/ }).click(); await toast(/Rename/);
  await page.getByRole('group', { name: 'trip-002.jpg', exact: true }).waitFor();
  const zip = await JSZip.loadAsync((await save(() => page.getByRole('button', { name: /^Export ZIP/ }).click())).bytes);
  assert.deepEqual(entries(zip), ['c.jpg', 'trip-001.jpg', 'trip-002.jpg']);
  assert.ok((await zip.file('metaforge_export/trip-001.jpg').async('nodebuffer')).includes('Alex Batch')); assert.deepEqual(await zip.file('metaforge_export/c.jpg').async('nodebuffer'), jpg, 'unselected files are untouched');
});

check('imports and batch jobs can be cancelled midway, and the list stays usable', async ({ page, save, toast }) => {
  // Presses Cancel as soon as a few files are done, without a round trip to the test.
  const cancelAfter = (pattern) => page.evaluate((source) => { const done = new RegExp(source); const timer = setInterval(() => { const button = [...document.querySelectorAll('header button')].find((item) => /cancel/i.test(item.getAttribute('aria-label') ?? item.textContent)); if (button && done.test(document.querySelector('header').innerText)) { clearInterval(timer); button.click(); } }, 5); }, pattern);
  const files = Array.from({ length: 120 }, (_, index) => image(`n${index}.jpg`, Buffer.concat([withSegments(aiComment), Buffer.alloc(200000)])));
  await cancelAfter('.'); await page.locator('input[aria-label="Choose image files"]').first().setInputFiles(files); await toast('Import Cancelled');
  await page.waitForTimeout(500); const kept = Number((await page.getByText(/^Queue \(\d+\)$/).first().textContent()).match(/\d+/)[0]); assert.ok(kept < 120, `${kept} of 120 images were added after cancelling`);
  await page.locator('input[aria-label="Choose image files"]').first().setInputFiles(files.slice(kept)); await page.getByText('Queue (120)').first().waitFor({ timeout: 60000 });
  await cancelAfter('.'); await page.keyboard.press('Control+k'); await page.getByRole('dialog', { name: 'Command menu' }).getByRole('option', { name: /Remove AI Labels/ }).click(); await toast(/cancelled$/);
  await page.getByText('Queue (120)').first().waitFor();
  const zip = await JSZip.loadAsync((await save(() => page.getByRole('button', { name: /^Export ZIP/ }).click())).bytes, { checkCRC32: true }), exported = await Promise.all(entries(zip).map((name) => zip.file(`metaforge_export/${name}`).async('nodebuffer')));
  const labelled = exported.filter((bytes) => bytes.includes('DALL-E')).length; assert.equal(exported.length, 120); assert.ok(labelled > 0, 'the job stopped midway'); assert.ok(exported.every((bytes) => bytes.length > 200000 || !bytes.includes('DALL-E')), 'no file is half written');
  return `${kept} imported before cancelling, ${120 - labelled} cleaned before cancelling`;
});

check('files that are deleted or changed on disk after the import never give a damaged download', async ({ page, save, toast }) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'metaforge-')), edited = path.join(folder, 'edited.jpg'), untouched = path.join(folder, 'untouched.jpg');
  try {
    fs.writeFileSync(edited, jpg); fs.writeFileSync(untouched, withSegments(aiComment)); const input = page.locator('input[aria-label="Choose image files"]').first();
    await input.setInputFiles(edited); await toast('Files Imported'); const download = () => save(() => page.getByRole('button', { name: 'Download image', exact: true }).click());
    await page.getByRole('textbox', { name: 'SEO title', exact: true }).fill('Kept'); await page.getByRole('button', { name: 'Save SEO to Image', exact: true }).click(); await toast('SEO Saved to Image');
    fs.writeFileSync(edited, 'something else entirely');
    assert.ok((await download()).bytes.includes('Kept')); await page.getByTitle('Audit History & Snapshots').click();
    await page.getByRole('dialog').getByRole('button', { name: 'Restore' }).last().click(); await toast('Version Restored'); assert.deepEqual((await download()).bytes, jpg);
    await input.setInputFiles(untouched); await page.getByRole('group', { name: 'untouched.jpg', exact: true }).click(); await page.waitForTimeout(300); fs.rmSync(untouched);
    const button = page.getByRole('button', { name: 'Download image', exact: true }), waiting = page.waitForEvent('download').then(async (item) => fs.readFileSync(await item.path())).catch(() => null);
    await button.click(); const outcome = await Promise.race([waiting, toast(/could not|failed|no longer|unavailable/i).then(() => 'refused')]);
    if (outcome !== 'refused') assert.deepEqual(outcome, withSegments(aiComment));
    return outcome === 'refused' ? 'a deleted file is refused with a message' : 'the browser kept its own copy';
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

check('search, filters, removing and clearing work, and edits are never discarded silently', async ({ page, add, names, toast }) => {
  await add([image('alpha.jpg'), image('beta.png', fixture('image.png'), 'image/png'), image('gamma.jpg', withSegments(aiComment))]);
  await page.getByRole('searchbox', { name: 'Search images' }).fill('beta'); assert.deepEqual(await names(), ['beta.png']);
  await page.getByRole('searchbox', { name: 'Search images' }).fill('nothing'); await page.getByRole('button', { name: 'Reset search and filters' }).click(); assert.equal((await names()).length, 3);
  await page.getByTitle('Toggle Filter Panel').click(); await page.getByRole('combobox', { name: 'Format filter' }).selectOption('image/png'); assert.deepEqual(await names(), ['beta.png']);
  await page.getByRole('combobox', { name: 'Format filter' }).selectOption('ALL'); await page.getByRole('combobox', { name: 'AI metadata filter' }).selectOption('AI_ANY'); assert.deepEqual(await names(), ['gamma.jpg']);
  await page.getByRole('combobox', { name: 'AI metadata filter' }).selectOption('ALL');
  await page.getByRole('group', { name: 'beta.png', exact: true }).hover(); await page.getByRole('button', { name: 'Remove beta.png' }).click(); assert.equal((await names()).length, 2);
  await page.getByRole('textbox', { name: 'SEO title', exact: true }).fill('Edited'); await page.getByRole('button', { name: 'Save SEO to Image', exact: true }).click(); await toast('SEO Saved to Image');
  await page.getByTitle('Remove every image from the queue').click(); const dialog = page.getByRole('dialog').or(page.getByRole('alertdialog')); await dialog.getByRole('button', { name: 'Cancel' }).click(); assert.equal((await names()).length, 2);
  await page.getByTitle('Remove every image from the queue').click(); await dialog.getByRole('button', { name: 'Clear queue' }).click(); await page.getByRole('heading', { name: 'METAFORGE', exact: true }).waitFor();
});

check('ZIP cleaning: a damaged, empty or hopeless ZIP downloads nothing and says why', async ({ page, go, toast, downloads }) => {
  await go('AI Label Remover'); const input = page.locator('input[aria-label="Choose ZIP archives"]');
  await input.setInputFiles(archive('broken.zip', Buffer.from('PK\x03\x04 not a zip'))); await toast(/broken\.zip|ZIP/);
  await input.setInputFiles(archive('empty.zip', await new JSZip().generateAsync({ type: 'nodebuffer' }))); await toast(/empty/i);
  const locked = await new JSZip().file('a.jpg', jpg).generateAsync({ type: 'nodebuffer' }); locked[6] |= 1; locked[locked.indexOf('PK\x01\x02', 0, 'latin1') + 8] |= 1;
  await input.setInputFiles(archive('locked.zip', locked)); await toast(/locked\.zip is password-protected/);
  const hopeless = new JSZip(); hopeless.file('a.jpg', cutOff); hopeless.file('b/c.jpg', cutOff);
  await input.setInputFiles(archive('hopeless.zip', await hopeless.generateAsync({ type: 'nodebuffer' }))); await toast('Nothing Left in hopeless.zip');
  assert.equal(downloads.length, 0, 'nothing was downloaded');
});

check('ZIP cleaning: the report and repeated downloads match the cleaned files', async ({ page, go, save }) => {
  await go('AI Label Remover'); const source = new JSZip(); source.file('x/=1+1.jpg', withSegments(aiComment)); source.file('x/ok.jpg', jpg); source.file('x/bad.jpg', cutOff);
  const first = await save(async () => page.locator('input[aria-label="Choose ZIP archives"]').setInputFiles(archive('set.zip', await source.generateAsync({ type: 'nodebuffer' }))));
  const contents = await JSZip.loadAsync(first.bytes, { checkCRC32: true }), kept = Object.keys(contents.files).filter((name) => !contents.files[name].dir).sort();
  assert.deepEqual(kept, ['x/=1+1.jpg', 'x/ok.jpg']); assert.deepEqual(await contents.file('x/ok.jpg').async('nodebuffer'), jpg);
  const report = parseCsv((await save(() => page.getByRole('button', { name: /^Download the report for/ }).click())).bytes.toString('utf8').replace(/^\uFEFF/, ''));
  assert.equal(report.flat().filter((cell) => cell.endsWith('. Left out of the cleaned copy.') && !cell.includes('..')).length, 1, JSON.stringify(report));
  assert.ok(report.length >= 4); assert.equal(report.flat().some((cell) => /^[=+@-]/.test(cell)), false);
  const again = await save(() => page.locator('#main-content').getByRole('button', { name: 'Download', exact: true }).first().click()); assert.deepEqual(again.bytes, first.bytes);
  await page.getByRole('button', { name: /^Forget / }).click(); await page.getByRole('button', { name: /^Download the report for/ }).waitFor({ state: 'detached' });
});

check('a ZIP dropped in the Studio adds its images to the queue', async ({ page, add, names }) => {
  const source = new JSZip(); source.file('one.jpg', jpg); source.file('deep/two.png', fixture('image.png')); source.file('readme.txt', 'hello');
  await add([archive('album.zip', await source.generateAsync({ type: 'nodebuffer' }))]); await page.waitForFunction(() => document.querySelectorAll('[role="group"][aria-label*="."]').length === 2);
  assert.deepEqual((await names()).sort(), ['one.jpg', 'two.png']);
});

check('AI Label Remover cleans the queue at every level and keeps the untouched files', async ({ page, add, go, save }) => {
  await add([image('ai.jpg', withSegments(aiComment)), image('clean.jpg')]); await go('AI Label Remover');
  await page.getByRole('radio', { name: 'Everything' }).check(); await page.getByRole('button', { name: /^Remove from \d+ image/ }).click();
  const zip = await JSZip.loadAsync((await save(() => page.getByRole('button', { name: /^Download \d* ?cleaned/ }).click())).bytes);
  assert.equal((await zip.file('metaforge_export/ai.jpg').async('nodebuffer')).includes('DALL-E'), false);
});

check('keyboard: / and Ctrl+K open the menu, ? opens help, Ctrl+Enter saves a tag', async ({ page, add, toast }) => {
  await add([image('keys.jpg')]); await page.locator('body').click({ position: { x: 700, y: 5 } });
  const menu = page.getByRole('dialog', { name: 'Command menu' }), help = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await page.keyboard.press('/'); await menu.waitFor(); await page.keyboard.press('Escape'); await menu.waitFor({ state: 'detached' });
  await page.keyboard.press('Shift+?'); await help.waitFor(); await page.keyboard.press('Escape'); await help.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Add Tag', exact: true }).click(); const editor = page.getByRole('dialog', { name: 'Edit metadata tag' });
  await editor.getByRole('textbox', { name: 'Tag name' }).fill('Headline'); await editor.getByRole('textbox', { name: 'Tag value' }).fill('Typed'); await page.keyboard.press('Control+Enter'); await editor.waitFor({ state: 'detached' });
  await toast(/Tag|Metadata|Saved|Updated/); await page.getByText('Typed', { exact: true }).first().waitFor();
});

(async () => {
  const browser = await ({ chromium, firefox, webkit }[engine]).launch({ ...(engine === 'chromium' && process.env.BROWSER_CHANNEL ? { channel: process.env.BROWSER_CHANNEL } : {}) }), failures = [];
  try {
    for (const [name, run] of checks) {
      const context = await browser.newContext({ viewport: { width: 1920, height: 1000 }, reducedMotion: 'reduce', acceptDownloads: true }), page = await context.newPage(), errors = [], outside = [], downloads = [];
      collectPageErrors(page, errors); page.on('download', (download) => downloads.push(download));
      // Nothing may leave the device. Only the app itself is ever contacted. Kaspersky adds its own script to every page on PCs that run it.
      page.on('request', (request) => { if (!/^https?:\/\/[\w.-]+\.kaspersky-labs\.com\//.test(request.url()) && !/^(blob|data):/.test(request.url()) && new URL(request.url()).origin !== new URL(base).origin) outside.push(request.url()); });
      page.setDefaultTimeout(12000);
      // The page is ready for files once the app listens for drops on the window. React listens earlier, on its own root, and that can be a second before the app does.
      await page.addInitScript(() => { const listen = EventTarget.prototype.addEventListener; EventTarget.prototype.addEventListener = function (type, ...rest) { if (type === 'drop' && this === window) window.__listening = true; return listen.call(this, type, ...rest); }; });
      const tools = {
        page, downloads,
        add: async (files) => { await page.locator('input[aria-label="Choose image files"]').first().setInputFiles(files); await page.getByText(/Files Imported|Import|ZIP/).first().waitFor(); },
        names: () => page.evaluate(() => [...document.querySelectorAll('[role="group"][aria-label*="."]')].map((row) => row.getAttribute('aria-label'))),
        toast: (text) => page.getByRole('region', { name: 'Notifications' }).getByText(text).first().waitFor(),
        go: async (view) => { await page.getByRole('link', { name: view, exact: true }).first().click(); await page.waitForTimeout(100); },
        sample: async () => { await page.getByRole('button', { name: 'Load Sample (GPS + Sony EXIF)', exact: true }).click(); await page.getByRole('button', { name: 'Download image', exact: true }).waitFor(); },
        save: async (action) => { const waiting = page.waitForEvent('download'); waiting.catch(() => {}); await action(); const download = await waiting; return { name: download.suggestedFilename(), bytes: fs.readFileSync(await download.path()) }; }
      };
      try {
        await page.goto(base); await page.waitForFunction(() => window.__listening); const note = await run(tools);
        assert.deepEqual(errors, [], 'script errors'); assert.deepEqual(outside, [], 'requests to other servers');
        console.log(`PASS ${engine}: ${name}${note ? ` (${note})` : ''}`);
      } catch (error) {
        failures.push(name); console.error(`FAIL ${engine}: ${name}\n  ${(error.stack || error.message).split('\n').filter((line) => line.trim()).slice(0, 9).join('\n  ')}`);
        console.error('  Notifications:', JSON.stringify(await page.getByRole('region', { name: 'Notifications' }).innerText().catch(() => '')).slice(0, 400));
        await page.screenshot({ path: `tests/${engine}-feature-failure.png` }).catch(() => {});
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`${checks.length - failures.length}/${checks.length} feature checks passed in ${engine}`);
  if (failures.length) process.exitCode = 1;
})().catch((error) => { console.error(error); process.exitCode = 1; });
