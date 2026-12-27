const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CancellationToken } = require('builder-util-runtime');
const { ElectronAppAdapter } = require('electron-updater/out/ElectronAppAdapter');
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

function appHostFixture(t, { spawnHandler, openPathResult = 'Failed to open path', terminals = 1, dialogResponse = 1, admin = false, preventUnload = false, startOutside } = {}) {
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
  const shell = createFakeAppShell({ preventUnload }), dialogs = [], spawns = [], handlers = new Map();
  const electron = { autoUpdater: new EventEmitter(), shell: { openPath: async () => openPathResult } };
  let currentSpawn = spawnHandler, controller;
  const spawn = (cmd, args, options) => { spawns.push({ cmd, args, options }); return currentSpawn(cmd, args, options); };
  const NsisUpdater = loadUpdater('NsisUpdater', { spawn, electron });
  const adapter = new ElectronAppAdapter(shell.app);
  const updater = new NsisUpdater(null, adapter);
  updater.downloadedUpdateHelper = { file: installer, packageFile: null, downloadedFileInfo: { isAdminRightsRequired: admin } };
  updater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: { version: '1.1.0' }, cancellationToken: new CancellationToken() });
  updater.downloadUpdate = async () => { updater.emit('update-downloaded', { version: '1.1.0', downloadedFile: installer }); return [installer]; };
  const manager = new UpdateManager({
    updater, version: '1.0.0', distribution: 'installed', startOutside,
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
    sessions: shell.sessions, disposed: shell.disposed, dialogs, spawns,
    setSpawn: fn => { currentSpawn = fn; },
    setBlockUnload: shell.setBlockUnload,
    invoke: (name, ...args) => handlers.get(name)(ipcEvent, ...args),
    get exited() { return shell.exited; },
  };
}

function failingChild(code, message = `spawn ${code}`) {
  const child = new EventEmitter();
  child.pid = undefined;
  child.unref = () => {};
  queueMicrotask(() => child.emit('error', Object.assign(new Error(message), code ? { code } : {})));
  return child;
}

function pendingChild() {
  const child = new EventEmitter();
  child.pid = undefined;
  child.unref = () => {};
  return child;
}

function startedChild(pid = 4242) {
  const child = new EventEmitter();
  child.pid = pid;
  child.unref = () => {};
  return child;
}

test('refused installer start (EPERM) keeps the app open, reports why and allows retry to install', async t => {
  const f = appHostFixture(t, { spawnHandler: () => failingChild('EPERM') });
  await f.invoke('updates:check');
  const quitTick = once(f.electron.autoUpdater, 'before-quit-for-update');
  const failed = await f.invoke('updates:install');
  await quitTick;
  assert.equal(failed.ok, false);
  assert.match(failed.error, /被拒绝启动|权限/);
  assert.equal(f.exited, 0);
  assert.equal(f.host.quitting, false);
  assert.equal(f.updater.quitAndInstallCalled, false);
  assert.equal(Object.hasOwn(f.adapter, 'quit'), false);

  f.setSpawn(() => startedChild(9001));
  await f.invoke('updates:check');
  const exited = once(f.app, 'test-exited');
  assert.deepEqual(await f.invoke('updates:install'), { ok: true, value: true });
  await exited;
  assert.equal(f.exited, 1);
  assert.deepEqual(f.disposed, ['p1']);
});

test('the installer and its elevation start outside the app, and a refused start keeps the app open', async t => {
  const outside = [], refuse = code => async file => { outside.push(path.basename(file)); throw Object.assign(new Error('refused'), code && { code }); };
  let start = refuse();
  const f = appHostFixture(t, { startOutside: (...args) => start(...args) });
  await f.invoke('updates:check');
  assert.match((await f.invoke('updates:install')).error, /无法启动更新安装程序/);
  assert.equal(f.exited, 0);
  start = file => file.endsWith('elevate.exe') ? (outside.push('elevate.exe'), Promise.resolve(true)) : refuse('EACCES')(file);
  await f.invoke('updates:check');
  const exited = once(f.app, 'test-exited');
  assert.deepEqual(await f.invoke('updates:install'), { ok: true, value: true });
  await exited;
  assert.deepEqual(outside, [path.basename(f.installer), path.basename(f.installer), 'elevate.exe']);
  assert.deepEqual(f.spawns, []);
});

test('EACCES elevation fallback holds quit until elevate.exe fails or starts', async t => {
  const elevateGate = Promise.withResolvers();
  const f = appHostFixture(t, {
    spawnHandler: cmd => {
      if (!cmd.endsWith('elevate.exe')) return failingChild('EACCES');
      const child = pendingChild();
      elevateGate.promise.then(() => child.emit('error', Object.assign(new Error('spawn elevate.exe ENOENT'), { code: 'ENOENT' })));
      return child;
    },
  });
  await f.invoke('updates:check');
  f.electron.autoUpdater.once('before-quit-for-update', () => elevateGate.resolve());
  const failed = await f.invoke('updates:install');
  assert.equal(failed.ok, false);
  assert.match(failed.error, /被拒绝启动|权限/);
  assert.equal(f.spawns.length, 2);
  assert.equal(f.exited, 0);

  f.setSpawn(cmd => cmd.endsWith('elevate.exe') ? startedChild(7777) : failingChild('EACCES'));
  await f.invoke('updates:check');
  const exited = once(f.app, 'test-exited');
  assert.deepEqual(await f.invoke('updates:install'), { ok: true, value: true });
  await exited;
  assert.equal(f.exited, 1);
});

test('missing installer or code-less spawn error stays open without leaking any path', async t => {
  const f = appHostFixture(t, {
    spawnHandler: () => { fs.rmSync(f.installer, { force: true }); return failingChild('ENOENT'); },
  });
  await f.invoke('updates:check');
  const quitTick = once(f.electron.autoUpdater, 'before-quit-for-update');
  const vanished = await f.invoke('updates:install');
  await quitTick;
  assert.equal(vanished.ok, false);
  assert.match(vanished.error, /缺失或无法读取/);
  assert.equal(f.exited, 0);
  assert.equal(f.host.quitting, false);

  // Code-less error reports only the plain generic sentence, never a local path.
  fs.writeFileSync(f.installer, 'fresh');
  f.setSpawn(() => { throw new Error(`cannot run ${f.installer}`); });
  await f.invoke('updates:check');
  const plainQuit = once(f.electron.autoUpdater, 'before-quit-for-update');
  const plain = await f.invoke('updates:install');
  await plainQuit;
  assert.deepEqual(plain, { ok: false, error: '无法启动更新安装程序，请重试更新。' });
  assert.doesNotMatch(plain.error, /agx-update-start-/);
  assert.equal(f.exited, 0);
  assert.equal(f.host.quitting, false);

  // Code-bearing error while installer exists reports only the code.
  f.setSpawn(() => failingChild('EBUSY', `locked ${f.installer}`));
  await f.invoke('updates:check');
  const codedQuit = once(f.electron.autoUpdater, 'before-quit-for-update');
  const coded = await f.invoke('updates:install');
  await codedQuit;
  assert.deepEqual(coded, { ok: false, error: '无法启动更新安装程序：EBUSY。请重试更新。' });
  assert.equal(f.exited, 0);
  assert.equal(f.host.quitting, false);
});

test('manual quit and OS logout while start is pending proceed undisturbed and never clear quitting', async t => {
  const f = appHostFixture(t, { spawnHandler: () => pendingChild() });
  const nativeGate = Promise.withResolvers();
  f.host.nativeSessions = { close: () => nativeGate.promise };
  await f.invoke('updates:check');
  const installQuit = once(f.electron.autoUpdater, 'before-quit-for-update');
  const installPending = f.invoke('updates:install');
  await installQuit;
  assert.equal(f.host.quitting, false);
  const exited = once(f.app, 'test-exited');
  f.host.quitting = true;
  f.app.quit();
  assert.deepEqual(await installPending, { ok: true, value: false });
  assert.equal(f.host.quitting, true, 'dispose during pending install must not reset host.quitting mid-drain');
  assert.equal(f.exited, 0);
  nativeGate.resolve();
  await exited;
  assert.equal(f.exited, 1);

  // Manual quit immediately after a failed spawn before BaseUpdater's setImmediate still exits once.
  const f2 = appHostFixture(t, { spawnHandler: () => failingChild('EPERM') });
  await f2.invoke('updates:check');
  const staleQuit = once(f2.electron.autoUpdater, 'before-quit-for-update');
  assert.equal((await f2.invoke('updates:install')).ok, false);
  const exited2 = once(f2.app, 'test-exited');
  await f2.host.requestQuit();
  await exited2;
  await staleQuit;
  assert.equal(f2.exited, 1);
  assert.equal(Object.hasOwn(f2.adapter, 'quit'), false);
});

test('vetoed close after guarded Windows install leaves the update ready and retryable', async t => {
  const f = appHostFixture(t, { spawnHandler: () => startedChild(5000), preventUnload: true });
  await f.invoke('updates:check');
  const vetoed = once(f.window.webContents, 'will-prevent-unload');
  assert.deepEqual(await f.invoke('updates:install'), { ok: true, value: true });
  await vetoed;
  assert.equal(f.exited, 0);
  assert.equal(f.host.quitting, false);
  assert.equal(f.manager.getState().status, 'ready');
  assert.equal(f.updater.quitAndInstallCalled, false);

  f.setBlockUnload(false);
  const exited = once(f.app, 'test-exited');
  assert.deepEqual(await f.invoke('updates:install'), { ok: true, value: true });
  await exited;
  assert.equal(f.exited, 1);
  assert.equal(f.spawns.length, 2);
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
  const f = appHostFixture(t, { spawnHandler: () => startedChild(1234), dialogResponse: 0 });
  await f.invoke('updates:check');
  assert.deepEqual(await f.invoke('updates:install'), { ok: true, value: false });
  assert.equal(f.spawns.length, 0);
  assert.equal(f.exited, 0);
  assert.equal(f.manager.getState().status, 'ready');
});
