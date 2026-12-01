const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRoomEntries } = require('../electron/app/room-entries.cjs');

// The room host hands each run to the room's entries (electron/app/room-entries.cjs): the lead's dispatch names the role sent, so the window draws the
// role's answer in its own name and model from the run's first second, before the role says anything itself.
const lead = { kind: 'agent', role: 'lead', seatId: 'lead', seatName: '总指挥', agent: 'claude', model: 'claude-opus-5-5', modelVerified: true, runId: null };
const backend = { kind: 'agent', role: 'role', seatId: 'backend', seatName: '后端', agent: 'gemini', model: 'gemini-4-neon', modelVerified: true, runId: 'run-b' };
const scope = { project: { id: 'project' }, terminalId: 'pane', segmentId: 'segment', lead };

function setup() {
  const pushed = [];
  const room = createRoomEntries({ save: async () => true, load: async () => [], publish: packet => pushed.push(packet) });
  return { room, dispatches: () => pushed.flatMap(packet => packet.entries).filter(entry => entry.blocks[0].kind === 'dispatch') };
}

test('a dispatch is the lead’s and names the role sent, from the start through its handback', async () => {
  const { room, dispatches } = setup();
  const run = { id: 'run-b', seat: 'backend', title: '修接口', startedAt: 100, speaker: backend };
  await room.run(scope, { ...run, state: 'starting' });
  await room.run(scope, { ...run, state: 'done', endedAt: 160, handback: { summary: '已修好', changedFiles: 1, checks: { passed: 2, failed: 0 }, needsDecision: 0 } });
  assert.deepEqual(dispatches().map(entry => [entry.speaker.seatId, entry.blocks[0].state, entry.blocks[0].speaker]), [['lead', 'running', backend], ['lead', 'done', backend]]);
});

test('a run with no known role keeps the dispatch as before, and a run the owner started has no dispatch', async () => {
  const { room, dispatches } = setup();
  await room.run(scope, { id: 'run-x', seat: 'backend', title: '旧记录', startedAt: 100, state: 'running' });
  assert.equal('speaker' in dispatches()[0].blocks[0], false);
  await room.run(scope, { id: 'run-o', seat: 'backend', title: '主人发起', startedAt: 120, state: 'running', ownerStarted: true, speaker: backend });
  assert.equal(dispatches().length, 1);
});
