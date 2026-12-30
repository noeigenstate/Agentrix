const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { CancellationToken } = require('builder-util-runtime');
const { ElectronAppAdapter } = require('electron-updater/out/ElectronAppAdapter');
const { DownloadedUpdateHelper } = require('electron-updater/out/DownloadedUpdateHelper');
const { loadWithStubs } = require('./helpers/load-with-stubs.cjs');
const { UpdateManager } = require('../electron/updates.cjs');
const { createIpcAdapter } = require('../electron/shared/ipc.cjs');
const { registerUpdatesIpc } = require('../electron/features/updates/ipc.cjs');
const { registerQuit } = require('../electron/app/process-lifecycle.cjs');

const translate = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);

function loadUpdater(className, { spawn, spawnSync, electron }) {
  const basePath = require.resolve('electron-updater/out/BaseUpdater');
  const baseMod = loadWithStubs(basePath, (name, load) => {
    if (name === 'child_process') return { spawn, spawnSync: spawnSync || (() => ({ status: 0, stdout: '', stderr: '' })) };
    if (name === 'electron') return electron;
    return load(name);
  });
  if (className === 'NsisUpdater') {
    return loadWithStubs(require.resolve('electron-updater/out/NsisUpdater'), (name, load) => {
      if (name === './BaseUpdater') return baseMod;
      if (name === 'electron') return electron;
      return load(name);
    }).NsisUpdater;
  }
  if (className === 'MacUpdater') {
    return loadWithStubs(require.resolve('electron-updater/out/MacUpdater'), (name, load) => {
      if (name === 'electron') return electron;
      return load(name);
    }).MacUpdater;
  }
  const linuxMod = loadWithStubs(require.resolve('electron-updater/out/LinuxUpdater'), (name, load) => name === './BaseUpdater' ? baseMod : load(name));
  return loadWithStubs(require.resolve(`electron-updater/out/${className}`), (name, load) => {
    if (name === './LinuxUpdater') return linuxMod;
    if (name === 'electron') return electron;
    return load(name);
  })[className];
}

function createFakeAppShell({ platform = 'win32', preventUnload = false } = {}) {
  let destroyed = false, exited = 0, blockUnload = preventUnload;
  const disposed = [], sessions = new Map([['p1', { id: 'p1', projectId: 'p1', status: 'shell' }]]);
  const webContents = Object.assign(new EventEmitter(), { mainFrame: { url: 'agentrix://app/index.html' } });
  const window = Object.assign(new EventEmitter(), {
    webContents,
    isDestroyed: () => destroyed,
    close() {
      if (destroyed) return;
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      window.emit('close', event);
      if (event.defaultPrevented) return;
      if (blockUnload) { webContents.emit('will-prevent-unload', { preventDefault() {} }); return; }
      destroyed = true;
      window.emit('closed');
    },
  });
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true, getVersion: () => '1.0.0', getName: () => 'Agentrix', getPath: () => os.tmpdir(),
    whenReady: () => Promise.resolve(), relaunch() {},
    quit() {
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      app.emit('before-quit', event);
      if (event.defaultPrevented) return;
      if (!destroyed) { window.close(); if (!destroyed) return; }
      exited++;
      app.emit('test-exited');
    },
  });
  const host = {
    app, platform, window, sessions, quitting: false, quitTimeout: 5000,
    showWindow() {}, requestQuit: async () => { host.quitting = true; app.quit(); }, report(error) { throw error; },
    disposeDispatchInbox() {}, cleanupAskpass() {}, dashboard: { waitForQuit() {} },
    projectAccounts: { close() {} }, codexAccounts: { dispose() {} }, claudeAccounts: { dispose() {} },
    disposeTerminal(id) { disposed.push(id); sessions.delete(id); },
  };
  return {
    app, window, webContents, host, sessions, disposed,
    setBlockUnload: value => { blockUnload = value; },
    get exited() { return exited; },
  };
}

// start: what stands for the watcher; it answers with its pid. spawns: what the updater itself would start or open, which is never anything.
function appHostFixture(t, { start = async () => 4242, terminals = 1, dialogResponse = 1, admin = false, preventUnload = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-update-start-'));
  const previousResourcesPath = process.resourcesPath;
  process.resourcesPath = dir;
  t.after(() => {
    if (previousResourcesPath === undefined) delete process.resourcesPath;
    else process.resourcesPath = previousResourcesPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const installer = path.join(dir, 'Agentrix-Setup-1.1.0-x64.exe');
  fs.writeFileSync(installer, 'stub-installer');
  const shell = createFakeAppShell({ preventUnload }), dialogs = [], spawns = [], starts = [], ended = [], handlers = new Map();
  const electron = { autoUpdater: new EventEmitter(), shell: { openPath: async file => { spawns.push(file); return ''; } } };
  let currentStart = start, controller;
  const spawn = file => { spawns.push(file); return Object.assign(new EventEmitter(), { pid: 1, unref() {} }); };
  const NsisUpdater = loadUpdater('NsisUpdater', { spawn, electron });
  const adapter = new ElectronAppAdapter(shell.app);
  const updater = new NsisUpdater(null, adapter);
  updater.downloadedUpdateHelper = { file: installer, packageFile: null, downloadedFileInfo: { isAdminRightsRequired: admin } };
  updater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: { version: '1.1.0' }, cancellationToken: new CancellationToken() });
  updater.downloadUpdate = async () => { updater.emit('update-downloaded', { version: '1.1.0', downloadedFile: installer }); return [installer]; };
  const manager = new UpdateManager({
    updater, version: '1.0.0', distribution: 'installed', endOutside: pid => ended.push(pid),
    startOutside: (...args) => { starts.push(args); return currentStart(...args); },
    onChange: state => controller?.onStateChange(state),
  });
  t.after(() => manager.dispose());
  shell.host.updateManager = manager;
  const ipc = createIpcAdapter({ ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, getWindow: () => shell.window, t: translate });
  const ipcEvent = { sender: shell.webContents, senderFrame: shell.webContents.mainFrame };
  controller = registerUpdatesIpc({
    ...ipc, updateManager: manager, updateSettings() {}, openExternal() {}, getWindow: () => shell.window, t: translate,
    allowEditorClose: async () => true, liveTerminalCount: () => terminals, runningWork: () => [],
    setQuitting: value => { shell.host.quitting = value; },
    dialog: { showMessageBox: async (_win, options) => { dialogs.push(options); return { response: dialogResponse }; } },
  });
  shell.host.updatesIpc = controller;
  registerQuit(shell.host);
  return {
    installer, app: shell.app, window: shell.window, adapter, electron, updater, manager, host: shell.host,
    sessions: shell.sessions, disposed: shell.disposed, dialogs, spawns, starts, ended,
    setStart: fn => { currentStart = fn; },
    setBlockUnload: shell.setBlockUnload,
    invoke: (name, ...args) => handlers.get(name)(ipcEvent, ...args),
    get exited() { return shell.exited; },
  };
}

const refuse = code => async () => { throw Object.assign(new Error('refused'), code && { code }); };

test('a start that fails keeps the app open, says why without any path, and never leads to elevate.exe or the setup window', async t => {
  const f = appHostFixture(t, { admin: true });
  for (const [code, message] of [['EPERM', /被拒绝启动/], ['EACCES', /被拒绝启动/], ['ENOSPC', /磁盘空间不足/], ['UPDATE_RUNNING', /另一个更新正在安装/], ['UNKNOWN', /：UNKNOWN。/], ['ENOENT', /：ENOENT。/],
    [null, /^无法启动更新安装程序，请重试更新。$/]]) {
    f.setStart(refuse(code));
    await f.invoke('updates:check');
    const failed = await f.invoke('updates:install');
    assert.match(failed.error, message);
    assert.doesNotMatch(failed.error, /agx-update-start-/);
    assert.deepEqual([f.exited, f.host.quitting, f.manager.getState().status], [0, false, 'error']);
  }
  f.setStart(async () => { fs.rmSync(f.installer); await refuse('EPERM')(); });
  await f.invoke('updates:check');
  assert.match((await f.invoke('updates:install')).error, /缺失或无法读取/);
  fs.writeFileSync(f.installer, 'fresh');
  f.setStart(async () => 9001);
  await f.invoke('updates:check');
  const exited = once(f.app, 'test-exited');
  assert.deepEqual(await f.invoke('updates:install'), { ok: true, value: true });
  await exited;
  assert.deepEqual([f.exited, f.disposed, f.spawns, f.ended], [1, ['p1'], [], []], 'a good quit leaves its watcher alone');
  assert.deepEqual(f.starts.at(-1), [f.installer, '1.1.0']);
});

test('an installer that is not the one published starts nothing and is downloaded anew; one that cannot be read is kept', async t => {
  const f = appHostFixture(t), helper = f.updater.downloadedUpdateHelper = new DownloadedUpdateHelper(path.dirname(f.installer));
  const file = path.join(helper.cacheDirForPendingUpdate, 'setup.exe'), sha512 = createHash('sha512').update('published').digest('base64');
  const download = async content => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    await helper.setDownloadedFile(file, null, { version: '1.1.0' }, { info: { sha512 } }, 'setup.exe', false);
    await f.invoke('updates:check');
  };
  await download('damaged');
  assert.match((await f.invoke('updates:install')).error, /重新下载/);
  assert.deepEqual([f.starts, f.exited, f.host.quitting, f.manager.getState().status], [[], 0, false, 'error']);
  assert.deepEqual([helper.file, fs.existsSync(file)], [null, false], 'the updater would take the same file again');
  await download('published');
  const { createReadStream } = fs, reading = t.mock.method(fs, 'createReadStream', name => {
    const stream = createReadStream(name);
    stream.destroy(Object.assign(new Error('locked'), { code: 'EBUSY' }));
    return stream;
  });
  assert.match((await f.invoke('updates:install')).error, /：EBUSY。/);
  reading.mock.restore();
  assert.deepEqual([f.starts, helper.file, fs.readFileSync(file, 'utf8')], [[], file, 'published']);
  await f.invoke('updates:check');
  const called = f.manager.install();
  f.manager.cancelInstall();
  assert.deepEqual([await called, f.starts.length], [{ ok: false }, 0], 'called off while it was looked at');
  const exited = once(f.app, 'test-exited');
  assert.deepEqual(await f.invoke('updates:install'), { ok: true, value: true });
  await exited;
  assert.deepEqual([f.starts.length, f.exited], [1, 1]);
});

test('manual quit and OS logout while start is pending proceed undisturbed and never clear quitting', async t => {
  const watcher = Promise.withResolvers(), asked = Promise.withResolvers(), f = appHostFixture(t, { start: () => { asked.resolve(); return watcher.promise; } });
  const nativeGate = Promise.withResolvers();
  f.host.nativeSessions = { close: () => nativeGate.promise };
  await f.invoke('updates:check');
  const installPending = f.invoke('updates:install');
  await asked.promise;
  assert.equal(f.host.quitting, false);
  const exited = once(f.app, 'test-exited');
  f.host.quitting = true;
  f.app.quit();
  assert.deepEqual(await installPending, { ok: true, value: false });
  assert.equal(f.host.quitting, true, 'dispose during pending install must not reset host.quitting mid-drain');
  assert.equal(f.exited, 0);
  watcher.resolve(77);
  nativeGate.resolve();
  await exited;
  assert.deepEqual([f.exited, f.ended], [1, [77]], 'the owner quit, so nothing installs');
});

test('vetoed close after guarded Windows install ends the watcher and leaves the update ready and retryable', async t => {
  const f = appHostFixture(t, { start: async () => 5000, preventUnload: true });
  await f.invoke('updates:check');
  const vetoed = once(f.window.webContents, 'will-prevent-unload');
  assert.deepEqual(await f.invoke('updates:install'), { ok: true, value: true });
  await vetoed;
  assert.deepEqual([f.exited, f.host.quitting, f.manager.getState().status, f.ended], [0, false, 'ready', [5000]]);

  f.setBlockUnload(false);
  const exited = once(f.app, 'test-exited');
  assert.deepEqual(await f.invoke('updates:install'), { ok: true, value: true });
  await exited;
  assert.deepEqual([f.exited, f.starts.length, f.ended], [1, 2, [5000]]);
});

test('macOS and Linux updaters keep HEAD behaviour without aborting quits or hanging on sync installs', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-update-nonwin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const zip = path.join(dir, 'app.zip');
  fs.writeFileSync(zip, 'stub');

  // macOS: later error keeps HEAD message and never swallows a Dock quit.
  const macShell = createFakeAppShell({ platform: 'darwin' });
  const nativeUpdater = Object.assign(new EventEmitter(), {
    quitAndInstall() {},
    checkForUpdates() { queueMicrotask(() => nativeUpdater.emit('error', Object.assign(new Error('Squirrel failed'), { code: 'EIO' }))); },
  });
  const MacUpdater = loadUpdater('MacUpdater', { electron: { autoUpdater: nativeUpdater } });
  const macUpdater = new MacUpdater(null, new ElectronAppAdapter(macShell.app));
  macUpdater.downloadedUpdateHelper = { file: zip, packageFile: null, downloadedFileInfo: {} };
  macUpdater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: { version: '1.1.0' }, cancellationToken: new CancellationToken() });
  macUpdater.downloadUpdate = async () => { macUpdater.emit('update-downloaded', { version: '1.1.0', downloadedFile: zip }); return [zip]; };
  const macManager = new UpdateManager({ updater: macUpdater, version: '1.0.0', distribution: 'macos' });
  t.after(() => macManager.dispose());
  registerQuit(macShell.host);
  await macManager.check();
  const macError = once(macUpdater, 'error');
  macManager.install();
  await macError;
  assert.equal(macManager.getState().error, '检查或下载更新失败，请检查网络后重试。');
  const macExited = once(macShell.app, 'test-exited');
  macShell.app.quit();
  await macExited;
  assert.equal(macShell.exited, 1);

  // Linux DebUpdater runs synchronously through HEAD's unguarded path and never hangs.
  const deb = path.join(dir, 'app.deb');
  fs.writeFileSync(deb, 'stub');
  const linuxShell = createFakeAppShell({ platform: 'linux' });
  const DebUpdater = loadUpdater('DebUpdater', {
    spawn: () => { throw new Error('unexpected spawn'); },
    spawnSync: cmd => ({ status: 0, stdout: `/usr/bin/${cmd}`, stderr: '' }),
    electron: { autoUpdater: new EventEmitter() },
  });
  const debUpdater = new DebUpdater(null, new ElectronAppAdapter(linuxShell.app));
  debUpdater.downloadedUpdateHelper = { file: deb, packageFile: null, downloadedFileInfo: { isAdminRightsRequired: false } };
  debUpdater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: { version: '1.1.0' }, cancellationToken: new CancellationToken() });
  debUpdater.downloadUpdate = async () => { debUpdater.emit('update-downloaded', { version: '1.1.0', downloadedFile: deb }); return [deb]; };
  const debManager = new UpdateManager({ updater: debUpdater, version: '1.0.0', distribution: 'linux' });
  t.after(() => debManager.dispose());
  registerQuit(linuxShell.host);
  await debManager.check();
  const linuxExited = once(linuxShell.app, 'test-exited');
  debManager.install();
  await linuxExited;
  assert.equal(linuxShell.exited, 1);
});

test('Linux DebUpdater validates and installs packages whose path contains spaces or shell metacharacters', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-update-linux-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const spacedDir = path.join(root, 'Agentrix Dev (1)');
  fs.mkdirSync(spacedDir, { recursive: true });
  const deb = path.join(spacedDir, 'agentrix 1.1.0.deb');
  fs.writeFileSync(deb, 'stub');
  const linuxShell = createFakeAppShell({ platform: 'linux' });
  const DebUpdater = loadUpdater('DebUpdater', {
    spawn: () => { throw new Error('unexpected spawn'); },
    spawnSync: cmd => ({ status: 0, stdout: `/usr/bin/${cmd}`, stderr: '' }),
    electron: { autoUpdater: new EventEmitter() },
  });
  const debUpdater = new DebUpdater(null, new ElectronAppAdapter(linuxShell.app));
  debUpdater.downloadedUpdateHelper = { file: deb, packageFile: null, downloadedFileInfo: { isAdminRightsRequired: false } };
  debUpdater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: { version: '1.1.0' }, cancellationToken: new CancellationToken() });
  debUpdater.downloadUpdate = async () => { debUpdater.emit('update-downloaded', { version: '1.1.0', downloadedFile: deb }); return [deb]; };
  const manager = new UpdateManager({ updater: debUpdater, version: '1.0.0', distribution: 'linux' });
  t.after(() => manager.dispose());
  registerQuit(linuxShell.host);
  await manager.check();
  assert.notEqual(debUpdater.installerPath, deb, 'LinuxUpdater escapes spaces and parens on installerPath');
  assert.equal(manager.canInstall(), true);
  const exited = once(linuxShell.app, 'test-exited');
  manager.install();
  await exited;
  assert.equal(linuxShell.exited, 1);
});

test('owner confirmation choice is preserved: choosing Later keeps the update ready without starting it', async t => {
  const f = appHostFixture(t, { dialogResponse: 0 });
  await f.invoke('updates:check');
  assert.deepEqual(await f.invoke('updates:install'), { ok: true, value: false });
  assert.equal(f.starts.length, 0);
  assert.equal(f.exited, 0);
  assert.equal(f.manager.getState().status, 'ready');
});
