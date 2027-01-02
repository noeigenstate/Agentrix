// What each stage of a task did, read from the records and the optional marks beside them.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openMemoryDb, drainSpool, hasStageMarks } = require('../electron/features/memory/db.cjs');
const { exportBackupJsonl, rebuildFromBackup } = require('../electron/features/memory/backup.cjs');
const { createMemoryReader } = require('../electron/features/memory/query.cjs');
const { appendRunSteps, applySpoolOperation, createMemoryWriter } = require('../electron/features/memory/write.cjs');

const T = Date.now() + 60_000;
function location(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agentrix-stages-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, filename: path.join(dir, 'memory.db') };
}
const memory = () => openMemoryDb(':memory:');
const writerOf = db => createMemoryWriter(db, { spoolDir: null });
const step = (id, at, endedAt, act, phase, extra = {}) => ({ id, at: T + at, endedAt: endedAt === null ? null : T + endedAt, act, phase, status: 'done', count: 1,
  area: null, phrase: null, check: null, items: [], said: null, detail: null, ...extra });

// A run from `from` to `to`, confirmed 1 s after it was launched.
function addRun(db, id, from, to, { end = {}, ...extra } = {}) {
  const writer = writerOf(db);
  writer.planTask({ task_id: id, title: 'Task ' + id, description: 'Brief' });
  writer.createRun({ run_id: id, task_id: id, agent: 'claude', seat: 'backend', requested_model: 'asked-model', started_at: T + from, ...extra });
  writer.confirmRun(id, { at: T + from + 1000, model: 'seen-model' });
  if (to !== null) writer.finalizeRun({ run_id: id, reason: 'exit', answer_text: 'Done', answer_source: 'finish-role', ended_at: T + to, ...end });
  return writer;
}
const stagesOf = (db, query) => createMemoryReader(db).taskStages(query);
const pick = (rows, stage) => rows.filter(row => row.stage === stage);
const marksIn = db => db.prepare('SELECT subject,kind,n,at,code FROM stage_marks ORDER BY rowid').all().map(row => Object.values(row));

test('today’s records alone give the stages of a task, each repeated phase apart and overlapping steps counted once', () => {
  const db = memory(), writer = addRun(db, 'a', 0, 60_000, { end: { input_tokens: 10, cached_tokens: 20, total_output_tokens: 5 } });
  appendRunSteps(db, 'a', [step('1', 2000, 6000, 'read', 'learn'), step('2', 4000, 8000, 'search', 'learn'), step('3', 20_000, 21_000, 'search', 'learn'),
    step('4', 22_000, 30_000, 'check', 'check', { status: 'failed', check: { key: 't', passed: 1, failed: 1 } }),
    step('5', 31_000, 32_000, 'read', 'learn'), step('6', 33_000, 40_000, 'check', 'check', { status: 'ok', check: { key: 't', passed: 2, failed: 0 } })]);
  writer.run_fact({ type: 'role-result-read', id: 'a', callId: 'early', found: true, empty: true, source: 'finish-role', at: T + 61_000 });
  writer.run_fact({ type: 'role-result-read', id: 'a', callId: 'first', found: true, empty: false, source: 'finish-role', at: T + 63_000 });
  const { rows, total } = stagesOf(db, { taskId: 'a' });
  assert.deepEqual(rows.map(row => [row.stage, row.start - T, row.end - T, row.coveredMs, row.result]), [
    ['start', 0, 1000, 1000, 'confirmed'], ['work', 1000, 60_000, 59_000, 'done'], ['learn', 2000, 21_000, 7000, null], ['check', 22_000, 30_000, 8000, 'failed'],
    ['learn', 31_000, 32_000, 1000, null], ['check', 33_000, 40_000, 7000, 'passed'], ['handback', 60_000, 63_000, 3000, 'read']]);
  const [work] = pick(rows, 'work');
  assert.deepEqual([work.who, work.line, work.model, work.usage], ['backend', 'Task a', 'seen-model', { input: 10, cached: 20, output: 5, costUsd: null }]);
  assert.deepEqual([total.elapsedMs, total.coveredMs, total.usage], [63_000, 63_000, { input: 10, cached: 20, output: 5, costUsd: null }]);
  assert.ok(total.unknown.includes('lead-turns'), 'nothing recorded says what the lead did');
});

test('what is missing stays null and is named', () => {
  const db = memory();
  writerOf(db).planTask({ task_id: 'b', title: 'Waits', description: 'Brief' });
  writerOf(db).createRun({ run_id: 'b', task_id: 'b', agent: 'claude', seat: 'backend', requested_model: 'asked-model', started_at: T });
  const { rows, total } = stagesOf(db, { taskId: 'b' }), [start] = rows;
  assert.deepEqual([start.end, start.coveredMs, start.result, start.unknown], [null, null, null, ['end']]);
  assert.deepEqual([pick(rows, 'work').length, total.elapsedMs, total.usage], [0, null, null]);
  const live = memory(); addRun(live, 'c', 0, null);
  const [work] = pick(stagesOf(live, { taskId: 'c' }).rows, 'work');
  assert.deepEqual([work.end, work.coveredMs, work.usage, work.unknown], [null, null, null, ['end', 'steps', 'usage']]);
  assert.equal(stagesOf(db, { taskId: 'nobody' }), null);
});

test('parallel runs of one letter are counted once, and the marks link the letter, its refused start and its turn', () => {
  const db = memory(); addRun(db, 'a', 0, 40_000); addRun(db, 'b', 10_000, 50_000);
  const parent = 'p#3', mark = (subject, kind, at, extra) => ({ subject, kind, at: T + at, parent, ref: 'turn', ...extra });
  writerOf(db).stageMarks([mark('letter', 'letter-sent', -5000, { code: 'task' }), mark('letter', 'letter-begun', -4000), mark('a', 'start-asked', -2000),
    mark('b', 'start-asked', 9000), mark('no', 'start-asked', 100, { stats: { seat: 'frontend' } }), mark('no', 'start-refused', 300, { code: 'seat-full' }),
    { subject: 'turn', kind: 'lead-turn', at: T - 4000, until: T - 1000, code: 'completed', stats: { input: 7, output: 2, shared: 2 } }]);
  const { rows, total, tasks } = stagesOf(db, { letter: parent });
  assert.deepEqual(tasks.map(task => task.id), ['a', 'b']);
  assert.deepEqual(pick(rows, 'work').map(row => row.coveredMs), [39_000, 39_000]);
  assert.equal(total.memberMs, 78_000);
  assert.equal(total.coveredMs, 1000 + 3000 + 50_000, 'letter and turn, then both runs once');
  const [refused] = pick(rows, 'refused'), [turn] = pick(rows, 'turn'), [letter] = pick(rows, 'letter');
  assert.deepEqual([refused.who, refused.coveredMs, refused.result, refused.line], ['frontend', 200, 'refused', 'seat-full']);
  assert.deepEqual([turn.coveredMs, turn.usage.input, turn.unknown], [3000, 7, ['shared']]);
  assert.deepEqual([letter.line, letter.coveredMs, letter.source], ['task', 1000, 'mark']);
  assert.deepEqual(stagesOf(db, { runIds: ['a', 'b'] }).total.coveredMs, 50_000, 'runs named by id need no letter');
});

test('a wait shows its reasons and its end; a cancelled one is no grant and one without an end stays open', () => {
  const db = memory(); addRun(db, 'a', 0, 40_000);
  const mark = (kind, at, extra) => ({ subject: 'a', kind, n: T + at, at: T + at, ...extra });
  writerOf(db).stageMarks([mark('room-asked', 0), mark('room-wait', 100, { code: 'queue' }), mark('room-cancelled', 400, { code: 'disconnected', stats: { queue: 300 } }),
    mark('room-wait', 500, { code: 'memory' }), mark('room-granted', 900, { stats: { memory: 250, cpu: 150 } }), mark('room-wait', 30_000, { code: 'turn' })]);
  assert.deepEqual(pick(stagesOf(db, { taskId: 'a' }).rows, 'wait').map(row => [row.line, row.coveredMs, row.result, row.unknown]), [
    ['queue 300 ms', 300, 'cancelled', []], ['memory 250 ms, cpu 150 ms', 400, 'granted', []], ['turn', null, null, ['end']]]);
});

test('an identical replay adds nothing, different data under the same key keeps the first and is flagged, and a bad mark is dropped', () => {
  const db = memory(), writer = writerOf(db); addRun(db, 'a', 0, 1000);
  const mark = { subject: 'a', kind: 'room-granted', n: 1, at: T };
  assert.deepEqual(writer.stageMarks([mark]), { added: 1, dropped: 0, conflicts: 0 });
  assert.deepEqual(writer.stageMarks([mark, mark]), { added: 0, dropped: 0, conflicts: 0 });
  assert.deepEqual(writer.stageMarks([{ ...mark, at: T + 5 }]), { added: 0, dropped: 0, conflicts: 1 });
  assert.equal(db.prepare("SELECT at FROM stage_marks WHERE kind='room-granted'").get().at, T);
  assert.ok(stagesOf(db, { taskId: 'a' }).total.unknown.includes('conflict'));
  const words = 'the owner said this';
  for (const bad of [null, { ...mark, kind: 'other' }, { ...mark, n: 2, code: 'because' }, { ...mark, n: 2, at: 1.5 }, { ...mark, n: 2, ref: words },
    { ...mark, subject: words }, { ...mark, n: 2, stats: { note: words } }, { ...mark, n: 2, stats: { seat: words } }, { ...mark, n: 2, stats: { memory: -1 } }]) {
    assert.deepEqual(writer.stageMarks([bad]), { added: 0, dropped: 1, conflicts: 0 });
  }
});

test('a handback marks each revision as available and its first proven read, in the writes that save them', () => {
  const db = memory(), writer = addRun(db, 'a', 0, null), save = (calls, at) => writer.saveRunHandback({ run_id: 'a', task_id: 'a', answer: 'Words', calls, at: T + at });
  const read = (callId, at, empty = false) => writer.run_fact({ type: 'role-result-read', id: 'a', callId, found: true, empty, source: 'finish-role', at: T + at });
  save(1, 5000); read('x', 5500, true); read('y', 6000); read('z', 7000); save(2, 8000);
  writer.finalizeRun({ run_id: 'a', reason: 'exit', answer_text: 'Words', answer_source: 'finish-role', ended_at: T + 9000 });
  assert.deepEqual(pick(stagesOf(db, { taskId: 'a' }).rows, 'handback').map(row => [row.start - T, row.end && row.end - T, row.result, row.source, row.unknown]),
    [[5000, 6000, 'read', 'mark', []], [8000, null, null, 'mark', ['read']]]);
});

test('an older or read-only database without the table reads with gaps, and the next writable open adds it at the same version', t => {
  const { filename } = location(t);
  let db = openMemoryDb(filename); addRun(db, 'a', 0, 5000);
  db.exec('DROP TABLE stage_marks; DROP TABLE run_steps; DROP TABLE run_steps_since; DROP TABLE run_facts');
  assert.deepEqual(writerOf(db).stageMarks([{ subject: 'a', kind: 'room-granted', at: T }]), { added: 0, dropped: 1, conflicts: 0 });
  db.close();
  db = openMemoryDb(filename, { readOnly: true });
  try {
    const { rows } = stagesOf(db, { taskId: 'a' });
    assert.deepEqual(rows.map(row => row.stage), ['start', 'work', 'handback']);
    assert.deepEqual([rows[1].unknown, rows[2].unknown], [['steps', 'usage'], ['read']]);
  } finally { db.close(); }
  // Another writer holds the record: the table waits for a later open and this one neither waits nor fails.
  const holder = openMemoryDb(filename); holder.exec('DROP TABLE stage_marks; BEGIN IMMEDIATE');
  db = openMemoryDb(filename);
  assert.equal(db.available, true); db.close();
  holder.exec('ROLLBACK'); holder.close();
  db = openMemoryDb(filename);
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 5);
    assert.equal(writerOf(db).stageMarks([{ subject: 'a', kind: 'room-granted', at: T }]).added, 1);
  } finally { db.close(); }
});

test('a broken marks table costs no handback, no read fact and no run', () => {
  const db = memory();
  db.exec("CREATE TRIGGER broken BEFORE INSERT ON stage_marks BEGIN SELECT raise(ABORT, 'broken'); END");
  const writer = addRun(db, 'a', 0, null);
  writer.saveRunHandback({ run_id: 'a', task_id: 'a', answer: 'Words', calls: 1, at: T + 1 });
  assert.equal(writer.run_fact({ type: 'role-result-read', id: 'a', callId: 'x', found: true, empty: false, source: 'finish-role', at: T + 2 }).added, 1);
  assert.deepEqual(writer.stageMarks([{ subject: 'a', kind: 'room-granted', at: T }]), { added: 0, dropped: 1, conflicts: 0 });
  assert.equal(JSON.parse(db.prepare('SELECT pending_handback_json AS p FROM runs').get().p).answer, 'Words');
  assert.deepEqual(marksIn(db), []);
});

test('marks a locked record refused wait in the durable queue and are replayed once; a backup names no table an older release refuses', async t => {
  const { dir, filename } = location(t), mark = { subject: 'a', kind: 'room-asked', n: T, at: T };
  const holder = openMemoryDb(filename), db = openMemoryDb(filename, { waitForLock: false });
  holder.exec('BEGIN IMMEDIATE');
  const refused = createMemoryWriter(db, { spoolDir: dir }).stageMarks([mark]);
  assert.deepEqual([refused.available, refused.spooled], [false, true]);
  holder.exec('ROLLBACK'); holder.close();
  const replay = () => drainSpool(db, dir, (op, payload) => applySpoolOperation(db, op, payload));
  assert.equal(replay().applied, 1); replay();
  assert.deepEqual(marksIn(db), [['a', 'room-asked', T, T, null]]);
  const backupDir = path.join(dir, 'backups');
  await exportBackupJsonl(db, backupDir); db.close();
  for (const name of fs.readdirSync(backupDir)) assert.ok(!fs.readFileSync(path.join(backupDir, name), 'utf8').includes('stage_marks'), name);
  fs.writeFileSync(filename, 'damaged');
  for (const suffix of ['-wal', '-shm']) fs.rmSync(filename + suffix, { force: true });
  await rebuildFromBackup(filename, backupDir);
  const rebuilt = openMemoryDb(filename);
  try { assert.deepEqual([rebuilt.available, hasStageMarks(rebuilt)], [true, true]); } finally { rebuilt.close(); }
});

test('a full disk refuses the new table alone: a record of an older release still opens', t => {
  const { filename } = location(t), old = openMemoryDb(filename);
  old.exec('DROP TABLE stage_marks'); old.close();
  const exec = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (/CREATE TABLE IF NOT EXISTS stage_marks/.test(sql)) throw Object.assign(new Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 });
    return exec.call(this, sql);
  });
  const db = openMemoryDb(filename);
  try { assert.deepEqual([db.available, hasStageMarks(db)], [true, false]); } finally { db.close(); }
});
