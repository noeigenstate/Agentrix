const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerAppWorkspace, removeProject } = require('../electron/app/application-ipc.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
const { createPublicState } = require('../electron/app/public-state.cjs');
const { registerWorkspaceIpc } = require('../electron/features/workspace/ipc.cjs');

function host(projects, released) {
  return { projectAccounts: { close() {} }, codexAccounts: { closeProject() {} }, clearDispatchAccount() {}, sessions: new Map(),
    store: { projects, remove(id) { projects.splice(projects.findIndex(project => project.id === id), 1); } },
    releaseProjectMemory: project => { released.push([project.id, projects.includes(project)]); return Promise.resolve(1); } };
}

test('removing a project lets go of its memory once it has left the workspace, and an unknown id releases nothing', () => {
  const kept = { id: 'kept' }, leaving = { id: 'leaving' }, projects = [kept, leaving], released = [];
  removeProject(host(projects, released), 'leaving');
  assert.deepEqual(projects, [kept]);
  assert.deepEqual(released, [['leaving', false]]);
  removeProject(host(projects, released), 'missing');
  assert.equal(released.length, 1);
});

test('workspace removal forgets notices for every saved pane, including the hidden primary and panes never started or stopped', async () => {
  const project = { id: 'primary', primaryTerminalClosed: true, terminals: [{ id: 'new' }, { id: 'stopped' }] };
  const forgotten = [], handlers = new Map(), deps = host([project], []);
  Object.assign(deps, { registerWorkspaceIpc, getEditorFile: () => null, confirmTerminalClose: () => true, previewResources: { closeProject() {} },
    fs: {}, broadcast() {}, forgetBranch() {}, nativeSpecs: new Map(), restorePlans: new Map(), startupErrors: new Map(),
    AgentCalls: { forTerminal() {} }, disposeDispatchInbox() {}, forgetRoleNotices: id => forgotten.push(id) });
  deps.store.findTerminal = () => ({ project });
  Object.assign(deps, createTerminalLifecycle(deps), createPublicState(deps));
  registerAppWorkspace(deps, (name, action) => handlers.set(name, action));
  await handlers.get('workspace:remove')(project.id);
  assert.deepEqual(forgotten, ['primary', 'new', 'stopped']);
});
