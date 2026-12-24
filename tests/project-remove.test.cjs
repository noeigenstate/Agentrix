const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerWorkspaceIpc } = require('../electron/features/workspace/ipc.cjs');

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
  assert.equal(await handlers.get('workspace:remove')('proj-1', false), false);
  assert.equal(editorCalls, 1, 'editor guard must recheck unsaved text typed during terminal confirmation');
  assert.deepEqual(removed, [], 'project must not be removed while unsaved editor declines closing');

  // Removing via a split terminal id resolves to project.id for both editor guard and project cleanup.
  allowEditor = true;
  confirmCallback = async () => true;
  assert.equal(await handlers.get('workspace:remove')('split-1', false), true);
  assert.deepEqual(disposedProjects, ['proj-1']);
  assert.deepEqual(closedPreviews, ['proj-1']);
  assert.deepEqual(removed, ['proj-1']);
  assert.deepEqual(forgottenBranches, ['proj-1']);
});
