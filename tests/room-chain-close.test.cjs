const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { WorkspaceStore } = require('../electron/state.cjs');
const { createRoomHistory } = require('../electron/app/room-history.cjs');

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
