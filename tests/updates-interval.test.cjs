const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { CancellationToken } = require('builder-util-runtime');
const { BETA_AGREEMENT_VERSION, UpdateManager } = require('../electron/updates.cjs');
const { createIpcAdapter } = require('../electron/shared/ipc.cjs');
const { registerUpdatesIpc } = require('../electron/features/updates/ipc.cjs');

const INITIAL_MS = 20_000;
const INTERVAL_MS = 4 * 60 * 60 * 1000;
const microtasks = async (turns = 6) => { for (let i = 0; i < turns; i++) await Promise.resolve(); };
const available = version => ({ isUpdateAvailable: true, updateInfo: { version }, cancellationToken: new CancellationToken() });

function fixture(t, { channel = 'stable', betaAgreement = null, version = '1.0.0' } = {}) {
  const updater = new EventEmitter();
  updater.checks = 0;
  updater.downloads = [];
  updater.checkForUpdates = async () => { updater.checks++; return { isUpdateAvailable: false }; };
  updater.downloadUpdate = async token => { updater.downloads.push(token); return []; };
  updater.quitAndInstall = () => { throw new Error('background check must never install automatically'); };
  const states = [], focusCalls = [], dialogs = [], handlers = new Map();
  const webContents = { mainFrame: { url: 'agentrix://app/index.html' } };
  const window = {
    webContents,
    focus: () => focusCalls.push('focus'),
    show: () => focusCalls.push('show'),
    flashFrame: () => focusCalls.push('flash'),
  };
  let controller;
  const manager = new UpdateManager({
    updater, version, channel, betaAgreement,
    onChange: state => { states.push(state); controller?.onStateChange(state); },
  });
  t.after(() => manager.dispose());
  const adapter = createIpcAdapter({ ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, getWindow: () => window, t: text => text });
  controller = registerUpdatesIpc({
    ...adapter, updateManager: manager, updateSettings() {}, openExternal() {}, getWindow: () => window, t: text => text,
    allowEditorClose: async () => true, liveTerminalCount: () => 0, runningWork: () => [],
    dialog: { showMessageBox: async (_win, options) => { dialogs.push(options); return { response: 0 }; } },
  });
  const ipcEvent = { sender: webContents, senderFrame: webContents.mainFrame };
  return {
    updater, manager, states, focusCalls, dialogs,
    invoke: (name, ...args) => handlers.get(name)(ipcEvent, ...args),
  };
}

test('an open app finds new versions on a calm interval without window focus, keeping beta/stable rules and stealing no focus', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const stable = fixture(t, { channel: 'stable' });
  let release = null;
  stable.updater.checkForUpdates = async () => {
    stable.updater.checks++;
    return release ? available(release) : { isUpdateAvailable: false };
  };
  stable.updater.downloadUpdate = async token => {
    stable.updater.downloads.push(token);
    stable.updater.emit('update-downloaded', { version: release });
    return [];
  };
  stable.manager.start();

  // Initial check after startup delay finds nothing.
  t.mock.timers.tick(INITIAL_MS);
  await microtasks();
  assert.equal(stable.updater.checks, 1);
  assert.equal(stable.manager.getState().status, 'current');

  // A beta release published later is ignored on the stable channel during background checks.
  release = '1.1.0-beta.1';
  t.mock.timers.tick(INTERVAL_MS);
  await microtasks();
  assert.equal(stable.updater.checks, 2);
  assert.equal(stable.manager.getState().status, 'current');
  assert.equal(stable.updater.downloads.length, 0);

  // A stable release is found and downloaded quietly on the next calm interval without focus or dialogs.
  release = '1.1.0';
  t.mock.timers.tick(INTERVAL_MS);
  await microtasks();
  assert.equal(stable.updater.checks, 3);
  assert.equal(stable.manager.getState().status, 'ready');
  assert.equal(stable.manager.getState().version, '1.1.0');
  assert.deepEqual(stable.focusCalls, []);
  assert.deepEqual(stable.dialogs, []);

  // Beta channel with current agreement finds beta releases on its interval too.
  const beta = fixture(t, { channel: 'beta', betaAgreement: BETA_AGREEMENT_VERSION });
  let betaRelease = null;
  beta.updater.checkForUpdates = async () => { beta.updater.checks++; return betaRelease ? available(betaRelease) : { isUpdateAvailable: false }; };
  beta.updater.downloadUpdate = async token => { beta.updater.downloads.push(token); beta.updater.emit('update-downloaded', { version: betaRelease }); return []; };
  beta.manager.start();
  t.mock.timers.tick(INITIAL_MS);
  await microtasks();
  assert.equal(beta.updater.checks, 1);
  betaRelease = '1.1.0-beta.2';
  t.mock.timers.tick(INTERVAL_MS);
  await microtasks();
  assert.equal(beta.updater.checks, 2);
  assert.equal(beta.manager.getState().status, 'ready');
  assert.equal(beta.manager.getState().version, '1.1.0-beta.2');
  assert.deepEqual(beta.focusCalls, []);
  assert.deepEqual(beta.dialogs, []);
});

test('never runs a second check while one is active and spaces the next check calmly after slow or manual checks', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const f = fixture(t);
  let slow = Promise.withResolvers();
  f.updater.checkForUpdates = () => {
    f.updater.checks++;
    return f.updater.checks === 1 ? slow.promise : Promise.resolve({ isUpdateAvailable: false });
  };
  f.manager.start();

  // Check #1 starts after initial delay and stays in flight across two full intervals.
  t.mock.timers.tick(INITIAL_MS);
  await microtasks();
  assert.equal(f.updater.checks, 1);
  t.mock.timers.tick(INTERVAL_MS * 2);
  await microtasks();
  assert.equal(f.updater.checks, 1, 'no second check starts while one is running');

  // Once check #1 finishes, the next check waits a full calm interval instead of firing right away.
  slow.resolve({ isUpdateAvailable: false });
  await microtasks();
  t.mock.timers.tick(INTERVAL_MS - 1000);
  await microtasks();
  assert.equal(f.updater.checks, 1, 'calm interval is measured after the running check finishes');

  // A manual check just before the timer fires resets the calm interval instead of double-checking seconds later.
  await f.invoke('updates:check');
  assert.equal(f.updater.checks, 2);
  t.mock.timers.tick(2000);
  await microtasks();
  assert.equal(f.updater.checks, 2, 'manual check resets the scheduled timer');
  t.mock.timers.tick(INTERVAL_MS - 2000);
  await microtasks();
  assert.equal(f.updater.checks, 3, 'periodic check resumes after the full calm interval');
});

test('an early manual check or channel switch cancels the pending startup timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const f = fixture(t);
  f.manager.start();
  t.mock.timers.tick(5000);
  await f.invoke('updates:check');
  assert.equal(f.updater.checks, 1);
  t.mock.timers.tick(INITIAL_MS);
  await microtasks();
  assert.equal(f.updater.checks, 1, 'startup timer must not re-check seconds after an early manual check');
  t.mock.timers.tick(INTERVAL_MS - INITIAL_MS);
  await microtasks();
  assert.equal(f.updater.checks, 2);
});

test('no network fails quietly without taking focus and recovers on the next calm interval, including failed downloads', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const f = fixture(t);
  let phase = 'offline';
  let download;
  f.updater.checkForUpdates = async () => {
    f.updater.checks++;
    if (phase === 'offline') throw Object.assign(new Error('net::ERR_INTERNET_DISCONNECTED'), { code: 'ENOTFOUND' });
    return available('1.1.0');
  };
  f.updater.downloadUpdate = token => {
    f.updater.downloads.push(token);
    if (phase === 'drop-download') return Promise.reject(new Error('network lost mid-download'));
    download = Promise.withResolvers();
    return download.promise;
  };
  f.manager.start();

  // Offline at startup: fails quietly without stealing focus.
  t.mock.timers.tick(INITIAL_MS);
  await microtasks();
  assert.equal(f.updater.checks, 1);
  assert.equal(f.manager.getState().status, 'error');
  assert.deepEqual(f.focusCalls, []);
  assert.deepEqual(f.dialogs, []);

  // Network returns for check, drops during download -> retries on next calm interval.
  phase = 'drop-download';
  t.mock.timers.tick(INTERVAL_MS);
  await microtasks();
  assert.equal(f.updater.checks, 2);
  assert.equal(f.manager.getState().status, 'error');

  // Network stable: next interval finds and downloads; while downloading, another interval does not start a second check.
  phase = 'online';
  t.mock.timers.tick(INTERVAL_MS);
  await microtasks();
  assert.equal(f.updater.checks, 3);
  assert.equal(f.manager.getState().status, 'downloading');
  t.mock.timers.tick(INTERVAL_MS);
  await microtasks();
  assert.equal(f.updater.checks, 3, 'no second check while a download is running');

  // Late download promise rejection after update-downloaded already marked ready must not overwrite ready.
  f.updater.emit('update-downloaded', { version: '1.1.0' });
  download.reject(new Error('late blockmap cleanup failure'));
  await microtasks();
  assert.equal(f.manager.getState().status, 'ready');
  assert.equal(f.manager.getState().version, '1.1.0');

  // Dispose stops all future interval checks.
  f.manager.dispose();
  t.mock.timers.tick(INTERVAL_MS * 3);
  await microtasks();
  assert.equal(f.updater.checks, 3);
});

test('while updates install themselves a look comes every five minutes, also after one that failed; without it every four hours', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { manager, updater } = fixture(t);
  manager.setAutoUpdate(true);
  manager.start();
  t.mock.timers.tick(INITIAL_MS); await microtasks(12);
  assert.equal(updater.checks, 1);
  const found = updater.checkForUpdates;
  updater.checkForUpdates = async () => { updater.checks++; throw new Error('offline'); };
  t.mock.timers.tick(5 * 60_000); await microtasks(12);
  assert.deepEqual([updater.checks, manager.getState().status], [2, 'error']);
  updater.checkForUpdates = found;
  t.mock.timers.tick(5 * 60_000); await microtasks(12);
  assert.deepEqual([updater.checks, manager.getState().status], [3, 'current']);
  manager.setAutoUpdate(false);
  t.mock.timers.tick(5 * 60_000); await microtasks(12);
  assert.equal(updater.checks, 3);
  t.mock.timers.tick(INTERVAL_MS); await microtasks(12);
  assert.equal(updater.checks, 4);
});
