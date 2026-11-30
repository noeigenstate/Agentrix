// After the owner moves the lead seat to another CLI, the new lead answers the menus of hidden terminal roles the old
// lead started. Only the target, the pane and the session credentials are checked, not the caller's mode.
require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { createDispatchControl, connectDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { resolveRegistration } = require('../electron/features/agents/dispatch-registration.cjs');

const leads = { terminal: { agent: 'claude', nativeStructured: false }, codex: { agent: 'codex' },
  native: { agent: 'claude', nativeStructured: true }, 'native-independent': { agent: 'agy', nativeStructured: true } };

// A Claude worker started under a Claude terminal lead in pane 'pane-1', waiting on a menu.
async function hiddenWorker(t) {
  const project = { id: 'project', kind: 'local', path: os.tmpdir() };
  const worker = { id: 'hidden-worker', agent: 'claude', cwd: project.path, allow: ['src/**'] };
  const panes = new Map(['pane-1', 'pane-2'].map(id => [id, { ...leads.terminal, sessionKey: `${id}-key`, controlCapability: `${id}-capability` }]));
  const channel = createDispatchControl({ resolveRun: registration => resolveRegistration({ sessions: panes, store: { findTerminal: () => ({ project }) },
    locateTeam: async cwd => ({ status: 'found', common: cwd, team: { live: () => [worker] } }) }, registration) });
  const { address } = await channel.listen(); t.after(() => channel.close());
  const registration = pane => ({ address, runId: worker.id, projectId: pane, sessionKey: `${pane}-key`, capability: `${pane}-capability`,
    cwd: worker.cwd, agent: worker.agent, allow: worker.allow, readOnly: false });
  const answers = [], ready = Promise.withResolvers(), finish = Promise.withResolvers();
  t.after(() => finish.resolve());
  channel.onRequest('terminal.run', async (run, _payload, stream) => {
    assert.equal(run.leadMode, 'terminal');
    stream.onControl(control => { answers.push(control); return { status: 'delivered' }; });
    ready.resolve();
    await finish.promise;
  });
  const client = await connectDispatchControl(registration('pane-1')); t.after(() => client.close());
  void client.request('terminal.run', {}).catch(() => {});
  await ready.promise;
  return { panes, registration, answers };
}

async function answer(registration) {
  const client = await connectDispatchControl({ ...registration, answerOnly: true });
  try { return await client.request('role.answer', { wait: 'menu-1', choice: 2 }); }
  finally { client.close(); }
}

test('a lead switched to Codex, the Claude SDK or agy answers the hidden terminal role the old lead started', async t => {
  const { panes, registration, answers } = await hiddenWorker(t);
  for (const mode of ['terminal', 'codex', 'native', 'native-independent']) {
    Object.assign(panes.get('pane-1'), leads[mode]);
    assert.deepEqual(await answer(registration('pane-1')), { status: 'delivered' }, mode);
  }
  assert.equal(answers.length, 4);
  assert.deepEqual(answers[0], { type: 'answer-role', wait: 'menu-1', choice: 2 });
});

test('another pane or a wrong key is still refused, whatever the lead mode', async t => {
  const { panes, registration, answers } = await hiddenWorker(t);
  for (const mode of ['terminal', 'codex']) {
    Object.assign(panes.get('pane-1'), leads[mode]); Object.assign(panes.get('pane-2'), leads[mode]);
    for (const [patch, code] of [
      [registration('pane-2'), 'dispatch.control_unbound'],
      [{ ...registration('pane-1'), sessionKey: 'stale-key' }, 'dispatch.session_mismatch'],
      [{ ...registration('pane-1'), capability: 'wrong-capability' }, 'dispatch.control_unbound'],
    ]) await assert.rejects(answer(patch), error => error.category === code, `${mode} ${patch.projectId} ${code}`);
  }
  assert.equal(answers.length, 0);
});

test('a role that is not a hidden terminal worker cannot be answered after the switch', async t => {
  const project = { id: 'project', kind: 'local', path: path.resolve(os.tmpdir()) };
  const worker = { id: 'sdk-worker', agent: 'claude', cwd: project.path, allow: [] };
  const session = { ...leads.native, sessionKey: 'key', controlCapability: 'capability' };
  const channel = createDispatchControl({ resolveRun: registration => resolveRegistration({ sessions: new Map([['pane-1', session]]),
    store: { findTerminal: () => ({ project }) }, locateTeam: async cwd => ({ status: 'found', common: cwd, team: { live: () => [worker] } }) }, registration) });
  const { address } = await channel.listen(); t.after(() => channel.close());
  const registration = { address, runId: worker.id, projectId: 'pane-1', sessionKey: 'key', capability: 'capability', cwd: worker.cwd,
    agent: 'claude', allow: [], readOnly: false };
  const client = await connectDispatchControl(registration); t.after(() => client.close());
  Object.assign(session, leads.codex);
  await assert.rejects(answer(registration), error => error.category === 'dispatch.control_unbound');
});
