const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { roomRecord, readRoomRecords, readRoomHandback } = require('../electron/features/memory/room-records.cjs');

const lead = { kind: 'agent', role: 'lead', seatId: 'lead', seatName: '总指挥', agent: 'claude', model: 'sonnet', modelVerified: true, runId: null };
const role = runId => ({ kind: 'agent', role: 'role', seatId: 'backend', seatName: '后端', agent: 'codex', model: 'gpt-test', modelVerified: true, runId });

function stopEntry(runId, { title, startedAt, endedAt, by, next } = {}) {
  return {
    id: `segment:room:stop:${runId}`, roomId: 'pane', segmentId: 'segment', turnId: null, at: endedAt,
    speaker: role(runId), provenance: 'runtime_event',
    blocks: [{ kind: 'run-stop', runId, seat: 'backend', title, startedAt, endedAt, changedFiles: 0,
      ...(by ? { by } : {}), ...(next ? { next } : {}) }],
  };
}

function dispatchEntry(runId, { title, startedAt }) {
  return {
    id: `segment:room:dispatch:${runId}`, roomId: 'pane', segmentId: 'segment', turnId: null, at: startedAt,
    speaker: lead, provenance: 'runtime_event',
    blocks: [{ kind: 'dispatch', runId, seat: 'backend', title, state: 'running', readOnly: false, startedAt, endedAt: null, speaker: role(runId) }],
  };
}

test('readRoomHandback and readRoomRecords expose taskId and next run for the same task, without guessing across tasks or missing rows', t => {
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  const writer = createMemoryWriter(db);
  const taskA = randomUUID(), taskB = randomUUID();
  const r1 = randomUUID(), r2 = randomUUID(), r3 = randomUUID(), other = randomUUID(), orphan = randomUUID();

  writer.planTask({ id: taskA, title: '初始任务标题', description: 'task A', seat: 'backend', role: '执行', created_at: 90 });
  writer.createRun({ id: r1, task_id: taskA, seat: 'backend', role: '执行', agent: 'codex', started_at: 100 });
  writer.finalizeRun({ run_id: r1, end_reason: 'killed', ended_at: 150 });
  writer.createRun({ id: r2, task_id: taskA, seat: 'backend', role: '执行', agent: 'codex', started_at: 200 });
  writer.finalizeRun({ run_id: r2, end_reason: 'killed', ended_at: 250 });
  writer.createRun({ id: r3, task_id: taskA, seat: 'backend', role: '执行', agent: 'codex', started_at: 300 });

  writer.planTask({ id: taskB, title: '另一项任务', description: 'task B', seat: 'backend', role: '执行', created_at: 290 });
  writer.createRun({ id: other, task_id: taskB, seat: 'backend', role: '执行', agent: 'codex', started_at: 350 });

  // Store room-stop entries without `next`, plus a room dispatch title for r2 (r3 has no room dispatch, so it falls back to tasks.title).
  for (const row of [
    roomRecord('pane', stopEntry(r1, { title: '第一版', startedAt: 100, endedAt: 150, by: 'owner' })),
    roomRecord('pane', dispatchEntry(r2, { title: '改用缓存方案', startedAt: 200 }), { run: { id: r2, title: '改用缓存方案', segmentId: 'segment' } }),
    roomRecord('pane', stopEntry(r2, { title: '改用缓存方案', startedAt: 200, endedAt: 250, by: 'lead' })),
    roomRecord('pane', stopEntry(other, { title: '另一项任务', startedAt: 350, endedAt: 380 })),
    { ...roomRecord('pane', stopEntry(orphan, { title: '旧记录无任务', startedAt: 50, endedAt: 60 })), run_id: null },
  ]) writer.appendTimeline(row);

  const hb1 = readRoomHandback(db, { runId: r1 });
  assert.equal(hb1.taskId, taskA);
  assert.equal(hb1.run.task_id, taskA);
  assert.deepEqual(hb1.next, { runId: r2, title: '改用缓存方案' });

  const hb2 = readRoomHandback(db, { runId: r2 });
  assert.deepEqual(hb2.next, { runId: r3, title: '初始任务标题' });

  const hb3 = readRoomHandback(db, { runId: r3 });
  assert.equal(hb3.taskId, taskA);
  assert.equal('next' in hb3, false);

  const page = readRoomRecords(db, { terminalId: 'pane', segmentId: 'segment' });
  const byRun = new Map(page.rows.filter(({ entry }) => entry.blocks[0].kind === 'run-stop').map(({ entry }) => [entry.blocks[0].runId, entry.blocks[0]]));
  assert.deepEqual(byRun.get(r1).next, { runId: r2, title: '改用缓存方案' });
  assert.equal(byRun.get(r1).by, 'owner');
  assert.deepEqual(byRun.get(r2).next, { runId: r3, title: '初始任务标题' });
  assert.equal(byRun.get(r2).by, 'lead');
  assert.equal('next' in byRun.get(other), false, 'a run on a different task never attaches to another task');
  assert.equal('by' in byRun.get(orphan), false);
  assert.equal('next' in byRun.get(orphan), false, 'an unlinked legacy stop leaves next empty');

  const single = readRoomRecords(db, { terminalId: 'pane', key: `stop:${r1}` });
  assert.deepEqual(single.entries[0].blocks[0].next, { runId: r2, title: '改用缓存方案' });
});
