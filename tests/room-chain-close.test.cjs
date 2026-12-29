const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { WorkspaceStore } = require('../electron/state.cjs');
const { createRoomHistory } = require('../electron/app/room-history.cjs');
const { createRoomHost } = require('../electron/app/room-host.cjs');

function pendingPanes(t) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'room-panes-')), workspace = path.join(userData, 'workspace.json');
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const store = new WorkspaceStore(workspace), { id } = store.add(userData).project, split = store.addTerminal(id);
  const threadId = randomUUID();
  for (const pane of [id, split]) store.setRestore(pane, { terminal: true, agent: 'claude', threadId });
  const roles = [{ id: 'docs', enabled: true, presence: { state: 'offline' } }];
  const routing = () => ({ seatsInfo: () => ({ roles, conductor: true, effective: { docs: { model: 'sonnet' } } }) });
  function open(state, read = () => ({ available: true })) {
    const history = createRoomHistory({ userData, findTerminal: key => state.findTerminal(key), getSession: () => null, report: assert.fail });
    const host = createRoomHost({ history, memory: { openProjectMemory: read }, routing, send() {}, report: assert.fail });
    t.after(() => host.dispose());
    return { host, history };
  }
  const { host, history } = open(store);
  async function queue(pane) {
    const { messageId } = await host.send(id, pane, { text: '待送原文', targets: [{ seat: 'docs' }] });
    return path.join(history.pendingDirectory, messageId + '.json');
  }
  return { id, split, store, history, host, queue, threadId, workspace, open };
}

test('closing the primary discards only its waiting mail even though the project stays open', async t => {
  const { id, split, store, host, history, queue } = pendingPanes(t);
  const primary = await queue(id), other = await queue(split);
  history.forgetTerminal(id);
  host.forgetTerminal(id);
  store.removeTerminal(id);
  await host.refreshRoom(id, id);
  await history.flush();
  assert.deepEqual([fs.existsSync(primary), fs.existsSync(other)], [false, true]);
});

for (const primary of [true, false]) test(`a saved ${primary ? 'primary close' : 'split removal'} discards mail after interrupted cleanup`, async t => {
  const { id, split, store, host, queue, threadId, workspace, open } = pendingPanes(t);
  const pane = primary ? id : split, file = await queue(pane);
  store.removeTerminal(pane);
  host.dispose();
  const state = new WorkspaceStore(workspace), next = open(state);
  await next.history.recoverClosed(state.projects);
  if (primary) state.setRestore(id, { terminal: true, agent: 'claude', threadId });
  await next.host.refreshRoom(id, pane);
  await next.host.refreshRoom(id, pane);
  assert.equal(fs.existsSync(file), false);
});

test('quitting leaves waiting mail intact when reading the original fails on restart', async t => {
  const { id, split, host, queue, workspace, open } = pendingPanes(t);
  const file = await queue(split), before = fs.readFileSync(file);
  host.dispose();
  host.forgetTerminal(split);
  const next = open(new WorkspaceStore(workspace), () => { throw new Error('项目或窗格已关闭。'); });
  await assert.rejects(next.host.refreshRoom(id, split), /项目或窗格已关闭/);
  assert.deepEqual(fs.readFileSync(file), before);
});

for (const kind of ['local', 'ssh']) test(`a saved ${kind} primary close outlives an interrupted journal write`, async t => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'room-close-')), workspace = path.join(userData, 'workspace.json');
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  let store = new WorkspaceStore(workspace);
  const { id, path: cwd } = (kind === 'local' ? store.add(userData) : store.addSSH({ host: 'fixture', path: '/work' })).project;
  const threadId = randomUUID();
  const pane = { projectId: id, terminalId: id, owner: 'gui', agent: 'claude', cwd };
  const open = () => createRoomHistory({ userData, findTerminal: key => store.findTerminal(key), getSession: () => null, report: assert.fail });
  const first = open();
  store.setRestore(id, { terminal: true, agent: pane.agent, threadId });
  first.observe({ ...pane, runtimeSessionId: 'A', providerSessionId: threadId }, 1);
  await first.flush();
  // Only the workspace write survived. No disposal callback or journal close ran.
  store.removeTerminal(id);
  store = new WorkspaceStore(workspace);
  const next = open();
  if (kind === 'local') assert.deepEqual(next.context(id, id).segmentIds, []);
  await next.recoverClosed(store.projects);
  store.setRestore(id, { terminal: true, agent: pane.agent, threadId: null });
  const reopened = open();
  const before = reopened.context(id, id).segmentIds;
  reopened.observe({ ...pane, runtimeSessionId: 'B' }, 2);
  const fresh = reopened.context(id, id).segmentIds;
  reopened.observe({ ...pane, runtimeSessionId: 'C', providerSessionId: threadId }, 3, { selected: true });
  await reopened.flush();
  assert.deepEqual([before, fresh, open().context(id, id).segmentIds], [[], ['B'], ['A']]);
});

test('going back to an earlier conversation joins its own chain, also after a restart, and it can be left and offered again', async t => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'room-back-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const project = { id: 'p', kind: 'local', path: userData }, memory = { openProjectMemory: async () => ({ available: true, sessions: [] }) };
  const open = () => createRoomHistory({ userData, memory, findTerminal: () => ({ project, record: project }), getSession: () => null, report: assert.fail });
  const pane = (id, agent = 'claude') => ({ projectId: 'p', terminalId: 'p', owner: 'gui', agent, cwd: userData, runtimeSessionId: `r-${id}`, providerSessionId: id });
  const history = open();
  history.observe(pane('a', 'codex'), 1);
  history.commit({ spec: pane('a', 'codex') }, pane('b'), 2, {});
  history.commit({ spec: pane('b') }, pane('c'), 3, { newConversation: true });
  // The first conversation went on in Claude, so it is offered as that one alone.
  assert.deepEqual([await history.earlier('p', 'p', 'codex'), await history.earlier('p', 'p', 'claude')], [[], [{ id: 'b', cwd: userData }]]);
  history.commit({ spec: pane('c') }, { ...pane('b'), runtimeSessionId: 'again' }, 4, { newConversation: true, selected: true });
  await history.flush();
  for (const room of [history, open()]) {
    const { segmentId, segmentIds } = room.context('p', 'p');
    assert.deepEqual([segmentId, segmentIds], ['r-b', ['r-a', 'r-b']]);
    assert.deepEqual(await room.earlier('p', 'p', 'claude'), [{ id: 'c', cwd: userData }]);
  }
});
