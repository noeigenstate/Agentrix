// The last moment of an update: the window is covered before the last look, and from then on nothing the owner or the app begins is cut off by the installer.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { UpdateManager } = require('../electron/updates.cjs');
const { registerUpdatesIpc } = require('../electron/features/updates/ipc.cjs');
const { createAutoInstall, registerAutoInstallIpc } = require('../electron/features/updates/auto-install.cjs');
const { restartBlocker } = require('../electron/app/application-ipc.cjs');
const { registerQuit } = require('../electron/app/process-lifecycle.cjs');
const { loadPreload } = require('./helpers/load-with-stubs.cjs');

const SECOND = 1000, MINUTE = 60_000, COUNTED = 40 * SECOND;
const settle = async () => { for (let step = 0; step < 80; step++) await Promise.resolve(); };

class NsisUpdater extends EventEmitter {
  constructor(app) { super(); this.app = app; this.installerPath = __filename; }
  async checkForUpdates() { return { isUpdateAvailable: false }; }
  downloadUpdate() { return new Promise(() => {}); }
}

// The app with a downloaded update, whose installer starts only as the test says so. onCover: what happens as the window is told to cover itself; it answers then.
function start(t, { onCover = () => {}, answers = true, enabled = true, response = 1 } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-install-lock-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const f = { starts: [], ended: [], held: 0, released: 0, covers: 0, exits: 0, saved: [], request: null, dialogOpen: false, editorFile: null, work: [], unsaved: false, at: 0, later: async () => null };
  const session = f.session = { terminalId: 't1', status: 'running', ready: true, inputDirty: false }, handlers = new Map();
  const contents = new EventEmitter(), window = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false,
    close() { if (f.hangs) return; if (f.unsaved) contents.emit('will-prevent-unload'); else { f.exits++; window.emit('closed'); } } });
  const app = Object.assign(new EventEmitter(), { quit() { app.emit('before-quit', { preventDefault() {} }); } });
  const host = f.host = { app, window, platform: 'win32', quitting: false, store: { readOnly: false, projects: [], settings: {} }, sessions: new Map([['t1', session]]),
    dialog: { anyOpen: () => f.dialogOpen }, getEditorFile: () => f.editorFile, ciWatch: { list: () => [], dispose() {} }, roomHost: {}, report() {},
    projectAccounts: { close() {} }, codexAccounts: { dispose() {} }, claudeAccounts: { dispose() {} }, disposeTerminal() {}, dashboard: { waitForQuit() {} } };
  registerQuit(host);
  Object.defineProperty(host, 'updateManager', { get: () => manager });
  let timers = [], auto;
  const manager = f.manager = new UpdateManager({ updater: new NsisUpdater(app), version: '1.0.0', autoUpdate: true,
    startOutside: () => { const asked = Promise.withResolvers(); f.starts.push(asked); return asked.promise; },
    endOutside: pid => f.ended.push([pid, manager.getState().restarting, f.released]),
    onChange: state => {
      host.updatesIpc?.onStateChange(state); auto?.stateChanged();
      if (!state.restarting || f.told) { f.told = state.restarting; return; }
      f.told = true; f.covers++; onCover(f);
      if (answers) handlers.get('updates:restart-cover')();
    } });
  t.after(() => manager.dispose());
  const handle = (name, fn) => handlers.set(name, fn);
  host.updatesIpc = registerUpdatesIpc({ handle, updateManager: manager, updateSettings: patch => f.saved.push(patch), t: text => text, getWindow: () => window, allowEditorClose: async () => true,
    liveTerminalCount: () => 1, runningWork: () => f.work, dialog: { showMessageBox: async () => ({ response }) }, setQuitting: value => { host.quitting = value; },
    holdTurns: () => { f.held++; return () => { f.released++; }; }, coverMs: 3000, unsettled: () => f.dialogOpen || !!f.editorFile });
  auto = createAutoInstall({ file: path.join(directory, 'auto-install.json'), argv: [], updateManager: manager, updatesIpc: host.updatesIpc, enabled: () => enabled,
    blocker: () => restartBlocker(host) ?? f.request, laterBlocker: () => f.later(), windowPlace: () => null, report() {}, now: () => f.at,
    setTimer: (run, ms) => { const timer = { run, at: f.at + ms }; timers.push(timer); return timer; },
    clearTimer: timer => { timers = timers.filter(item => item !== timer); } });
  registerAutoInstallIpc({ handle, autoInstall: auto });
  f.call = (name, ...args) => handlers.get(name)(...args);
  f.restarting = () => manager.getState().restarting;
  f.auto = () => manager.getState().auto;
  f.pass = async ms => {
    await settle();
    for (const end = f.at + ms; ;) {
      const next = timers.filter(({ at }) => at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) { f.at = end; return; }
      timers = timers.filter(item => item !== next); f.at = next.at; next.run(); await settle();
    }
  };
  manager.update({ status: 'ready', version: '1.1.0' });
  return f;
}
const refusals = async f => {
  const before = f.saved.length;
  await assert.rejects(f.call('updates:set-channel', 'stable'), /不能切换更新通道/);
  assert.throws(() => f.call('updates:cancel-auto'), /已经开始安装更新/);
  assert.throws(() => f.call('updates:postpone-auto', 1), /已经开始安装更新/);
  assert.equal(f.saved.length, before);
};

test('the window is covered before the last look: a line, an edit or a dialog begun by then stops the install, and the full 40 seconds start again', async t => {
  for (const [begin, end, waitingFor] of [
    [f => { f.session.inputDirty = true; }, f => { f.session.inputDirty = false; }, 'work'],
    [f => { f.editorFile = { id: 'p', path: 'a.txt' }; }, f => { f.editorFile = null; }, 'unsaved'],
    [f => { f.dialogOpen = true; }, f => { f.dialogOpen = false; }, 'dialog'],
    [f => { f.later = async () => 'draft'; }, f => { f.later = async () => null; }, 'unsaved'],
  ]) {
    let first = true;
    const f = start(t, { onCover: () => { if (first) begin(f); first = false; } });
    await f.pass(COUNTED);
    assert.deepEqual([f.covers, f.starts.length, f.held, f.restarting(), f.auto()], [1, 0, 0, false, { waitingFor }]);
    end(f);
    await f.pass(15 * SECOND + COUNTED - 1);
    assert.equal(f.starts.length, 0, waitingFor);
    await f.pass(1);
    assert.deepEqual([f.covers, f.starts.length, f.held, f.restarting()], [2, 1, 1, true]);
  }
});

test('a request the window made as it was covered is waited for', async t => {
  const f = start(t, { onCover: () => { f.request = 'passing'; } });
  await f.pass(COUNTED);
  assert.deepEqual([f.starts.length, f.restarting()], [0, true]);
  f.request = null;
  await f.pass(500);
  assert.deepEqual([f.covers, f.starts.length], [1, 1]);
  const lasting = start(t, { onCover: () => { lasting.request = 'passing'; } });
  await lasting.pass(COUNTED + 3 * SECOND);
  assert.deepEqual([lasting.starts.length, lasting.restarting(), lasting.auto()], [0, false, { waitingFor: 'work' }]);
});

test('a window that does not answer in time starts nothing and is uncovered, for the countdown and for the button', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = start(t, { answers: false });
  await f.pass(COUNTED);
  assert.deepEqual([f.covers, f.restarting(), f.starts.length], [1, true, 0]);
  await refusals(f);
  t.mock.timers.tick(3000); await settle();
  assert.deepEqual([f.restarting(), f.starts.length, f.held, f.auto()], [false, 0, 0, { waitingFor: 'idle' }]);
  await f.pass(COUNTED);
  assert.equal(f.covers, 1, 'it counts anew');
  await f.pass(15 * SECOND);
  assert.equal(f.covers, 2);
  const byHand = start(t, { answers: false, enabled: false }), refused = assert.rejects(byHand.call('updates:install'), /没有及时响应/);
  await settle(); t.mock.timers.tick(3000);
  await refused;
  assert.deepEqual([byHand.covers, byHand.restarting(), byHand.starts.length, byHand.manager.getState().status], [1, false, 0, 'ready']);
});

test('while the installer starts, a channel switch, a cancel and a delay are refused, and a refused close changes nothing', async t => {
  const f = start(t);
  await f.pass(COUNTED);
  await refusals(f);
  f.host.updatesIpc.cancelInstall();
  assert.deepEqual([f.restarting(), f.held, f.released], [true, 1, 0]);
  f.starts[0].resolve(4242); await settle();
  assert.deepEqual([f.exits, f.manager.getState().channel, f.released], [1, 'stable', 0], 'it goes on and closes the app');
});

test('a close refused once the installer is ready ends its watcher, then lets the window and the turns go', async t => {
  for (const later of [false, true]) {
    const f = start(t);
    await f.pass(COUNTED);
    Object.assign(f, { hangs: later, unsaved: true });
    f.starts[0].resolve(4242); await settle();
    if (later) {
      assert.deepEqual([f.ended, f.released, f.restarting()], [[], 0, true]);
      f.host.window.webContents.emit('will-prevent-unload'); await settle();
    }
    assert.deepEqual([f.exits, f.ended, f.released, f.restarting(), f.host.quitting, f.manager.getState().autoFailed], [0, [[4242, true, 0]], 1, false, false, true]);
    // Nothing of that install is left to give up the owner's own, which follows.
    Object.assign(f, { hangs: true });
    const install = f.call('updates:install'); await settle();
    f.starts[1].resolve(4343);
    assert.equal(await install, true);
    await f.pass(MINUTE);
    assert.deepEqual([f.ended.length, f.restarting()], [1, true]);
  }
});

test('an app that hangs before its window is closed gives the install up; one that closes for good never does', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const byHand of [false, true]) for (const hangs of [true, false]) {
    const f = start(t, { enabled: !byHand }), install = byHand && f.call('updates:install');
    await f.pass(byHand ? 0 : COUNTED);
    f.hangs = hangs;
    // Cleaning up takes longer than the time to give up.
    f.host.quitTimeout = 10 * MINUTE; f.host.nativeSessions = { close: () => new Promise(() => {}) };
    f.starts[0].resolve(4242); await settle(); await install;
    await f.pass(MINUTE); t.mock.timers.tick(MINUTE); await settle();
    assert.deepEqual([f.exits, f.ended.length, f.released, f.host.quitting], hangs ? [0, 1, 1, false] : [1, 0, 0, true], `${byHand} ${hangs}`);
  }
});

test('a watcher that was slow to be ready is not ended while the window closes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = start(t, { enabled: false }), install = f.call('updates:install');
  await settle();
  t.mock.timers.tick(MINUTE - 1000); await settle();
  f.hangs = true;
  f.starts[0].resolve(4242); await install;
  t.mock.timers.tick(30_000); await settle();
  assert.deepEqual([f.ended, f.restarting()], [[], true], 'the watcher stays while it may still end the app');
  f.host.window.emit('closed'); await settle();
  t.mock.timers.tick(MINUTE); await settle();
  assert.deepEqual([f.ended, f.released, f.host.quitting], [[], 0, true]);
});

test('an installer that fails to start unlocks everything and leaves the version to the owner', async t => {
  const f = start(t);
  await f.pass(COUNTED);
  f.starts[0].reject(Object.assign(new Error('refused'), { code: 'EPERM' })); await settle();
  assert.deepEqual([f.exits, f.released, f.restarting(), f.host.quitting, f.manager.autoFailedVersion], [0, 1, false, false, '1.1.0']);
  f.manager.update({ status: 'ready', version: '1.1.0' });
  const install = f.call('updates:install'); await settle();
  assert.deepEqual([f.covers, f.starts.length], [2, 2]);
  f.starts[1].reject(Object.assign(new Error('refused'), { code: 'EPERM' }));
  await assert.rejects(install, /被拒绝启动/);
  assert.deepEqual([f.released, f.restarting()], [2, false]);
});

test('the owner’s button covers the window after its questions; what came after them stops it, what the owner was told of does not', async t => {
  const later = start(t, { enabled: false, response: 0 });
  assert.deepEqual([await later.call('updates:install'), later.covers], [false, 0]);
  for (const begin of [f => { f.editorFile = { id: 'p', path: 'a.txt' }; }, f => { f.dialogOpen = true; }, f => { f.work = [{ name: 'A', roles: 1, answering: 1 }]; }]) {
    const f = start(t, { enabled: false, onCover: begin });
    f.work = [{ name: 'A', roles: 1, answering: 0 }];
    await assert.rejects(f.call('updates:install'), /刚刚有新的任务/);
    assert.deepEqual([f.starts.length, f.held, f.restarting()], [0, 0, false]);
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = start(t, { enabled: false });
  f.work = [{ name: 'A', roles: 1, answering: 0 }]; f.unsaved = true;
  const install = f.call('updates:install'); await settle();
  await refusals(f);
  f.starts[0].resolve(4242); await settle();
  assert.deepEqual([await install, f.ended, f.released, f.restarting()], [true, [[4242, true, 0]], 1, false]);
});

test('an installer that never says whether it started is given up as well', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = start(t);
  await f.pass(COUNTED);
  assert.equal(f.restarting(), true);
  t.mock.timers.tick(MINUTE); await settle();
  assert.deepEqual([f.released, f.restarting(), f.manager.getState().autoFailed], [1, false, true]);
  f.starts[0].resolve(4242); await settle();
  assert.deepEqual([f.ended, f.exits], [[[4242, false, 1]], 0], 'one that is ready too late is called off');
});

test('the owner’s own quit refused while the window is covered ends the install, and no turn stays held', async t => {
  const f = start(t, { answers: false });
  await f.pass(COUNTED);
  f.host.updatesIpc.cancelInstall(); await settle();
  assert.deepEqual([f.restarting(), f.starts.length, f.held], [false, 0, f.released]);
});

test('preload passes the window’s answer on', async () => {
  let api;
  const calls = [];
  loadPreload('electron/preload.cjs', { contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
    ipcRenderer: { invoke: async (...args) => { calls.push(args); return { ok: true }; } } });
  assert.deepEqual([await api.confirmRestartCover(), calls], [{ ok: true }, [['updates:restart-cover']]]);
});
