const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { routingChangeNote } = require('../electron/features/routing/mode-notes.cjs');

const SAME = 'Agentrix will try to switch this session to the orchestrator seat. Check the CLI for the active model, effort, and fast mode.';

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

test('the routing note keeps its meaning on the same CLI and tells where a moved seat went', () => {
  assert.match(routingChangeNote('Orchestrator (orchestrator): opus · high'), new RegExp(`${SAME.replace(/[.()]/g, '\\$&')}$`));
  const moved = routingChangeNote('table', { target: 'Codex · gpt-6.2-sol' });
  assert.match(moved, /The orchestrator seat now belongs to Codex · gpt-6\.2-sol\./);
  assert.match(moved, /Once this session is idle, Agentrix will move this conversation to that CLI and first ask you to write a handoff note\./);
  assert.match(moved, /Until then, do not change your model yourself\.$/);
  assert.doesNotMatch(moved, /try to switch this session/);
  const manual = routingChangeNote('table', { target: 'Codex · gpt-6.2-sol', switching: false });
  assert.match(manual, /This conversation stays on its current CLI and model/);
  assert.doesNotMatch(manual, /Once this session is idle|try to switch/);
  const remote = routingChangeNote('table', { target: 'Codex · gpt-6.2-sol', remote: true });
  assert.match(remote, /belongs to Codex · gpt-6\.2-sol\. This SSH conversation stays on its current CLI and model/);
  assert.match(remote, /takes effect in a new session/);
  assert.doesNotMatch(remote, /Once this session is idle|try to switch/);
});

test('a running Claude conductor hears where the orchestrator seat moved, locally and over SSH', t => {
  const { store, save } = fixture(t);
  assert.deepEqual(save('p', { model: 'claude-fable-5-2', effort: 'medium' }), { ok: true });
  assert.match(store.routingChange('p', 'session', undefined).note, new RegExp(`${SAME.replace(/[.()]/g, '\\$&')}$`));
  assert.deepEqual(save('p', { model: 'gpt-6.2-sol', effort: 'high' }), { ok: true });
  assert.equal(store.seatsInfo('p').leadAgent, 'codex');
  const moved = store.routingChange('p', 'session', 'old table').note;
  assert.match(moved, /now belongs to Codex · gpt-6\.2-sol\. Once this session is idle/);
  assert.doesNotMatch(moved, /try to switch this session/);
  assert.deepEqual(save('ssh', { model: 'gpt-6.2-sol', effort: 'high' }), { ok: true });
  assert.match(store.routingChange('ssh', 'remote-session', 'old table').note, /now belongs to Codex · gpt-6\.2-sol\. This SSH conversation/);
});

test('this conversation keeps its running lead when the orchestrator seat moves to another CLI', t => {
  const { store, save } = fixture(t);
  store.seatSession = () => ({ projectId: 'p', sessionId: 'running' });
  assert.deepEqual(save('p', { model: 'claude-sonnet-5-5', effort: 'medium' }), { ok: true });
  store.launch(store.getProjects()[0], false, 'running', { agent: 'claude', started: true });
  const lead = () => { const { model, effort } = store.seatsInfo('p', 'terminal').current.orchestrator; return [model, effort]; };
  assert.deepEqual(lead(), ['claude-sonnet-5-5', 'medium']);
  assert.deepEqual(save('p', { model: 'claude-sonnet-5-5', effort: 'high' }), { ok: true });
  assert.deepEqual(lead(), ['claude-sonnet-5-5', 'high'], 'the same CLI still shows the seat it switches to');
  assert.deepEqual(save('p', { model: 'gpt-6.2-sol', effort: 'high' }), { ok: true });
  assert.equal(lead()[0], 'claude-sonnet-5-5', 'not Claude’s default: the model this conversation runs');
});
