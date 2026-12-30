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
let folder, modules, target, missing = windows ? '' : 'Windows only';

// The program around the macros: MODE in the environment names the one to run, the last line it writes is what the test reads.
const HARNESS = `
!pragma warning disable 6001 ; variables only the whole Setup uses
Var newDesktopLink
Var oldDesktopLink
Var appExe
Var launchLink
!include "common.nsh"
!if "\${APP_EXECUTABLE_FILENAME}" == "${build.executableName}.exe"
  !error "The macros end programs: the harness needs a name of its own, so that none of them can ever reach the app."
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
    ReadEnvStr $launchLink PSModulePath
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
  \${elseif} $0 == look ; the last 0: it ends nothing, whatever folder it takes ALLUSERS for
    !insertmacro agentrixProcesses "$perMachineInstallationFolder" 0 0
    StrCpy $launchLink $R0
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
  target.harness = await compile('harness.exe', target.header + HARNESS, { PRODUCT_FILENAME: guid, APP_FILENAME: guid,
    AGENTRIX_ENVIRONMENT_KEY: `Software\\${guid}\\Environment` });
  // As in a terminal of PowerShell 7, whose own module folder comes first: Windows PowerShell finds a module there it cannot load.
  modules = at('modules of PowerShell 7');
  fs.writeFileSync(path.join(at('modules of PowerShell 7/Microsoft.PowerShell.Security'), 'Microsoft.PowerShell.Security.psd1'),
    `@{ ModuleVersion = '7.0.0.0'; PowerShellVersion = '99.0'; GUID = '${randomUUID()}'; CmdletsToExport = @('Get-ExecutionPolicy') }`);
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
function run(MODE, allUsers, args = ['--updated', '/S', '--force-run'], cwd = folder) {
  const result = path.join(folder, 'result.txt');
  fs.rmSync(result, { force: true });
  const env = { ...process.env, PSModulePath: `${modules};${process.env.PSModulePath}`, MODE, ALLUSERS: allUsers };
  const { status } = spawnSync(target.harness, args, { cwd, env, windowsHide: true, timeout: 90000 });
  return { status, seen: fs.existsSync(result) ? fs.readFileSync(result, 'utf16le').split('|') : null };
}
// A program that runs from `dir` for `seconds` at most.
async function program(t, dir, seconds, name = `${guid}.exe`) {
  const file = path.join(at(dir), name);
  fs.copyFileSync(path.join(process.env.SystemRoot, 'System32/PING.EXE'), file);
  const child = spawn(file, ['-n', String(seconds + 1), '127.0.0.1'], { stdio: 'ignore', windowsHide: true });
  const exit = new Promise(resolve => child.once('exit', resolve));
  t.after(() => { child.kill(); return exit; });
  await new Promise((resolve, reject) => child.once('spawn', resolve).once('error', reject));
  return { pid: child.pid, exit };
}
// Asks Windows: node hears of an exit only later.
function runs({ pid }) {
  try { return process.kill(pid, 0); } catch (error) { return error.code !== 'ESRCH'; }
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
  const old = await program(t, 'all users', 6);
  assert.equal(run('install', at('all users')).status, 0);
  assert.equal(runs(old), false, 'Setup came to its end only after the old program');
  assert.equal(await old.exit, 0, 'nothing ended it');
});

test('replacing ...\\Agentrix ends its programs and none of another folder, whatever their name', async t => {
  if (missing) return t.skip(missing);
  setOwn(path.join(folder, 'not there yet'));
  const app = await program(t, 'Agentrix', 60), copy = await program(t, 'another copy', 60);
  const updater = await program(t, 'agentrix-updater', 60, 'installer.exe');
  assert.equal(run('running', '').status, 0);
  assert.deepEqual([app, copy, updater].map(runs), [true, true, true], 'a first install ends nothing');
  setOwn(at('Agentrix'));
  const { status, seen } = run('running', '');
  assert.equal(status, 0);
  assert.notEqual(seen[4], 'desktop', 'the check decides on the desktop link too');
  assert.deepEqual([app, copy, updater].map(runs), [false, true, true]);
});

test('a folder given by its short name or a link is the same folder', async t => {
  if (missing) return t.skip(missing);
  const real = 'Agentrix long name', query = `for %I in ("${at(real)}") do @echo %~snxI`;
  const short = execFileSync('cmd', ['/d', '/c', query], { encoding: 'utf8', windowsVerbatimArguments: true, windowsHide: true }).trim();
  fs.symlinkSync(at(real), path.join(folder, 'link'), 'junction');
  for (const [own, start] of [[short, real], [real, short], ['link', real], [real, 'link']]) {
    const app = await program(t, start, 60);
    setOwn(at(own));
    assert.equal(run('running', '', ['/S']).status, 0);
    assert.equal(runs(app), false, `${own} <- ${start}`);
    await app.exit;
  }
});

test('a folder Windows does not open counts as one with a program and stops an update, one that is not there does not', async t => {
  if (missing) return t.skip(missing);
  const locked = at('locked'), everyone = '*S-1-1-0', icacls = (...args) => execFileSync('icacls', [locked, ...args], { windowsHide: true });
  setOwn(locked);
  const app = await program(t, 'locked', 60);
  t.after(() => icacls('/remove:d', everyone));
  icacls('/deny', `${everyone}:(S)`);
  assert.equal(run('look', locked).seen[3], '1');
  assert.equal(run('running', '').status, 2);
  assert.equal(runs(app), true);
  assert.equal(run('look', path.join(folder, 'nowhere', 'Agentrix')).seen[3], '0');
});

// These could mean folders outside the test's own: only `look`, which ends nothing, may be given them.
test('only a full path below the root of a drive is compared with the programs that run', async t => {
  if (missing) return t.skip(missing);
  const dir = at('Agentrix'), drive = path.parse(dir).root;
  setOwn(dir);
  const app = await program(t, 'Agentrix', 60);
  const found = given => run('look', given, undefined, dir).seen[3];
  for (const given of [dir, `${dir}\\`]) assert.equal(found(given), '1', given);
  const vague = ['', '.', '..', drive.slice(0, 2), `${drive.slice(0, 2)}..\\Agentrix`, '\\', dir.slice(2), drive, `${drive}.`, `${drive}nowhere\\..`];
  assert.deepEqual(vague.filter(given => found(given) !== '0'), []);
  assert.equal(runs(app), true);
});

test('a program Windows lets nobody open stops Setup with 2 before anything is replaced, unless an administrator runs it', async t => {
  if (missing) return t.skip(missing);
  setOwn(at('Agentrix'));
  const app = await program(t, 'Agentrix', 60);
  const whoami = path.join(process.env.SystemRoot, 'System32/whoami.exe');
  const administrator = execFileSync(whoami, ['/priv'], { encoding: 'utf8', windowsHide: true }).includes('SeDebugPrivilege');
  // Its access list leaves everyone the right to wait for it only.
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$api = Add-Type -PassThru -Name Api -MemberDefinition '
    [DllImport("kernel32")] public static extern IntPtr OpenProcess(int access, bool inherit, int id);
    [DllImport("advapi32")] public static extern bool SetKernelObjectSecurity(IntPtr handle, int what, byte[] descriptor);'
    $list = New-Object Security.AccessControl.RawSecurityDescriptor 'D:(A;;0x100000;;;WD)'
    $bytes = New-Object byte[] $list.BinaryLength; $list.GetBinaryForm($bytes, 0)
    if (-not $api::SetKernelObjectSecurity($api::OpenProcess(0x60000, $false, ${app.pid}), 4, $bytes)) { exit 9 }`], { windowsHide: true });
  assert.equal(run('running', '').status, administrator ? 0 : 2);
  assert.equal(runs(app), !administrator);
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
