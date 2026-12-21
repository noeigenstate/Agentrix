const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSessionPresentation } = require('../electron/app/session-presentation.cjs');
const { refreshRemoteRouting } = require('../electron/features/ssh/routing.cjs');

const NATIVE_AGENTS = ['claude', 'codex', 'agy'];
const DEFAULT_MODEL = { claude: 'claude-default', codex: 'codex-default', agy: 'agy-default' };

// A routing stand-in whose seat lookup falls back to each CLI's default, as the real one does when the seat is another CLI's.
function routingStub({ conductor, leadAgent, seat }) {
  const calls = { routingChange: [] };
  const leadFor = agent => agent === leadAgent ? seat : { model: DEFAULT_MODEL[agent], effort: 'medium', fast: false };
  return {
    calls,
    seatsInfo: () => ({ conductor, leadAgent }),
    leadOptions: (_project, agent) => leadFor(agent),
    routingChange: (...args) => { calls.routingChange.push(args); return null; },
    dispatchSeats: () => ({}),
  };
}

function presentation(routing, session, project) {
  const applied = [], leads = [];
  const host = {
    sessions: new Map([[session.terminalId, session]]), store: { projects: [project] }, routing, report: assert.fail,
    nativeSessions: { applyRouting: (id, options) => { applied.push({ id, ...options }); return Promise.resolve(); } },
    adapterOf: () => ({ nativePolicy: { rememberModelOptions: true } }),
    refreshRemoteRouting: () => null, tellRemoteRouting: () => {}, send: () => {}, t: text => text,
    updateDispatchSeats: () => {}, updateBootstrapMode: () => false, tellMode: assert.fail,
    updateBootstrapLead: (_file, lead) => leads.push(lead),
  };
  return { refresh: () => createSessionPresentation(host).refreshRoutingNotes(), applied, leads };
}

const nativeSession = agent => ({ projectId: 'project', terminalId: `terminal-${agent}`, sessionId: agent, agent, nativeStructured: true, status: 'running' });
const remoteProject = { id: 'project', kind: 'ssh', path: '/srv/work' }, localProject = { id: 'project', path: '/work' };
const ownSeat = { model: 'own-model', effort: 'high', fast: true };

test('only the latest SSH save can start a queued write or publish a receipt', async () => {
  const started = Promise.withResolvers(), first = Promise.withResolvers(), writes = [], notices = [];
  const remote = { connected: true, appliedRouting: { conductor: true },
    request(_op, { claudeLead }) { writes.push(claudeLead.model); started.resolve(); return first.promise; } };
  const save = (model, conductor) => refreshRemoteRouting(remote, { model, conductor }, { roles: [model] }, {
    bound: () => true, failed: assert.fail, changed: modeChanged => notices.push([remote.appliedRouting.roles[0], modeChanged]),
  });
  const pending = save('first', false);
  await started.promise;
  const queued = save('middle', false), latest = save('latest', true);
  first.resolve();
  await pending;
  assert.deepEqual(remote.appliedRouting, { conductor: true });
  await Promise.all([queued, latest]);
  assert.deepEqual([writes, notices, remote.routingPending], [['first', 'latest'], [['latest', false]], undefined]);
});

for (const project of [localProject, remoteProject]) {
  const where = project.kind === 'ssh' ? 'SSH' : 'local';
  for (const agent of NATIVE_AGENTS) {
    // Nothing but the seat can change a lead's model (the conversation refuses /model), so the seat holds in native mode too.
    test(`a ${where} native ${agent} session follows the orchestrator seat of its own CLI while conductor mode is off`, () => {
      const run = presentation(routingStub({ conductor: false, leadAgent: agent, seat: ownSeat }), nativeSession(agent), project);
      run.refresh();
      assert.deepEqual(run.applied, [{ id: `terminal-${agent}`, model: 'own-model', effort: 'high', fast: true }]);
    });

    test(`a ${where} native ${agent} session keeps its model when the orchestrator seat moves to another CLI`, () => {
      const other = NATIVE_AGENTS.find(id => id !== agent);
      const run = presentation(routingStub({ conductor: true, leadAgent: other, seat: ownSeat }), nativeSession(agent), project);
      run.refresh();
      assert.deepEqual(run.applied, []);
    });

    test(`a ${where} native ${agent} session follows the orchestrator seat of its own CLI`, () => {
      const run = presentation(routingStub({ conductor: true, leadAgent: agent, seat: ownSeat }), nativeSession(agent), project);
      run.refresh();
      assert.deepEqual(run.applied, [{ id: `terminal-${agent}`, model: 'own-model', effort: 'high', fast: true }]);
    });
  }
}
