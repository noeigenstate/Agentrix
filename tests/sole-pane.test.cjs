const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WorkspaceStore } = require('../electron/state.cjs');
const { createPublicState } = require('../electron/app/public-state.cjs');

const THREAD = '00000000-0000-4000-8000-000000000001';

function fixture(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-sole-pane-'));
  t.after(() => fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const file = path.join(folder, 'workspace.json'), store = new WorkspaceStore(file);
  return { file, folder, store, project: store.add(folder).project };
}

const panes = (store, sessions = new Map()) => createPublicState({ store, sessions, app: { getVersion: () => 'test' }, startupErrors: new Map(),
  getBranch: () => '', t: text => text, localShell: () => ({ kind: 'bash' }), dispatchedOnly: () => null }).publicState().projects[0].terminals;
// The saved state a release before this one left: the first pane closed, the owner's split alone and its shell to be opened again.
function savedTrap({ file, store, project }, restore = {}) {
  const split = store.addTerminal(project.id, { ownerShell: true });
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.assign(saved.projects[0], { primaryTerminalClosed: true });
  Object.assign(saved.projects[0].terminals[0].restore, restore);
  fs.writeFileSync(file, JSON.stringify(saved));
  return split;
}

test('closing a local project’s first pane makes the remaining split its conversation pane, and a running shell goes on', t => {
  const { store, project } = fixture(t), split = store.addTerminal(project.id, { ownerShell: true });
  const shell = { status: 'shell', sessionId: 's1' }, sessions = new Map([[split, shell]]);
  store.removeTerminal(project.id);
  const [pane, ...others] = panes(store, sessions);
  assert.deepEqual([pane.id, pane.ownerShell, pane.sessionId, pane.status, others], [split, undefined, 's1', 'shell', []]);
  assert.equal(store.findTerminal(split).record.restore.terminal, true, 'the running shell is left as it is');
  shell.status = 'exited';
  assert.equal(panes(store, sessions)[0].sessionId, null, 'once the shell has ended the pane is the conversation');
});

test('an ended shell stays on screen in the owner’s own split and in the first pane', t => {
  const { store, project } = fixture(t), split = store.addTerminal(project.id, { ownerShell: true });
  const ended = sessionId => ({ status: 'exited', sessionId });
  assert.deepEqual(panes(store, new Map([[project.id, ended('s0')], [split, ended('s1')]])).map(pane => pane.sessionId), ['s0', 's1']);
});

test('a local project saved with only the owner’s split opens as the conversation in the project folder, and stays so', t => {
  const f = fixture(t), split = savedTrap(f, { cwd: os.tmpdir() });
  const healed = new WorkspaceStore(f.file);
  assert.deepEqual([healed.projects[0].id, healed.findTerminal(split).record], [f.project.id, { id: split, restore: { terminal: false, codex: false, cwd: null } }]);
  assert.deepEqual(panes(healed).map(pane => [pane.id, pane.ownerShell, pane.sessionId, pane.status]), [[split, undefined, null, 'stopped']]);
  const saved = fs.readFileSync(f.file, 'utf8');
  assert.deepEqual(new WorkspaceStore(f.file).projects, healed.projects);
  assert.equal(fs.readFileSync(f.file, 'utf8'), saved);
});

test('a shell running as the app quit is the conversation at the next start, also beside a new split of the owner’s', t => {
  const { file, store, project } = fixture(t), split = store.addTerminal(project.id, { ownerShell: true });
  store.removeTerminal(project.id);
  const own = store.addTerminal(project.id, { ownerShell: true });
  const next = new WorkspaceStore(file);
  assert.deepEqual([split, own].map(id => [next.findTerminal(id).record.restore.terminal, next.findTerminal(id).record.ownerShell]), [[false, undefined], [true, true]]);
});

test('loading keeps a saved conversation, and the owner’s split beside an open first pane', t => {
  const f = fixture(t), split = savedTrap(f, { codex: true, threadId: THREAD });
  const { terminal, codex, threadId } = new WorkspaceStore(f.file).findTerminal(split).record.restore;
  assert.deepEqual([terminal, codex, threadId], [true, true, THREAD]);
  const other = fixture(t), own = other.store.addTerminal(other.project.id, { ownerShell: true });
  const { ownerShell, restore } = new WorkspaceStore(other.file).findTerminal(own).record;
  assert.deepEqual([ownerShell, restore.terminal], [true, true]);
});
