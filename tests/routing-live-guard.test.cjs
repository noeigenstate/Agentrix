const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSessionPresentation } = require('../electron/app/session-presentation.cjs');

const NATIVE_AGENTS = ['claude', 'codex', 'agy'];
const DEFAULT_MODEL = { claude: 'claude-default', codex: 'codex-default', agy: 'agy-default' };

// A routing stand-in whose seat lookup falls back to each CLI's default, as the real one does when the seat is another CLI's.
function routingStub({ conductor, leadAgent, seat }) {
  const calls = { terminalLead: [], routingChange: [] };
  const leadFor = agent => agent === leadAgent ? seat : { model: DEFAULT_MODEL[agent], effort: 'medium', fast: false };
  return {
    calls,
    seatsInfo: () => ({ conductor, leadAgent }),
    leadOptions: (_project, agent) => leadFor(agent),
    terminalLead: (_project, options) => { calls.terminalLead.push(options); return conductor ? { ...leadFor('claude'), seatsMap: {} } : null; },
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

for (const project of [localProject, remoteProject]) {
  const where = project.kind === 'ssh' ? 'SSH' : 'local';
  for (const agent of NATIVE_AGENTS) {
    test(`a ${where} native ${agent} session keeps its model while conductor mode is off`, () => {
      const run = presentation(routingStub({ conductor: false, leadAgent: agent, seat: ownSeat }), nativeSession(agent), project);
      run.refresh();
      assert.deepEqual(run.applied, []);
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

test('a terminal Claude lead takes no Claude default when the orchestrator seat is another CLI', () => {
  const session = { projectId: 'project', terminalId: 'terminal', sessionId: 'claude', agent: 'claude', cliActive: true, status: 'running',
    bootstrapFile: '/runtime/terminal.json', skillNoteFile: '/runtime/note.txt' };
  const routing = routingStub({ conductor: true, leadAgent: 'codex', seat: ownSeat });
  const run = presentation(routing, session, localProject);
  run.refresh();
  assert.deepEqual(run.leads, [null]);
  assert.deepEqual(routing.calls.terminalLead, []);
  assert.equal(routing.calls.routingChange.at(-1)?.[3], 'claude');
});

test('a terminal Claude lead follows the orchestrator seat while it is a Claude model', () => {
  const session = { projectId: 'project', terminalId: 'terminal', sessionId: 'claude', agent: 'claude', cliActive: true, status: 'running',
    bootstrapFile: '/runtime/terminal.json', skillNoteFile: '/runtime/note.txt' };
  const run = presentation(routingStub({ conductor: true, leadAgent: 'claude', seat: ownSeat }), session, localProject);
  run.refresh();
  assert.deepEqual(run.leads, [{ ...ownSeat, seatsMap: {} }]);
});
