const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryReader } = require('../electron/features/memory/query.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { createBackupScheduler, exportBackupJsonl, rebuildFromBackup } = require('../electron/features/memory/backup.cjs');

function location(t) {
  const base = fs.realpathSync(os.tmpdir()), directory = fs.mkdtempSync(path.join(base, 'agentrix-memory-backup-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), base);
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { filename: path.join(directory, 'memory.db'), backupDir: path.join(directory, 'backups') };
}

function timeline(writer, id, body) {
  return writer.appendTimeline({ id, kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body });
}

test('corrupt databases rebuild from the previous backup plus committed and pending writes', async t => {
  const { filename, backupDir } = location(t);
  const db = openMemoryDb(filename), writer = createMemoryWriter(db);
  timeline(writer, 'first', '保留的最早记录');
  const one = await exportBackupJsonl(db, backupDir);
  assert.ok(one.rows > 0);
  timeline(writer, 'second', '第二次保存');
  await exportBackupJsonl(db, backupDir);
  const task = writer.planTask({ title: '以后写入的任务', description: 'Added after the second backup' });
  const bug = writer.reportBug({ kind: 'orchestrator' }, { title: 'File misses an update', description: 'Evidence from the reproduction', files: ['src/sample.cjs'] });
  writer.updateBug({ kind: 'orchestrator' }, { ...bug, status: 'fixed', protection_commands: ['node --test sample'] });
  const role = writer.createRun({ ...task, seat: 'developer/core', agent: 'codex' });
  writer.confirmRun(role.run_id, { observed_model: 'observed-model' });
  writer.finalizeRun({ ...role, reason: 'exit', checks: [{ id: 'after-backup-fail', command: 'node --test sample', status: 'fail' }] });
  db.close();
  const damaged = Buffer.from('not a SQLite file');
  fs.writeFileSync(filename, damaged);
  fs.truncateSync(one.file, 40);
  const badDb = openMemoryDb(filename, { quickCheck: true });
  assert.equal(badDb.available, false);
  assert.equal(badDb.reason, 'memory_db_corrupt');
  assert.equal(timeline(createMemoryWriter(badDb), 'buffered', '可补回的待写记录').spooled, true);
  const recovered = await rebuildFromBackup(filename, backupDir);
  assert.equal(recovered.restoredRows, one.rows);
  assert.equal(recovered.invalidBackups, 1);
  assert.equal(path.basename(recovered.usedBackup), 'memory-backup.1.jsonl');
  assert.equal(recovered.pendingFailed, 0);
  assert.ok(recovered.replayed >= 8);
  assert.deepEqual(fs.readFileSync(recovered.corruptCopy), damaged);
  const opened = openMemoryDb(filename, { quickCheck: true });
  try {
    const reader = createMemoryReader(opened);
    assert.equal(opened.available, true);
    assert.deepEqual(opened.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(reader.search({ query: '最早记录' }).items[0].entity_id, 'first');
    assert.equal(reader.search({ query: '第二次' }).items[0].entity_id, 'second');
    assert.equal(reader.search({ query: '待写记录' }).items[0].entity_id, 'buffered');
    assert.equal(reader.search({ query: '以后写入' }).items[0].task_id, task.task_id);
    const [regression] = reader.getEntry({ entity_type: 'bug', entity_id: bug.bug_id }).data.regressions;
    assert.equal(regression.check_id, 'after-backup-fail');
    assert.equal(regression.run_id, role.run_id);
    assert.equal(regression.model, 'observed-model');
    assert.equal(opened.prepare("SELECT count(*) AS n FROM timeline WHERE provenance='system_recovery'").get().n, 1);
  } finally { opened.close(); }
});

test('a version 1 JSONL backup restores old checks without changing their code fingerprint', async t => {
  const { filename, backupDir } = location(t), db = openMemoryDb(filename);
  let file;
  try {
    createMemoryWriter(db, { spoolDir: null }).recordChecks([{ id: 'v1-check', command: 'test', status: 'fail', code_fingerprint: 'v1-state' }]);
    ({ file } = await exportBackupJsonl(db, backupDir));
  } finally { db.close(); }
  const records = fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  const { rows } = records.pop();
  records[0].version = 1;
  for (const { table, row } of records) if (table === 'checks') delete row.code_fingerprint_inferred;
  const body = records.map(record => JSON.stringify(record) + '\n').join('');
  fs.writeFileSync(file, body + JSON.stringify({ rows, sha256: createHash('sha256').update(body).digest('hex') }) + '\n');
  fs.writeFileSync(filename, 'broken database');
  const rebuilt = await rebuildFromBackup(filename, backupDir);
  assert.equal(rebuilt.restoredRows, rows);
  const modern = openMemoryDb(filename);
  try {
    const check = createMemoryReader(modern).findCheckResult({ command: 'test', code_fingerprint: 'v1-state' });
    assert.equal(check.id, 'v1-check');
    assert.equal(check.code_fingerprint_inferred, 0);
  } finally { modern.close(); }
});

test('scheduled snapshots rotate and a healthy database stays in place', async t => {
  const { filename, backupDir } = location(t);
  const db = openMemoryDb(filename);
  try {
    const writer = createMemoryWriter(db);
    timeline(writer, 'one', 'Earlier event');
    const scheduler = createBackupScheduler({ getDb: () => db, backupDirOf: () => backupDir });
    scheduler.markDirty('project');
    await scheduler.flushAll(1500);
    const file = path.join(backupDir, 'memory-backup.jsonl');
    const first = fs.readFileSync(file, 'utf8');
    assert.match(first, /Earlier event/);
    timeline(writer, 'two', 'Later event');
    scheduler.markDirty('project');
    await scheduler.flushAll(1500);
    const second = fs.readFileSync(file, 'utf8');
    assert.match(second, /Later event/);
    assert.equal(fs.readFileSync(path.join(backupDir, 'memory-backup.1.jsonl'), 'utf8'), first);
    scheduler.dispose();
    const healthy = await rebuildFromBackup(filename, backupDir);
    assert.equal(healthy.alreadyRecovered, true);
    assert.equal(healthy.corruptCopy, null);
    assert.equal(db.prepare('SELECT count(*) AS n FROM timeline').get().n, 2);
  } finally { db.close(); }
});

test('an interrupted rebuild resumes from backup without creating an empty database', async t => {
  const { filename, backupDir } = location(t);
  const database = openMemoryDb(filename);
  timeline(createMemoryWriter(database), 'before-interruption', 'Saved before rebuild');
  await exportBackupJsonl(database);
  database.close();
  fs.writeFileSync(filename + '.recovering', 'Recovering\n');
  fs.renameSync(filename, path.join(backupDir, 'corrupt-interrupted.db'));
  const interrupted = openMemoryDb(filename);
  assert.equal(interrupted.reason, 'memory_db_corrupt');
  assert.equal(fs.existsSync(filename), false);
  const result = await rebuildFromBackup(filename, backupDir);
  assert.ok(result.restoredRows > 0);
  const reopened = openMemoryDb(filename, { quickCheck: true });
  try {
    assert.equal(createMemoryReader(reopened).getEntry({ entity_type: 'timeline', entity_id: 'before-interruption' }).data.body, 'Saved before rebuild');
    assert.equal(fs.existsSync(filename + '.recovering'), false);
  } finally { reopened.close(); }
});
