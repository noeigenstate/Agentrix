const { test } = require('node:test');
const assert = require('node:assert/strict');
const { callRun, rosterRuns } = require('../electron/app/room-runs.cjs');

const room = { segmentId: 'segment', roles: [{ id: 'backend', name: '后端' }] };
const baseCall = { dispatch: true, key: 'run-1', seat: 'backend', title: '修接口', sourceAgent: 'codex', model: 'gpt-test', startedAt: 100, finishedAt: 150, done: true };

test('callRun marks synthetic process-loss killed ends as failed and real stops as stopped', () => {
  const lost = callRun(room, { ...baseCall, failure: { reason: 'killed', exitCode: null, detail: '角色进程已意外退出。' } });
  const lostEarly = callRun(room, { ...baseCall, failure: { reason: 'killed', exitCode: null, detail: '角色进程在启动确认前意外退出。' } });
  const ownerStop = callRun(room, { ...baseCall, taskId: 'task-1', failure: { reason: 'killed', exitCode: null, stoppedBy: 'owner' } });
  const leadStop = callRun(room, { ...baseCall, failure: { reason: 'killed', exitCode: null, stoppedBy: 'lead' } });
  const legacyStop = callRun(room, { ...baseCall, failure: { reason: 'killed', exitCode: null } });
  assert.equal(lost.state, 'failed');
  assert.equal(lostEarly.state, 'failed');
  assert.equal(ownerStop.state, 'stopped');
  assert.equal(ownerStop.taskId, 'task-1');
  assert.equal(leadStop.state, 'stopped');
  assert.equal(legacyStop.state, 'stopped');
  assert.equal('taskId' in legacyStop, false);
});

test('rosterRuns classifies saved lost runs as failed and killed runs as stopped', () => {
  const runs = rosterRuns(
    { session: { calls: { calls: new Map() } }, segmentId: 'segment', roles: [] },
    [],
    [{ id: 'run-lost', seat: 'backend', calledAt: 100 }, { id: 'run-killed', seat: 'backend', calledAt: 120 }],
    new Map(),
    [
      { id: 'run-lost', startedAt: 100, endedAt: 150, reason: 'lost', exitCode: null },
      { id: 'run-killed', startedAt: 120, endedAt: 180, reason: 'killed', exitCode: null },
    ],
  );
  assert.deepEqual(runs.map(run => [run.id, run.state]), [['run-lost', 'failed'], ['run-killed', 'stopped']]);
});
