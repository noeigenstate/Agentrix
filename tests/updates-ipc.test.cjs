const { loadPreload } = require('./helpers/load-with-stubs.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { WorkspaceStore } = require('../electron/state.cjs');
const { BETA_AGREEMENT_VERSION, UpdateManager } = require('../electron/updates.cjs');
const { createIpcAdapter } = require('../electron/shared/ipc.cjs');
const { registerUpdatesIpc } = require('../electron/features/updates/ipc.cjs');
const { runningWork } = require('../electron/app/application-ipc.cjs');
const { CancellationToken } = require('builder-util-runtime');

function fixture(t, { supported = true, channel = 'stable', betaAgreement = null } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-update-ipc-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'workspace.json'), store = new WorkspaceStore(file);
  store.updateSettings({ updateChannel: channel, betaAgreement });
  const updater = supported ? new EventEmitter() : null;
  let checks = 0;
  if (updater) updater.checkForUpdates = async () => { checks++; return { isUpdateAvailable: false }; };
  const states = [], handlers = new Map();
  const manager = new UpdateManager({ updater, version: '1.3.26', channel, betaAgreement, onChange: state => states.push(state) });
  t.after(() => manager.dispose());
  const webContents = { mainFrame: { url: 'agentrix://app/index.html' } };
  const event = { sender: webContents, senderFrame: webContents.mainFrame };
  const adapter = createIpcAdapter({ ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, getWindow: () => ({ webContents }), t: text => text });
  registerUpdatesIpc({ ...adapter, updateManager: manager, updateSettings: patch => store.updateSettings(patch) });
  return { file, store, manager, updater, states, checks: () => checks, invoke: (...args) => handlers.get('updates:set-channel')(event, ...args) };
}

test('IPC refuses beta without the current agreement before persistence, reconfiguration or checks', async t => {
  const f = fixture(t);
  const before = fs.readFileSync(f.file, 'utf8');
  for (const version of [undefined, null, '', 'old-agreement', true, {}, [BETA_AGREEMENT_VERSION]]) {
    assert.deepEqual(await f.invoke('beta', version), { ok: false, error: '请先阅读并同意测试协议。' });
    assert.equal(fs.readFileSync(f.file, 'utf8'), before);
    assert.equal(f.updater.allowPrerelease, false);
    assert.equal(f.checks(), 0);
    assert.deepEqual(f.states, []);
  }
});

for (const failure of ['save', 'setChannel']) {
  test('failed channel switch keeps the previous channel and agreement after a ' + failure + ' error', async t => {
    const f = fixture(t, { betaAgreement: 'old-agreement' }), before = f.store.settings;
    const target = failure === 'save' ? f.store : f.manager;
    const blocked = t.mock.method(target, failure, () => { throw new Error('unavailable'); });
    assert.deepEqual(await f.invoke('beta', BETA_AGREEMENT_VERSION), { ok: false, error: 'unavailable' });
    assert.deepEqual([f.store.settings, new WorkspaceStore(f.file).settings, f.manager.getState().channel, f.checks()], [before, before, 'stable', 0]);
    blocked.mock.restore();
    assert.equal((await f.invoke('beta', BETA_AGREEMENT_VERSION)).value.channel, 'beta');
  });
}

test('IPC accepts current beta consent, persists it, broadcasts the new state and starts a check', async t => {
  const f = fixture(t);
  const result = await f.invoke('beta', BETA_AGREEMENT_VERSION);
  assert.equal(result.ok, true);
  assert.equal(result.value.channel, 'beta');
  assert.equal(result.value.agreementVersion, BETA_AGREEMENT_VERSION);
  assert.equal(result.value.agreed, true);
  assert.equal(f.updater.allowPrerelease, true);
  assert.equal(f.updater.allowDowngrade, false);
  assert.equal(f.checks(), 1);
  assert.deepEqual(f.states.at(-1), result.value);
  const restored = new WorkspaceStore(f.file);
  assert.equal(restored.settings.updateChannel, 'beta');
  assert.equal(restored.settings.betaAgreement, BETA_AGREEMENT_VERSION);
});

test('IPC always allows stable, without accepting or erasing an agreement', async t => {
  for (const betaAgreement of [null, 'old-agreement', BETA_AGREEMENT_VERSION]) {
    const f = fixture(t, { channel: 'beta', betaAgreement });
    const result = await f.invoke('stable', 'not-an-acceptance');
    assert.equal(result.ok, true);
    assert.equal(result.value.channel, 'stable');
    assert.equal(result.value.agreed, betaAgreement === BETA_AGREEMENT_VERSION);
    assert.equal(f.updater.allowPrerelease, false);
    assert.equal(f.updater.allowDowngrade, false);
    assert.equal(f.checks(), 1);
    assert.equal(new WorkspaceStore(f.file).settings.betaAgreement, betaAgreement);
  }
});

test('invalid IPC channels are refused without changing saved settings', async t => {
  const f = fixture(t);
  const before = fs.readFileSync(f.file, 'utf8');
  for (const channel of ['latest', '', 'Beta', null, undefined, true, {}, ['beta']]) {
    assert.deepEqual(await f.invoke(channel, BETA_AGREEMENT_VERSION), { ok: false, error: '未知的更新通道。' });
    assert.equal(fs.readFileSync(f.file, 'utf8'), before);
  }
  assert.equal(f.checks(), 0);
});

test('unsupported builds persist channel changes while remaining unavailable', async t => {
  const f = fixture(t, { supported: false });
  assert.equal((await f.invoke('beta')).ok, false);
  const beta = await f.invoke('beta', BETA_AGREEMENT_VERSION);
  assert.equal(beta.value.supported, false);
  assert.equal(beta.value.channel, 'beta');
  assert.equal(beta.value.agreed, true);
  assert.equal(beta.value.status, 'unavailable');
  assert.equal(new WorkspaceStore(f.file).settings.updateChannel, 'beta');
  const stable = await f.invoke('stable');
  assert.equal(stable.value.channel, 'stable');
  assert.equal(stable.value.status, 'unavailable');
  assert.equal(f.checks(), 0);
  assert.equal(f.states.at(-1).channel, 'stable');
});

// A downloaded update behind the real install handler, with the app's own count of what a restart would interrupt.
async function installFixture(t, { sessions = new Map(), terminals = 0, native = {}, response = 0 } = {}) {
  const updater = new EventEmitter(), installs = [], dialogs = [], handlers = new Map();
  updater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: { version: '1.3.27' }, cancellationToken: new CancellationToken() });
  updater.downloadUpdate = () => new Promise(() => {}); // still downloading when the downloaded event arrives
  updater.quitAndInstall = (...args) => installs.push(args);
  const manager = new UpdateManager({ updater, version: '1.3.26' });
  t.after(() => manager.dispose());
  await manager.check();
  updater.emit('update-downloaded', { version: '1.3.27' });
  const store = { projects: [{ id: 'alpha', name: 'Alpha', terminals: [{ id: 'alpha-2' }] }, { id: 'beta', name: 'Beta', terminals: [] }] };
  const host = { store, sessions, AgentCalls: { forTerminal: () => null }, nativeSessions: { snapshot: id => ({ state: native[id] ?? 'idle' }) } };
  const webContents = { mainFrame: { url: 'agentrix://app/index.html' } };
  const event = { sender: webContents, senderFrame: webContents.mainFrame };
  const adapter = createIpcAdapter({ ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, getWindow: () => ({ webContents }), t: text => text });
  let quitting = false;
  registerUpdatesIpc({ ...adapter, updateManager: manager, updateSettings() {}, getWindow: () => null, t: translate, allowEditorClose: async () => true,
    liveTerminalCount: () => terminals, runningWork: () => runningWork(host), setQuitting: value => { quitting = value; },
    dialog: { showMessageBox: async (_window, options) => { dialogs.push(options); return { response }; } } });
  return { manager, installs, dialogs, quitting: () => quitting, install: () => handlers.get('updates:install')(event) };
}
const translate = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);
const working = count => ({ status: 'codex', calls: { openDispatch: () => ({ count }) } });

test('with roles at work, install first asks; Later keeps the update installable, Update now installs', async t => {
  const sessions = new Map([['alpha', working(2)], ['alpha-2', working(1)], ['beta', working(1)]]);
  const later = await installFixture(t, { sessions, response: 0 });
  assert.deepEqual(await later.install(), { ok: true, value: false });
  assert.deepEqual(later.installs, []);
  assert.equal(later.quitting(), false);
  assert.equal(later.manager.canInstall(), true);
  assert.equal(later.manager.getState().status, 'ready');
  const [asked] = later.dialogs;
  assert.deepEqual([asked.buttons, asked.defaultId, asked.cancelId], [['稍后', '现在更新'], 0, 0]);
  assert.match(asked.detail, /^4 个角色正在做任务（“Alpha” 3 个、“Beta” 1 个）/);
  assert.doesNotMatch(asked.detail, /alpha-2|dispatch|terminal|undefined/);
  assert.deepEqual(await later.install(), { ok: true, value: false }, 'a second click asks again');
  assert.equal(later.dialogs.length, 2);
  const now = await installFixture(t, { sessions, response: 1 });
  assert.deepEqual(await now.install(), { ok: true, value: true });
  assert.deepEqual(now.installs, [[true, true]]);
  assert.equal(now.quitting(), true);
});

test('with native assistants answering, install asks and names their projects; a CLI typed in a shell is not counted', async t => {
  const sessions = new Map([
    ['alpha', { status: 'codex', cliActive: true, codexActivity: 'working' }],
    ['alpha-2', { status: 'codex', cliActive: true, nativeStructured: true }],
    ['beta', { status: 'codex', cliActive: true, nativeStructured: true }],
  ]);
  const later = await installFixture(t, { sessions, native: { 'alpha-2': 'running', beta: 'idle' } });
  assert.deepEqual(await later.install(), { ok: true, value: false });
  assert.deepEqual(later.installs, []);
  assert.equal(later.manager.canInstall(), true);
  assert.match(later.dialogs[0].detail, /^1 个助手正在回答（“Alpha” 1 个），重启会打断回答。/);
  assert.doesNotMatch(later.dialogs[0].detail, /Beta|角色/);
  const now = await installFixture(t, { sessions, native: { beta: 'waiting' }, response: 1 });
  assert.deepEqual(await now.install(), { ok: true, value: true });
  assert.match(now.dialogs[0].detail, /^1 个助手正在回答（“Beta” 1 个）/);
  assert.deepEqual(now.installs, [[true, true]]);
});

test('with nothing running and no open terminal, install asks nothing; idle terminals keep the terminal question', async t => {
  const sessions = new Map([['alpha', { status: 'codex', cliActive: true, codexActivity: 'complete' }], ['beta', { status: 'exited', ...working(0) }]]);
  const idle = await installFixture(t, { sessions });
  assert.deepEqual(await idle.install(), { ok: true, value: true });
  assert.deepEqual([idle.dialogs, idle.installs], [[], [[true, true]]]);
  const open = await installFixture(t, { sessions, terminals: 2 });
  assert.deepEqual(await open.install(), { ok: true, value: false });
  assert.equal(open.dialogs[0].message, '重启会关闭 2 个终端');
  assert.deepEqual(open.installs, []);
});

test('preload forwards both set-channel arguments and returns the original IPC result', async () => {
  let api;
  const calls = [], response = { ok: false, error: '请先阅读并同意测试协议。' };
  const electron = { contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } }, ipcRenderer: { invoke: async (...args) => { calls.push(args); return response; } } };
  loadPreload('electron/preload.cjs', electron);
  assert.equal(await api.setUpdateChannel('beta', BETA_AGREEMENT_VERSION), response);
  assert.equal(await api.setUpdateChannel('stable'), response);
  assert.deepEqual(calls, [['updates:set-channel', 'beta', BETA_AGREEMENT_VERSION], ['updates:set-channel', 'stable', undefined]]);
});

test('channel switch, non-ready state transitions and sync quitAndInstall throws never leave installingUpdate stuck', async t => {
  const updater = new EventEmitter(), handlers = new Map();
  let installs = 0, failInstall = false, quitting = false, resolveDialog;
  updater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: { version: '1.3.27' }, cancellationToken: new CancellationToken() });
  updater.downloadUpdate = async () => { updater.emit('update-downloaded', { version: '1.3.27' }); return []; };
  updater.quitAndInstall = () => { installs++; if (failInstall) throw new Error('sync crash'); };
  let controller;
  const manager = new UpdateManager({ updater, version: '1.3.26', onChange: state => controller?.onStateChange(state) });
  t.after(() => manager.dispose());
  await manager.check();
  const webContents = { mainFrame: { url: 'agentrix://app/index.html' } };
  const event = { sender: webContents, senderFrame: webContents.mainFrame };
  const adapter = createIpcAdapter({ ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, getWindow: () => ({ webContents }), t: text => text });
  controller = registerUpdatesIpc({ ...adapter, updateManager: manager, updateSettings() {}, getWindow: () => null, t: translate,
    allowEditorClose: async () => true, liveTerminalCount: () => 0, runningWork: () => [], setQuitting: value => { quitting = value; },
    dialog: { showMessageBox: () => new Promise(resolve => { resolveDialog = resolve; }) } });
  const install = () => handlers.get('updates:install')(event);
  const setChannel = (...args) => handlers.get('updates:set-channel')(event, ...args);
  // Sync throw from quitAndInstall resets both manager.installing and IPC latch.
  failInstall = true;
  assert.deepEqual(await install(), { ok: false, error: 'sync crash' });
  assert.equal(manager.installing, false); assert.equal(quitting, false);
  // Install succeeds without exiting; switching channel resets installingUpdate and quitting so a later install works.
  failInstall = false;
  assert.deepEqual(await install(), { ok: true, value: true });
  assert.equal(quitting, true);
  assert.deepEqual(await install(), { ok: true, value: false });
  assert.equal((await setChannel('beta', BETA_AGREEMENT_VERSION)).ok, true);
  assert.equal(quitting, false); assert.equal(manager.installing, false);
  assert.deepEqual(await install(), { ok: true, value: true }, 'install works again after channel switch');
  // Any non-ready state transition clears the latch.
  controller.onStateChange({ status: 'idle' });
  assert.equal(quitting, false);
  assert.equal(manager.installing, false);
  assert.deepEqual(await install(), { ok: true, value: true });
  assert.equal(manager.installing, true);
  controller.cancelInstall();
  assert.equal(quitting, false);
  assert.equal(manager.installing, false);
  updater.emit('error', new Error('unrelated error after cancel'));
  assert.equal(manager.getState().status, 'ready');
  assert.deepEqual(await install(), { ok: true, value: true });
  assert.equal(installs, 5);
  // A channel switch while waiting for confirmation cancels the stale dialog attempt.
  let confirming = true;
  const dialogOpened = Promise.withResolvers();
  const pendingHandlers = new Map();
  const pendingAdapter = createIpcAdapter({ ipcMain: { handle: (name, fn) => pendingHandlers.set(name, fn) }, getWindow: () => ({ webContents }), t: text => text });
  const pendingCtrl = registerUpdatesIpc({ ...pendingAdapter, updateManager: manager, updateSettings() {}, getWindow: () => null, t: translate,
    allowEditorClose: async () => true, liveTerminalCount: () => confirming ? 1 : 0, runningWork: () => [], setQuitting: value => { quitting = value; },
    dialog: { showMessageBox: () => { dialogOpened.resolve(); return new Promise(resolve => { resolveDialog = resolve; }); } } });
  const first = pendingHandlers.get('updates:install')(event);
  await dialogOpened.promise;
  await pendingHandlers.get('updates:set-channel')(event, 'stable');
  pendingCtrl.onStateChange({ status: 'idle' });
  resolveDialog({ response: 1 });
  assert.deepEqual(await first, { ok: true, value: false });
  assert.equal(installs, 5, 'stale confirmation dialog must not install after channel switch');
  confirming = false;
});
