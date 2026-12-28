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

// A handback's findings, checks and unchecked items come from the role's own handed-back fields, never from its words; an older record without them
// has none. The room's report card no longer draws them (RoomReport.tsx): main still records them.
test('handback carries the role’s findings, each check it ran and what it left unchecked, bounded; bad rows are left out', () => {
  const { handback } = require('../electron/app/room-runs.cjs');
  const run = { answer_text: '做完了。', needs_decision_json: null, findings_json: JSON.stringify(['改了按钮', { text: '对象里的一条' }, '', 'x'.repeat(900)]),
    unverified_json: JSON.stringify(['没在 macOS 上看']) };
  const ran = [{ command: 'npm test', status: 'pass', note: '12/12' }, { command: 'npx tsc', status: 'fail', note: null }, { command: 7, status: 'pass' }, { command: 'x', status: 'odd' }];
  const facts = handback({ run, files: 2, checks: [{ status: 'pass', count: 1 }, { status: 'fail', count: 1 }], ran }, null);
  assert.deepEqual(facts.findings.slice(0, 2), ['改了按钮', '对象里的一条']);
  assert.equal(facts.findings.length, 3, 'an empty one is left out');
  assert.equal(facts.findings[2].length, 500, 'each cut to what a row holds');
  assert.deepEqual(facts.ran, [{ command: 'npm test', status: 'pass', note: '12/12' }, { command: 'npx tsc', status: 'fail' }]);
  assert.deepEqual(facts.unverified, ['没在 macOS 上看']);
  const old = handback({ run: { answer_text: '做完了。', needs_decision_json: null }, files: 0, checks: [] }, null);
  assert.equal(['findings', 'ran', 'unverified'].some(key => key in old), false, 'an older record has none of them');
});

test('an SSH run’s card takes the words its end brought when main holds no record of the run; a saved answer still wins', () => {
  const { handback } = require('../electron/app/room-runs.cjs');
  const { admitDispatch } = require('../electron/features/agents/dispatch-events.cjs');
  assert.equal(handback({ available: true }, {}, '做完了。').summary, '做完了。');
  assert.equal(handback({ available: true }, {}, undefined).summary, '');
  assert.equal(handback({ available: true, run: { answer_text: '本机记录。' } }, {}, '服务器带回。').summary, '本机记录。');
  assert.equal(handback({ available: true }, {}, '@主人 请决定。').mentionsOwner, true, 'the words the end brought are read for an owner mention');
  // The end's answer is optional: a value that is not a bounded string is dropped and the end is still admitted.
  const end = { type: 'dispatch-end', id: '0f2a8a4e-6a0b-4d0e-9c53-0a2a3c0e5f11', model: 'opus', effort: 'high', fast: false, exitCode: 0, reason: 'exit',
    outputTokens: null, activeMs: null, endedAt: 2000 };
  assert.deepEqual(admitDispatch({ ...end, answer: '做完了。' }), { event: { ...end, answer: '做完了。' }, dropped: [] });
  assert.deepEqual(admitDispatch({ ...end, answer: 'x'.repeat(3801) }), { event: end, dropped: ['answer'] });
  assert.deepEqual(admitDispatch({ ...end, answer: { text: 'no' } }), { event: end, dropped: ['answer'] });
});

test('a live run whose task waits for the owner is waiting, and a started receipt keeps it so; starting and ended runs are not', async () => {
  const { reconcileRoster } = require('../electron/app/room-runs.cjs');
  const live = { ...baseCall, done: false, finishedAt: null };
  assert.deepEqual([callRun(room, { ...live, awaiting: 'owner' }).state, callRun(room, live).state], ['waiting', 'running']);
  assert.deepEqual([callRun(room, { ...live, awaiting: true, starting: true }).state, callRun(room, { ...baseCall, awaiting: true }).state], ['starting', 'done']);
  const [run] = await reconcileRoster([{ id: 'run-1', state: 'waiting', cwd: 'x' }], { readRun: async () => ({ started: { session: 's' } }) });
  assert.equal(run.state, 'waiting');
});

test('a role that handed back with one refused step open is done after a restart; one refused without a handback stays failed', async () => {
  const { reconcileRoster } = require('../electron/app/room-runs.cjs');
  const end = { reason: 'permission', exitCode: 0 }, ids = ['handed', 'refused'];
  // The room's own line of a run holds the state its end was judged with; the run's record holds only the reason.
  const rebuilt = rosterRuns({ session: { calls: { calls: new Map() } }, segmentId: 'segment', roles: [] },
    [{ id: 'handed', state: 'done', endedAt: 150 }, { id: 'refused', state: 'failed', endedAt: 150 }],
    [...ids, 'unlisted'].map(id => ({ id, seat: 'backend', calledAt: 100 })), new Map(),
    [...ids, 'unlisted'].map(id => ({ id, startedAt: 100, endedAt: 150, ...end })));
  assert.deepEqual(rebuilt.map(run => [run.id, run.state]), [['handed', 'done'], ['refused', 'failed'], ['unlisted', 'failed']]);
  const receipts = { handed: 'finish-role', refused: 'final-text' };
  for (const state of ['running', 'failed']) {
    const runs = await reconcileRoster(ids.map(id => ({ id, state, cwd: 'x' })), {
      readRun: async run => ({ settled: true, exitCode: 0, endedAt: 150, ended: { ...end, at: 150, result: { source: receipts[run.id] } } }) });
    assert.deepEqual(runs.map(run => run.state), ['done', 'failed'], state);
  }
});
