/*
 * Installs the newest installer in release/ into a temporary folder, checks what it added, runs the app tests with the
 * installed program, uninstalls it and checks that nothing is left.
 *
 *   node tests/desktop-installer.cjs
 *
 * It stops when MetaForge is already installed, because installer and uninstaller would change that copy.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const { buildDir } = require('../scripts/native.cjs');
const { wait, run, processesOf, CLASSES, UNINSTALL, registry, menu, menuCommand, shortcuts, appData, hasKey, saveTestKey, watchForLeftovers, install, uninstall } = require('./desktop-helpers.cjs');

const root = path.join(__dirname, '..'), release = path.join(root, 'release'), target = path.join(buildDir, 'install-test', 'MetaForge');
const installer = fs.readdirSync(release).filter((name) => name.endsWith('-setup.exe')).map((name) => path.join(release, name)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
/** Opens the menu entry the way Explorer does, and returns the names of all entries for each file. */
const openFromExplorer = (folder, names, start) => {
  const { stdout, stderr } = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $folder = (New-Object -ComObject Shell.Application).Namespace('${folder}')
    foreach ($name in '${names.join("','")}') { "$name|" + (($folder.ParseName($name).Verbs() | ForEach-Object { $_.Name }) -join '|') }
    ($folder.ParseName('${start}').Verbs() | Where-Object { $_.Name -eq 'Clean with MetaForge' }).DoIt()
    # Explorer starts programs in the background. This process has to stay until that is done.
    Start-Sleep -Seconds 2`]);
  // Menu extensions of other programs also write to stderr.
  if (!stdout.trim()) console.log(stderr.trim());
  return Object.fromEntries(stdout.trim().split(/\r?\n/).map((line) => line.split('|')).map(([name, ...entries]) => [name, entries]));
};

(async () => {
  assert.ok(installer, 'Run "npm run desktop:build" first.');
  if (registry(UNINSTALL)) { console.error('MetaForge is installed on this PC. Uninstall it first, or test on another PC.'); process.exit(2); }
  const shortcutsBefore = shortcuts(), leftovers = watchForLeftovers(target);
  // The choice to delete settings and key is only tested when there are none that belong to someone.
  const untouched = !fs.existsSync(appData) && !hasKey();
  let failed = false;
  try {
    assert.equal(install(installer, target), 0, 'the installer reports success');
    const files = fs.readdirSync(target).sort(); console.log(`installed: ${files.join(', ')}`);
    for (const name of ['MetaForge.exe', 'metaforge-cli.exe', 'WebView2Loader.dll', 'uninstall.exe']) assert.ok(files.includes(name), name);
    for (const name of CLASSES) {
      assert.equal(menu(name)?.MultiSelectModel, 'Player', name);
      assert.ok(menuCommand(name).includes(`"${path.join(target, 'MetaForge.exe')}" --clean "%1"`), menuCommand(name));
    }
    const listed = registry(UNINSTALL); console.log(`listed as: ${listed.DisplayName} ${listed.DisplayVersion}, ${listed.EstimatedSize}`);
    assert.equal(listed.DisplayVersion, require('../package.json').version);
    console.log(`shortcuts: ${shortcuts().filter((name) => !shortcutsBefore.includes(name)).join(', ') || 'none'}`);
    const folder = path.join(path.dirname(target), 'files'), photo = fs.readFileSync(path.join(__dirname, 'fixtures', 'image.jpg'));
    fs.mkdirSync(path.join(folder, 'Trip'), { recursive: true }); for (const name of ['a.jpg', 'set.zip', 'notes.txt']) fs.writeFileSync(path.join(folder, name), photo);
    const entries = openFromExplorer(folder, ['a.jpg', 'set.zip', 'Trip', 'notes.txt'], 'a.jpg');
    assert.deepEqual(Object.entries(entries).map(([name, all]) => [name, all.includes('Clean with MetaForge')]), [['a.jpg', true], ['set.zip', true], ['Trip', true], ['notes.txt', false]]);
    for (let i = 0; i < 50 && !fs.existsSync(path.join(folder, 'a-clean.jpg')); i++) await wait(200);
    assert.ok(fs.existsSync(path.join(folder, 'a-clean.jpg')), 'the entry of Explorer cleans the photo'); console.log('PASS Explorer offers "Clean with MetaForge" for images, ZIPs and folders, and it works');
    // Its summary is still open.
    for (const pid of processesOf(path.join(target, 'MetaForge.exe'))) process.kill(pid);
    // Only what belongs to Windows may be needed, not the compiler this PC has.
    const { status, stdout, stderr } = spawnSync(process.execPath, [path.join(__dirname, 'desktop-app.cjs'), target], { encoding: 'utf8', env: { ...process.env, PATH: `${process.env.SystemRoot}\\System32;${process.env.SystemRoot};${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0` } });
    console.log((stdout + stderr).trim()); assert.equal(status, 0, 'the installed app passes its tests');
  } catch (error) { failed = true; console.log(`FAIL ${error.message}`); }
  if (fs.existsSync(path.join(target, 'uninstall.exe'))) {
    if (untouched) { fs.mkdirSync(appData, { recursive: true }); fs.writeFileSync(path.join(appData, 'cleaning-options.json'), '{}'); saveTestKey(); console.log(`a test key is saved: ${hasKey()}`); }
    else console.log('settings or a key exist already, so deleting them is not tested');
    await uninstall(target, ...(untouched ? ['/DELETEAPPDATA'] : []));
  }
  const left = [...leftovers(), ...(untouched && fs.existsSync(appData) ? [appData] : []), ...(untouched && hasKey() ? ['the saved key'] : [])];
  fs.rmSync(path.dirname(target), { recursive: true, force: true });
  console.log(left.length ? `FAIL left behind: ${left.join('; ')}` : 'PASS nothing is left after uninstalling');
  process.exit(failed || left.length ? 1 : 0);
})();
