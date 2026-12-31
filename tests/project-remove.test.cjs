const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registerAppWorkspace } = require('../electron/app/application-ipc.cjs');
const { createTeamFolders } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { registerWorkspaceIpc } = require('../electron/features/workspace/ipc.cjs');
const { waitFor } = require('../scripts/wait.mjs');

test('workspace:remove rechecks editor dirty state after terminal confirmation and resolves split terminal ids to project id', async () => {
  const handlers = new Map();
  let editorFile = null;
  let editorCalls = 0;
  let allowEditor = true;
  let confirmCallback = async () => true;
  const removed = [];
  const closedPreviews = [];
  const forgottenBranches = [];
  const disposedProjects = [];
  const project = { id: 'proj-1', name: 'Demo', path: '/demo' };

  registerWorkspaceIpc({
    handle: (name, fn) => handlers.set(name, fn),
    publicState: () => ({}),
    dialog: {}, getWindow: () => null, t: text => text,
    takeLaunchProject: () => null, addProject: () => ({ project }),
    getRecentProjects: () => [], getRecentEntry: () => null,
    forgetRecent() {}, clearHistory() {}, getRecentSSH: () => [], forgetRecentSSH() {}, clearSSHHistory() {},
    reorderTerminals() {},
    getEditorFile: () => editorFile,
    allowEditorClose: async () => { editorCalls++; return allowEditor; },
    confirmTerminalClose: (...args) => confirmCallback(...args),
    disposeProjectTerminals: p => disposedProjects.push(p.id),
    findProject: id => (id === 'proj-1' || id === 'split-1' ? project : (() => { throw new Error('项目不存在。'); })()),
    closeProjectPreviews: id => closedPreviews.push(id),
    removeProject: id => removed.push(id),
    forgetBranch: id => forgottenBranches.push(id),
    broadcast() {}, acknowledgeProject: () => false, reorderProjects() {}, setProjectImage() {},
    listProjectImageCandidates: async () => ({ candidates: [] }),
    getSettings: () => ({}), updateStoreSettings() {}, clearRestorePlans() {}, chooseVoiceModel() {},
  });

  // Editor starts clean, then becomes dirty while the terminal confirmation dialog is open.
  allowEditor = false;
  confirmCallback = async () => {
    editorFile = { id: 'proj-1', path: 'note.txt' };
    return true;
  };
  assert.equal(await handlers.get('workspace:remove')('proj-1'), false);
  assert.equal(editorCalls, 1, 'editor guard must recheck unsaved text typed during terminal confirmation');
  assert.deepEqual(removed, [], 'project must not be removed while unsaved editor declines closing');

  // Removing via a split terminal id resolves to project.id for both editor guard and project cleanup.
  allowEditor = true;
  confirmCallback = async () => true;
  assert.equal(await handlers.get('workspace:remove')('split-1'), true);
  assert.deepEqual(disposedProjects, ['proj-1']);
  assert.deepEqual(closedPreviews, ['proj-1']);
  assert.deepEqual(removed, ['proj-1']);
  assert.deepEqual(forgottenBranches, ['proj-1']);
});

function place(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-remove-')), dataDir = path.join(root, 'data'), errors = [];
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const projects = ['gone', 'other'].map(id => ({ id, path: path.join(root, id) }));
  for (const dir of [dataDir, path.join(root, 'temp'), ...projects.map(project => project.path)]) fs.mkdirSync(dir);
  const make = options => createTeamFolders({ dataDir, projects: () => projects, ended: async () => {}, report: error => errors.push(error), temporary: path.join(root, 'temp'), ...options });
  // A project's folder with a message in it and, given a process, a member at work.
  const fill = (folders, project, pid) => {
    const { teamFolder } = folders.open(project), id = randomUUID();
    for (const name of ['inbox', 'board', 'detached']) fs.mkdirSync(path.join(teamFolder, name), { recursive: true });
    for (const end of ['.jsonl', '.taken']) fs.writeFileSync(path.join(teamFolder, 'inbox', id + end), 'words of the owner');
    fs.writeFileSync(path.join(teamFolder, 'detached', id + '.json'), 'its receipt');
    if (pid) fs.writeFileSync(path.join(teamFolder, 'board', id + '.json'), JSON.stringify({ pid }));
    return teamFolder;
  };
  return { projects, errors, make, fill, list: () => fs.readdirSync(path.join(dataDir, 'role-inbox')) };
}

test('the inboxes of a removed project go once its members have ended, and those of other projects stay', async t => {
  const f = place(t), order = [], ended = Promise.withResolvers(), handlers = new Map();
  const teamFolders = f.make({ ended: () => { order.push('asked'); return ended.promise; } }), [gone, other] = f.projects.map(project => f.fill(teamFolders, project));
  registerAppWorkspace({ registerWorkspaceIpc, teamFolders, getEditorFile: () => null, confirmTerminalClose: () => true, previewResources: { closeProject() {} }, fs,
    findProject: id => f.projects.find(project => project.id === id), disposeProjectTerminals: () => order.push('panes'), forgetBranch() {}, broadcast() {},
    projectAccounts: { close() {} }, codexAccounts: { closeProject() {} }, clearDispatchAccount() {}, sessions: new Map(),
    store: { projects: f.projects, remove: id => f.projects.splice(f.projects.findIndex(project => project.id === id), 1) } }, (name, action) => handlers.set(name, action));
  assert.equal(await handlers.get('workspace:remove')('gone'), true);
  assert.deepEqual([order, fs.existsSync(gone)], [['asked', 'panes'], true], 'a member is still at work');
  await teamFolders.sweep();
  assert.ok(fs.existsSync(gone), 'nor does the sweep take it meanwhile');
  ended.resolve();
  await waitFor(() => f.list().length === 1, 'the folder gone');
  assert.deepEqual([f.list(), f.errors], [[path.basename(other)], []]);
});

test('a removal cut short is finished at a later start, never for a project in the workspace or a member at work', async t => {
  const f = place(t), folders = f.make(), [gone, other] = f.projects.map((project, index) => f.fill(folders, project, index ? undefined : process.pid));
  const [project] = f.projects.splice(0, 1);
  await f.make({ ended: async () => { throw new Error('still running'); } }).remove(project);
  folders.leave(project);
  await folders.remove(project);
  assert.ok(fs.existsSync(gone), 'a member no pane tells of is at work');
  await f.make({ loaded: () => false }).sweep();
  await folders.sweep();
  assert.deepEqual(f.list().sort(), [gone, other].map(dir => path.basename(dir)).sort(), 'its member is at work');
  for (const name of fs.readdirSync(path.join(gone, 'board'))) fs.rmSync(path.join(gone, 'board', name));
  await folders.sweep();
  assert.deepEqual([f.list(), f.errors], [[path.basename(other)], []]);
});
