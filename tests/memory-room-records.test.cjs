const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { roomRecord, roomRunRecord, readRoomRecords, readRoomHandback } = require('../electron/features/memory/room-records.cjs');
const { handback } = require('../electron/app/room-runs.cjs');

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
  const approval = { action: 'git push', reason: '需要批准' };
  writer.finalizeRun({ run_id: r3, end_reason: 'exit', ended_at: 360, answer_text: '交回。', needs_approval: [approval] });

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
  assert.deepEqual(JSON.parse(hb3.run.needs_approval_json), [approval]);
  assert.equal(handback(hb3, null, undefined, null, {}).needsApproval, 1, 'a report says that a step waits for approval');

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

test('room reads use the timeline id index and batch the next runs for a whole page', t => {
  using db = openMemoryDb(':memory:');
  db.exec(`WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM rows WHERE n<20000)
    INSERT INTO timeline(id,kind,speaker_kind,provenance,body,occurred_at,recorded_at)
    SELECT 'history:'||n,'system_notice','system','native_event',printf('%02048d',n),n,n FROM rows`);
  const writer = createMemoryWriter(db), { task_id } = writer.planTask({ title: 'Fallback' });
  for (let i = 0; i <= 10; i++) {
    const id = 'run-' + i;
    writer.createRun({ task_id, run_id: id, started_at: 100 });
    writer.finalizeRun({ run_id: id, reason: 'killed', ended_at: 101 });
    if (i < 10) writer.appendTimeline(roomRecord('pane', stopEntry(id, { startedAt: 100, endedAt: 101 })));
  }
  for (const title of ['First', 'Latest']) writer.appendTimeline(roomRunRecord('pane', { id: 'run-1', segmentId: 'segment', title, startedAt: 100 }));
  const queries = [], traced = { prepare(sql) { queries.push(sql); return db.prepare(sql); } };
  const read = params => readRoomRecords(traced, { terminalId: 'pane', segmentId: 'segment', ...params });
  const start = performance.now(), { rows } = read(), page = performance.now(), pageQueries = queries.length;
  const { entries } = read({ key: 'stop:run-0' });
  t.diagnostic(`20k history rows, 10 stops: page ${(page - start).toFixed(2)} ms (${pageQueries} queries), key ${(performance.now() - page).toFixed(2)} ms`);
  assert.deepEqual(rows.map(row => row.entry.blocks[0].next.runId), Array.from({ length: 10 }, (_, i) => 'run-' + (10 - i)));
  assert.deepEqual(entries[0].blocks[0].next, { runId: 'run-1', title: 'Latest' });
  read({ runSegments: ['segment'] });
  read({ deferredAsk: 'ask' });
  read({ askBudget: { pair: 'pair', round: 'round' } });
  const plans = queries.flatMap(sql => db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail)).filter(detail => /\b(SEARCH|SCAN) timeline\b/.test(detail));
  t.diagnostic([...new Set(plans)].join(', '));
  assert.ok(plans.length && plans.every(plan => plan.startsWith('SEARCH timeline') && plan.includes('id>? AND id<?')));
  assert.ok(pageQueries <= 3, 'a page does not look up each stop separately');
});
