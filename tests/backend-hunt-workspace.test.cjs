const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WorkspaceStore } = require('../electron/state.cjs');
const { InputGate } = require('../electron/terminal-input.cjs');
const { adapterOf, legacyRestoreAgent } = require('../electron/features/cli-adapters/registry.cjs');
const { createTerminalLifecycle, createCloseGuards } = require('../electron/app/terminal-lifecycle.cjs');
const { registerTerminalIpc } = require('../electron/features/terminal/ipc.cjs');
const { registerWorkspaceIpc } = require('../electron/features/workspace/ipc.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-pane-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, '中文 项目');
  fs.mkdirSync(folder);
  const store = new WorkspaceStore(path.join(root, 'workspace.json')), { project } = store.add(folder);
  const exit = new EventEmitter(), snapshots = [], boxes = [], handlers = new Map();
  const host = {
    store, findProject: id => store.findTerminal(id).project, sessions: new Map(), startupErrors: new Map(), restorePlans: new Map(), nativeSpecs: new Map(),
    process: { platform: 'win32', env: {} }, fs, path, randomUUID, runtimeDir: root, integrationDir: root, InputGate,
    createTerminalEnvironment: () => ({}), withoutAppImage: env => env, writeBootstrap() {}, captureBranch() {},
    pty: { spawn: () => ({ onData() {}, onExit: fn => exit.once('exit', fn), kill() {} }) },
    AgentCalls: { forTerminal() {} }, routing: { endSession() {} }, disposeDispatchInbox() {},
    handle: (name, fn) => handlers.set(name, fn), listen() {}, confirmTerminalClose: async () => true,
    broadcast: () => snapshots.push([store.projects.length, host.sessions.size]),
  };
  Object.assign(host, createTerminalLifecycle(host));
  registerTerminalIpc({ ...host, hasSession: id => host.sessions.has(id), addTerminal: (id, options) => store.addTerminal(id, options),
    forgetRestorePlan: id => host.restorePlans.delete(id), removeTerminal: id => store.removeTerminal(id),
    clearStartupError: id => host.startupErrors.delete(id) });
  registerWorkspaceIpc({ ...host, getEditorFile: () => null, disposeProjectTerminals: () => host.disposeTerminal(project.id),
    closeProjectPreviews() {}, removeProject: id => store.remove(id), forgetBranch() {}, addProject: file => store.add(file), getWindow() {}, t: text => text,
    dialog: { showOpenDialog: async () => ({ filePaths: [root, path.join(root, 'gone')] }), showMessageBox: async (_, box) => { boxes.push(box); } } });
  return { host, store, project, id: project.id, exit, handlers, snapshots, boxes };
}

test('shutdown rejects both reserving and starting a split before writing to the workspace', t => {
  const { host, store, id, handlers, project, snapshots } = fixture(t);
  const saved = store.addTerminal(id), save = t.mock.method(store, 'save');
  host.quitting = true;
  assert.throws(() => handlers.get('terminal:add')(id, false), /没有启动成功/);
  assert.throws(() => handlers.get('terminal:add')(id), /没有启动成功/);
  assert.deepEqual([save.mock.callCount(), snapshots, host.sessions.size, project.terminals.map(item => item.id)], [0, [], 0, [saved]]);
});

test('confirming the old terminal or project does not close a session that appeared during the dialog', async () => {
  const answer = Promise.withResolvers(), sessions = new Map([['p', { projectId: 'p', status: 'shell' }]]);
  const guards = createCloseGuards({ sessions, findProject: () => ({ id: 'p' }), getWindow() {}, t: text => text, dialog: { showMessageBox: () => answer.promise } });
  const one = guards.confirmTerminalClose('p', '关闭'), all = guards.confirmTerminalClose('p', '移除', true);
  sessions.set('p', { projectId: 'p', status: 'shell' });
  answer.resolve({ response: 1 });
  assert.deepEqual(await Promise.all([one, all]), [false, false]);
});

test('a project restart cannot interrupt a replacement or a new split outside its confirmation', async () => {
  const project = { id: 'p', terminals: [{ id: 'kept' }] }, sessions = new Map([['p', {}], ['kept', {}]]);
  const answer = Promise.withResolvers(), handlers = new Map(), restarts = [];
  registerTerminalIpc({ handle: (name, fn) => handlers.set(name, fn), listen() {}, findProject: () => project, hasSession: id => sessions.has(id),
    getSession: id => sessions.get(id), confirmProjectRestart: () => answer.promise, restartPane: id => restarts.push(id) });
  const restart = handlers.get('terminal:restartProject')('p');
  project.terminals.push({ id: 'new' });
  sessions.set('p', {}).set('new', {});
  answer.resolve(true);
  await restart;
  assert.deepEqual(restarts, ['kept']);
});

for (const wasClosed of [false, true]) test('closing the primary pane while its old shell exits cancels the restart, prior close: ' + wasClosed, async t => {
  const { host, store, id, exit, handlers } = fixture(t);
  store.addTerminal(id);
  host.startTerminal(id);
  if (wasClosed) store.removeTerminal(id); // The previous close is still on the record while a new session runs.
  const restart = host.restartPane(id);
  await handlers.get('terminal:close')(id);
  exit.emit('exit', { exitCode: 0 });
  assert.deepEqual([await restart, host.sessions.has(id), store.findTerminal(id).project.primaryTerminalClosed], [false, false, true]);
  const dispose = t.mock.method(host, 'disposeTerminal');
  assert.deepEqual([await host.restartPane(id), dispose.mock.callCount()], [false, 0]);
});

test('a local shell opened in a former conversation pane restores as a shell after relaunch', async t => {
  const { host, store, id } = fixture(t);
  store.setRestore(id, { terminal: true, codex: true, nativeTransport: adapterOf(legacyRestoreAgent).nativePolicy.transport });
  store.removeTerminal(id);
  host.startTerminal(id);
  const opened = [];
  const next = createTerminalLifecycle({ store: new WorkspaceStore(store.filename), adapterOf, legacyRestoreAgent, restorePlans: new Map(),
    startTerminal: () => opened.push('shell'), nativeSessions: { start: async () => { opened.push('conversation'); } } });
  await next.restoreTerminal(id);
  assert.deepEqual(opened, ['shell']);
});

test('a renamed project cannot open a terminal in a regular file now occupying its old path', t => {
  const { host, project, id } = fixture(t);
  fs.renameSync(project.path, project.path + '-moved');
  assert.throws(() => host.startTerminal(id), /项目目录不存在/);
  fs.writeFileSync(project.path, 'file');
  assert.throws(() => host.startTerminal(id), /项目目录不存在/);
});

test('a missing folder late in a multi-selection still publishes earlier saved projects', async t => {
  const { handlers, snapshots, store, boxes } = fixture(t);
  assert.deepEqual(await handlers.get('workspace:add')(), [store.projects[1].id]);
  assert.deepEqual([snapshots, boxes.length], [[[2, 0]], 1]);
  assert.match(boxes[0].detail, /^“gone” /);
});

for (const action of ['terminal:close', 'workspace:remove']) test(action + ' updates the window when saving fails after the shell shuts down', async t => {
  const { host, store, id, handlers, snapshots } = fixture(t);
  const target = action === 'terminal:close' ? store.addTerminal(id) : id;
  host.startTerminal(target);
  t.mock.method(store, 'save', () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });
  await assert.rejects(handlers.get(action)(target), { code: 'ENOSPC' });
  assert.deepEqual(snapshots, [[1, 1], [1, 0]]);
});
