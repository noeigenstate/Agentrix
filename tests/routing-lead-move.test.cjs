const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RoutingStore } = require('../electron/features/routing/store.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-lead-move-'));
  const projects = [{ id: 'p', name: 'Local', path: path.join(root, 'project') }, { id: 'ssh', name: 'Remote', kind: 'ssh', path: '/srv/app' }];
  fs.mkdirSync(projects[0].path);
  const store = new RoutingStore({ dataDir: path.join(root, 'profile'), guideFile: path.join(__dirname, '../resources/routing/model-routing.md'),
    getProjects: () => projects, getAgents: () => ({ claude: { installed: true }, codex: { installed: true } }) });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const save = (id, orchestrator) => store.setRouting('project', id, { conductor: true, roles: { orchestrator } }, store.seatsInfo(id).routing.digest ?? null);
  return { store, save };
}

test('this conversation keeps its running lead when the orchestrator seat moves to another CLI', t => {
  const { store, save } = fixture(t);
  const session = { projectId: 'p', sessionId: 'running', confirmedLead: null };
  store.seatSession = () => session;
  assert.equal((save('p', { model: 'claude-sonnet-5-5', effort: 'medium' })).ok, true);
  store.launch(store.getProjects()[0], false, 'running', { agent: 'claude', started: true });
  const lead = () => store.seatsInfo('p', 'terminal').current.orchestrator;
  assert.equal((save('p', { model: 'claude-sonnet-5-5', effort: 'high' })).ok, true);
  assert.equal(lead().effort, 'medium', 'the launch seat holds until confirmation');
  const latest = { model: 'claude-sonnet-5-5', effort: 'high', fast: false };
  session.confirmedLead = { agent: 'claude', ...latest };
  assert.equal((save('p', { model: 'gpt-6.2-sol', effort: 'high' })).ok, true);
  session.switchState = { fromAgent: 'claude', toAgent: 'codex', phase: 'preparing' };
  assert.deepEqual(lead(), latest);
  session.confirmedLead = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low', fast: 'ultrafast' };
  assert.deepEqual(lead(), { model: 'gpt-6.2-sol', effort: 'low', fast: 'ultrafast' });
  assert.equal(store.seatsInfo('ssh', 'terminal').current, null);
});
