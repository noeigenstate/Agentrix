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
const { createAutoInstall, registerAutoInstallIpc, countDialogs } = require('../electron/features/updates/auto-install.cjs');
const { restartBlocker, laterRestartBlocker, countRequests, watchKeeps } = require('../electron/app/application-ipc.cjs');
const { registerWindowLifecycle, windowPlace } = require('../electron/app/window-events.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');

const SECOND = 1000, MINUTE = 60_000, HOUR = 60 * MINUTE, COUNTED = 40 * SECOND, PLACE = { place: 'behind', maximized: true, fullScreen: false };
const settle = async () => { for (let step = 0; step < 50; step++) await Promise.resolve(); };
function folder(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-auto-install-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// One start of the app. `state` is what the test changes: what blocks, how often the page is looked at, whether the installer starts. `at`: what its clock says.
function start(t, directory, { version = '1.0.0', argv = [], at = 0, ...options } = {}) {
  const state = { on: true, blocker: null, later: () => null, looks: 0, installs: 0, checks: 0, ...options };
  const updater = Object.assign(new EventEmitter(), { checkForUpdates: async () => { state.checks++; return state.found ?? { isUpdateAvailable: false }; }, downloadUpdate: () => new Promise(() => {}),
    quitAndInstall() { state.installs++; state.onInstall?.(); if (state.broken) throw new Error('no installer'); } });
  let auto, updatesIpc, now = at, timers = [];
  const manager = new UpdateManager({ updater, version, autoUpdate: state.on, onChange: next => {
    updatesIpc?.onStateChange(next); auto?.stateChanged(); told.push(next); if (next.restarting) handlers.get('updates:restart-cover')();
  } });
  t.after(() => manager.dispose());
  const handlers = new Map(), dialogs = [], told = [], file = path.join(directory, 'auto-install.json');
  updatesIpc = registerUpdatesIpc({ handle: (name, fn) => handlers.set(name, fn), updateManager: manager, updateSettings() {}, openExternal() {}, getWindow() {}, t: text => text,
    allowEditorClose: async () => true, liveTerminalCount: () => 1, dialog: { showMessageBox: async () => { dialogs.push('asked'); return { response: 0 }; } }, setQuitting() {}, coverMs: 3000 });
  auto = createAutoInstall({ file, argv, updateManager: manager, updatesIpc, enabled: () => state.on, blocker: () => state.blocker, laterBlocker: () => { state.looks++; return state.later(); },
    windowPlace: () => PLACE, report: () => {}, now: () => now, setTimer: (run, ms) => { const timer = { run, at: now + ms }; timers.push(timer); return timer; },
    clearTimer: timer => { timers = timers.filter(item => item !== timer); } });
  registerAutoInstallIpc({ handle: (name, fn) => handlers.set(name, fn), autoInstall: auto });
  return { state, manager, openAs: auto.openAs, settings: () => auto.settingsChanged(), told, dialogs, handlers, updatesIpc,
    record: () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null,
    auto: () => manager.getState().auto, now: () => now, sleep: ms => { now += ms; },
    cancel: () => handlers.get('updates:cancel-auto')(), postpone: hours => handlers.get('updates:postpone-auto')(hours),
    ready: next => manager.update({ status: 'ready', version: next }), planned: () => timers.length,
    async wake() { const [next] = timers.splice(0, 1); next.run(); await settle(); },
    async pass(ms) {
      await settle();
      for (const end = now + ms; ;) {
        const next = timers.filter(({ at }) => at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) { now = end; return; }
        timers = timers.filter(item => item !== next); now = next.at; next.run(); await settle();
      }
    } };
}

test('off by default, and then nothing is planned; on, it waits 30 seconds silently, counts 10 down and installs without a question', async t => {
  const directory = folder(t), store = new WorkspaceStore(path.join(directory, 'workspace.json'));
  assert.equal(store.settings.autoUpdate, false);
  const off = start(t, directory, { on: store.settings.autoUpdate });
  off.ready('1.1.0');
  await off.pass(HOUR);
  assert.deepEqual([off.planned(), off.state.installs, off.auto()], [0, 0, null]);
  const on = start(t, directory);
  on.ready('1.1.0'); await settle();
  assert.deepEqual(on.auto(), { waitingFor: 'idle' });
  await on.pass(30 * SECOND - 1);
  assert.deepEqual(on.auto(), { waitingFor: 'idle' });
  await on.pass(1);
  assert.deepEqual(on.auto(), { installAt: 40 * SECOND });
  await on.pass(10 * SECOND - 1);
  assert.equal(on.state.installs, 0);
  await on.pass(1);
  assert.deepEqual([on.state.installs, on.dialogs, on.record(), on.auto()], [1, [], { version: '1.1.0', tries: 1, retryAt: 40 * SECOND + HOUR, window: PLACE }, null]);
  assert.ok(on.state.looks <= 10, 'the page is not looked at every second');
});

test('whatever holds it says so, takes the countdown away within its time, and the full 40 seconds start again after it', async t => {
  for (const [kind, waitingFor, within] of [['work', 'work', 1], ['ci', 'work', 1], ['question', 'question', 1], ['editor', 'unsaved', 1], ['dialog', 'dialog', 1],
    [async () => 'draft', 'unsaved', 5], [async () => 'dictation', 'unsaved', 5], [async () => 'roles', 'work', 5], [async () => { throw new Error('gone'); }, 'work', 5]]) {
    const f = start(t, folder(t)), later = typeof kind === 'function', name = String(kind);
    f.ready('1.1.0');
    await f.pass(31 * SECOND);
    assert.ok(f.auto().installAt, name);
    if (later) f.state.later = kind; else f.state.blocker = kind;
    await f.pass(within * SECOND);
    assert.deepEqual(f.auto(), { waitingFor }, name);
    await f.pass(20 * MINUTE);
    assert.deepEqual([f.state.installs, f.planned(), f.record()], [0, 1, null], name);
    Object.assign(f.state, { blocker: null, later: () => null });
    await f.pass(COUNTED - 1);
    assert.equal(f.state.installs, 0, name);
    await f.pass(15 * SECOND + 1);
    assert.equal(f.state.installs, 1, name);
  }
});

test('what comes in the last instant wins: work, a cancel and a delay; a passing request only puts it off for a moment', async t => {
  for (const [change, waitingFor] of [[f => { f.state.blocker = 'work'; }, 'work'], [f => f.cancel(), 'cancelled'], [f => f.postpone(1), 'postponed']]) {
    const f = start(t, folder(t));
    f.ready('1.1.0');
    await f.pass(COUNTED - 1);
    f.state.later = async () => { change(f); return null; };
    await f.pass(1);
    assert.deepEqual([f.state.installs, f.record()?.version, f.manager.getState().autoFailed, f.auto().waitingFor], [0, undefined, undefined, waitingFor]);
  }
  const f = start(t, folder(t));
  f.ready('1.1.0');
  await f.pass(5 * SECOND);
  f.state.blocker = 'passing';
  await f.pass(COUNTED);
  assert.deepEqual([f.state.installs, f.auto()], [0, { installAt: 40 * SECOND }]);
  f.state.blocker = null;
  await f.pass(SECOND);
  assert.equal(f.state.installs, 1);
  assert.throws(() => f.cancel(), /已经开始安装更新/);
  assert.throws(() => f.postpone(1), /已经开始安装更新/);
});

test('a clock that was set and a computer that slept start the full 40 seconds again', async t => {
  for (const jump of [8 * HOUR, 10 * SECOND, -HOUR]) for (const counted of [20, 35]) {
    const f = start(t, folder(t), { at: 100 * HOUR });
    f.ready('1.1.0');
    await f.pass(counted * SECOND);
    f.sleep(jump);
    // The timer that was due goes off now, whatever the clock says.
    await f.wake();
    assert.deepEqual([f.state.installs, f.auto()], [0, { waitingFor: 'idle' }], `${jump} ${counted}`);
    await f.pass(COUNTED - 1);
    assert.equal(f.state.installs, 0);
    await f.pass(1);
    assert.equal(f.state.installs, 1);
  }
});

test('a delay holds for its hours, over a restart and for a newer version, and then the 30 seconds start', async t => {
  const directory = folder(t), first = start(t, directory);
  first.ready('1.1.0');
  await first.pass(35 * SECOND);
  for (const wrong of [3, -1, '1', undefined, null]) assert.throws(() => first.postpone(wrong), /未知的推迟时间/);
  first.postpone(2);
  const until = 35 * SECOND + 2 * HOUR;
  assert.deepEqual([first.auto(), first.record()], [{ waitingFor: 'postponed', until }, { postponedUntil: until }]);
  await first.pass(HOUR);
  const next = start(t, directory, { at: first.now() });
  next.ready('1.2.0');
  await next.pass(until - next.now() - 1);
  assert.deepEqual([next.state.installs, next.auto()], [0, { waitingFor: 'postponed', until }]);
  await next.pass(1);
  assert.deepEqual([next.auto(), next.record()], [{ waitingFor: 'idle' }, null]);
  next.postpone(12); next.postpone(0);
  assert.equal(next.record(), null);
  await next.pass(COUNTED - 1);
  assert.equal(next.state.installs, 0);
  await next.pass(1);
  assert.equal(next.state.installs, 1);
});

test('a delay on the disk is kept beside the one try, and never lasts longer than 12 hours, also with a clock set back', async t => {
  const directory = folder(t), file = path.join(directory, 'auto-install.json');
  fs.writeFileSync(file, JSON.stringify({ version: '1.1.0', postponedUntil: 1000 * HOUR }));
  const f = start(t, directory);
  assert.equal(f.manager.autoFailedVersion, '1.1.0');
  f.ready('1.2.0');
  assert.deepEqual([f.auto(), f.record()], [{ waitingFor: 'postponed', until: 12 * HOUR }, { version: '1.1.0', tries: 1, retryAt: HOUR, postponedUntil: 12 * HOUR }]);
  fs.writeFileSync(file, JSON.stringify({ postponedUntil: 'soon' }));
  const damaged = start(t, directory);
  damaged.ready('1.2.0'); await settle();
  assert.deepEqual(damaged.auto(), { waitingFor: 'idle' });
});

test('a cancelled version is left alone until it is taken back, a newer one is there or the app starts again', async t => {
  const directory = folder(t), f = start(t, directory);
  f.ready('1.1.0');
  await f.pass(35 * SECOND);
  f.cancel(); f.cancel();
  await f.pass(24 * HOUR);
  assert.deepEqual([f.state.installs, f.auto(), f.record()], [0, { waitingFor: 'cancelled' }, null]);
  f.postpone(0); await settle();
  assert.deepEqual(f.auto(), { waitingFor: 'idle' });
  f.cancel();
  // The usual check finds the newer one although a version is ready.
  f.state.found = { isUpdateAvailable: true, updateInfo: { version: '1.2.0' } };
  await f.handlers.get('updates:check')();
  assert.deepEqual([f.manager.getState().status, f.manager.getState().version, f.auto()], ['downloading', '1.2.0', null]);
  f.ready('1.2.0');
  await f.pass(COUNTED);
  assert.equal(f.state.installs, 1);
  const again = start(t, directory);
  again.ready('1.1.0');
  await again.pass(COUNTED);
  assert.equal(again.state.installs, 1);
});

test('the state says when the last check got its answer, and the last one told is the newest', async t => {
  const f = start(t, folder(t));
  assert.equal(f.manager.getState().checkedAt, null);
  const before = Date.now();
  await f.manager.check();
  const { checkedAt } = f.manager.getState();
  assert.ok(checkedAt >= before);
  f.manager.updater.checkForUpdates = async () => { throw new Error('offline'); };
  await f.manager.check();
  assert.deepEqual([f.manager.getState().status, f.manager.getState().checkedAt], ['error', checkedAt]);
  f.state.blocker = 'work';
  f.ready('1.1.0');
  assert.deepEqual([f.told.at(-1), f.told.at(-1).auto], [f.manager.getState(), { waitingFor: 'work' }]);
  f.manager.update({ status: 'idle', version: null });
  assert.equal(f.told.at(-1).auto, null);
});

test('a version that failed waits for its next try, also when the app ended in between; a newer one is tried at once', async t => {
  const directory = folder(t), first = start(t, directory);
  // As much as a crash right as the installer starts leaves: the record is on the disk by then.
  first.state.onInstall = () => assert.equal(first.record().version, '1.1.0');
  first.ready('1.1.0');
  await first.pass(5 * MINUTE);
  const old = start(t, directory, { argv: ['--updated'], at: first.now() });
  old.ready('1.1.0');
  await old.pass(50 * MINUTE);
  assert.deepEqual([old.state.installs, old.manager.getState().autoFailed, old.record()], [0, true, { version: '1.1.0', tries: 1, retryAt: 40 * SECOND + HOUR }]);
  old.ready('1.2.0');
  assert.equal(old.manager.getState().autoFailed, undefined);
  await old.pass(COUNTED);
  assert.equal(old.state.installs, 1);
  const updated = start(t, directory, { version: '1.2.0', argv: ['--updated'] });
  assert.deepEqual([updated.openAs, updated.record()], [PLACE, null]);
  assert.equal(start(t, directory, { version: '1.2.0', argv: ['--updated'] }).openAs, null, 'the owner’s own install opens as ever');
});

test('an installer that does not start, an app that does not quit and a record that cannot be written leave the version to the owner', async t => {
  const broken = start(t, folder(t), { broken: true });
  broken.ready('1.1.0');
  await broken.pass(60 * MINUTE);
  assert.deepEqual([broken.state.installs, broken.manager.getState().autoFailed, broken.record()], [1, true, { version: '1.1.0', tries: 1, retryAt: 40 * SECOND + HOUR }]);
  const stays = start(t, folder(t));
  stays.ready('1.1.0');
  await stays.pass(60 * MINUTE);
  assert.deepEqual([stays.state.installs, stays.manager.getState().autoFailed, stays.record()], [1, true, { version: '1.1.0', tries: 1, retryAt: 40 * SECOND + HOUR }]);
  const directory = folder(t);
  fs.mkdirSync(path.join(directory, 'auto-install.json'));
  const unwritten = start(t, directory);
  unwritten.ready('1.1.0');
  await unwritten.pass(60 * MINUTE);
  assert.deepEqual([unwritten.state.installs, unwritten.manager.getState().autoFailed], [0, true]);
});

test('a failed install is tried again after 1, 6 and 24 hours, then left to the owner; a newer version starts afresh', async t => {
  const f = start(t, folder(t), { broken: true }), failed = () => { const { autoFailed, autoRetryAt } = f.manager.getState(); return [autoFailed, autoRetryAt]; };
  f.ready('1.1.0');
  await f.pass(COUNTED);
  for (const [index, hours] of [1, 6, 24].entries()) {
    const tries = index + 1, retryAt = f.now() + hours * HOUR;
    assert.deepEqual([f.state.installs, failed(), f.record()], [tries, [true, retryAt], { version: '1.1.0', tries, retryAt }]);
    await f.pass(hours * HOUR - 1);
    assert.deepEqual([f.state.installs, failed()], [tries, [true, retryAt]]);
    await f.pass(1);
    assert.deepEqual([failed(), f.auto()], [[undefined, undefined], { waitingFor: 'idle' }], 'it waits and counts down like the first');
    await f.pass(COUNTED);
  }
  await f.pass(100 * HOUR);
  assert.deepEqual([f.state.installs, failed(), f.record(), f.planned()], [4, [true, undefined], { version: '1.1.0', tries: 4 }, 0]);
  f.ready('1.2.0');
  await f.pass(COUNTED);
  assert.deepEqual([f.state.installs, f.record().version, f.record().tries], [5, '1.2.0', 1]);
});

test('each start that ended in an install counts as a try, and a record of an earlier version as the first one', async t => {
  const directory = folder(t);
  let at = 0;
  for (const [tries, wait] of [[1, 0], [2, HOUR], [3, 6 * HOUR], [4, 24 * HOUR]]) {
    const f = start(t, directory, { at, argv: ['--updated', '--update-failed=1'] });
    f.state.onInstall = () => assert.equal(f.record().tries, tries, 'on the disk before the installer starts');
    f.ready('1.1.0');
    // The wait runs from the try, not from this start.
    await f.pass(wait + COUNTED);
    assert.equal(f.state.installs, 1, String(tries));
    at = f.now();
  }
  const last = start(t, directory, { at });
  last.ready('1.1.0');
  await last.pass(100 * HOUR);
  assert.deepEqual([last.state.installs, last.manager.getState().autoFailed], [0, true]);
  // Without a time, or with one a clock set back made too long, the wait is the full one from now.
  for (const saved of [{ version: '1.1.0' }, { version: '1.1.0', window: PLACE }, { version: '1.1.0', tries: 1, retryAt: 1000 * HOUR }, { version: '1.1.0', tries: 'x', retryAt: 'x' }]) {
    fs.writeFileSync(path.join(directory, 'auto-install.json'), JSON.stringify(saved));
    const old = start(t, directory);
    old.ready('1.1.0');
    await old.pass(HOUR + COUNTED - 1);
    assert.deepEqual([old.state.installs, old.auto()], [0, { installAt: HOUR + COUNTED }], JSON.stringify(saved));
    await old.pass(1);
    assert.deepEqual([old.state.installs, old.record().tries], [1, 2]);
  }
});

test('a delay and a cancel hold a new try like the first', async t => {
  const f = start(t, folder(t), { broken: true });
  f.ready('1.1.0');
  await f.pass(COUNTED);
  f.postpone(2);
  await f.pass(HOUR);
  assert.equal(f.auto().waitingFor, 'postponed');
  await f.pass(HOUR + 10 * SECOND);
  assert.deepEqual([f.state.installs, f.auto()], [1, { waitingFor: 'idle' }]);
  f.cancel();
  await f.pass(48 * HOUR);
  assert.deepEqual([f.state.installs, f.auto(), f.record().tries], [1, { waitingFor: 'cancelled' }, 1]);
});

test('switching it off or changing the channel cancels a planned install; the button asks as before', async t => {
  const f = start(t, folder(t));
  f.ready('1.1.0'); await settle();
  f.state.on = false; f.settings();
  assert.equal(f.planned(), 0);
  f.state.on = true; f.settings(); await settle();
  assert.equal(f.planned(), 1);
  await f.handlers.get('updates:set-channel')('stable');
  await f.pass(60 * MINUTE);
  assert.deepEqual([f.planned(), f.state.installs], [0, 0]);
  f.ready('1.1.0');
  f.postpone(1);
  assert.equal(await f.handlers.get('updates:install')(), false);
  assert.deepEqual([f.dialogs, f.state.installs], [['asked'], 0]);
});

test('with it on, updates are looked for every hour, and a version left to the owner does not hide a newer one', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = start(t, folder(t), { on: false });
  const tick = async ms => { t.mock.timers.tick(ms); await settle(); };
  f.manager.start();
  await tick(20_000); await tick(HOUR);
  assert.equal(f.state.checks, 1);
  f.state.on = true; f.settings();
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
    get typedDrafts() { return { all: () => ({ kept: this.drafts }), unheld: () => !!this.unheld }; },
    window: { webContents: { executeJavaScript: async () => page } } };
}

test('each thing at work, open or unsaved holds a restart alone', async t => {
  const directory = folder(t), idle = host(directory);
  assert.deepEqual([restartBlocker(idle), await laterRestartBlocker(idle)], [null, null]);
  for (const [change, expected] of [
    [h => { h.quitting = true; }, 'workspace'], [h => { h.store.readOnly = true; }, 'workspace'], [h => { h.dialog.anyOpen = () => true; }, 'dialog'],
    [h => { h.getEditorFile = () => 'a.txt'; }, 'editor'], [h => { h.ciWatch.list = () => [{}]; }, 'ci'], [h => { h.nativeSessions.atWork = id => id === 'p'; }, 'work'],
    [h => { h.AgentCalls.forTerminal = () => ({ openDispatch: () => ({ count: 1 }) }); }, 'work'], [h => { h.roomHost.hasWaitingMail = () => true; }, 'work'],
    [h => { h.talk.codexActivity = 'working'; }, 'conversation'], [h => { Object.assign(h.talk, { codexActivity: null, needsInput: true, promptQueue: {} }); }, 'question'],
    [h => { h.store.settings.restoreSessions = false; }, 'conversation'], [h => { h.restore.terminal = false; }, 'conversation'],
    [h => { h.shell.ready = false; }, 'terminal'], [h => { delete h.shell.ready; }, 'terminal'], [h => { h.shell.inputDirty = true; }, 'terminal'],
  ]) { const h = host(directory); change(h); assert.equal(restartBlocker(h), expected, String(change)); }
  for (const [change, expected] of [
    [h => { h.notes = ['a program']; }, 'programs'], [h => { h.roles = 1; }, 'roles'], [h => { h.page.open = true; }, 'dialog'], [h => { h.page.dictating = true; }, 'dictation'],
    [h => { h.page.words = ['unsent']; }, 'draft'], [h => { h.drafts = [['p', { text: 'unsent' }]]; }, 'draft'], [h => { h.nativeSessions.draftPanes = () => ['p']; }, 'draft'],
  ]) { const h = host(directory); change(h); assert.equal(await laterRestartBlocker(h), expected, String(change)); }
});

test('unsent words on the disk do not hold a restart, nor does a picture that is gone everywhere; one only the window has does', async t => {
  const h = host(folder(t)), save = typed => fs.writeFileSync(h.draftsFile, JSON.stringify([['p', { quote: null, ...typed }]]));
  h.page.words = ['unsent']; h.drafts = [['p', { text: 'unsent' }]]; h.nativeSessions.draftPanes = () => ['p'];
  save({ text: 'unsent' });
  assert.equal(await laterRestartBlocker(h), null);
  save({ text: 'unsent', missing: 1 });
  assert.equal(await laterRestartBlocker(h), null);
  h.unheld = true;
  assert.equal(await laterRestartBlocker(h), 'picture');
});

test('words typed at the very last look are waited for until they are on the disk', async t => {
  const h = host(folder(t)), save = text => fs.writeFileSync(h.draftsFile, JSON.stringify([['p', { text, quote: null }]]));
  const { keep, next } = watchKeeps(save, 20);
  // The next key and the page's word of it.
  h.nextKeep = () => { const told = next(); h.page.words = ['type']; keep('type'); return told; };
  h.page.words = ['typ']; save('ty');
  assert.equal(await laterRestartBlocker(h), null);
  h.nextKeep = next; h.page.words = ['kept nowhere'];
  assert.equal(await laterRestartBlocker(h), 'draft');
});

test('the Settings window holds nothing, a field in it that is not saved does', async t => {
  const h = host(folder(t));
  Object.assign(h.store.settings, { voiceHotwords: 'README', terminalFontFamily: '' });
  h.page.fields = ['README '];
  assert.equal(await laterRestartBlocker(h), null);
  h.page.fields = ['README, SVG'];
  assert.equal(await laterRestartBlocker(h), 'field');
  let code;
  h.window.webContents.executeJavaScript = async text => { code = text; return h.page; };
  await laterRestartBlocker(h);
  const key = { type: 'password', value: 'secret' };
  const look = new Function('document', `return ${code}`)({ querySelector: selector => selector.startsWith('dialog[open]') && !selector.startsWith('dialog[open]:not(.settings-paned)') ? {} : null,
    querySelectorAll: selector => selector.startsWith('.settings-paned') ? [key] : [] });
  assert.deepEqual([look.open, look.fields], [false, ['\0']], 'a typed key counts and stays in the page');
});

test('a request of the window holds only once it lasts, and no request is cut off', async () => {
  let now = 0;
  const handlers = new Map(), { handle, waiting } = countRequests((name, fn) => handlers.set(name, fn), () => now), { promise, resolve } = Promise.withResolvers();
  handle('ask', () => promise); handle('at once', () => 1);
  handlers.get('at once')();
  assert.equal(waiting(), null);
  handlers.get('ask')();
  assert.equal(waiting(), 'passing');
  now = 2000;
  assert.equal(waiting(), 'request');
  resolve(); await settle();
  assert.equal(waiting(), null);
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

test('a window whose first picture is never reported appears all the same, once, and as it stood', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const open = ({ place, quits = false } = {}) => {
    const calls = [], window = new EventEmitter(), state = { visible: false, destroyed: false };
    for (const name of ['show', 'showInactive', 'minimize', 'flashFrame']) window[name] = () => { calls.push(name); state.visible = true; };
    Object.assign(window, { webContents: Object.assign(new EventEmitter(), { setBackgroundThrottling() {} }), isDestroyed: () => state.destroyed, isVisible: () => state.visible });
    registerWindowLifecycle({ window, openAs: place && { place }, putBehind() {}, platform: 'win32', getSettings: () => ({}), isQuitting: () => quits, hasTray: () => true,
      clearAttention() {}, updateIndicators() {}, send() {} });
    return { calls, window, state };
  };
  // Its page is in, but nothing was drawn: two seconds later. Without even that: ten seconds after the start.
  const loaded = open(), silent = open(), minimized = open({ place: 'minimized' });
  for (const { window } of [loaded, minimized]) window.webContents.emit('did-finish-load');
  t.mock.timers.tick(1999); assert.deepEqual([loaded.calls, minimized.calls], [[], []]);
  t.mock.timers.tick(1); assert.deepEqual([loaded.calls, minimized.calls, silent.calls], [['show'], ['showInactive', 'minimize'], []]);
  t.mock.timers.tick(8000); assert.deepEqual(silent.calls, ['show']);
  // A late report, or a page loaded again, shows nothing twice; a window hidden by then stays hidden.
  loaded.state.visible = false;
  loaded.window.emit('ready-to-show'); loaded.window.webContents.emit('did-finish-load'); t.mock.timers.tick(20_000);
  assert.deepEqual([loaded.calls, silent.calls, minimized.calls], [['show'], ['show'], ['showInactive', 'minimize']]);
  const gone = open(), leaving = open({ quits: true }), quick = open();
  gone.state.destroyed = true; quick.window.emit('ready-to-show'); t.mock.timers.tick(20_000);
  assert.deepEqual([gone.calls, leaving.calls, quick.calls], [[], [], ['show']]);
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
