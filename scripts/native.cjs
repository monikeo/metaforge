/*
 * Runs Cargo and other native build commands with the compiler, downloaded packages and build output outside the project.
 *
 *   node scripts/native.cjs cargo test --manifest-path engine/Cargo.toml
 *
 * The folder is METAFORGE_BUILD_DIR, or D:\metaforge-build, or a folder in the user profile when there is no D: drive.
 * It must not be inside the project: build output is several gigabytes, and the project may be in a synced folder.
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');

const windows = process.platform === 'win32';
const buildDir = process.env.METAFORGE_BUILD_DIR || (windows && fs.existsSync('D:\\') ? 'D:\\metaforge-build' : path.join(os.homedir(), '.metaforge-build'));
const env = { ...process.env, CARGO_HOME: process.env.CARGO_HOME || path.join(buildDir, 'cargo'), CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR || path.join(buildDir, 'target') };
// The GNU toolchain needs a linker and a resource compiler. The portable WinLibs build provides both without installing anything.
const compiler = path.join(buildDir, 'winlibs', 'mingw64', 'bin'), pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
if (fs.existsSync(compiler)) env[pathKey] = `${compiler}${path.delimiter}${env[pathKey] ?? ''}`;

if (require.main === module) {
  const [command, ...args] = process.argv.slice(2);
  if (!command) { console.log(buildDir); process.exit(0); }
  fs.mkdirSync(buildDir, { recursive: true });
  const { status, error } = spawnSync(command, args, { stdio: 'inherit', env });
  if (error) console.error(`Could not run ${command}: ${error.message}`);
  process.exit(status ?? 1);
}
module.exports = { buildDir, env };
