const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WorkspaceStore } = require('../electron/state.cjs');
const { registerAppTerminal } = require('../electron/app/application-ipc.cjs');
const { createPublicState } = require('../electron/app/public-state.cjs');
const { registerTerminalIpc } = require('../electron/features/terminal/ipc.cjs');

function fixture(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-owner-shell-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'workspace.json');
  const store = new WorkspaceStore(file);
  const { project } = store.add(folder);
  return { file, store, project };
}

test('new owner splits are marked and saved, while other terminals omit the field', t => {
  const { file, store, project } = fixture(t);
  const owner = store.addTerminal(project.id, { ownerShell: true });
  const lead = store.addTerminal(project.id, { ownerShell: false });
  const native = store.addTerminal(project.id);
  assert.equal(store.findTerminal(owner).record.ownerShell, true);
  for (const id of [project.id, lead, native]) assert.equal(Object.hasOwn(store.findTerminal(id).record, 'ownerShell'), false);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')).projects[0];
  assert.deepEqual(saved.terminals.filter(item => Object.hasOwn(item, 'ownerShell')).map(item => [item.id, item.ownerShell]), [[owner, true]]);
});

test('workspace reload retains only a saved boolean true owner shell marker', t => {
  const { store, project, file } = fixture(t);
  const ids = [true, undefined, false, 'true'].map(ownerShell => {
    const id = store.addTerminal(project.id);
    if (ownerShell !== undefined) store.findTerminal(id).record.ownerShell = ownerShell;
    return id;
  });
  store.save();

  const restored = new WorkspaceStore(file);
  assert.equal(restored.findTerminal(ids[0]).record.ownerShell, true);
  for (const id of ids.slice(1)) assert.equal(Object.hasOwn(restored.findTerminal(id).record, 'ownerShell'), false);
});

test('terminal IPC forwards owner split options while reusing the first pane', t => {
  const { store, project } = fixture(t);
  const sessions = new Map(), handlers = new Map();
  const add = t.mock.method(store, 'addTerminal');
  const host = { store, registerTerminalIpc, sessions, findProject: id => store.findTerminal(id).project,
    startTerminal: id => sessions.set(id, {}), broadcast() {} };
  registerAppTerminal(host, { handle: (name, handler) => handlers.set(name, handler), listen() {} });
  const addTerminal = handlers.get('terminal:add');
  assert.equal(addTerminal(project.id, true), project.id);
  assert.equal(add.mock.callCount(), 0);

  addTerminal(project.id, true);
  addTerminal(project.id);
  addTerminal(project.id, false);
  assert.deepEqual(add.mock.calls.map(call => call.arguments), [
    [project.id, { ownerShell: true }], [project.id, { ownerShell: true }], [project.id, { ownerShell: false }],
  ]);
});

test('the workspace snapshot publishes the marker for the owner split only', t => {
  const { store, project } = fixture(t);
  const owner = store.addTerminal(project.id), lead = store.addTerminal(project.id);
  store.findTerminal(owner).record.ownerShell = true;
  const { publicState } = createPublicState({ store, app: { getVersion: () => 'test' }, sessions: new Map(),
    startupErrors: new Map(), restorePlans: new Map(), getBranch: () => '', t: text => text,
    localShell: () => ({ kind: 'bash' }), dispatchedOnly: () => null });
  const terminals = publicState().projects[0].terminals;
  assert.deepEqual(terminals.map(item => item.id), [project.id, owner, lead]);
  assert.deepEqual(terminals.filter(item => Object.hasOwn(item, 'ownerShell')).map(item => [item.id, item.ownerShell]), [[owner, true]]);
});

test('the shell integrations put nothing in front of claude, codex or agy and clear the bootstrap before the prompt', () => {
  const { createTerminalEnvironment } = require('../electron/terminal-env.cjs');
  for (const file of ['integration/bash-integration.bash', 'integration/zsh-integration.zsh', 'integration/bootstrap.ps1']) {
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.doesNotMatch(source, /(?:^|\n)\s*(?:function\s+|alias\s+|Set-Alias\s+(?:-Name\s+)?)(?:claude|codex|agy)\b/i, file);
    assert.doesNotMatch(source, /(?:^|\n)\s*(?:claude|codex|agy)\s*\(\)/, file);
    assert.match(source, /(?:unset|Remove-Item)\b[^\n]*AGENTRIX_BOOTSTRAP/, file);
  }
  const env = createTerminalEnvironment({ PATH: '/usr/bin', AGENTRIX_SHIMS: '/agentrix/shims' });
  assert.equal(env.AGENTRIX_SHIMS, undefined);
  assert.doesNotMatch(env.PATH ?? env.Path ?? '', /agentrix[\/]shims/);
});
