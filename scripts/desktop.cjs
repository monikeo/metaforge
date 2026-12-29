/*
 * Builds the Windows desktop app.
 *
 *   node scripts/desktop.cjs web      the interface as static files, in desktop/dist
 *   node scripts/desktop.cjs build    interface, app and installer; the installer ends up in release/
 *   node scripts/desktop.cjs dev      the app with live reload of the interface
 */
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs'), path = require('node:path');
const { env } = require('./native.cjs');

const root = path.join(__dirname, '..'), desktop = path.join(root, 'desktop'), release = path.join(root, 'release');
const next = path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next'), tauri = path.join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
const settings = { ...env, NEXT_PUBLIC_DESKTOP: '1', NEXT_TELEMETRY_DISABLED: '1' };
function run(script, args, cwd) {
  const { status, error } = spawnSync(process.execPath, [script, ...args], { cwd, env: settings, stdio: 'inherit' });
  if (error) console.error(error.message);
  if (status) process.exit(status);
}

function buildWeb() {
  run(next, ['build', '--webpack'], root);
  // Next.js builds every version in .next. Without its ID, "npm start" asks for a new web build instead of serving this one.
  fs.rmSync(path.join(root, '.next', 'BUILD_ID'), { force: true });
}
function build() {
  buildWeb();
  const bundles = path.join(env.CARGO_TARGET_DIR, 'release', 'bundle', 'nsis');
  fs.rmSync(bundles, { recursive: true, force: true });
  run(tauri, ['build', '--ci'], desktop);
  fs.mkdirSync(release, { recursive: true });
  for (const name of fs.readdirSync(bundles).filter((file) => file.endsWith('.exe'))) {
    const target = path.join(release, name.replaceAll(' ', '-'));
    fs.copyFileSync(path.join(bundles, name), target);
    console.log(`${path.relative(root, target)} (${(fs.statSync(target).size / 1048576).toFixed(1)} MB)`);
  }
}
function dev() {
  const server = spawn(process.execPath, [next, 'dev', '--webpack'], { cwd: root, env: settings, stdio: 'inherit' });
  process.on('exit', () => server.kill());
  run(tauri, ['dev', '--no-watch'], desktop);
}

const commands = { web: buildWeb, build, dev }, command = commands[process.argv[2]];
if (process.platform !== 'win32') { console.error('The desktop app can only be built on Windows.'); process.exit(1); }
if (!command) { console.error(`Use one of: ${Object.keys(commands).join(', ')}`); process.exit(2); }
command();
