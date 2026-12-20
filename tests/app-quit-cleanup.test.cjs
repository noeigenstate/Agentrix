const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registerQuit } = require('../electron/app/process-lifecycle.cjs');
const { createDispatchControl, connectDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { registerAgyWorker } = require('../electron/features/native-session/worker.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { createOwnerDecisions } = require('../electron/app/owner-decisions.cjs');
const { registerWindowLifecycle } = require('../electron/app/window-events.cjs');
const { createEditorGuard } = require('../electron/features/files/editor-guard.cjs');
const { createCliUpdates } = require('../electron/features/updates/cli-updates.cjs');
const sessionFiles = require('../electron/session-files.cjs');

function quitHost(overrides) {
  const app = new EventEmitter(), quit = Promise.withResolvers();
  app.quit = quit.resolve;
  return { quit: quit.promise, host: { app, platform: 'win32', report: assert.fail, sessions: new Map([['pane', {}]]),
    disposeTerminal() {}, disposeDispatchInbox() {}, cleanupAskpass() {}, dashboard: { waitForQuit() {} },
    projectAccounts: { close() {} }, codexAccounts: { dispose() {} }, claudeAccounts: { dispose() {} }, ...overrides } };
}

async function runningRoles(t, closes) {
  const control = createDispatchControl({ resolveRun: run => ({ ...run, local: true }) });
  const { address } = await control.listen();
  t.after(() => control.close());
  const ready = new Map();
  registerAgyWorker({ control, adapterOf, env: () => ({}), runtimeOf: () => ({
    create: ({ runId }) => ({ start() {}, send: ready.get(runId).resolve, close: closes[runId] }),
  }) });
  for (const runId of Object.keys(closes)) {
    const client = await connectDispatchControl({ address, runId, projectId: 'project', agent: 'agy', allow: [], cwd: os.tmpdir() });
    const sent = Promise.withResolvers();
    ready.set(runId, sent);
    await Promise.race([sent.promise, client.request('agy-acp.run', { prompt: 'work' })]);
  }
  return control;
}

async function quitWithRoles(t, failure) {
  const steps = [], release = Promise.withResolvers(), fast = Promise.withResolvers();
  const dispatchControl = await runningRoles(t, {
    fast: () => { fast.resolve(); if (failure) throw failure; steps.push('fast closed'); },
    slow: () => release.promise.then(() => steps.push('slow closed')),
  });
  const { host, quit } = quitHost({ dispatchControl, nativeSessions: { close: async () => {} }, report: error => steps.push(error) });
  const exit = host.app.quit;
  host.app.quit = () => { steps.push('quit'); exit(); };
  registerQuit(host);
  host.app.emit('before-quit', { preventDefault() {} });
  await fast.promise;
  host.app.emit('before-quit', { preventDefault() {} });
  release.resolve();
  await quit;
  return steps;
}

test('quit waits for every Antigravity role to finish closing before the app exits', async t => {
  assert.deepEqual(await quitWithRoles(t), ['fast closed', 'slow closed', 'quit']);
});

test('quit reports a failed Antigravity close once after the other role closes and exits once', async t => {
  const failure = new Error('process_stop_timeout');
  assert.deepEqual(await quitWithRoles(t, failure), ['slow closed', failure, 'quit']);
});

test('a stuck Antigravity role is reported at the existing quit deadline and the app exits', async t => {
  const closing = Promise.withResolvers(), release = Promise.withResolvers(), reports = [];
  const dispatchControl = await runningRoles(t, { stuck: () => { closing.resolve(); return release.promise; } });
  const close = t.mock.method(dispatchControl, 'close');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { host, quit } = quitHost({ dispatchControl, report: error => reports.push(error.message) });
  registerQuit(host);
  host.app.emit('before-quit', { preventDefault() {} });
  await closing.promise;
  t.mock.timers.tick(5000);
  await quit;
  release.reject(new Error('process_stop_timeout'));
  await assert.rejects(close.mock.calls[0].result, /process_stop_timeout/);
  assert.deepEqual(reports, ['Timed out waiting for shutdown cleanup.']);
});

test('quit closes the control channel, saves restore data and removes the runtime folder only after native sessions finish', async t => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-quit-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const runtimeDir = fs.mkdtempSync(path.join(userData, 'runtime-'));
  const native = Promise.withResolvers(), steps = [];
  const step = name => () => { steps.push(name); };
  const { host, quit } = quitHost({ fs, path, runtimeDir, retryFileOperation: operation => operation(),
    nativeSessions: { close: () => native.promise.then(step('native closed')) },
    flushRestore: step('restore'), dispatchControl: { close: step('control') }, closeRemoteLinks: step('links'),
    clearTimers: step('timers'), voiceSegments: { close: step('segments') }, cliUpdates: { dispose: step('cli updates') },
    disposeSessionFiles: step('session files'), roomHost: { dispose: step('rooms') },
    stateTimer: setTimeout(() => assert.fail('state'), 60_000) });
  host.app.getPath = () => userData;
  registerQuit(host);
  host.app.emit('before-quit', { preventDefault() {} });
  assert.deepEqual(steps, ['timers', 'segments', 'cli updates', 'session files', 'rooms']);
  assert.equal(host.stateTimer, null);
  assert.equal(fs.existsSync(runtimeDir), true);
  native.resolve();
  await quit;
  assert.deepEqual(steps.slice(5), ['native closed', 'restore', 'control', 'links']);
  assert.equal(fs.existsSync(runtimeDir), false);
});

test('a native close that never finishes still lets restore data save within the quit budget', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const steps = [];
  const { host, quit } = quitHost({ quitTimeout: 5000, nativeSessions: { close: () => new Promise(() => {}) },
    flushRestore: () => steps.push('restore'), dispatchControl: { close: () => steps.push('control') } });
  host.report = () => {};
  registerQuit(host);
  host.app.emit('before-quit', { preventDefault() {} });
  t.mock.timers.tick(3449);
  await Promise.resolve();
  assert.deepEqual(steps, []);
  t.mock.timers.tick(1);
  for (let turn = 0; turn < 5; turn++) await Promise.resolve();
  assert.deepEqual(steps, ['restore', 'control']);
  t.mock.timers.tick(1550);
  await quit;
});

test('a decision tracker bound before the window opens flashes the taskbar once the window exists', () => {
  let window, flashes = 0;
  const host = { get window() { return window; }, attentionTimer: null };
  const decisions = createOwnerDecisions();
  decisions.bindHost(host);
  window = { isDestroyed: () => false, isFocused: () => false, flashFrame: value => { if (value) flashes++; } };
  assert.equal(decisions.observe({ id: 'p' }, 'p', { key: 'k', at: 1, text: '@主人 请决定' }), true);
  assert.equal(flashes, 1);
  clearTimeout(host.attentionTimer);
});

test('a crashed or reloaded window forgets the unsaved editor and lets a pending close go ahead', async t => {
  const timers = [], realSetTimeout = setTimeout;
  t.mock.method(globalThis, 'setTimeout', (...args) => { const timer = realSetTimeout(...args); timers.push(timer); return timer; });
  const listeners = new Map(), window = new EventEmitter();
  window.webContents = new EventEmitter();
  window.isDestroyed = () => false;
  const guard = createEditorGuard({ getWindow: () => window, showWindow() {}, send() {}, randomUUID: () => 'id', t: text => text, dialog: {} });
  guard.registerEditorIpc({ handle() {}, listen: (name, listener) => listeners.set(name, listener) });
  registerWindowLifecycle({ window, getSettings: () => ({}), isQuitting: () => true, onRendererReset: guard.resetEditor });
  listeners.get('editor:dirty')(true, 'p', 'file.txt');
  const pending = guard.allowEditorClose();
  assert.equal(timers[0].hasRef(), false);
  t.mock.method(console, 'error', () => {});
  window.webContents.emit('render-process-gone', null, { reason: 'crashed', exitCode: 1 });
  assert.equal(await pending, true);
  assert.equal(guard.getEditorFile(), null);
  listeners.get('editor:dirty')(true, 'p', 'file.txt');
  window.webContents.emit('did-navigate');
  assert.equal(await guard.allowEditorClose(), true);
});

test('disposed CLI updates never start the background check, and session folder watchers close', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let fetched = 0;
  const cli = createCliUpdates({ env: {}, agents: {}, fetch: async () => { fetched++; throw new Error('offline'); } });
  cli.start();
  cli.dispose();
  t.mock.timers.tick(60_000);
  assert.equal(fetched, 0);
  t.mock.timers.reset();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-sessions-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let closed = 0;
  t.mock.method(fs, 'watch', () => Object.assign(new EventEmitter(), { close: () => closed++ }));
  await sessionFiles.rolloutFiles(directory);
  sessionFiles.disposeAll();
  assert.equal(closed, 1);
});
