/* Small interface behaviours that have broken before. Every check runs, so one failure does not hide the others. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { collectPageErrors } = require('./page-errors.cjs');
const { chromium, firefox, webkit } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const engine = process.env.BROWSER_ENGINE || 'firefox';
const base = process.env.BASE_URL || 'http://127.0.0.1:3100';
const fixture = (file) => fs.readFileSync(`${__dirname}/fixtures/${file}`);

const crc32 = (data) => { let crc = ~0; for (const byte of data) { crc ^= byte; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0); } return ~crc >>> 0; };
const chunk = (type, data) => { const out = Buffer.alloc(12 + data.length); out.writeUInt32BE(data.length); out.write(type, 4, 'latin1'); data.copy(out, 8); out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length); return out; };
const png = fixture('image.png'), afterHeader = 33;
const jpg = fixture('image.jpg'), jpgWithAiLabel = Buffer.concat([jpg.subarray(0, 2), Buffer.from('fffe0019', 'hex'), Buffer.from('Generated with DALL-E 3'), jpg.subarray(2)]);
const pngWithText = Buffer.concat([png.subarray(0, afterHeader), chunk('tEXt', Buffer.from('Author\0Jamie Rivera', 'latin1')), png.subarray(afterHeader)]);

(async () => {
  const browser = await ({ chromium, firefox, webkit }[engine]).launch({ ...(engine === 'chromium' && process.env.BROWSER_CHANNEL ? { channel: process.env.BROWSER_CHANNEL } : {}) });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  const page = await context.newPage(), errors = [], failures = [];
  collectPageErrors(page, errors);
  // Only WebKit reports these as page errors: layout that keeps changing while it is measured.
  await context.exposeFunction('reportLayoutLoop', (message) => { errors.push(message); });
  await context.addInitScript(() => window.addEventListener('error', (event) => { if (/ResizeObserver/.test(event.message)) void window.reportLayoutLoop(event.message); }));
  page.setDefaultTimeout(8000);
  const check = async (name, run) => {
    try { await run(); console.log(`PASS ${engine}: ${name}`); }
    catch (error) { failures.push(name); console.error(`FAIL ${engine}: ${name}\n  ${error.message.split('\n').slice(0, 6).join('\n  ')}`); }
  };
  const add = (files) => page.locator('input[aria-label="Choose image files"]').first().setInputFiles(files);
  const queued = (count) => page.waitForFunction((n) => document.body.innerText.includes(`Queue (${n})`), count);
  const row = (name) => page.getByRole('group', { name, exact: true });
  try {
    await page.goto(base);
    // Noise, so the file is big enough to need a small preview.
    const photo = Buffer.from(await page.evaluate(() => {
      const canvas = Object.assign(document.createElement('canvas'), { width: 1600, height: 1200 }), context = canvas.getContext('2d'), pixels = context.createImageData(1600, 1200);
      for (let i = 0; i < pixels.data.length; i++) pixels.data[i] = i % 4 === 3 ? 255 : (i * 2654435761 >>> 13) & 255;
      context.putImageData(pixels, 0, 0);
      return canvas.toDataURL('image/jpeg', 0.8).split(',')[1];
    }), 'base64');

    await check('the keyboard shortcut hint matches the platform', async () => {
      const apple = /Mac|iPhone|iPad/.test(await page.evaluate(() => navigator.platform));
      await page.setViewportSize({ width: 1920, height: 1080 });
      const hint = await page.locator('aside').getByText(/^(⌘|Ctrl )K$/).first().innerText();
      await page.setViewportSize({ width: 1440, height: 900 });
      assert.equal(hint, apple ? '⌘K' : 'Ctrl K');
    });

    await check('settings are still there after a reload', async () => {
      const chosen = (value) => page.locator(`input[name="ai-clean-level"][value="${value}"]`).first();
      await page.goto(`${base}/?view=ai-labels`); await chosen('private').check();
      await page.reload();
      await page.waitForFunction(() => document.querySelector('input[name="ai-clean-level"][value="private"]')?.checked);
      await chosen('ai').check(); await page.goto(base);
    });

    await add([
      { name: 'one.png', mimeType: 'image/png', buffer: pngWithText },
      { name: 'two.jpg', mimeType: 'image/jpeg', buffer: fixture('image.jpg') },
      { name: 'three.jpg', mimeType: 'image/jpeg', buffer: photo }
    ]);
    await queued(3);

    await check('PNG text is listed, and read-only', async () => {
      await row('one.png').click();
      await page.getByText('Jamie Rivera').first().waitFor();
      assert.equal(await page.getByRole('button', { name: /^(Edit|Delete).*Author/ }).count(), 0);
    });

    await check('arrow keys change the image right after a button was clicked', async () => {
      await row('one.png').click();
      await page.getByRole('button', { name: 'Raw Hex', exact: true }).click();
      await page.keyboard.press('ArrowRight');
      await page.waitForFunction(() => document.querySelector('[role="group"][aria-current="true"]')?.getAttribute('aria-label') === 'two.jpg', null, { timeout: 2000 });
      await page.keyboard.press('[');
      await page.waitForFunction(() => document.querySelector('[role="group"][aria-current="true"]')?.getAttribute('aria-label') === 'one.png', null, { timeout: 2000 });
    });

    await check('zooming back out centres a dragged photo, and the zoom buttons stop at their limits', async () => {
      await row('three.jpg').click();
      const image = page.locator('img[alt="three.jpg"]').first(), zoomIn = page.getByRole('button', { name: /zoom in/i }), zoomOut = page.getByRole('button', { name: /zoom out/i });
      await image.waitFor(); await page.waitForTimeout(300);
      const centre = async () => { const box = await image.boundingBox(); return [box.x + box.width / 2, box.y + box.height / 2]; };
      const before = await centre();
      for (let i = 0; i < 4; i++) await zoomIn.click();
      await page.mouse.move(...before); await page.mouse.down(); await page.mouse.move(before[0] + 90, before[1] + 60, { steps: 5 }); await page.mouse.up();
      await page.waitForTimeout(300); assert.ok(Math.abs((await centre())[0] - before[0]) > 40, 'the photo can be dragged while zoomed in');
      for (let i = 0; i < 4; i++) await zoomOut.click();
      await page.waitForTimeout(400); const after = await centre();
      assert.ok(Math.abs(after[0] - before[0]) < 3 && Math.abs(after[1] - before[1]) < 3, `centre moved from ${before} to ${after}`);
      for (let i = 0; i < 2; i++) await zoomOut.click();
      assert.equal(await zoomOut.isDisabled(), true, 'zoom out is off at 50%');
    });

    if (engine !== 'webkit') await check('queue rows show a small preview instead of the full photo', async () => {
      const picture = row('three.jpg').locator('img'); await picture.waitFor();
      await page.waitForFunction(() => { const image = document.querySelector('[role="group"][aria-label="three.jpg"] img'); return image?.complete && image.naturalWidth > 0; });
      const width = await picture.evaluate((image) => image.naturalWidth);
      assert.ok(width < 400, `the preview is ${width} px wide`);
    });

    await check('the delete button never covers the image details', async () => {
      await page.setViewportSize({ width: 768, height: 1024 });
      await row('three.jpg').hover();
      const overlap = await row('three.jpg').evaluate((node) => {
        const button = node.querySelector('button[title="Remove file"]').getBoundingClientRect();
        return [...node.querySelectorAll('span, div')].filter((el) => [...el.childNodes].some((child) => child.nodeType === 3 && child.data.trim())).filter((el) => {
          const range = document.createRange(); range.selectNodeContents(el);
          const text = range.getBoundingClientRect(), right = Math.min(text.right, el.getBoundingClientRect().right - parseFloat(getComputedStyle(el).paddingRight));
          return right > button.left + 1 && text.bottom > button.top && text.top < button.bottom;
        }).map((el) => el.textContent.trim());
      });
      assert.deepEqual(overlap, []);
    });

    await check('all inspector tabs fit on a tablet', async () => {
      await page.setViewportSize({ width: 768, height: 1024 });
      const bar = page.getByRole('button', { name: 'Hex', exact: true }).locator('xpath=..');
      const size = await bar.evaluate((node) => [node.scrollWidth, node.clientWidth]);
      assert.ok(size[0] <= size[1] + 1, `tabs need ${size[0]} px of ${size[1]} px`);
    });

    await check('the phone sheets fit a small screen held sideways, and scroll', async () => {
      await page.setViewportSize({ width: 568, height: 320 });
      for (const [open, sheet, last] of [['More', 'More tools', /About|Guide|Tutorial/], [/^Actions for \d+ images?$/, 'Quick actions', /CSV|JSON|ZIP/]]) {
        await page.getByRole('button', { name: open, ...(typeof open === 'string' && { exact: true }) }).click(); const dialog = page.getByRole('dialog', { name: sheet }); await dialog.waitFor(); await page.waitForTimeout(100);
        const close = await dialog.getByRole('button', { name: /^Close/ }).boundingBox(); assert.ok(close.y >= 0 && close.y + close.height <= 320, `${sheet}: the close button is at ${Math.round(close.y)} px`);
        const end = dialog.locator('a, button').filter({ hasText: last }).last(); await end.scrollIntoViewIfNeeded(); const box = await end.boundingBox(); assert.ok(box.y >= 0 && box.y + box.height <= 320, `${sheet}: the last action is at ${Math.round(box.y)} px`);
        await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'detached' });
      }
    });
    await page.setViewportSize({ width: 1440, height: 900 });

    await check('Compare never offers the same image twice, and names both pickers', async () => {
      await page.getByTitle('Metadata Compare', { exact: true }).click();
      const [a, b] = [page.getByRole('combobox', { name: 'Image for Asset A' }), page.getByRole('combobox', { name: 'Image for Asset B' })];
      await a.waitFor();
      for (const [own, other] of [[a, b], [b, a]]) assert.deepEqual(await own.evaluate((node) => [...node.options].filter((option) => option.disabled).map((option) => option.value)), [await other.inputValue()]);
    });

    await check('a long list draws only the rows near the visible part, and all of them can be reached', async () => {
      const long = await context.newPage(); long.setDefaultTimeout(8000);
      try {
        await long.goto(base); await long.locator('input[aria-label="Choose image files"]').first().setInputFiles(Array.from({ length: 200 }, (_, index) => ({ name: `n${index}.jpg`, mimeType: 'image/jpeg', buffer: jpg })));
        await long.getByText('Queue (200)').first().waitFor({ timeout: 30000 });
        const list = long.getByRole('list', { name: 'Images in the queue' }).filter({ visible: true }), look = () => list.evaluate((node) => { const rows = [...node.querySelectorAll('[data-row]')].map((row) => ({ at: Number(row.getAttribute('aria-posinset')), of: row.getAttribute('aria-setsize'), box: row.getBoundingClientRect() })); return { count: rows.length, first: rows[0].at, last: rows.at(-1).at, of: rows[0].of, misplaced: rows.flatMap((row, index) => { const space = index && row.at === rows[index - 1].at + 1 ? row.box.top - rows[index - 1].box.bottom : 8; return Math.abs(space - 8) > 1 ? [`${space.toFixed(1)} px above row ${row.at}`] : []; }) }; });
        // Right after an import the list may still be measuring its rows. A row that stays in the wrong place fails.
        let top = await look(); for (let attempt = 0; top.misplaced.length && attempt < 40; attempt++) { await long.waitForTimeout(50); top = await look(); }
        assert.ok(top.count < 60, `${top.count} of 200 rows are drawn`); assert.deepEqual([top.first, top.of], [1, '200']); assert.equal(top.misplaced.join(', '), '');
        await list.locator('[role="group"]').first().focus();
        await list.evaluate((node) => { node.parentElement.scrollTop = node.parentElement.scrollHeight; }); await long.waitForFunction(() => [...document.querySelectorAll('[aria-posinset="200"]')].some((row) => row.getClientRects().length));
        const end = await look(); assert.equal(end.last, 200); assert.ok(end.count < 60); assert.equal(await long.evaluate(() => document.activeElement?.closest('[data-row]')?.getAttribute('aria-posinset')), '1', 'the focused row stays');
        await long.keyboard.press('Tab'); assert.equal(await long.evaluate(() => document.activeElement?.closest('[data-row]')?.getAttribute('aria-posinset')), '1', 'Tab continues inside the focused row');
        await list.evaluate((node) => { node.parentElement.scrollTop = 0; }); await list.locator('[aria-posinset="6"]').waitFor();
        for (let press = 0; press < 90; press++) await long.keyboard.press('Tab');
        const reached = Number(await long.evaluate(() => document.activeElement?.closest('[data-row]')?.getAttribute('aria-posinset'))); assert.ok(reached > 25, `Tab reached row ${reached}`);
      } finally { await long.close(); }
    });

    await check('a list that grows while it is on screen is measured without layout loops', async () => {
      const long = await context.newPage(); long.setDefaultTimeout(8000);
      const more = (count, from) => long.locator('input[aria-label="Choose image files"]').first().setInputFiles(Array.from({ length: count }, (_, index) => ({ name: `${index % 3 ? 'photo' : 'a very long name that has to wrap somewhere'} ${from + index}.jpg`, mimeType: 'image/jpeg', buffer: index % 2 ? jpgWithAiLabel : jpg })));
      try {
        // With animations, sizes also change while rows appear.
        await long.emulateMedia({ reducedMotion: 'no-preference' }); await long.goto(base); await more(5, 0); await long.getByText('Queue (5)').first().waitFor(); await long.getByRole('link', { name: 'AI Label Remover', exact: true }).first().click(); await long.locator('[aria-setsize="5"]').first().waitFor();
        const before = errors.length; await more(100, 10); await long.locator('[aria-setsize="105"]').first().waitFor({ timeout: 30000 }); await long.waitForTimeout(400);
        assert.deepEqual(errors.splice(before), []);
        const rows = await long.locator('[aria-setsize="105"]').evaluateAll((all) => all.map((row) => ({ at: Number(row.getAttribute('aria-posinset')), box: row.getBoundingClientRect() })));
        assert.ok(rows.length < 60, `${rows.length} rows are drawn`);
        rows.forEach((row, index) => { if (index && row.at === rows[index - 1].at + 1) { const space = row.box.top - rows[index - 1].box.bottom; assert.ok(space >= 0 && space < 20, `${space} px between rows ${row.at - 1} and ${row.at}`); } });
      } finally { await long.close(); }
    });

    await check('notifications are announced from a region that was there before them', async () => {
      const region = page.getByRole('region', { name: 'Notifications' });
      await page.waitForFunction(() => !document.querySelector('[aria-label="Notifications"] h4'), null, { timeout: 15000 });
      assert.equal(await region.getAttribute('aria-live'), 'polite');
    });

    await check('the command menu tells screen readers which command is selected', async () => {
      await page.keyboard.press('Control+k');
      const input = page.getByRole('dialog', { name: 'Command menu' }).getByRole('textbox'); await input.waitFor();
      const selected = () => page.evaluate(() => { const id = document.activeElement?.getAttribute('aria-activedescendant'); return id ? document.getElementById(id)?.getAttribute('aria-selected') + id : null; });
      const first = await selected(); await input.press('ArrowDown'); const second = await selected();
      assert.ok(first?.startsWith('true') && second?.startsWith('true') && first !== second, `${first} → ${second}`);
      await page.keyboard.press('Escape');
    });

    await check('every page has one main landmark, one main heading and named fields', async () => {
      const wrong = [], audit = () => page.evaluate(() => ({ main: document.querySelectorAll('main').length, h1: document.querySelectorAll('h1').length, unnamed: [...document.querySelectorAll('input:not([type=hidden]), select, textarea')].filter((node) => node.getClientRects().length && !node.getAttribute('aria-label') && !node.getAttribute('aria-labelledby') && !node.labels?.length && !node.title).length }));
      for (const route of ['/', '/?view=compare', '/?view=presets', '/?view=ai-labels', '/about', '/tutorial', '/does-not-exist']) {
        await page.goto(base + route, { timeout: 20000 }); await page.waitForTimeout(800);
        const result = await audit(); if (result.main !== 1 || result.h1 !== 1 || result.unnamed) wrong.push([route, result]);
      }
      assert.deepEqual(wrong, []);
    });
    await check('no script errors', async () => assert.deepEqual(errors, []));
  } finally { await browser.close(); }
  console.log(failures.length ? `${failures.length} failed` : `${engine} interface checks passed`);
  if (failures.length) process.exitCode = 1;
})().catch((error) => { console.error(error); process.exitCode = 1; });
