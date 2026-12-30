// Setup's own script (build/installer.nsh): built whole with electron-builder's compiler, never run; its macros run alone in a
// small silent program inside a temporary folder, with a registry key and folders of its own.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { build, version, description } = require('../package.json');

const root = path.join(__dirname, '..'), windows = process.platform === 'win32';
const guid = `agentrix-test-${randomUUID()}`, key = `HKCU\\Software\\${guid}`;
const BIN = '\\resources\\integration\\bin';
let folder, target, missing = windows ? '' : 'Windows only';

// The program around the macros: MODE in the environment names the one to run, the last line it writes is what the test reads.
const HARNESS = `
!pragma warning disable 6001 ; variables only the whole Setup uses
Var newDesktopLink
Var oldDesktopLink
Var appExe
Var launchLink
!include "common.nsh"
!if "\${APP_EXECUTABLE_FILENAME}" == "${build.executableName}.exe"
  !error "Where PowerShell does not answer, the check ends every program of this name: the harness needs one of its own."
!endif
!include "MUI2.nsh"
!include "multiUser.nsh"
!include "allowOnlyOneInstallerInstance.nsh"
!macroundef agentrixFindDesktopLink
!macro agentrixFindDesktopLink CONTEXT
  SetShellVarContext \${CONTEXT}
  \${if} \${FileExists} "$EXEDIR\\\${CONTEXT} desktop.lnk"
    StrCpy $R0 1
  \${endif}
!macroend
!undef HWND_BROADCAST
!define HWND_BROADCAST 0
!insertmacro MUI_PAGE_INSTFILES
!insertmacro addLangs
RequestExecutionLevel user
SilentInstall silent
Function check
  !insertmacro customUnInstallCheck
FunctionEnd
Function .onInit
  InitPluginsDir
  ReadEnvStr $0 MODE
  ReadEnvStr $perMachineInstallationFolder ALLUSERS
  StrCpy $hasPerMachineInstallation "1"
  StrCpy $installMode all
  \${if} $0 == init
    !insertmacro customInit
  \${else}
    !insertmacro setInstallModePerUser
    StrCpy $appExe "$INSTDIR\\Agentrix.exe"
    StrCpy $launchLink "a shortcut"
    StrCpy $oldDesktopLink "$EXEDIR\\old desktop.lnk"
    StrCpy $newDesktopLink "desktop"
  \${endif}
  \${if} $0 == install
    !insertmacro customInstall
  \${elseif} $0 == uninstall
    !insertmacro customUnInstall
  \${elseif} $0 == running
    !insertmacro CHECK_APP_RUNNING
  \${elseif} $0 == desktop
    !insertmacro agentrixDesktopLink
  \${elseif} $0 == failed
    ClearErrors
    StrCpy $R0 2
    Call check
  \${endif}
  StrCpy $newDesktopLink $newDesktopLink 7
  FileOpen $1 "$EXEDIR\\result.txt" w
  FileWriteUTF16LE $1 "$hasPerMachineInstallation|$installMode|$INSTDIR|$launchLink|$newDesktopLink"
  FileClose $1
  SetErrorLevel 0
  Quit
FunctionEnd
Section
SectionEnd
`;

function packager() {
  const appInfo = { id: build.appId, productName: build.productName, productFilename: build.executableName, sanitizedProductName: build.productName,
    version, buildVersion: version, description, copyright: '' };
  let files = 0;
  return { appInfo, projectDir: root, config: build, platformSpecificBuildOptions: build.win, debugLogger: { isEnabled: false }, fileAssociations: [],
    info: { buildResourcesDir: path.join(root, 'build'), cancellationToken: new (require('builder-util-runtime').CancellationToken)() },
    getResource: async custom => custom ? path.join(root, custom) : null, expandMacro: text => text.replace('${productName}', build.productName).replace('${version}', version),
    getTempFile: async name => path.join(folder, `${++files}-${name}`) };
}

async function compile(name, script, defines) {
  const out = path.join(folder, name), chosen = {};
  await target.configureDefines(false, chosen);
  await target.executeMakensis({ ...chosen, APP_ID: build.appId, APP_GUID: guid, UNINSTALL_APP_KEY: guid, PRODUCT_NAME: build.productName, VERSION: version,
    PRODUCT_FILENAME: build.executableName, APP_FILENAME: build.executableName, APP_DESCRIPTION: description, ...defines }, { OutFile: `"${out}"`,
    VIProductVersion: '1.0.0.0', VIAddVersionKey: target.computeVersionKey(), Unicode: true, SetCompressor: 'zlib' }, script, { skipSizeVerification: true });
  return out;
}

before(async () => {
  if (!windows) return;
  folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "agentrix-setup O'Neil-")));
  const lib = path.dirname(require.resolve('app-builder-lib/package.json'));
  require('app-builder-lib');
  const { NsisTarget } = require(path.join(lib, 'out/targets/nsis/NsisTarget.js'));
  target = Object.assign(Object.create(NsisTarget.prototype), { packager: packager(), options: build.nsis });
  // Only a computer that never built Setup has to fetch the compiler.
  try { await require(path.join(lib, 'out/toolsets/windows.js')).getMakeNsisPath(); } catch (error) { missing = `no makensis: ${error.message}`; return; }
  target.header = await target.computeCommonInstallerScriptHeader();
  target.harness = await compile('harness.exe', target.header + HARNESS, { PRODUCT_FILENAME: guid, AGENTRIX_ENVIRONMENT_KEY: `Software\\${guid}\\Environment` });
}, { timeout: 240000 });
after(async () => {
  if (!folder) return;
  spawnSync('reg', ['delete', key, '/f'], { windowsHide: true, stdio: 'ignore' });
  await fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const reg = (...args) => execFileSync('reg', args, { windowsHide: true, encoding: 'utf8' });
const setPath = value => reg('add', `${key}\\Environment`, '/v', 'Path', '/t', 'REG_EXPAND_SZ', '/d', value, '/f');
const readPath = () => /Path\s+(REG_\w+)\s+(.*?)\r?\n/.exec(reg('query', `${key}\\Environment`, '/v', 'Path')).slice(1);
const setOwn = value => reg('add', key, '/v', 'InstallLocation', '/d', value, '/f');
const at = name => { const dir = path.join(folder, name); fs.mkdirSync(dir, { recursive: true }); return dir; };
function run(MODE, allUsers, args = ['--updated', '/S', '--force-run']) {
  const result = path.join(folder, 'result.txt');
  fs.rmSync(result, { force: true });
  const { status } = spawnSync(target.harness, args, { env: { ...process.env, MODE, ALLUSERS: allUsers }, windowsHide: true, timeout: 90000 });
  return { status, seen: fs.existsSync(result) ? fs.readFileSync(result, 'utf16le').split('|') : null };
}
// A program that runs from `dir` for `seconds` at most.
function program(dir, seconds, name = `${guid}.exe`) {
  const file = path.join(at(dir), name);
  fs.copyFileSync(path.join(process.env.SystemRoot, 'System32/PING.EXE'), file);
  const child = spawn(file, ['-n', String(seconds + 1), '127.0.0.1'], { stdio: 'ignore', windowsHide: true });
  return { child, ended: () => child.exitCode !== null || child.signalCode !== null, exit: new Promise(resolve => child.once('exit', resolve)) };
}

test('Setup and its uninstaller compile without a warning', async t => {
  if (missing) return t.skip(missing);
  const defines = { COMPRESSION_METHOD: '7z', APP_INSTALLER_STORE_FILE: 'agentrix-updater\\installer.exe', ESTIMATED_SIZE: '1',
    MUI_ICON: path.join(root, build.win.icon), MUI_UNICON: path.join(root, build.win.icon) };
  const payload = path.join(folder, 'payload.7z'), uninstaller = path.join(folder, 'uninstaller.exe');
  for (const file of [payload, uninstaller]) fs.writeFileSync(file, 'stands in for the real one');
  Object.assign(defines, { APP_64: payload, APP_64_NAME: 'payload.7z', APP_64_HASH: '00', APP_64_UNPACKED_SIZE: '1' });
  const script = fs.readFileSync(path.join(path.dirname(require.resolve('app-builder-lib/package.json')), 'templates/nsis/installer.nsi'), 'utf8');
  await compile('uninstaller-builder.exe', target.header + script, { ...defines, BUILD_UNINSTALLER: null, UNINSTALLER_OUT_FILE: uninstaller });
  await compile('whole-setup.exe', target.header + script, { ...defines, UNINSTALLER_OUT_FILE: uninstaller });
});

test('an unattended update of an all-users copy goes to the user\'s folder and asks for no administrator', t => {
  if (missing) return t.skip(missing);
  const own = at('own'), allUsers = at('all users');
  setOwn(own);
  assert.deepEqual(run('init', allUsers), { status: 0, seen: ['0', 'CurrentUser', own, '', ''] });
  assert.deepEqual(run('init', allUsers, ['--updated', '/S', '/allusers']).seen.slice(0, 2), ['1', 'all']);
  assert.deepEqual(run('init', allUsers, ['/S']).seen.slice(0, 2), ['1', 'all']);
  assert.deepEqual(run('init', `${own.toUpperCase()}\\`), { status: 3, seen: null }, 'one folder for both copies');
});

test('the PATH trades the all-users entry for the new one, keeps every other, and gets it back when the old copy stays', t => {
  if (missing) return t.skip(missing);
  const own = at('own'), allUsers = at('all users');
  setOwn(own);
  setPath(`%USERPROFILE%\\bin;${allUsers}${BIN};C:\\tools\\`);
  assert.deepEqual(run('install', allUsers), { status: 0, seen: ['1', 'CurrentUser', own, `${own}\\Agentrix.exe`, 'desktop'] });
  assert.deepEqual(readPath(), ['REG_EXPAND_SZ', `%USERPROFILE%\\bin;C:\\tools\\;${own}${BIN}`]);
  run('uninstall', '');
  assert.equal(readPath()[1], `%USERPROFILE%\\bin;C:\\tools\\;${own}${BIN}`, 'an update leaves it');
  run('uninstall', '', ['/S']);
  assert.equal(readPath()[1], '%USERPROFILE%\\bin;C:\\tools\\');
  assert.deepEqual(run('failed', ''), { status: 2, seen: null });
  assert.equal(readPath()[1], `%USERPROFILE%\\bin;C:\\tools\\;${own}${BIN}`);
});

test('the new copy starts only after the programs of the all-users copy have ended by themselves', async t => {
  if (missing) return t.skip(missing);
  setOwn(at('own'));
  const old = program('all users', 6);
  t.after(() => old.child.kill());
  await new Promise(resolve => old.child.once('spawn', resolve));
  assert.equal(run('install', at('all users')).status, 0);
  assert.throws(() => process.kill(old.child.pid, 0), { code: 'ESRCH' }, 'Setup came to its end only after the old program');
  assert.equal(await old.exit, 0, 'nothing ended it');
});

// Setup goes by the program's name where PowerShell does not answer in time; the update itself has another name than the app.
test('replacing ...\\Agentrix ends its programs and none of ...\\agentrix-updater', async t => {
  if (missing) return t.skip(missing);
  setOwn(at('Agentrix'));
  const app = program('Agentrix', 60), updater = program('agentrix-updater', 60, 'installer.exe');
  t.after(async () => { app.child.kill(); updater.child.kill(); await Promise.all([app.exit, updater.exit]); });
  await Promise.all([app, updater].map(({ child }) => new Promise(resolve => child.once('spawn', resolve))));
  const { status, seen } = run('running', '');
  assert.equal(status, 0);
  assert.notEqual(seen[4], 'desktop', 'the check decides on the desktop link too');
  await app.exit;
  assert.equal(updater.ended(), false);
});

test('an update makes a desktop link only where the user has one, their own or the common one', t => {
  if (missing) return t.skip(missing);
  setOwn(at('own'));
  const made = args => run('desktop', '', args).seen[4] === 'desktop';
  assert.equal(made(), false);
  assert.equal(made(['/S']), true, 'an install by hand makes it');
  for (const name of ['old', 'all', 'current']) {
    const link = path.join(folder, `${name} desktop.lnk`);
    fs.writeFileSync(link, '');
    assert.equal(made(), true, name);
    fs.rmSync(link);
  }
});
