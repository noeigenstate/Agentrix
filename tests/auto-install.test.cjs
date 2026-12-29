// The automatic install of a downloaded update: when it may restart the app, and what it leaves behind.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { WorkspaceStore } = require('../electron/state.cjs');
const { UpdateManager } = require('../electron/updates.cjs');
const { registerUpdatesIpc } = require('../electron/features/updates/ipc.cjs');
const { createAutoInstall, countDialogs } = require('../electron/features/updates/auto-install.cjs');
const { restartBlocker, laterRestartBlocker } = require('../electron/app/application-ipc.cjs');
const { registerWindowLifecycle, windowPlace } = require('../electron/app/window-events.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');

const MINUTE = 60_000, PLACE = { place: 'behind', maximized: true, fullScreen: false };
const settle = async () => { for (let step = 0; step < 50; step++) await Promise.resolve(); };
function folder(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-auto-install-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// One start of the app. `state` is what the test changes: what blocks, whether the window is in use, whether the installer starts.
function start(t, directory, { version = '1.0.0', argv = [], ...options } = {}) {
  const state = { on: true, blocker: null, later: () => null, inUse: false, installs: 0, checks: 0, ...options };
  const updater = Object.assign(new EventEmitter(), { checkForUpdates: async () => { state.checks++; return state.found ?? { isUpdateAvailable: false }; }, downloadUpdate: () => new Promise(() => {}),
    quitAndInstall() { state.installs++; state.onInstall?.(); if (state.broken) throw new Error('no installer'); } });
  let auto, updatesIpc, now = 0, timers = [];
  const manager = new UpdateManager({ updater, version, autoUpdate: state.on, onChange: next => { updatesIpc?.onStateChange(next); auto?.stateChanged(); } });
  t.after(() => manager.dispose());
  const handlers = new Map(), dialogs = [], app = new EventEmitter(), file = path.join(directory, 'auto-install.json');
  updatesIpc = registerUpdatesIpc({ handle: (name, fn) => handlers.set(name, fn), updateManager: manager, updateSettings() {}, openExternal() {}, getWindow() {}, t: text => text,
    allowEditorClose: async () => true, liveTerminalCount: () => 1, dialog: { showMessageBox: async () => { dialogs.push('asked'); return { response: 0 }; } }, setQuitting() {} });
  auto = createAutoInstall({ app, file, argv, updateManager: manager, updatesIpc, enabled: () => state.on, inUse: () => state.inUse, blocker: () => state.blocker, laterBlocker: () => state.later(),
    windowPlace: () => PLACE, report: () => {}, now: () => now, setTimer: (run, ms) => { const timer = { run, at: now + ms }; timers.push(timer); return timer; },
    clearTimer: timer => { timers = timers.filter(item => item !== timer); } });
  return { state, manager, auto, app, dialogs, handlers, updatesIpc,
    record: () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null,
    ready: next => manager.update({ status: 'ready', version: next }), planned: () => timers.length,
    async pass(ms) {
      for (const end = now + ms; ;) {
        const next = timers.filter(({ at }) => at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) { now = end; return; }
        timers = timers.filter(item => item !== next); now = next.at; next.run(); await settle();
      }
    } };
}

test('off by default, and then nothing is planned; on, an idle app installs after 5 minutes without a question', async t => {
  const directory = folder(t), store = new WorkspaceStore(path.join(directory, 'workspace.json'));
  assert.equal(store.settings.autoUpdate, false);
  const off = start(t, directory, { on: store.settings.autoUpdate });
  off.ready('1.1.0');
  await off.pass(60 * MINUTE);
  assert.deepEqual([off.planned(), off.state.installs], [0, 0]);
  const on = start(t, directory);
  on.ready('1.1.0');
  await on.pass(5 * MINUTE - 1);
  assert.equal(on.state.installs, 0);
  await on.pass(1);
  assert.deepEqual([on.state.installs, on.dialogs, on.record()], [1, [], { version: '1.1.0', window: PLACE }]);
});

test('something at work, a window in use, input or an unanswered look each hold it, and it looks once a minute', async t => {
  for (const [name, hold, release] of [
    ['blocker', s => { s.blocker = 'work'; }, s => { s.blocker = null; }],
    ['later blocker', s => { s.later = async () => 'draft'; }, s => { s.later = () => null; }],
    ['failed look', s => { s.later = async () => { throw new Error('gone'); }; }, s => { s.later = () => null; }],
    ['in use', s => { s.inUse = true; }, s => { s.inUse = false; }],
  ]) {
    const f = start(t, folder(t));
    hold(f.state); f.ready('1.1.0');
    await f.pass(20 * MINUTE);
    assert.deepEqual([f.state.installs, f.planned(), f.record()], [0, 1, null], name);
    release(f.state);
    await f.pass(MINUTE);
    assert.equal(f.state.installs, 1, name);
  }
  const f = start(t, folder(t)), page = new EventEmitter();
  f.app.emit('web-contents-created', {}, page); f.ready('1.1.0');
  await f.pass(4 * MINUTE); page.emit('input-event');
  await f.pass(5 * MINUTE - 1);
  assert.equal(f.state.installs, 0);
  await f.pass(1);
  assert.equal(f.state.installs, 1);
});

test('whatever turns busy in the last moment stops the install, and the next idle time installs', async t => {
  for (const change of [f => { f.state.blocker = 'work'; }, f => { f.state.inUse = true; }, f => { f.app.emit('browser-window-focus'); }]) {
    const f = start(t, folder(t));
    f.state.later = async () => { change(f); return null; };
    f.ready('1.1.0');
    await f.pass(5 * MINUTE);
    assert.deepEqual([f.state.installs, f.record(), f.manager.getState().autoFailed], [0, null, undefined]);
    Object.assign(f.state, { blocker: null, inUse: false, later: () => null });
    await f.pass(5 * MINUTE);
    assert.equal(f.state.installs, 1);
  }
});

test('a version is tried once, also when the app ended in between; a newer one is tried again', async t => {
  const directory = folder(t), first = start(t, directory);
  // As much as a crash right as the installer starts leaves: the record is on the disk by then.
  first.state.onInstall = () => assert.equal(first.record().version, '1.1.0');
  first.ready('1.1.0');
  await first.pass(5 * MINUTE);
  const old = start(t, directory, { argv: ['--updated'] });
  old.ready('1.1.0');
  await old.pass(60 * MINUTE);
  assert.deepEqual([old.state.installs, old.manager.getState().autoFailed, old.record()], [0, true, { version: '1.1.0' }]);
  old.ready('1.2.0');
  assert.equal(old.manager.getState().autoFailed, undefined);
  await old.pass(MINUTE);
  assert.equal(old.state.installs, 1);
  const updated = start(t, directory, { version: '1.2.0', argv: ['--updated'] });
  assert.deepEqual([updated.auto.openAs, updated.record()], [PLACE, null]);
  assert.equal(start(t, directory, { version: '1.2.0', argv: ['--updated'] }).auto.openAs, null, 'the owner’s own install opens as ever');
});

test('an installer that does not start, an app that does not quit and a record that cannot be written leave the version to the owner', async t => {
  const broken = start(t, folder(t), { broken: true });
  broken.ready('1.1.0');
  await broken.pass(60 * MINUTE);
  assert.deepEqual([broken.state.installs, broken.manager.getState().autoFailed, broken.record()], [1, true, { version: '1.1.0' }]);
  const stays = start(t, folder(t));
  stays.ready('1.1.0');
  await stays.pass(60 * MINUTE);
  assert.deepEqual([stays.state.installs, stays.manager.getState().autoFailed, stays.record()], [1, true, { version: '1.1.0' }]);
  const directory = folder(t);
  fs.mkdirSync(path.join(directory, 'auto-install.json'));
  const unwritten = start(t, directory);
  unwritten.ready('1.1.0');
  await unwritten.pass(60 * MINUTE);
  assert.deepEqual([unwritten.state.installs, unwritten.manager.getState().autoFailed], [0, true]);
});

test('switching it off or changing the channel cancels a planned install; the button asks as before', async t => {
  const f = start(t, folder(t));
  f.ready('1.1.0');
  f.state.on = false; f.auto.settingsChanged();
  assert.equal(f.planned(), 0);
  f.state.on = true; f.auto.settingsChanged();
  assert.equal(f.planned(), 1);
  await f.handlers.get('updates:set-channel')('stable');
  await f.pass(60 * MINUTE);
  assert.deepEqual([f.planned(), f.state.installs], [0, 0]);
  f.ready('1.1.0');
  assert.equal(await f.handlers.get('updates:install')(), false);
  assert.deepEqual([f.dialogs, f.state.installs], [['asked'], 0]);
});

test('with it on, updates are looked for every hour, and a version left to the owner does not hide a newer one', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = start(t, folder(t), { on: false }), HOUR = 60 * MINUTE;
  const tick = async ms => { t.mock.timers.tick(ms); await settle(); };
  f.manager.start();
  await tick(20_000); await tick(HOUR);
  assert.equal(f.state.checks, 1);
  f.state.on = true; f.auto.settingsChanged();
  await tick(HOUR); await tick(HOUR);
  assert.equal(f.state.checks, 3);
  f.ready('1.1.0'); f.manager.setAutoFailed('1.1.0');
  await tick(HOUR);
  assert.deepEqual([f.state.checks, f.manager.getState().status], [4, 'ready']);
  f.state.found = { isUpdateAvailable: true, updateInfo: { version: '1.2.0' } };
  await tick(HOUR);
  assert.deepEqual([f.manager.getState().status, f.manager.getState().version], ['downloading', '1.2.0']);
});

// The application host with nothing at work, open or unsaved.
function host(directory) {
  const project = { id: 'p', terminals: [] }, restore = { terminal: true, threadId: 'thread' };
  const shell = { terminalId: 's', status: 'running', ready: true }, talk = { terminalId: 'p', status: 'running', nativeStructured: true, cliActive: true, codexActivity: 'complete' };
  const page = { open: false, dictating: false, words: [] }, draftsFile = path.join(directory, 'typed-drafts.json');
  return { fs, project, restore, shell, talk, page, draftsFile, notes: [], roles: 0, drafts: [], quitting: false,
    store: { projects: [project], settings: { restoreSessions: true }, findTerminal: () => ({ record: { restore } }) },
    sessions: new Map([['s', shell], ['p', talk]]), nativeSessions: { atWork: () => false, isUnused: () => false, draftPanes: () => [] }, roomHost: { hasWaitingMail: () => false },
    ciWatch: { list: () => [] }, dialog: { anyOpen: () => false }, getEditorFile: () => null, AgentCalls: { forTerminal: () => null },
    endingNotes: async function () { return this.notes; }, openRoles: async function () { return this.roles; },
    get typedDrafts() { return { all: () => ({ kept: this.drafts }) }; },
    window: { webContents: { executeJavaScript: async () => page } } };
}

test('each thing at work, open or unsaved holds a restart alone', async t => {
  const directory = folder(t), idle = host(directory);
  assert.deepEqual([restartBlocker(idle), await laterRestartBlocker(idle)], [null, null]);
  for (const [change, expected] of [
    [h => { h.quitting = true; }, 'workspace'], [h => { h.store.readOnly = true; }, 'workspace'], [h => { h.dialog.anyOpen = () => true; }, 'dialog'],
    [h => { h.getEditorFile = () => 'a.txt'; }, 'editor'], [h => { h.ciWatch.list = () => [{}]; }, 'ci'], [h => { h.nativeSessions.atWork = id => id === 'p'; }, 'work'],
    [h => { h.AgentCalls.forTerminal = () => ({ openDispatch: () => ({ count: 1 }) }); }, 'work'], [h => { h.roomHost.hasWaitingMail = () => true; }, 'work'],
    [h => { h.talk.codexActivity = 'working'; }, 'conversation'], [h => { Object.assign(h.talk, { codexActivity: null, needsInput: true, promptQueue: {} }); }, 'conversation'],
    [h => { h.store.settings.restoreSessions = false; }, 'conversation'], [h => { h.restore.terminal = false; }, 'conversation'],
    [h => { h.shell.ready = false; }, 'terminal'], [h => { delete h.shell.ready; }, 'terminal'], [h => { h.shell.inputDirty = true; }, 'terminal'],
  ]) { const h = host(directory); change(h); assert.equal(restartBlocker(h), expected, String(change)); }
  for (const [change, expected] of [
    [h => { h.notes = ['a program']; }, 'programs'], [h => { h.roles = 1; }, 'roles'], [h => { h.page.open = true; }, 'dialog'], [h => { h.page.dictating = true; }, 'dictation'],
    [h => { h.page.words = ['unsent']; }, 'draft'], [h => { h.drafts = [['p', { text: 'unsent' }]]; }, 'draft'], [h => { h.nativeSessions.draftPanes = () => ['p']; }, 'draft'],
  ]) { const h = host(directory); change(h); assert.equal(await laterRestartBlocker(h), expected, String(change)); }
});

test('unsent words on the disk do not hold a restart, those that lack a picture do', async t => {
  const h = host(folder(t)), save = typed => fs.writeFileSync(h.draftsFile, JSON.stringify([['p', { quote: null, ...typed }]]));
  h.page.words = ['unsent']; h.drafts = [['p', { text: 'unsent' }]]; h.nativeSessions.draftPanes = () => ['p'];
  save({ text: 'unsent' });
  assert.equal(await laterRestartBlocker(h), null);
  save({ text: 'unsent', missing: 1 });
  assert.equal(await laterRestartBlocker(h), 'draft');
});

test('the page is asked for open dialogs, dictation and the words in its boxes', async t => {
  const h = host(folder(t)), found = { one: {}, all: {} };
  const document = { querySelector: selector => found.one[selector] ?? null, querySelectorAll: selector => Object.entries(found.all).find(([part]) => selector.startsWith(part))?.[1] ?? [] };
  h.window.webContents.executeJavaScript = async code => new Function('document', `return ${code}`)(document);
  assert.equal(await laterRestartBlocker(h), null);
  found.all = { '[role="dialog"]': [{ getClientRects: () => [] }], textarea: [{ value: '' }] };
  assert.equal(await laterRestartBlocker(h), null);
  found.all = { textarea: [{ value: 'unsent' }] };
  assert.equal(await laterRestartBlocker(h), 'draft');
  found.all = { '[role="dialog"]': [{ getClientRects: () => [{}] }] };
  assert.equal(await laterRestartBlocker(h), 'dialog');
  Object.assign(found, { all: {}, one: { '.voice-overlay': {} } });
  assert.equal(await laterRestartBlocker(h), 'dictation');
});

test('a dialog of the system counts until it is answered', async () => {
  let answer;
  const dialog = countDialogs({ showMessageBox: () => new Promise(resolve => { answer = resolve; }) }), asked = dialog.showMessageBox({});
  assert.equal(dialog.anyOpen(), true);
  answer({ response: 1 });
  assert.deepEqual([await asked, dialog.anyOpen()], [{ response: 1 }, false]);
});

test('a conversation is at work while it answers, waits for the owner or has background work', async t => {
  const status = { state: 'idle', requests: [] }, work = { known: true, count: 0 };
  const provider = { create: () => ({ snapshot: () => ({ ...status, events: [] }), activity: () => work, async close() {}, start: async () => ({ providerSessionId: 'one' }) }) };
  const router = createRouter({ claude: provider, codex: provider, agy: provider, settings: { get: () => ({}) }, emit() {},
    resolveSpec: (id, agent) => ({ owner: 'gui', kind: 'local', projectId: 'p', terminalId: id, agent, cwd: '/repo' }) });
  t.after(() => router.close());
  const starting = router.start('one', { agent: 'codex' });
  assert.equal(router.atWork('one'), true, 'starting');
  await starting;
  assert.deepEqual([router.atWork('one'), router.atWork('none')], [false, false]);
  for (const [target, change] of [[status, { state: 'running' }], [status, { requests: [{}] }], [work, { count: 1 }], [work, { known: false }]]) {
    const before = { ...target };
    Object.assign(target, change);
    assert.equal(router.atWork('one'), true, JSON.stringify(change));
    Object.assign(target, before);
  }
  router.draftChanged('one', true);
  assert.deepEqual(router.draftPanes(), ['one']);
});

test('after an automatic install the window comes back as it stood and never takes the focus', () => {
  for (const [place, tray, expected] of [['hidden', true, []], ['hidden', false, ['showInactive', 'minimize']], ['minimized', true, ['showInactive', 'minimize']], ['behind', true, ['showInactive', 'putBehind']], [null, true, ['show']]]) {
    const calls = [], window = new EventEmitter();
    for (const name of ['show', 'showInactive', 'minimize', 'maximize', 'flashFrame']) window[name] = () => calls.push(name);
    Object.assign(window, { webContents: Object.assign(new EventEmitter(), { setBackgroundThrottling() {} }), isDestroyed: () => false, isVisible: () => false });
    registerWindowLifecycle({ window, openAs: place && { place, maximized: true }, putBehind: () => calls.push('putBehind'), platform: 'win32', getSettings: () => ({}), isQuitting: () => false,
      hasTray: () => tray, clearAttention() {}, updateIndicators() {}, send() {} });
    window.emit('ready-to-show');
    assert.deepEqual(calls.splice(0), expected, `${place} ${tray}`);
    window.emit('focus');
    assert.equal(calls.includes('maximize'), !!place);
  }
  const stands = (visible, minimized) => windowPlace({ isDestroyed: () => false, isVisible: () => visible, isMinimized: () => minimized, isMaximized: () => false, isFullScreen: () => false }).place;
  assert.deepEqual([stands(false, false), stands(true, true), stands(true, false)], ['hidden', 'minimized', 'behind']);
});
