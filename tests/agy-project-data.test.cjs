// Removing a project deletes its one Antigravity folder, for good. Only temporary folders are used here.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCloseGuards, createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
const { agyProfileDir } = require('../electron/features/agy-acp/profile.cjs');
const { createProjectData } = require('../electron/features/agy-acp/project-data.cjs');
const { registerWorkspaceIpc } = require('../electron/features/workspace/ipc.cjs');
const { WorkspaceStore } = require('../electron/state.cjs');
const { waitFor } = require('../scripts/wait.mjs');
const { appView } = require('./helpers/app-view.cjs');
const { loadPreload } = require('./helpers/load-with-stubs.cjs');

const NOTE = '它的 Antigravity 对话会被永久删除，无法恢复。';
const busyError = () => Object.assign(new Error('busy'), { code: 'EBUSY' });

function place(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-project-data-')), dataDir = path.join(root, 'data'), errors = [];
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projects = [{ id: 'gone' }, { id: 'other' }], folder = id => agyProfileDir({ dataDir, projectId: id });
  const write = (dir, text = 'x') => {
    const file = path.join(dir, 'antigravity-cli', 'conversations', 'a.db');
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text);
    return file;
  };
  // A later start of the app is another instance over the same folders.
  const open = more => createProjectData({ dataDir, projects: () => projects, ended: async () => {}, moveWaits: [0], report: error => errors.push(error), ...options, ...more });
  const list = () => fs.readdirSync(path.join(dataDir, 'agy', 'projects')).sort();
  const remove = (data, project = projects[0]) => { const leaving = data.leave(project); projects.splice(projects.indexOf(project), 1); return leaving.removed(); };
  return { root, dataDir, projects, folder, write, open, list, remove, errors, name: id => path.basename(folder(id)) };
}

test('only the removed project’s own folder goes, once all that ran in it has ended', async t => {
  const f = place(t), ended = Promise.withResolvers(), data = f.open({ ended: () => ended.promise });
  const kept = [f.write(f.folder('other')), f.write(f.folder('removed earlier')), f.write(agyProfileDir({ dataDir: f.dataDir }))], mine = f.write(f.folder('gone'));
  assert.deepEqual([data.exists(f.projects[0]), data.exists({ id: 'none' }), data.exists({ id: 'gone', kind: 'ssh' })], [true, false, false]);
  f.projects.push({ id: 'gone' });
  assert.equal(data.exists(f.projects[0]), false, 'a folder two entries share stays');
  f.projects.pop();
  const release = data.hold(f.folder('gone')), removal = f.remove(data);
  ended.resolve();
  assert.equal(await Promise.race([removal, new Promise(resolve => fs.stat(mine, () => resolve('held')))]), 'held');
  assert.ok(fs.existsSync(mine), 'a role’s agy still runs in it');
  release(); await removal;
  assert.deepEqual([f.list(), kept.every(file => fs.existsSync(file)), f.errors], [[f.name('other'), f.name('removed earlier')].sort(), true, []]);

  const stuck = f.open({ ended: async () => { throw busyError(); } }), file = f.write(f.folder('other'));
  await f.remove(stuck);
  assert.ok(fs.existsSync(file), 'a process that did not end keeps the folder for a later start');
  await f.open().sweep();
  assert.deepEqual(f.list(), [f.name('removed earlier')]);
});

test('nothing is reached through a link', async t => {
  const f = place(t), outside = path.join(f.root, 'outside'), file = f.write(outside), data = f.open();
  fs.mkdirSync(path.dirname(f.folder('gone')), { recursive: true });
  fs.symlinkSync(outside, f.folder('gone'), 'junction');
  assert.equal(data.exists(f.projects[0]), false);
  await f.remove(data);
  assert.deepEqual([fs.existsSync(file), f.list()], [true, [f.name('gone')]], 'the link itself stays too');
  // One inside the folder goes without what it leads to, and a marked name that is a link is not followed.
  f.write(f.folder('other')); fs.symlinkSync(outside, path.join(f.folder('other'), 'link'), 'junction');
  const linked = `${f.name('x')}.removed-${randomUUID()}`;
  fs.symlinkSync(outside, path.join(path.dirname(f.folder('x')), linked), 'junction');
  await f.remove(data); await data.sweep();
  assert.deepEqual([fs.existsSync(file), f.list(), f.errors], [true, [f.name('gone'), linked].sort(), []]);
  const top = place(t), elsewhere = path.join(top.root, 'elsewhere');
  fs.mkdirSync(path.join(elsewhere, 'projects', top.name('gone')), { recursive: true }); fs.mkdirSync(top.dataDir);
  fs.symlinkSync(elsewhere, path.join(top.dataDir, 'agy'), 'junction');
  assert.equal(top.open().exists(top.projects[0]), false);
});

test('what is locked keeps no more than itself and goes at a later start', async t => {
  const f = place(t), file = f.write(f.folder('gone')), rest = path.join(f.folder('gone'), 'z.log');
  fs.writeFileSync(rest, 'x');
  const lockedFile = { ...fs.promises, unlink: async name => { if (name.endsWith('a.db')) throw busyError(); return fs.promises.unlink(name); } };
  await f.remove(f.open({ disk: lockedFile }));
  const [moved] = f.list(), aside = path.join(path.dirname(f.folder('gone')), moved);
  assert.match(moved, new RegExp(`^${f.name('gone')}\\.removed-`));
  assert.deepEqual([fs.existsSync(path.join(aside, path.relative(f.folder('gone'), file))), fs.existsSync(path.join(aside, 'z.log'))], [true, false]);
  await f.open().sweep();
  assert.deepEqual(f.list(), []);
  const whole = f.write(f.folder('other'));
  await f.remove(f.open({ disk: { ...fs.promises, rename: async () => { throw busyError(); } } }));
  assert.ok(fs.existsSync(whole), 'a folder that cannot be moved is not touched');
  assert.deepEqual(f.errors.map(error => error.code), ['EBUSY', 'EBUSY']);
  await f.open().sweep();
  assert.deepEqual(f.list(), []);
});

test('a crash between the steps is finished at a later start, which takes only marked names', async t => {
  const f = place(t), file = f.write(f.folder('gone')), data = f.open();
  data.leave(f.projects[0]);
  await f.open().sweep();
  assert.deepEqual([fs.existsSync(file), f.list()], [true, [f.name('gone')]], 'cut before it left the store: it was not removed');
  data.leave(f.projects[0]); f.projects.shift();
  await f.open({ loaded: () => false }).sweep();
  assert.ok(fs.existsSync(file), 'a workspace that cannot be read proves no removal');
  await f.open().sweep();
  assert.deepEqual(f.list(), [], 'cut before the move');
  const base = path.dirname(f.folder('gone')), foreign = [f.name('gone'), `${f.name('gone')}.removed-notes`, 'mine.removing', `x${f.name('gone')}.removed-${randomUUID()}`];
  for (const name of [...foreign, `${f.name('gone')}.removed-${randomUUID()}`]) f.write(path.join(base, name));
  await f.open().sweep();
  assert.deepEqual(f.list(), foreign.sort(), 'cut after the move');
  let quitting = false;
  const other = f.write(f.folder('other')), at = path.relative(f.folder('other'), other);
  const quits = { ...fs.promises, rename: async (...names) => { await fs.promises.rename(...names); quitting = true; } };
  await f.remove(f.open({ disk: quits, stopped: () => quitting }));
  const left = f.list().find(name => name.startsWith(`${f.name('other')}.removed-`));
  assert.ok(fs.existsSync(path.join(base, left, at)), 'quitting stops the deletion');
  await f.open().sweep();
  assert.deepEqual([f.list(), f.errors], [foreign, []]);
});

test('the project added again during the deletion starts empty and keeps its new conversation', async t => {
  const f = place(t), code = path.join(f.root, 'code'), reading = Promise.withResolvers(), go = Promise.withResolvers();
  fs.mkdirSync(code); fs.mkdirSync(f.dataDir);
  const store = new WorkspaceStore(path.join(f.dataDir, 'workspace.json')), first = store.add(code).project;
  const slow = { ...fs.promises, readdir: async (...args) => { reading.resolve(); await go.promise; return fs.promises.readdir(...args); } };
  const data = f.open({ projects: () => store.projects, disk: slow });
  f.write(f.folder(first.id));
  const leaving = data.leave(first);
  store.remove(first.id);
  const removal = leaving.removed();
  await reading.promise;
  const again = store.add(code).project;
  assert.deepEqual([data.exists(again), fs.existsSync(f.folder(first.id))], [false, false]);
  // Even under the same id the new folder is another than the one being deleted.
  const fresh = [f.write(f.folder(again.id), 'new'), f.write(f.folder(first.id), 'new')];
  go.resolve(); await removal;
  await f.open({ projects: () => store.projects }).sweep();
  assert.deepEqual([fresh.map(file => fs.readFileSync(file, 'utf8')), f.list()], [['new', 'new'], [f.name(again.id), f.name(first.id)].sort()]);
});

// The removal as the page calls it, through the real preload and close question.
function removal(f, data) {
  const handlers = new Map(), asked = [], sessions = new Map(), project = f.projects[0];
  const w = { asked, sessions, answer: 1, roles: 0, fail: false, looking() {}, whileAsking() {} };
  const { confirmTerminalClose } = createCloseGuards({ sessions, findProject: () => project, getWindow() {}, t: text => text,
    openRoles: async () => { w.looking(); return w.roles; },
    dialog: { showMessageBox: async (_window, { detail }) => { asked.push(detail); w.whileAsking(); return { response: w.answer }; } } });
  registerWorkspaceIpc({ handle: (name, action) => handlers.set(name, action), projectData: data, confirmTerminalClose, findProject: () => project,
    getEditorFile: () => null, disposeProjectTerminals() {}, closeProjectPreviews() {}, forgetBranch() {}, broadcast() {},
    removeProject: id => { if (w.fail) throw new Error('not saved'); f.projects.splice(f.projects.findIndex(item => item.id === id), 1); } });
  loadPreload('electron/preload.cjs', { contextBridge: { exposeInMainWorld: (_name, api) => { w.remove = api.removeProject; } },
    ipcRenderer: { invoke: async (channel, ...args) => handlers.get(channel)(...args) } });
  return w;
}

test('with nothing at work a project goes without a question, by its menu and by its shortcut; one with Antigravity conversations is asked about', async t => {
  for (const by of ['menu', 'shortcut']) for (const folder of [true, false]) {
    const f = place(t), w = removal(f, f.open());
    f.write(f.folder('other'));
    if (folder) f.write(f.folder('gone'));
    if (by === 'menu') assert.equal(await w.remove('gone'), true);
    else {
      let keydown;
      const removed = new Promise((resolve, reject) => appView(t, { project: { id: 'gone', name: 'Gone', terminals: [] },
        dom: { addEventListener: (type, listener) => { if (type === 'keydown') keydown = listener; } },
        bridge: { removeProject: async (...args) => { const done = w.remove(...args); done.then(resolve, reject); return { ok: true, value: await done }; } },
        './app-commands': { handleAppShortcut: (_document, event, run) => run(event.action) } }));
      keydown({ action: 'removeProject' });
      assert.equal(await removed, true);
    }
    await waitFor(() => f.list().length === 1, 'the folder gone');
    const asked = folder ? [`项目文件会保留，以后可以重新添加。\n${NOTE}`] : [];
    assert.deepEqual([w.asked, f.list(), f.projects.map(item => item.id)], [asked, [f.name('other')], ['other']], `${by}, folder: ${folder}`);
  }
});

test('the question says the conversations go, for live terminals and roles too, and cancelling or a failed removal leaves everything', async t => {
  const f = place(t), w = removal(f, f.open()), file = f.write(f.folder('gone'));
  const stays = () => assert.deepEqual([fs.existsSync(file), f.list(), f.projects.length], [true, [f.name('gone')], 2]);
  const both = '项目文件会保留，以后可以重新添加。\n还在运行的会停下：{names}；它的 Antigravity 对话也会被永久删除，无法恢复。', goes = /对话也会被永久删除/;
  w.answer = 0; w.sessions.set('gone', { projectId: 'gone', status: 'shell' });
  assert.equal(await w.remove('gone'), false); stays();
  w.sessions.clear(); w.roles = 1;
  assert.equal(await w.remove('gone'), false); stays();
  assert.deepEqual(w.asked.splice(0), [both, both]);
  w.answer = 1; w.fail = true;
  await assert.rejects(w.remove('gone'), /not saved/); stays();
  w.roles = 0;
  await assert.rejects(w.remove('gone'), /not saved/); stays();
  w.answer = 0;
  assert.equal(await w.remove('gone'), false, 'the conversations alone are asked about too'); stays();
  // The folder is looked at as the question opens, and again right before the panes go.
  fs.rmSync(f.folder('gone'), { recursive: true });
  w.answer = 0; w.roles = 1; w.asked.length = 0;
  assert.equal(await w.remove('gone'), false);
  w.looking = () => f.write(f.folder('gone'));
  assert.equal(await w.remove('gone'), false); stays();
  assert.deepEqual(w.asked.splice(0).map(detail => goes.test(detail)), [false, true]);
  fs.rmSync(f.folder('gone'), { recursive: true });
  w.looking = () => {}; w.whileAsking = () => f.write(f.folder('gone')); w.answer = 1; w.fail = false;
  assert.equal(await w.remove('gone'), true);
  assert.deepEqual(w.asked.map(detail => goes.test(detail)), [false], 'made while the question stood open, it goes too');
  await waitFor(() => !f.list().length, 'the folder gone');
});

test('a project has ended once its shell, its conversations and the roles they dispatched have', async t => {
  t.mock.method(console, 'warn', () => {});
  const exit = [], closed = Promise.withResolvers(), project = { id: 'a', path: os.tmpdir(), terminals: [{ id: 'b' }] }, receipt = { helperPid: 7, settled: false };
  const gate = { dispose() {} }, calls = { local: true, calls: new Map([['r', { key: 'r', dispatch: true, cwd: os.tmpdir() }]]), dispose() { this.calls = new Map(); } };
  const deps = { fs, path, sessions: new Map([['a', { gate, status: 'shell', terminal: { kill() {}, onExit: done => exit.push(done) } }], ['b', { gate, nativeStructured: true, calls }]]),
    nativeSpecs: new Map(), AgentCalls: { forTerminal() {}, alive: () => true }, disposeDispatchInbox() {}, routing: { endSession() {} }, report() {},
    nativeSessions: { forget: id => id === 'b' ? closed.promise : Promise.resolve() }, loadTeamLocator: () => ({ locateTeam: async () => ({ status: 'found' }) }),
    loadDispatch: () => ({ detachedRuns: () => ({ readNow: async () => { looked.resolve(); return receipt; } }) }) };
  const looked = Promise.withResolvers(), lifecycle = createTerminalLifecycle(deps), order = [];
  const ended = lifecycle.projectEnded(project, { pollMs: 5 }).then(() => order.push('ended'));
  for (const id of ['a', 'b']) lifecycle.disposeTerminal(id);
  order.push('shell'); exit[0]();
  order.push('conversation'); closed.resolve();
  await looked.promise;
  order.push('role'); receipt.settled = true;
  await ended;
  assert.deepEqual(order, ['shell', 'conversation', 'role', 'ended']);
  const failing = createTerminalLifecycle({ ...deps, sessions: new Map(), nativeSessions: { forget: async () => { throw busyError(); } } });
  const never = failing.projectEnded(project);
  for (const id of ['a', 'b']) failing.disposeTerminal(id);
  await assert.rejects(never, { code: 'EBUSY' });
});
