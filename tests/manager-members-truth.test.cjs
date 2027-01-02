// What manager_status says of the Engineering Manager's members: real signed run list, registration and call board; only the saved receipts are stand-ins.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { leadRunRegistry } = require('../electron/features/agents/lead-runs.cjs');
const { resolveRegistration } = require('../electron/features/agents/dispatch-registration.cjs');

// The Researcher asks for the members; `receipt` answers the read of a run's saved record.
async function project(t, receipt) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-members-')));
  const item = { id: 'p', kind: 'local', path: path.join(root, 'project'), positions: { researcher: 'talk', manager: 'p' } }, sessions = new Map(), asked = [];
  fs.mkdirSync(item.path);
  for (const id of ['talk', 'p']) {
    const s = { terminalId: id, agent: 'claude', cliActive: true, sessionKey: randomUUID(), controlCapability: randomUUID(), bootstrapFile: path.join(root, `${id}.json`) };
    fs.writeFileSync(s.bootstrapFile, JSON.stringify({ projectId: id, projectPath: item.path, sessionKey: s.sessionKey }), { mode: 0o600 });
    sessions.set(id, s);
  }
  const calls = new AgentCalls({ terminalId: 'p', dispatchAlive: () => true, readDispatchReceipt: async call => { asked.push(call); return receipt(call.key); } });
  t.after(() => { calls.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  const talk = sessions.get('talk');
  const { lead } = await resolveRegistration({ sessions, store: { findTerminal: () => ({ project: item }) }, locateTeam: async () => ({ status: 'outside_git' }),
    routing: { seatsInfo: () => ({ conductor: true }) }, callsOf: () => calls },
  { leadControl: true, projectId: 'talk', sessionKey: talk.sessionKey, capability: talk.controlCapability, cwd: item.path });
  return { calls, asked, item, members: () => lead.members(),
    async run(title, more) {
      const id = randomUUID();
      await leadRunRegistry(sessions.get('p').bootstrapFile, root, new Map(), Date.now).save([{ id, origin: 'lead', cwd: item.path, calledAt: 1, seat: 'developer', title, ...more }]);
      return id;
    } };
}

test('a member the call board no longer holds is told by its saved record: a read end is gone, one at work still runs', async t => {
  const receipts = new Map(), h = await project(t, id => receipts.get(id));
  const over = await h.run('Over', { answerRead: true }), busy = await h.run('Busy');
  receipts.set(over, { settled: true }).set(busy, { started: {} });
  assert.deepEqual(await h.members(), [{ id: busy, seat: 'developer', title: 'Busy', status: 'running' }]);
  assert.deepEqual(h.asked.map(call => [call.cwd, call.key]).sort(), [[h.item.path, over], [h.item.path, busy]].sort());
});

test('a member whose record is missing, unreadable or fails to read is unknown; one the board or its signed list tells needs no record', async t => {
  const answers = new Map(), h = await project(t, id => { if (!answers.has(id)) throw new Error('locked'); return answers.get(id); });
  const missing = await h.run('Missing'), unreadable = await h.run('Unreadable'), failing = await h.run('Failing'), live = await h.run('Live');
  await h.run('Ended', { end: 'Done', endedAt: Date.now(), observedEndAt: Date.now() });
  answers.set(missing, null).set(unreadable, undefined);
  h.calls.dispatch({ type: 'dispatch-start', id: live, agent: 'claude', seat: 'developer', role: '执行', title: 'Live', model: 'opus', sessionId: 's', cwd: h.item.path, startedAt: 1 });
  const status = Object.fromEntries((await h.members()).map(member => [member.id, member.status]));
  assert.deepEqual(status, { [missing]: 'unknown', [unreadable]: 'unknown', [failing]: 'unknown', [live]: 'running' });
});
