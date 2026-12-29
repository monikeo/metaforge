/*
 * Publishes the version in package.json as a release on GitHub, where installed apps find it.
 *
 *   node scripts/release.cjs              checks, builds, tests, signs, asks, and publishes
 *   node scripts/release.cjs --prepare    the same without publishing; the files end up in release/
 *
 * The private key stays outside the project: METAFORGE_UPDATE_KEY, or .tauri\metaforge.key in the user folder. Only the Tauri
 * command line reads it. This script asks for its password, hands it over, and neither shows nor saves it.
 */
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const readline = require('node:readline/promises'), { Writable } = require('node:stream');

const root = path.join(__dirname, '..'), release = path.join(root, 'release');
const tauri = path.join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');

/** Signs a file for one version of the app and returns the signature. The app refuses it for any other version. */
function sign(file, version, key, password) {
  const { TAURI_SIGNING_PRIVATE_KEY: _, ...env } = process.env;
  const { status, stderr } = spawnSync(process.execPath, [tauri, 'signer', 'sign', '--private-key-path', key, '--app-version', version, file], { encoding: 'utf8', env: { ...env, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password } });
  if (status !== 0) throw new Error(`${path.basename(file)} could not be signed. ${/password/i.test(stderr) ? 'The password is wrong.' : stderr.trim()}`);
  return fs.readFileSync(`${file}.sig`, 'utf8').trim();
}

/** Does what the app does before it installs an update, so nothing is published that every app would refuse. */
function verify(data, signature, publicKey, version) {
  const lines = (text) => Buffer.from(text, 'base64').toString('utf8').split('\n').map((line) => line.trim());
  // The formats of minisign: two letters for the method, eight bytes for the key's ID, then the key or the signature.
  const key = Buffer.from(lines(publicKey)[1] ?? '', 'base64'), [, own = '', comment = '', whole = ''] = lines(signature), signed = Buffer.from(own, 'base64');
  if (key.length !== 42 || signed.length !== 74) throw new Error('This is not a public key and a signature of Tauri.');
  if (!key.subarray(2, 10).equals(signed.subarray(2, 10))) throw new Error('The signature was made with another key than the one in desktop/tauri.conf.json.');
  const ed25519 = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), key.subarray(10)]), format: 'der', type: 'spki' });
  const trusted = comment.replace(/^trusted comment: /, ''), isHashed = signed.toString('latin1', 0, 2) === 'ED';
  const isValid = crypto.verify(null, isHashed ? crypto.createHash('blake2b512').update(data).digest() : data, ed25519, signed.subarray(10))
    && crypto.verify(null, Buffer.concat([signed.subarray(10), Buffer.from(trusted)]), ed25519, Buffer.from(whole, 'base64'));
  if (!isValid) throw new Error('The signature does not belong to this file.');
  if (!trusted.split('\t').includes(`version:${version}`)) throw new Error(`The signature is not for version ${version}: ${trusted}`);
}

/** The file that installed apps read to learn about a new version. */
const describe = ({ version, notes, url, signature }) => JSON.stringify({ version, notes, pub_date: new Date().toISOString(), platforms: { 'windows-x86_64': { signature, url } } }, null, 2);

/** The changes of one version in CHANGELOG.md: everything below its heading. */
function changes(text, version) {
  const parts = text.replace(/\r\n/g, '\n').split(/^## /m).slice(1), own = parts.find((part) => part.split('\n')[0].trim() === version);
  return own?.split('\n').slice(1).join('\n').trim() ?? '';
}

async function ask(question, isSecret = false) {
  // What is typed is not repeated on the screen when it is secret.
  const output = isSecret ? new Writable({ write: (_chunk, _encoding, done) => done() }) : process.stdout;
  const lines = readline.createInterface({ input: process.stdin, output, terminal: process.stdin.isTTY });
  if (isSecret) process.stdout.write(question);
  try { return await lines.question(isSecret ? '' : question); }
  finally { lines.close(); if (isSecret) process.stdout.write('\n'); }
}

async function main() {
  const isPublishing = !process.argv.includes('--prepare');
  const run = (command, args, options) => spawnSync(command, args, { cwd: root, encoding: 'utf8', windowsHide: true, ...options });
  const read = (command, ...args) => { const { status, stdout, stderr, error } = run(command, args); if (status || error) throw new Error(`${command} ${args.join(' ')}: ${(error?.message ?? stderr).trim()}`); return stdout.trim(); };
  const node = (...args) => { if (run(process.execPath, args, { stdio: 'inherit' }).status) throw new Error(`${path.basename(args[0])} failed. Nothing was published.`); };

  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const { pubkey, endpoints: [address], ...updater } = JSON.parse(fs.readFileSync(path.join(root, 'desktop', 'tauri.conf.json'), 'utf8')).plugins.updater;
  const [, repository] = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/latest\/download\/latest\.json$/.exec(address) ?? [];
  const tag = `v${version}`, key = path.resolve(process.env.METAFORGE_UPDATE_KEY || path.join(os.homedir(), '.tauri', 'metaforge.key'));
  const notes = changes(fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'), version);

  // Everything that can go wrong is checked before the long build.
  if (!repository || !updater.requireSignedVersion || Object.keys(updater).some((name) => name.startsWith('dangerous'))) throw new Error('The update settings in desktop/tauri.conf.json are not the ones for releases.');
  if (!pubkey) throw new Error('desktop/tauri.conf.json has no public key yet. See "Publish a version" in README.md.');
  if (!fs.existsSync(key)) throw new Error(`The private key is missing: ${key}`);
  if (!path.relative(root, key).startsWith('..') && !path.isAbsolute(path.relative(root, key))) throw new Error('Keep the private key outside the project.');
  if (fs.existsSync(`${key}.pub`) && fs.readFileSync(`${key}.pub`, 'utf8').trim() !== pubkey) throw new Error(`${key} does not belong to the public key in desktop/tauri.conf.json.`);
  if (!notes) throw new Error(`CHANGELOG.md has no changes under "## ${version}".`);
  if (isPublishing) {
    read('gh', 'auth', 'status');
    read('git', 'fetch', 'origin', 'main');
    if (read('git', 'status', '--porcelain')) throw new Error('Commit or undo your changes first. A release contains what is on GitHub.');
    if (read('git', 'rev-parse', 'HEAD') !== read('git', 'rev-parse', 'FETCH_HEAD')) throw new Error('This is not the newest state of main on GitHub. Merge and pull first.');
    if (read('git', 'ls-remote', '--tags', 'origin', `refs/tags/${tag}`)) throw new Error(`${tag} is published already. Raise the version in package.json.`);
  }

  const password = process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? await ask(`Password of ${key}: `, true);
  const trial = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'metaforge-release-')), 'trial.txt');
  try { fs.writeFileSync(trial, version); verify(fs.readFileSync(trial), sign(trial, version, key, password), pubkey, version); }
  finally { fs.rmSync(path.dirname(trial), { recursive: true, force: true }); }

  node(path.join(__dirname, 'desktop.cjs'), 'build');
  node(path.join(root, 'tests', 'desktop-app.cjs'));

  const name = `MetaForge_${version}_x64-setup.exe`, installer = path.join(release, name), latest = path.join(release, 'latest.json'), text = path.join(release, 'notes.md');
  const signature = sign(installer, version, key, password);
  verify(fs.readFileSync(installer), signature, pubkey, version);
  fs.writeFileSync(latest, describe({ version, notes, signature, url: `https://github.com/${repository}/releases/download/${tag}/${name}` }));
  fs.writeFileSync(text, `${notes}\n`);
  console.log(`\nMetaForge ${version} is ready in release/. Its changes:\n\n${notes}\n`);
  if (!isPublishing) return;

  const answer = await ask(`Publish it on github.com/${repository} for everyone? Installed apps will offer it. Type the version to confirm: `);
  if (answer.trim() !== version) { console.log('Nothing was published.'); return; }
  // The release becomes visible when both files are there, so no app can find one without the other.
  if (run('gh', ['release', 'create', tag, installer, latest, '--repo', repository, '--target', read('git', 'rev-parse', 'HEAD'), '--title', `MetaForge ${version}`, '--notes-file', text], { stdio: 'inherit' }).status) throw new Error('GitHub did not accept the release. Look at its releases page before you try again.');
}

if (require.main === module) main().catch((error) => { console.error(error.message); process.exit(1); });
module.exports = { sign, verify, describe, changes };
