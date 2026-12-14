const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WorkspaceStore } = require('../electron/state.cjs');
const { retryFileOperation } = require('../electron/file-retry.cjs');
const { writeFileAtomic } = require('../electron/atomic-write.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { createPublicState } = require('../electron/app/public-state.cjs');
const { registerQuit, cleanStaleRuntimeFolders, startNativeWithWarnings } = require('../electron/app/process-lifecycle.cjs');
const { createCloseGuards, createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
const { registerWindowLifecycle } = require('../electron/app/window-events.cjs');
const { createWindowHost, createTranslator } = require('../electron/app/window-host.cjs');
const { createImageTools } = require('../electron/app/images.cjs');
const { RemoteConnection } = require('../electron/remote-connection.cjs');

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-host-audit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('A1 repeated crashes back off and stop after three reloads with one native notice', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(console, 'error', () => {});
  const window = new EventEmitter();
  window.webContents = new EventEmitter();
  const reloads = [], notices = [];
  window.isDestroyed = () => false;
  window.reload = () => reloads.push(Date.now());
  registerWindowLifecycle({ window, getSettings: () => ({ terminalRenderer: 'gpu' }), isQuitting: () => false, showRendererFailure: () => notices.push(true) });
  const gone = (reason = 'crashed') => window.webContents.emit('render-process-gone', null, { reason, exitCode: 1 });
  gone('clean-exit');
  gone(); gone(); t.mock.timers.tick(249);
  assert.deepEqual(reloads, []);
  t.mock.timers.tick(1); gone(); t.mock.timers.tick(500); gone(); t.mock.timers.tick(1000);
  gone(); gone(); t.mock.timers.tick(5000);
  assert.deepEqual(reloads, [250, 750, 1750]);
  assert.deepEqual(notices, [true]);
});

test('A4 concurrent quit requests share one confirmation', async () => {
  const answer = Promise.withResolvers(), quits = [], dialogs = [];
  const { requestQuit } = createCloseGuards({ app: { quit: () => quits.push(true) }, sessions: new Map([['fixture', { status: 'shell' }]]),
    dialog: { showMessageBox: () => { dialogs.push(true); return answer.promise; } }, getWindow: () => ({}), t: text => text,
    allowEditorClose: async () => true, setQuitting() {} });
  const first = requestQuit(), second = requestQuit();
  assert.equal(first, second);
  answer.resolve({ response: 1 });
  assert.equal(await second, true);
  assert.deepEqual(dialogs, [true]);
  assert.deepEqual(quits, [true]);
});

test('closing or restarting panes names the CLIs their conversations run, each by its own name, and a shell-only pane names none', async () => {
  const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
  const details = [], fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);
  const sessions = new Map([['claude-pane', { projectId: 'p', status: 'codex', agent: 'claude' }],
    ['agy-pane', { projectId: 'p', status: 'codex', nativeSpec: { agent: 'agy' } }], ['shell', { projectId: 'q', status: 'shell' }]]);
  const { confirmTerminalClose } = createCloseGuards({ app: {}, sessions, findProject: id => ({ id: id === 'shell' ? 'q' : 'p', name: 'x' }),
    dialog: { showMessageBox: async (_window, options) => { details.push(options.detail); return { response: 0 }; } }, getWindow: () => ({}),
    t: fill, allowEditorClose: async () => true, setQuitting() {} });
  for (const [id, all] of [['claude-pane', false], ['agy-pane', true], ['shell', false]]) await confirmTerminalClose(id, '重启', all);
  const [claude, agy] = ['claude', 'agy'].map(id => adapterOf(id).manifest.label);
  assert.deepEqual(details, [`所选终端内的 ${claude} 和其他运行中的命令会被结束。项目文件会保留。`,
    `所选终端内的 ${claude}、${agy} 和其他运行中的命令会被结束。项目文件会保留。`, '所选终端内运行中的命令会被结束。项目文件会保留。']);
});

test('B1 and B5 native errors are logged and every warning reaches the workspace snapshot', async t => {
  const file = path.join(temp(t), 'workspace.json');
  fs.writeFileSync(file, '{cut');
  const store = new WorkspaceStore(file), backup = store.warnings[0], tText = createTranslator(() => store);
  const error = new Error('unavailable'), reported = [], failed = [];
  await startNativeWithWarnings({ store, start: async () => { throw error; }, onFailure: () => failed.push(true),
    recover: () => ['recovery warning'], report: issue => reported.push(issue) });
  store.warning = 'upgrade warning';
  store.warning = 'upgrade warning';
  const { publicState } = createPublicState({ store, app: { getVersion: () => 'test' }, t: tText, localShell: () => ({ kind: 'bash' }) });
  assert.deepEqual(reported, [error]);
  assert.deepEqual(failed, [true]);
  assert.deepEqual(store.warnings, [backup, '原生会话暂不可用，请重启 Agentrix。', 'recovery warning', 'upgrade warning']);
  assert.equal(publicState().warning, store.warnings.map(tText).join(' '));
});

test('A3, B2 and B6 shutdown continues after individual errors and stops waiting for a hung cleanup', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const directory = temp(t), runtimeDir = fs.mkdtempSync(path.join(directory, 'runtime-'));
  const reports = [], actions = [], completed = Promise.withResolvers();
  const app = new EventEmitter();
  app.getPath = () => directory;
  app.quit = () => completed.resolve();
  const locked = Object.assign(new Error('runtime locked'), { code: 'EPERM' });
  const fakeFs = { ...fs, rmSync: () => { throw locked; } };
  registerQuit({ app, platform: 'win32', runtimeDir, path, fs: fakeFs, quitTimeout: 100,
    retryFileOperation: operation => retryFileOperation(operation, { platform: 'win32' }),
    report: error => reports.push(error), disposeDispatchInbox: () => { throw new Error('inbox'); },
    nativeSessions: { close: () => { throw new Error('native'); } }, claudeRuntime: { close: () => Promise.reject(new Error('runtime')) },
    projectAccounts: { close: () => actions.push('accounts') }, codexAccounts: { dispose() {} }, claudeAccounts: { dispose() {} },
    sessions: new Map([['a', {}], ['b', {}]]), disposeTerminal: id => { actions.push(id); if (id === 'a') throw new Error('terminal'); },
    voiceManager: { close: () => { actions.push('voice'); return new Promise(() => {}); } },
    eventServer: { close: () => actions.push('event server') }, cleanupAskpass: () => actions.push('askpass'), dashboard: { waitForQuit: () => null } });
  let prevented = 0;
  const beforeQuit = () => app.emit('before-quit', { preventDefault: () => prevented++ });
  beforeQuit(); beforeQuit(); t.mock.timers.tick(100);
  await completed.promise;
  beforeQuit();
  assert.equal(prevented, 2);
  assert.deepEqual(actions, ['voice', 'accounts', 'a', 'b', 'event server', 'askpass']);
  assert.deepEqual(reports.map(error => error.message).sort(), ['Timed out waiting for shutdown cleanup.', 'inbox', 'native', 'runtime', 'runtime locked', 'terminal']);
});

test('C1 and F1 stale runtime files are removed while this run, ordinary files and junctions are preserved', t => {
  const directory = temp(t), current = path.join(directory, 'runtime-Current'), old = path.join(directory, 'runtime-Old');
  const unrelated = path.join(directory, 'saved'), link = path.join(directory, 'runtime-Link');
  for (const folder of [current, old, unrelated]) fs.mkdirSync(folder);
  fs.symlinkSync(unrelated, link, 'junction');
  fs.writeFileSync(path.join(old, 'bootstrap.json'), 'synthetic fixture');
  fs.writeFileSync(path.join(current, 'bootstrap.json'), 'current launch');
  fs.writeFileSync(path.join(unrelated, 'keep'), 'outside runtime');
  fs.writeFileSync(path.join(directory, 'runtime-File'), 'regular file');
  cleanStaleRuntimeFolders({ fs, path, retryFileOperation, report: assert.fail }, directory, current);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.readFileSync(path.join(current, 'bootstrap.json'), 'utf8'), 'current launch');
  assert.equal(fs.readFileSync(path.join(link, 'keep'), 'utf8'), 'outside runtime');
  assert.equal(fs.readFileSync(path.join(directory, 'runtime-File'), 'utf8'), 'regular file');
});

test('startup removes abandoned worker hook settings with their runtime and preserves the current runtime', t => {
  const directory = temp(t);
  const [old, current] = ['runtime-Old', 'runtime-Current'].map(name => path.join(directory, name));
  const settings = runtime => path.join(runtime, 'worker-synthetic', 'settings.json');
  for (const runtime of [old, current]) {
    fs.mkdirSync(path.dirname(settings(runtime)), { recursive: true });
    fs.writeFileSync(settings(runtime), '{"hooks":"private fixture"}');
  }
  cleanStaleRuntimeFolders({ fs, path, retryFileOperation, report: assert.fail }, directory, current);
  assert.equal(fs.existsSync(settings(old)), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings(current), 'utf8')), { hooks: 'private fixture' });
});

test('B7 a continuation error is reported without recording a session startup failure', async () => {
  const opened = { runtimeSessionId: 'fixture' }, error = new Error('continuation failed'), reported = [], startupErrors = new Map();
  const lifecycle = createTerminalLifecycle({ store: { findTerminal: () => ({ project: { path: 'fixture' }, record: {
    restore: { nativeTransport: 'claude-sdk', threadId: 'thread', interrupted: true, agent: 'claude' },
  } }) }, adapterOf: () => ({ nativePolicy: { canContinueInterrupted: true } }), restorePlans: new Map(),
  nativeSessions: { start: async () => opened, continueInterrupted: async () => { throw error; } },
  startupErrors, report: failure => reported.push(failure), broadcast() {} });
  assert.equal(await lifecycle.restoreTerminal('fixture'), opened);
  assert.deepEqual(reported, [error]);
  assert.equal(startupErrors.size, 0);
});

test('C3 unreadable dispatch files are detected before attaching an SSH connection', t => {
  const directory = temp(t), dispatch = path.join(directory, 'dispatch.cjs');
  fs.writeFileSync(dispatch, "exports.runtimeFiles = () => ({}); exports.dispatchCompanions = ['missing.cjs'];");
  let connects = 0;
  assert.throws(() => new RemoteConnection({ path: '/fixture', ssh: {} }, { integrationDir: directory }, () => { connects++; }), { code: 'ENOENT' });
  assert.equal(connects, 0);
});

test('room history keeps small originals and scales the longest side of large attachments', async () => {
  const resized = [], image = { isEmpty: () => false, getSize: () => ({ width: 600, height: 4800 }),
    resize(size) { resized.push(size); return { toJPEG: () => Buffer.from([1, 2, 3]) }; } };
  const { roomPreview } = createImageTools({ nativeImage: { createFromDataURL: () => image } });
  const small = 'data:image/png;base64,AQID';
  assert.equal(await roomPreview(null, small), small);
  const original = 'data:image/png;base64,' + 'AAAA'.repeat(17 * 1024);
  assert.equal(await roomPreview(null, original), 'data:image/jpeg;base64,AQID');
  assert.deepEqual(resized, [{ height: 480 }]);
});

test('C6 oversized network images cancel before decoding, including without Content-Length', async () => {
  const { pictureFrom } = createImageTools({ nativeImage: { createFromBuffer: () => assert.fail('Oversized image was decoded.') },
    previewResources: { hasUrl: () => false } });
  for (const declared of [true, false]) {
    const chunk = new Uint8Array(10 * 1024 * 1024);
    let pulls = 0, cancels = 0;
    const stream = new ReadableStream({ pull(controller) { pulls++; controller.enqueue(chunk); }, cancel() { cancels++; } }, { highWaterMark: 0 });
    const response = new Response(stream, { headers: declared ? { 'content-length': String(chunk.length * 6) } : {} });
    assert.equal(await pictureFrom({ session: { fetch: async () => response } }, 'https://example.invalid/image'), null);
    assert.equal(pulls, declared ? 0 : 6);
    assert.equal(cancels, 1);
  }
});

test('E3 atomic replacement retries transient Windows rename failures', { skip: process.platform !== 'win32' }, t => {
  const directory = temp(t), file = path.join(directory, 'note'), rename = fs.renameSync;
  fs.writeFileSync(file, 'old');
  let attempts = 0;
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (++attempts < 3) throw Object.assign(new Error('locked'), { code: 'EPERM' });
    return rename(source, target);
  });
  writeFileAtomic(file, 'new');
  assert.equal(fs.readFileSync(file, 'utf8'), 'new');
  assert.deepEqual(fs.readdirSync(directory), ['note']);
  assert.equal(attempts, 3);
});

test('H1 completion flashes only an unfocused live window and never shows a desktop notification', () => {
  const Notification = class { constructor() { assert.fail('no desktop notification'); } };
  const destroyed = createWindowHost({ window: { isDestroyed: () => true, isFocused: assert.fail, flashFrame: assert.fail },
    store: { settings: { notifications: true } }, Notification, path, root: os.tmpdir() });
  destroyed.notifyCompletion({ name: 'Example' });
  const flashes = [];
  const host = { window: { isDestroyed: () => false, isFocused: () => false, flashFrame: on => flashes.push(on) },
    store: { settings: { notifications: true, sound: true } }, Notification, path, root: os.tmpdir() };
  createWindowHost(host).notifyCompletion({ name: 'Example' });
  assert.deepEqual(flashes, [true]);
  clearTimeout(host.attentionTimer);
});
