/*
 * Installs an old version, lets it find, refuse and install updates from a server on this PC, and uninstalls it.
 *
 *   node tests/desktop-update.cjs
 *
 * It builds two versions of the app, 0.0.1 and 0.0.2, with a key made for this test and http allowed. The interface comes from
 * the last "npm run desktop:build". REUSE=1 takes the two installers of the last run. ONLY=<text> limits the checks before the
 * real update. Nothing here contacts GitHub, and it stops when MetaForge is already installed.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs'), http = require('node:http'), path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const JSZip = require('jszip');
const { chromium } = require('playwright');
const { buildDir, env: native } = require('../scripts/native.cjs');
const { sign, verify, describe } = require('../scripts/release.cjs');
const { wait, until, powershell, answerDialog, processesOf, isAlive, CLASSES, UNINSTALL, registry, menu, menuCommand, shortcuts, hasKey, saveTestKey, deleteTestKey, watchForLeftovers, install, uninstall } = require('./desktop-helpers.cjs');

const root = path.join(__dirname, '..'), tauri = path.join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
const OLD = '0.0.1', NEW = '0.0.2', PORT = 9444, DEBUG = 9334, only = process.env.ONLY || '';
const base = path.join(buildDir, 'update-test'), work = path.join(base, 'run'), target = path.join(work, 'MetaForge'), app = path.join(target, 'MetaForge.exe');
const installerOf = (version) => path.join(base, 'installers', `MetaForge_${version}_x64-setup.exe`), keyOf = (name) => path.join(base, `${name}.key`);
// Settings, the storage of the page and temporary files go here, not to the ones of a real installation.
const local = path.join(work, 'local'), data = path.join(local, 'com.metaforge.desktop'), temp = path.join(work, 'temp');

function build() {
  fs.mkdirSync(path.join(base, 'installers'), { recursive: true });
  for (const name of ['own', 'other']) assert.equal(spawnSync(process.execPath, [tauri, 'signer', 'generate', '--ci', '--force', '--password', 'test', '--write-keys', keyOf(name)], { stdio: 'ignore' }).status, 0, 'a test key is made');
  // A folder of its own leaves the build for releases alone. Without the slow optimisations, the second version takes a minute.
  const folder = path.join(base, 'target'), tools = path.join(native.CARGO_TARGET_DIR, '.tauri');
  if (!fs.existsSync(path.join(folder, '.tauri')) && fs.existsSync(tools)) fs.cpSync(tools, path.join(folder, '.tauri'), { recursive: true });
  const env = { ...native, CARGO_TARGET_DIR: folder, CARGO_PROFILE_RELEASE_LTO: 'off', CARGO_PROFILE_RELEASE_CODEGEN_UNITS: '16', CARGO_PROFILE_RELEASE_OPT_LEVEL: '1', CARGO_INCREMENTAL: '1' };
  for (const version of [OLD, NEW]) {
    const config = path.join(base, 'config.json');
    fs.writeFileSync(config, JSON.stringify({ version, plugins: { updater: { pubkey: fs.readFileSync(`${keyOf('own')}.pub`, 'utf8').trim(), endpoints: [`http://127.0.0.1:${PORT}/latest.json`], dangerousInsecureTransportProtocol: true } } }));
    assert.equal(spawnSync(process.execPath, [tauri, 'build', '--ci', '--config', config], { cwd: path.join(root, 'desktop'), env, stdio: 'inherit' }).status, 0, `version ${version} is built`);
    fs.copyFileSync(path.join(folder, 'release', 'bundle', 'nsis', path.basename(installerOf(version))), installerOf(version));
  }
}

/** Stands for GitHub. `latest` and `file` answer the two requests of the app. */
const server = { requests: [], latest: null, file: null, http: null };
const send = (response, status, body, headers = {}) => { response.writeHead(status, headers); response.end(body); };
server.open = () => new Promise((resolve) => {
  server.http = http.createServer((request, response) => {
    server.requests.push({ url: request.url, headers: request.headers, method: request.method });
    const answer = request.url.startsWith('/latest.json') ? server.latest : server.file;
    if (typeof answer === 'function') answer(response); else if (answer) send(response, 200, answer); else send(response, 404, 'Not Found');
  }).listen(PORT, '127.0.0.1', resolve);
});
server.close = () => new Promise((resolve) => { server.http.closeAllConnections(); server.http.close(resolve); });
const asked = (what) => server.requests.filter(({ url }) => url.startsWith(what)).length;
const NOTES = '- Reads more cameras\n- <img src=x onerror="window.injected=true"> is shown as text';
const offer = (version, signature, notes = NOTES) => describe({ version, notes, signature, url: `http://127.0.0.1:${PORT}/setup.exe` });

let child = {}, browser, page, session, errors;
const saved = (name) => JSON.parse(fs.readFileSync(path.join(data, name), 'utf8'));
const remember = (settings) => { fs.mkdirSync(data, { recursive: true }); fs.writeFileSync(path.join(data, 'updates.json'), JSON.stringify(settings)); };
const connect = async () => {
  browser = await until('the window opens', () => chromium.connectOverCDP(`http://127.0.0.1:${DEBUG}`).catch(() => null));
  page = await until('the page loads', () => browser.contexts()[0]?.pages().find((item) => item.url().startsWith('http://tauri.localhost')));
  page.setDefaultTimeout(15000);
  errors = []; page.on('pageerror', (error) => errors.push(String(error)));
  session = await page.context().newCDPSession(page);
};
const environment = { ...process.env, LOCALAPPDATA: local, TEMP: temp, TMP: temp, WEBVIEW2_USER_DATA_FOLDER: path.join(work, 'webview'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${DEBUG}` };
const start = async (exe = app) => { child = { pid: spawn(exe, [], { stdio: 'ignore', env: environment }).pid }; await connect(); };
const stop = async (exe = app) => { await browser?.close().catch(() => {}); for (const pid of processesOf(exe)) { try { process.kill(pid); } catch { /* It ended by itself. */ } } await until('the app ends', () => !processesOf(exe).length); await wait(500); };
const notice = () => page.getByRole('region', { name: 'App update', exact: true });
const dialog = () => page.getByRole('dialog', { name: 'App updates' });
const openDialog = async () => { if (!await dialog().isVisible()) await page.getByRole('button', { name: /^App Updates/ }).first().click(); await dialog().waitFor(); };
const checkNow = async () => { await openDialog(); await dialog().getByRole('button', { name: 'Check now' }).click(); await dialog().getByRole('button', { name: 'Check now' }).waitFor(); };
const says = (text) => dialog().getByText(text).waitFor();
const folders = () => fs.readdirSync(temp).filter((name) => name.includes('-updater-'));
const zipOf = async (count, photo) => { const zip = new JSZip(); for (let i = 0; i < count; i++) zip.file(`p/${i}.jpg`, photo); return zip.generateAsync({ type: 'nodebuffer' }); };

(async () => {
  if (registry(UNINSTALL)) { console.error('MetaForge is installed on this PC. Uninstall it first, or test on another PC.'); process.exit(2); }
  if (!process.env.REUSE) build();
  fs.rmSync(work, { recursive: true, force: true }); fs.mkdirSync(temp, { recursive: true });
  const newer = fs.readFileSync(installerOf(NEW)), older = fs.readFileSync(installerOf(OLD));
  const signed = (file, version, key = 'own') => sign(file, version, keyOf(key), 'test');
  const valid = signed(installerOf(NEW), NEW), replayed = signed(installerOf(NEW), '0.0.3'), foreign = signed(installerOf(NEW), NEW, 'other'), outdated = signed(installerOf(OLD), OLD);
  const photo = fs.readFileSync(path.join(__dirname, 'fixtures', 'image.jpg')), comment = Buffer.from('Generated with DALL-E 3');
  const labelled = Buffer.concat([photo.subarray(0, 2), Buffer.from([255, 254, 0, comment.length + 2]), comment, photo.subarray(2)]);
  const leftovers = watchForLeftovers(target), hadKey = hasKey(), shortcutsBefore = shortcuts();
  let failed = 0, passed = 0;
  const check = async (name, run, isNeeded = false) => {
    if (!isNeeded && !name.includes(only)) return;
    const started = Date.now();
    try { const note = await run(); passed++; console.log(`PASS ${name}${note ? ` (${note})` : ''} [${((Date.now() - started) / 1000).toFixed(1)} s]`); }
    catch (error) { failed++; console.log(`FAIL ${name}\n${String(error?.stack ?? error).split('\n').slice(0, 12).join('\n')}`); }
  };

  await check('release: the script accepts its own signature, and no other', async () => {
    const key = fs.readFileSync(`${keyOf('own')}.pub`, 'utf8').trim(), damaged = Buffer.from(newer); damaged[damaged.length >> 1] ^= 1;
    verify(newer, valid, key, NEW);
    assert.throws(() => verify(newer, foreign, key, NEW), /another key/);
    assert.throws(() => verify(newer, replayed, key, NEW), /not for version 0\.0\.2/);
    assert.throws(() => verify(damaged, valid, key, NEW), /does not belong to this file/);
  });

  try {
    assert.equal(install(installerOf(OLD), target), 0, 'the old version is installed');
    assert.equal(registry(UNINSTALL).DisplayVersion, OLD);
    if (!hadKey) saveTestKey();
    await server.open();
    server.latest = offer(NEW, valid); server.file = newer;

    await start();
    await check('start: asks once, tells nothing about the user, and shows the new version with its changes', async () => {
      await notice().getByRole('heading', { name: `Version ${NEW} is available` }).waitFor();
      assert.match(await notice().innerText(), /Reads more cameras\n- <img src=x/);
      assert.equal(await page.evaluate(() => window.injected), undefined);
      assert.deepEqual(server.requests.map(({ method, url }) => `${method} ${url}`), ['GET /latest.json']);
      const { host: _, connection: _c, ...headers } = server.requests[0].headers;
      assert.deepEqual(headers, { accept: 'application/json', 'user-agent': 'MetaForge' });
      await notice().getByRole('button', { name: 'Later' }).click(); assert.equal(await notice().count(), 0);
      await openDialog(); await says(`MetaForge ${OLD} is installed`); await dialog().getByRole('heading', { name: `Version ${NEW} is available` }).waitFor();
      assert.deepEqual(errors, []);
    });
    await check('page: cannot use the updater or the network by itself', async () => {
      const tried = await page.evaluate(async (address) => {
        const attempt = async (run) => { try { await run(); return 'allowed'; } catch (error) { return String(error?.message ?? error); } }, { invoke } = window.__TAURI_INTERNALS__;
        return { check: await attempt(() => invoke('plugin:updater|check')), install: await attempt(() => invoke('plugin:updater|download_and_install', { rid: 1, onEvent: '__CHANNEL__:1' })), server: await attempt(() => fetch(address)) };
      }, `http://127.0.0.1:${PORT}/latest.json`);
      for (const [name, result] of Object.entries(tried)) assert.notEqual(result, 'allowed', name);
      assert.match(tried.check, /not allowed/); assert.equal(asked('/'), 1);
    });
    await stop();

    await check('start: on the same day it remembers the new version without asking again', async () => {
      await start(); await notice().waitFor(); await wait(500); assert.equal(asked('/'), 1); await stop();
    });
    await check('start: a copy that was not installed offers no update', async () => {
      const copy = path.join(work, 'copy'), exe = path.join(copy, 'MetaForge.exe');
      fs.cpSync(target, copy, { recursive: true, filter: (name) => path.basename(name) !== 'uninstall.exe' });
      assert.ok(saved('updates.json').found, 'the installed copy found one');
      await start(exe); await openDialog(); await says('This copy cannot update itself');
      assert.equal(await dialog().getByRole('button', { name: 'Check now' }).count(), 0); await page.keyboard.press('Escape');
      assert.equal(await notice().count(), 0); assert.equal(asked('/'), 1); await stop(exe);
    });
    await check('start: turned off, it neither asks nor shows anything', async () => {
      await start(); await openDialog(); await dialog().getByRole('checkbox', { name: 'Look for new versions automatically' }).uncheck();
      await until('the choice is saved', () => saved('updates.json').automatic === false); await stop();
      remember({ ...saved('updates.json'), checked: 0 });
      await start(); await wait(1500); assert.equal(asked('/'), 1); assert.equal(await notice().count(), 0);
      await openDialog(); assert.equal(await dialog().getByRole('checkbox').isChecked(), false); await stop();
    });
    await check('start: without a connection nothing happens, and the next start tries again', async () => {
      remember({ automatic: true, checked: 0 }); await server.close();
      await start(); await wait(2500);
      assert.equal(await notice().count(), 0); assert.equal(await page.getByRole('button', { name: 'Dismiss notification' }).count(), 0); assert.deepEqual(errors, []);
      await checkNow(); await says('GitHub could not be reached'); await stop();
      await server.open(); server.requests = [];
      await start(); await notice().waitFor(); assert.equal(asked('/latest.json'), 1);
    });
    if (!processesOf(app).length) await start();

    await check('check: an older version, the same version and useless answers are ignored', async () => {
      for (const [answer, text] of [[offer(OLD, outdated), 'You have the newest version'], [offer('0.0.0', outdated), 'You have the newest version'], ['<html>', 'no information about new versions'], ['{"version":"0.0.9","platforms":{}}', 'no information about new versions'], [null, 'no information about new versions']]) {
        server.latest = answer; await checkNow(); await says(text);
      }
    });
    await check('install: refuses wrong signatures and broken downloads, and goes on working', async () => {
      const damaged = Buffer.from(newer); damaged[damaged.length >> 1] ^= 1;
      const half = (response) => { response.writeHead(200, { 'Content-Length': newer.length }); response.write(newer.subarray(0, newer.length >> 1), () => response.destroy()); };
      const invalid = 'does not have a valid signature', broken = 'The download was interrupted';
      for (const [what, version, signature, file, text] of [
        ['signed with another key', NEW, foreign, newer, invalid], ['signed for another version', NEW, replayed, newer, invalid], ['an old version that claims to be new', '0.0.9', outdated, older, invalid],
        ['damaged', NEW, valid, damaged, invalid], ['no signature', NEW, 'bm9uZQ==', newer, invalid], ['ends too early', NEW, valid, half, broken], ['missing', NEW, valid, null, broken]
      ]) {
        server.latest = offer(version, signature); server.file = file;
        await checkNow(); await dialog().getByRole('button', { name: 'Update and restart' }).click();
        await says(text).catch(() => { throw new Error(`${what}: no message`); });
        assert.ok(isAlive(child.pid), what); assert.deepEqual(folders(), [], what); assert.equal(registry(UNINSTALL).DisplayVersion, OLD, what);
      }
    });

    server.latest = offer(NEW, valid); server.file = newer; server.requests = [];
    const update = () => dialog().getByRole('button', { name: 'Update and restart' }).click();
    await check('install: waits while the right-click menu is still cleaning', async () => {
      const file = path.join(work, 'menu', 'a.jpg'); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, labelled);
      const other = spawn(app, ['--clean', file], { stdio: 'ignore', env: environment });
      await until('the photo is cleaned', () => fs.existsSync(path.join(work, 'menu', 'a-clean.jpg')));
      await checkNow(); await update(); await says('still cleaning files from the right-click menu');
      assert.ok(isAlive(other.pid)); assert.deepEqual(folders(), []);
      answerDialog(other.pid, 'Close'); await until('the other process ends', () => !isAlive(other.pid));
    });
    await check('install: stays open when Windows does not start the installer', async () => {
      // Nobody may run programs among the temporary files.
      spawnSync('icacls.exe', [temp, '/deny', '*S-1-1-0:(OI)(IO)(X)']);
      try {
        await checkNow(); await update(); await says('Windows could not start the installer');
        assert.ok(isAlive(child.pid)); assert.equal(registry(UNINSTALL).DisplayVersion, OLD);
      } finally { spawnSync('icacls.exe', [temp, '/remove:d', '*S-1-1-0']); }
      for (const name of folders()) fs.rmSync(path.join(temp, name), { recursive: true });
    });
    // From here on the checks belong together, so ONLY does not leave any of them out.
    await page.keyboard.press('Escape');
    await page.getByLabel('Choose image files').first().setInputFiles({ name: 'open.jpg', mimeType: 'image/jpeg', buffer: photo });
    await page.getByRole('group', { name: 'open.jpg', exact: true }).first().waitFor(); await wait(300);
    await check('install: asks first while images are loaded, and keeps the app open when told so', async () => {
      await checkNow(); await update();
      assert.match(answerDialog(child.pid, 'Keep open'), /images in the list/);
      await says('downloaded and ready'); assert.ok(isAlive(child.pid)); assert.deepEqual(folders(), []);
    }, true);

    // The real update, with several jobs running and a setting that was changed just before.
    const downloads = asked('/setup.exe'), archive = await zipOf(20000, labelled), names = Array.from({ length: 24 }, (_, index) => `many ${index}.zip`), many = path.join(work, 'many');
    fs.mkdirSync(many); for (const name of names) fs.writeFileSync(path.join(many, name), archive);
    for (const name of shortcuts().filter((item) => !shortcutsBefore.includes(item) && item.includes('Desktop'))) fs.rmSync(name);
    await page.keyboard.press('Escape');
    await page.evaluate(() => { localStorage.setItem('kept-by-the-update', 'yes'); window.history.pushState(null, '', '/?view=ai-labels'); window.dispatchEvent(new PopStateEvent('popstate')); });
    await page.getByRole('heading', { name: 'Clean files on this PC' }).waitFor();
    await openDialog();
    await page.getByLabel('Choose ZIP archives or photos').first().evaluate((input) => { window.chosenInput = input; });
    const { result } = await session.send('Runtime.evaluate', { expression: 'window.chosenInput' });
    await page.evaluate(() => { [...document.querySelectorAll('input[type=radio], button[role=radio]')].find((item) => /location & device/.test(item.closest('label')?.textContent ?? item.textContent))?.click(); });
    await until('the cleaning level is saved', () => saved('cleaning-options.json').level === 'private');
    await session.send('DOM.setFileInputFiles', { files: names.map((name) => path.join(many, name)), objectId: result.objectId });
    await until('the first job runs', () => page.getByText(/^many \d+\.zip: /).count());
    const explorer = CLASSES.map(menuCommand), before = child.pid;
    await check(`install: ${OLD} replaces itself with ${NEW} and starts again`, async () => {
      await update(); assert.match(answerDialog(before, 'Install'), /any job that is running/);
      await until('the app ends', () => !isAlive(before));
      await until('the new version is installed', () => registry(UNINSTALL)?.DisplayVersion === NEW, 60000);
      [child.pid] = await until('the new version starts', () => { const found = processesOf(app); return found.length && found; }, 30000);
      assert.equal(asked('/setup.exe'), downloads, 'the installer was not downloaded twice');
      assert.match(powershell(`(Get-Item '${app}').VersionInfo.ProductVersion`), /^0\.0\.2/);
    }, true);
    await check('install: jobs were stopped first and left nothing unfinished', async () => {
      const written = fs.readdirSync(many).filter((name) => !names.includes(name));
      assert.ok(written.length < names.length, 'jobs were still running');
      for (const name of written) assert.match(name, /^many \d+-clean\.zip$/);
      if (written.length) assert.equal(Object.keys((await JSZip.loadAsync(fs.readFileSync(path.join(many, written.at(-1))))).files).filter((name) => name.endsWith('.jpg')).length, 20000);
      return `${written.length} of ${names.length} were done`;
    }, true);
    await check('kept: Explorer entries, the saved key, cleaning options, and a deleted desktop shortcut', async () => {
      assert.deepEqual(CLASSES.map(menuCommand), explorer); assert.ok(CLASSES.every(menu)); assert.ok(hasKey());
      assert.equal(saved('cleaning-options.json').level, 'private'); assert.equal(saved('updates.json').automatic, true);
      assert.deepEqual(shortcuts().filter((name) => !shortcutsBefore.includes(name) && name.includes('Desktop')), [], 'a deleted shortcut stays deleted');
    }, true);
    await check(`after: ${NEW} has the settings of the page, and does not go back to ${OLD}`, async () => {
      // The installer starts the app like Explorer does, so it may not have the settings of this test.
      const inherits = await fetch(`http://127.0.0.1:${DEBUG}/json/version`).then(() => true, () => wait(3000).then(() => fetch(`http://127.0.0.1:${DEBUG}/json/version`)).then(() => true, () => false));
      if (inherits) await connect(); else { await stop(); await start(); }
      assert.equal(await page.evaluate(() => localStorage.getItem('kept-by-the-update')), 'yes');
      assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem('metaforge_storage_v2'))).state.aiCleanLevel, 'private');
      await openDialog(); await says(`MetaForge ${NEW} is installed`); await wait(500); assert.equal(await notice().count(), 0);
      await checkNow(); await says('You have the newest version');
      server.latest = offer(OLD, outdated); await checkNow(); await says('You have the newest version');
      return `started by the installer ${inherits ? 'with' : 'without'} the settings of this test`;
    }, true);
    await check('after: the downloaded installer is deleted at the next start', async () => {
      await stop(); await start(); await until('the installer is deleted from the temporary files', () => !folders().length, 10000);
    }, true);
  } catch (error) { failed++; console.log(`FAIL ${error?.stack ?? error}`); }

  await stop().catch(() => {});
  if (server.http?.listening) await server.close();
  await uninstall(target);
  if (!hadKey) deleteTestKey();
  const left = [...leftovers(), ...(!hadKey && hasKey() ? ['the test key'] : [])];
  if (left.length) { failed++; console.log(`FAIL left behind: ${left.join('; ')}`); } else { passed++; console.log('PASS nothing is left after uninstalling'); }
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
