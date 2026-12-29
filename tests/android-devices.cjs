/* Chrome with Android device profiles: touch, viewport, pixel density and user agent. Emulation, not a physical device. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const JSZip = require('jszip');
const { chromium, devices } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const base = process.env.BASE_URL || 'http://127.0.0.1:3100';
// DEVICE limits the run to matching names, so CI and local runs can split the list.
const names = ['Pixel 10', 'Galaxy S24', 'Galaxy Z Flip 7 Cover', 'Galaxy Z Fold 7', 'Galaxy Tab S9'].filter((name) => name.includes(process.env.DEVICE || ''));
const fixture = (file) => fs.readFileSync(`${__dirname}/fixtures/${file}`);
const segment = (marker, data) => Buffer.concat([Buffer.from([255, marker, (data.length + 2) >> 8, (data.length + 2) & 255]), data]);

(async () => {
  assert.ok(names.length, 'no device matches DEVICE');
  // Smooth scrolling depends on the computer, so it is always on here, as on a phone.
  const browser = await chromium.launch({ args: ['--enable-smooth-scrolling'], ...(process.env.BROWSER_CHANNEL ? { channel: process.env.BROWSER_CHANNEL } : {}) });
  try {
    for (const name of names) {
      const context = await browser.newContext({ ...devices[name], acceptDownloads: true }), page = await context.newPage(), problems = [];
      page.on('pageerror', (error) => problems.push(error.message));
      page.on('console', (message) => { if (message.type() === 'error') problems.push(message.text()); });
      page.setDefaultTimeout(20000);
      const width = () => page.evaluate(() => innerWidth), narrow = async () => (await width()) < 768;
      const nav = page.getByRole('navigation', { name: 'Mobile Navigation' });
      const go = async (view) => {
        const [desktop, mobile] = { dashboard: ['Dashboard', 'Home'], studio: ['Studio Workstation', 'Studio'], compare: ['Metadata Compare', 'Compare'], presets: ['Presets Manager', 'Presets'], 'ai-labels': ['AI Label Remover', null], jobs: ['Batch Processing', null] }[view];
        if (!await narrow()) await page.getByTitle(desktop, { exact: true }).tap();
        else if (mobile) await nav.getByRole('link', { name: mobile, exact: true }).tap();
        else {
          await page.getByRole('button', { name: 'More', exact: true }).tap();
          await page.getByRole('dialog', { name: 'More tools' }).locator(`a[href="/?view=${view}"]`).tap();
          await page.getByRole('dialog', { name: 'More tools' }).waitFor({ state: 'detached' });
        }
        assert.equal(new URL(page.url()).searchParams.get('view'), view === 'studio' ? null : view);
      };
      const save = async (action) => { const waiting = page.waitForEvent('download'); await action(); const download = await waiting; return { name: download.suggestedFilename(), bytes: fs.readFileSync(await download.path()) }; };
      try {
        await page.goto(base);
        await page.locator('input[aria-label="Choose image files"]').first().setInputFiles([
          { name: 'one.jpg', mimeType: 'image/jpeg', buffer: fixture('image.jpg') },
          { name: 'two.png', mimeType: 'image/png', buffer: fixture('image.png') },
          { name: 'three.webp', mimeType: 'image/webp', buffer: fixture('image.webp') }
        ]);
        await page.getByRole('button', { name: 'Download image', exact: true }).waitFor();
        await page.getByText('Files Imported', { exact: true }).waitFor();

        // Swiping the photo moves through the queue.
        const photo = page.locator('img[alt="one.jpg"]').first();
        // On short screens, such as a folded phone's cover, the photo starts below the fold.
        await photo.evaluate((node) => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
        const box = await photo.locator('xpath=ancestor::div[contains(@class,"overflow-hidden")][1]').boundingBox();
        const cdp = await context.newCDPSession(page), y = box.y + box.height / 2;
        const touch = (type, x) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
        await touch('touchStart', box.x + box.width * 0.8);
        for (const step of [0.65, 0.5, 0.35, 0.2]) await touch('touchMove', box.x + box.width * step);
        // Lifting a moving finger starts a fling, and Chrome uses the next tap only to stop it.
        await page.waitForTimeout(150);
        await touch('touchEnd');
        await page.locator('img[alt="two.png"]').first().waitFor();

        const openSeo = async () => { if (await narrow()) await page.getByRole('button', { name: 'SEO', exact: true }).tap(); else if (await width() < 1280) await page.getByRole('button', { name: 'AI / SEO', exact: true }).tap(); };
        await openSeo();
        await page.getByRole('textbox', { name: 'SEO title', exact: true }).fill(`${name} — Lissabon 日本語`);
        await page.getByRole('button', { name: 'Save SEO to Image', exact: true }).tap();
        await page.getByText('SEO Saved to Image', { exact: true }).waitFor();
        if (await narrow()) await page.getByRole('button', { name: 'Canvas', exact: true }).tap();
        const photoFile = await save(() => page.getByRole('button', { name: 'Download image', exact: true }).tap());
        assert.equal(photoFile.name, 'two.png');assert.ok(photoFile.bytes.includes(Buffer.from(`${name} — Lissabon 日本語`)), 'the title is in the downloaded file');

        await go('ai-labels');
        const zip = new JSZip(), labeled = Buffer.concat([fixture('image.jpg').subarray(0, 2), segment(254, Buffer.from('Generated with DALL-E 3')), fixture('image.jpg').subarray(2)]);
        zip.file('trip/render.jpg', labeled); zip.file('trip/plain.png', fixture('image.png'));
        const cleaned = await save(async () => page.locator('input[aria-label="Choose ZIP archives"]').setInputFiles({ name: 'trip.zip', mimeType: 'application/zip', buffer: await zip.generateAsync({ type: 'nodebuffer' }) }));
        const contents = await JSZip.loadAsync(cleaned.bytes, { checkCRC32: true });
        assert.equal(cleaned.name, 'trip-clean.zip');assert.deepEqual(Object.keys(contents.files).filter((path) => !contents.files[path].dir).sort(), ['trip/plain.png', 'trip/render.jpg']);
        assert.equal((await contents.file('trip/render.jpg').async('nodebuffer')).includes('DALL-E'), false);

        for (const viewport of [devices[name].viewport, { width: devices[name].viewport.height, height: devices[name].viewport.width }]) {
          await page.setViewportSize(viewport);
          for (const view of ['dashboard', 'compare', 'presets', 'jobs', 'ai-labels', 'studio']) {
            await go(view);
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${view} overflows at ${viewport.width}×${viewport.height}`);
          }
          const small = await page.evaluate(() => Array.from(document.querySelectorAll('header button, nav[aria-label="Mobile Navigation"] a, nav[aria-label="Mobile Navigation"] button')).filter((node) => node.getClientRects().length)
            .map((node) => ({ name: node.getAttribute('aria-label') || node.title || node.textContent.trim(), box: node.getBoundingClientRect() })).filter(({ box }) => box.height < 44 || box.width < 36).map(({ name, box }) => `${name} ${Math.round(box.width)}×${Math.round(box.height)}`));
          assert.deepEqual(small, [], 'main controls are large enough to tap');
        }
        await page.setViewportSize(devices[name].viewport);
        await page.screenshot({ path: `tests/android-${name.replaceAll(/[^\w-]/g, '-')}.png` });
        assert.deepEqual(problems, []);
        console.log(`PASS Android emulation: ${name} — import, swipe, save, download, ZIP cleaning, all workspaces in both orientations`);
      } catch (error) {
        console.error('Android emulation failure', name, page.url());
        await page.screenshot({ path: 'tests/android-failure.png' }).catch(() => {});
        throw error;
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
