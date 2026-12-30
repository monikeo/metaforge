/* What the tests of the Windows app share: dialog boxes, the registry, and everything the installer adds to Windows. */
const fs = require('node:fs'), path = require('node:path');
const { spawnSync } = require('node:child_process');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (what, test, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await wait(50)) { const value = await test(); if (value) return value; } throw new Error(`Timed out: ${what}`); };
const run = (command, args) => spawnSync(command, args, { encoding: 'utf8', windowsHide: true });
const powershell = (script) => {
  const { stdout, stderr } = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
  return `${stdout}${stderr}`.trim();
};
/** The texts of the dialog box that a process shows, after pressing its button with the given name. */
const answerDialog = (pid, button, seconds = 20) => powershell(`
  [Console]::OutputEncoding = [Text.Encoding]::UTF8
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
  Add-Type -Namespace Native -Name Window -MemberDefinition '
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string type, string title);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr a, IntPtr b);'
  for ($i = 0; $i -lt ${seconds * 5}; $i++) {
    # Every dialog box of Windows has this window type.
    for ($window = [IntPtr]::Zero; ($window = [Native.Window]::FindWindowEx([IntPtr]::Zero, $window, '#32770', [NullString]::Value)) -ne [IntPtr]::Zero;) {
      $owner = 0; [void][Native.Window]::GetWindowThreadProcessId($window, [ref]$owner)
      if ($owner -ne ${pid} -or -not [Native.Window]::IsWindowVisible($window)) { continue }
      $parts = [Windows.Automation.AutomationElement]::FromHandle($window).FindAll('Descendants', [Windows.Automation.Condition]::TrueCondition)
      $button = $parts | Where-Object { $_.Current.Name -eq '${button}' -and $_.Current.NativeWindowHandle } | Select-Object -First 1
      if (-not $button) { continue }
      # The texts are there a moment after the buttons.
      $texts = $parts | ForEach-Object { $_.Current.Name } | Out-String
      if ($texts -ne $previous) { $previous = $texts; continue }
      $texts
      # Windows can drop this message while another program is in front, so it is sent until the dialog box is gone.
      $target = [IntPtr]$button.Current.NativeWindowHandle
      for ($n = 0; $n -lt 200 -and [Native.Window]::IsWindowVisible($window); $n++) {
        if ($n % 10 -eq 0) { [void][Native.Window]::PostMessage($target, 0xF5, [IntPtr]::Zero, [IntPtr]::Zero) } # BM_CLICK
        Start-Sleep -Milliseconds 30
      }
      exit
    }
    Start-Sleep -Milliseconds 200
  }
  'no dialog'`);

/** The processes that run a program, by its full path. */
const processesOf = (program) => powershell(`Get-Process -Name '${path.basename(program, '.exe')}' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${program}' } | ForEach-Object { $_.Id }`).split(/\s+/).filter(Boolean).map(Number);
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/* ---------------------------------------------------------------- What the installer adds */

const CLASSES = ['Directory', ...['zip', 'jpg', 'jpeg', 'jfif', 'png', 'webp', 'gif', 'heic', 'heif', 'avif', 'tif', 'tiff'].map((type) => `SystemFileAssociations\\.${type}`)];
const UNINSTALL = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\MetaForge';
/** The values of a registry key, or null. */
const registry = (key) => {
  const { status, stdout } = run('reg.exe', ['query', key]);
  return status ? null : Object.fromEntries([...stdout.matchAll(/^ {4}(.+?) {4}REG_\w+ {4}(.*?)\r?$/gm)].map(([, name, value]) => [name, value]));
};
const menu = (name) => registry(`HKCU\\Software\\Classes\\${name}\\shell\\MetaForge`);
/** The command that Explorer runs for its menu entry. */
const menuCommand = (name) => run('reg.exe', ['query', `HKCU\\Software\\Classes\\${name}\\shell\\MetaForge\\command`, '/ve']).stdout;
const shortcuts = () => [path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs'), path.join(process.env.USERPROFILE, 'Desktop')]
  .flatMap((folder) => fs.existsSync(folder) ? fs.readdirSync(folder, { recursive: true }).filter((name) => /MetaForge\.lnk$/i.test(name)).map((name) => path.join(folder, name)) : []);
const appData = path.join(process.env.LOCALAPPDATA, 'com.metaforge.desktop'), KEY = 'MetaForge/Gemini API key';
const hasKey = () => run('cmdkey.exe', ['/list']).stdout.includes(KEY);
const saveTestKey = () => spawnSync('cmdkey.exe', [`/generic:"${KEY}"`, '/user:test', '/pass:made-up'], { windowsVerbatimArguments: true });
const deleteTestKey = () => spawnSync('cmdkey.exe', [`/delete:"${KEY}"`], { stdio: 'ignore', windowsVerbatimArguments: true });
/** Remembers what is there before an installation, and tells afterwards what the uninstaller left behind. */
const watchForLeftovers = (target) => {
  const classesBefore = CLASSES.map((name) => Boolean(registry(`HKCU\\Software\\Classes\\${name}`))), shortcutsBefore = shortcuts();
  return () => [
    ...(fs.existsSync(target) ? [`${target}: ${fs.readdirSync(target).join(', ')}`] : []), ...(registry(UNINSTALL) ? [UNINSTALL] : []), ...(registry('HKCU\\Software\\MetaForge') ? ['HKCU\\Software\\MetaForge'] : []),
    ...CLASSES.filter(menu), ...CLASSES.filter((name, index) => !classesBefore[index] && registry(`HKCU\\Software\\Classes\\${name}`)), ...shortcuts().filter((name) => !shortcutsBefore.includes(name))
  ];
};
/** Installs without questions. Quotes around the folder are not allowed here: everything after /D= is the path. */
const install = (installer, target) => spawnSync(installer, ['/S', `/D=${target}`], { windowsVerbatimArguments: true }).status;
const uninstall = async (target, ...options) => {
  if (!fs.existsSync(path.join(target, 'uninstall.exe'))) return;
  spawnSync(path.join(target, 'uninstall.exe'), ['/S', ...options]);
  // The uninstaller continues in a copy of itself.
  for (let i = 0; i < 100 && (fs.existsSync(target) || registry(UNINSTALL)); i++) await wait(200);
};

module.exports = { wait, until, run, powershell, answerDialog, processesOf, isAlive, CLASSES, UNINSTALL, registry, menu, menuCommand, shortcuts, appData, hasKey, saveTestKey, deleteTestKey, watchForLeftovers, install, uninstall };
