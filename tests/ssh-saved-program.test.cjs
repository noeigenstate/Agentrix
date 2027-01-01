// A server project's saved conversation reopens in its own program and stays there: only a lead the owner chose moves it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSshView } = require('../electron/features/ssh/view.cjs');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { adapters, adapterOf, support } = require('../electron/features/cli-adapters/registry.cjs');

// The real view and routing over a native start that only records what it opens.
async function reopen(t, { restore, chosen }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-ssh-saved-'));
  const project = { id: 'p', kind: 'ssh', path: '/srv/app', ssh: { host: 'server' }, restore, terminals: [] };
  const routing = new RoutingStore({ dataDir: path.join(dir, 'profile'), guideFile: path.join(__dirname, '../resources/routing/model-routing.md'),
    getProjects: () => [project], getAgents: () => ({}), report: assert.fail, changed() {} });
  t.after(() => { routing.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  if (chosen) assert.equal(routing.setRouting('project', 'p', { roles: { orchestrator: chosen } }, null).ok, true);
  const opened = [], moves = [], done = Promise.withResolvers();
  const s = { terminalId: 'p', status: 'shell', terminal: { notice: assert.fail, holdLink: () => done.resolve } };
  const view = createSshView({ sessions: new Map([['p', s]]), restorePlans: new Map(), startupErrors: new Map(), quitting: false, t: text => text,
    adapters, adapterOf, support, report: assert.fail, legacyRestoreAgent: 'codex', routing,
    store: { findTerminal: () => ({ project, record: project }), setRestore() {} },
    nativeSessions: { start: async (id, { agent }) => { opened.push(agent); }, reconcileLead: async (...move) => { moves.push(move); } } });
  view.openSshView(s);
  await done.promise;
  return { opened, moves, leadAgent: routing.seatsInfo('p').leadAgent };
}

test('a server project’s resumed conversation stays on its own program under a default lead, and moves to one the owner chose', async t => {
  for (const agent of ['codex', undefined]) {
    const restore = { terminal: true, codex: true, threadId: 'saved', ...(agent && { agent }) };
    assert.deepEqual(await reopen(t, { restore }), { opened: ['codex'], moves: [], leadAgent: 'claude' });
    assert.deepEqual(await reopen(t, { restore, chosen: { model: 'opus', effort: 'high' } }),
      { opened: ['codex'], moves: [['p', new Set(['p'])]], leadAgent: 'claude' });
  }
});
