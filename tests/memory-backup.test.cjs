const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { timeoutScale } = require('../scripts/wait.mjs');
const { archiveWrite, openMemoryDb, SCHEMA_VERSION, spoolWrite } = require('../electron/features/memory/db.cjs');
const { createMemoryReader, listRunFacts } = require('../electron/features/memory/query.cjs');
const { createMemoryWriter, recordRunFact } = require('../electron/features/memory/write.cjs');
const { createBackupScheduler, exportBackupJsonl, rebuildFromBackup } = require('../electron/features/memory/backup.cjs');

function location(t) {
  const base = fs.realpathSync.native(os.tmpdir()), directory = fs.mkdtempSync(path.join(base, 'agentrix-memory-backup-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), base);
    fs.rmSync(directory, { recursive: true, force: true });
  });
  initMemoryTestGit(directory);
  return { filename: path.join(directory, 'memory.db'), backupDir: path.join(directory, 'backups') };
}

function timeline(writer, id, body) {
  return writer.appendTimeline({ id, kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body });
}

test('successive recovery receipts reuse their private directories and archive each write', t => {
  const dir = path.dirname(location(t).filename);
  const mkdir = t.mock.method(fs, 'mkdirSync');
  for (const seq of [1, 2, 3]) {
    const id = 'write-' + seq;
    const file = spoolWrite(dir, 'appendTimeline', { args: [{ id }] }, id);
    archiveWrite(dir, file, seq);
    const archived = path.join(dir, 'recovery-writes', String(seq).padStart(16, '0') + '-' + path.basename(file));
    assert.equal(JSON.parse(fs.readFileSync(archived, 'utf8')).id, id);
    assert.equal(fs.existsSync(file), false);
  }
  assert.deepEqual(mkdir.mock.calls.map(call => path.basename(call.arguments[0])), ['pending-writes', 'recovery-writes']);
});

function rewriteBackupVersion(file, version, edit = () => {}) {
  const records = fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  records.pop();
  records[0].version = version;
  for (const { table, row } of records.slice(1)) edit(table, row);
  const rows = records.length - 1, body = records.map(record => JSON.stringify(record) + '\n').join('');
  fs.writeFileSync(file, body + JSON.stringify({ rows, sha256: createHash('sha256').update(body).digest('hex') }) + '\n');
  return rows;
}

for (const generation of ['current', 'previous']) test(`the ${generation} v5 text backup restores run facts without a matching run`, async t => {
  const { filename, backupDir } = location(t), db = openMemoryDb(filename);
  const fact = { type: 'intervention', id: 'queued-run', messageId: 'message', at: 12, text: 'A recoverable control' };
  let file;
  try {
    assert.equal(recordRunFact(db, fact).added, 1);
    await exportBackupJsonl(db);
    timeline(createMemoryWriter(db), 'later-generation', 'Recorded after the first snapshot');
    ({ file } = await exportBackupJsonl(db));
  } finally { db.close(); }
  for (const name of ['memory-backup.jsonl', 'memory-backup.1.jsonl']) {
    const [header, ...records] = fs.readFileSync(path.join(backupDir, name), 'utf8').trimEnd().split('\n').map(JSON.parse);
    assert.equal(header.version, 5);
    assert.deepEqual(header.runFacts.map(row => JSON.parse(row.fact_json)), [fact]);
    assert.ok(records.every(row => row.table !== 'run_facts'));
    assert.equal(records.at(-1).rows, records.length - 1);
  }
  if (generation === 'previous') {
    const changed = fs.readFileSync(file, 'utf8').replace('A recoverable control', 'A changed control');
    fs.writeFileSync(file, changed);
  }
  fs.writeFileSync(filename, 'corrupted database');
  const rebuilt = await rebuildFromBackup(filename, backupDir);
  assert.equal(path.basename(rebuilt.usedBackup), generation === 'current' ? 'memory-backup.jsonl' : 'memory-backup.1.jsonl');
  assert.equal(rebuilt.invalidBackups, Number(generation === 'previous'));
  const recovered = openMemoryDb(filename);
  try {
    assert.deepEqual(listRunFacts(recovered, { runId: 'queued-run' }), [fact]);
    assert.equal(recovered.prepare('SELECT count(*) AS n FROM runs').get().n, 0);
  } finally { recovered.close(); }
});

test('a receipt is pruned only after both retained backups include its write', async t => {
  const { filename, backupDir } = location(t), db = openMemoryDb(filename), writer = createMemoryWriter(db);
  const receipts = () => fs.readdirSync(path.join(path.dirname(filename), 'recovery-writes')).sort();
  let latest;
  try {
    timeline(writer, 'first', 'In both snapshots');
    const [first] = receipts();
    await exportBackupJsonl(db);
    assert.deepEqual(receipts(), [first]);
    timeline(writer, 'second', 'In the newest snapshot');
    const [, second] = receipts();
    latest = await exportBackupJsonl(db);
    assert.deepEqual(receipts(), [second]);
    timeline(writer, 'third', 'Committed after the newest snapshot');
    assert.equal(receipts().length, 2);
  } finally { db.close(); }
  fs.writeFileSync(filename, 'corrupted database');
  fs.truncateSync(latest.file, 20);
  const rebuilt = await rebuildFromBackup(filename, backupDir);
  assert.equal(path.basename(rebuilt.usedBackup), 'memory-backup.1.jsonl');
  assert.equal(rebuilt.replayed, 2);
  const restored = openMemoryDb(filename);
  try {
    assert.deepEqual(restored.prepare("SELECT id FROM timeline WHERE kind='owner_ask' ORDER BY seq").all().map(row => row.id), ['first', 'second', 'third']);
  } finally { restored.close(); }
});

test('a stalled snapshot releases its SQLite reader and backup lock on deadline', async t => {
  const { filename, backupDir } = location(t);
  using db = openMemoryDb(filename);
  const writer = createMemoryWriter(db, { spoolDir: null });
  timeline(writer, 'large', 'Evidence '.repeat(40_000));
  const started = Promise.withResolvers(), blocked = Promise.withResolvers();
  const open = fs.promises.open;
  const intercept = t.mock.method(fs.promises, 'open', async (...args) => {
    const fd = await open(...args);
    if (args[1] !== 'wx') return fd;
    return { close: () => fd.close(), sync: () => fd.sync(), writeFile(chunk) {
      started.resolve();
      return blocked.promise.then(() => fd.writeFile(chunk));
    } };
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const saving = exportBackupJsonl(db);
  try {
    await started.promise;
    timeline(writer, 'later', 'A write during the stalled read');
    using checkpoint = new DatabaseSync(filename, { timeout: 0 });
    assert.equal(checkpoint.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 1);
    t.mock.timers.tick(15_000);
    const signal = AbortSignal.timeout(2000 * timeoutScale);
    await assert.rejects(Promise.race([saving, once(signal, 'abort').then(() => assert.fail('Snapshot exceeded its deadline'))]),
      { code: 'memory.backup_timeout' });
    assert.equal(checkpoint.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
    assert.equal(fs.existsSync(path.join(backupDir, 'db-init.lock')), false);
  } finally {
    blocked.resolve();
    await saving.catch(() => {});
    intercept.mock.restore();
  }
  const { file } = await exportBackupJsonl(db);
  assert.match(fs.readFileSync(file, 'utf8'), /A write during the stalled read/);
});

test('an unchanged export leaves both retained backups in place', async t => {
  const { filename, backupDir } = location(t);
  using db = openMemoryDb(filename);
  const writer = createMemoryWriter(db);
  timeline(writer, 'first', 'Older state');
  const { file } = await exportBackupJsonl(db);
  await exportBackupJsonl(db);
  const previous = path.join(backupDir, 'memory-backup.1.jsonl');
  assert.equal(fs.existsSync(previous), false);
  timeline(writer, 'second', 'Newer state');
  const result = await exportBackupJsonl(db);
  const retained = [file, previous].map(snapshot => {
    fs.utimesSync(snapshot, 20, 20);
    return [fs.readFileSync(snapshot, 'utf8'), fs.statSync(snapshot).mtimeMs];
  });
  assert.notEqual(retained[0][0], retained[1][0]);
  assert.deepEqual(await exportBackupJsonl(db), result);
  assert.deepEqual([file, previous].map(snapshot => [fs.readFileSync(snapshot, 'utf8'), fs.statSync(snapshot).mtimeMs]), retained);
});

test('reused recovery sequences move unresolved writes aside without losing them on rebuild', async t => {
  const { filename, backupDir } = location(t), dir = path.dirname(filename);
  const recovery = path.join(dir, 'recovery-writes'), orphaned = path.join(recovery, 'orphaned');
  const run = { run_id: 'unconfirmed-run', task_id: 'later-task' };
  const id = 'unconfirmed-write';
  const pending = spoolWrite(dir, 'createRun', { at: 1, id, args: [run] }, id);
  const evidence = fs.readFileSync(pending);
  archiveWrite(dir, pending, 1);
  const [stale] = fs.readdirSync(recovery);
  const future = spoolWrite(dir, 'planTask', { at: 2, id: 'future', args: [{ title: 'Future write', description: 'No reused sequence' }] }, 'future');
  archiveWrite(dir, future, 300);
  {
    using db = openMemoryDb(filename);
    const writer = createMemoryWriter(db);
    timeline(writer, 'one', 'Write with reused sequence');
    await exportBackupJsonl(db);
    assert.equal(fs.existsSync(path.join(recovery, stale)), true);
    timeline(writer, 'two', 'A second state');
    await exportBackupJsonl(db);
    assert.equal(fs.existsSync(path.join(recovery, stale)), false);
    assert.deepEqual(fs.readFileSync(path.join(orphaned, stale)), evidence);
    assert.ok(fs.readdirSync(recovery).some(name => name.endsWith('-future.json')));
    writer.planTask({ task_id: run.task_id, title: 'Late dependency', description: 'Restores the unresolved run' });
  }
  fs.writeFileSync(filename, 'damaged fixture');
  const rebuilt = await rebuildFromBackup(filename, backupDir);
  assert.equal(rebuilt.pendingFailed, 0);
  using restored = openMemoryDb(filename);
  assert.equal(restored.prepare('SELECT task_id FROM runs WHERE id=?').get(run.run_id).task_id, run.task_id);
  const receipt = restored.prepare('SELECT seq FROM memory_writes WHERE id=?').get(id);
  assert.ok(receipt);
  const archived = path.join(recovery, String(receipt.seq).padStart(16, '0') + '-' + path.basename(pending));
  assert.equal(fs.existsSync(path.join(orphaned, stale)), false);
  await exportBackupJsonl(restored);
  assert.deepEqual(fs.readFileSync(archived), evidence);
  timeline(createMemoryWriter(restored), 'three', 'One more distinct snapshot');
  await exportBackupJsonl(restored);
  assert.equal(fs.existsSync(archived), false);
});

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
  const rows = rewriteBackupVersion(file, 1, (table, row) => {
    if (table === 'checks') delete row.code_fingerprint_inferred;
  });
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

for (const version of [2, 3]) {
  test(`a v${version} JSONL backup restores duplicate active runs and old captured inputs`, async t => {
    const { filename, backupDir } = location(t), db = openMemoryDb(filename);
    let file;
    try {
      db.exec(`
        DROP INDEX idx_runs_active_task;
        INSERT INTO tasks(id,title,description,status,created_by,created_at,updated_at)
          VALUES('task','Example','Task brief','running','orchestrator',1,1);
        INSERT INTO runs(id,task_id,role_type,agent,started_at,brief_text) VALUES
          ('older','task','role','codex',1,'Keep the old brief'),('newest','task','role','codex',2,'Current brief');
        INSERT INTO timeline(id,kind,speaker_kind,body,provenance,occurred_at,recorded_at)
          VALUES('old-prompt','system_notice','unknown','Captured input body','transcript_backfill',1,1);
      `);
      ({ file } = await exportBackupJsonl(db));
    } finally { db.close(); }
    const rows = rewriteBackupVersion(file, version);
    fs.writeFileSync(filename, 'damaged database');
    const result = await rebuildFromBackup(filename, backupDir);
    assert.equal(result.restoredRows, rows);
    assert.equal(result.invalidBackups, 0);
    const rebuilt = openMemoryDb(filename);
    try {
      assert.equal(rebuilt.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      const runs = rebuilt.prepare('SELECT id,ended_at,end_reason FROM runs ORDER BY started_at').all().map(row => ({ ...row }));
      assert.deepEqual(runs, [{ id: 'older', ended_at: 2, end_reason: 'superseded' }, { id: 'newest', ended_at: null, end_reason: null }]);
      assert.equal(rebuilt.prepare("SELECT evidence_ref FROM task_events WHERE id='migration:duplicate-run:older'").get().evidence_ref, 'newest');
      assert.throws(() => rebuilt.exec("UPDATE runs SET ended_at=NULL WHERE id='older'"), /UNIQUE constraint/);
      assert.deepEqual(rebuilt.prepare('PRAGMA foreign_key_check').all(), []);
      const reader = createMemoryReader(rebuilt), [hit] = reader.search({ query: 'captured input', kinds: ['timeline'] }).items;
      assert.equal(reader.getEntry(hit).data.kind, 'session_input');
    } finally { rebuilt.close(); }
  });
}

test('a text backup an older release wrote with keyed memories restores every record and leaves the keyed memories out', async t => {
  const { filename, backupDir } = location(t), db = openMemoryDb(filename);
  const fact = { type: 'intervention', id: 'queued-run', messageId: 'message', at: 12, text: 'A recoverable control' };
  let file;
  try {
    const writer = createMemoryWriter(db);
    timeline(writer, 'owner-ask', 'Keep the release notes short');
    writer.confirmRule({ kind: 'owner', evidence: 'ipc:memory:rule-confirm:backup' }, { title: 'Short notes', body: 'Three lines at most', scope: 'project' });
    assert.equal(recordRunFact(db, fact).added, 1);
    ({ file } = await exportBackupJsonl(db));
  } finally { db.close(); }
  // The header an older release wrote: the same checksum covers its keyed memories.
  const records = fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  records.pop();
  assert.deepEqual(Object.keys(records[0]).sort(), ['format', 'runFacts', 'version']);
  records[0].memoryKeyRevisions = [{ id: 'rev-1', key: 'release-steps', summary: 'How to release', body: 'Tag, then publish', quote: null,
    aliases_json: '[]', actor: 'orchestrator', seat: null, session_id: 'session-1', run_id: null, saved_at: 5 }];
  records[0].memoryKeyEdits = [{ id: 'edit-1', key: 'release-steps', revision: 'rev-1', summary: 'Release steps', replacement: null, edited_at: 6 }];
  const body = records.map(record => JSON.stringify(record) + '\n').join('');
  fs.writeFileSync(file, body + JSON.stringify({ rows: records.length - 1, sha256: createHash('sha256').update(body).digest('hex') }) + '\n');

  fs.writeFileSync(filename, 'damaged database');
  const result = await rebuildFromBackup(filename, backupDir);
  assert.equal(result.invalidBackups, 0);
  const rebuilt = openMemoryDb(filename);
  try {
    const read = createMemoryReader(rebuilt);
    assert.deepEqual(read.listActiveRules([]).map(rule => rule.title), ['Short notes']);
    assert.equal(read.getEntry({ entity_type: 'timeline', entity_id: 'owner-ask' }).data.body, 'Keep the release notes short');
    assert.deepEqual(listRunFacts(rebuilt, { runId: 'queued-run' }), [fact]);
    assert.deepEqual(rebuilt.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'memory_key%'").all(), []);
    assert.deepEqual(read.search({ query: 'release-steps' }).items, []);
    const next = await exportBackupJsonl(rebuilt);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(next.file, 'utf8').split('\n')[0])).sort(), ['format', 'runFacts', 'version']);
  } finally { rebuilt.close(); }
  // A header field of the wrong shape is still an invalid backup, as before.
  records[0].memoryKeyEdits = 'none';
  const broken = records.map(record => JSON.stringify(record) + '\n').join('');
  fs.writeFileSync(file, broken + JSON.stringify({ rows: records.length - 1, sha256: createHash('sha256').update(broken).digest('hex') }) + '\n');
  fs.rmSync(path.join(backupDir, 'memory-backup.1.jsonl'), { force: true });
  fs.writeFileSync(filename, 'damaged database');
  assert.equal((await rebuildFromBackup(filename, backupDir)).invalidBackups, 1);
});

test('a current backup exports and restores an unattributed session input', async t => {
  const { filename, backupDir } = location(t), db = openMemoryDb(filename);
  try {
    createMemoryWriter(db).appendTimeline({ id: 'input', kind: 'session_input', provenance: 'native_event', body: 'Native captured prompt' });
    const { file } = await exportBackupJsonl(db);
    const records = fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    assert.equal(records[0].version, SCHEMA_VERSION);
    assert.equal(records.find(record => record.table === 'timeline').row.kind, 'session_input');
  } finally { db.close(); }
  fs.writeFileSync(filename, 'damaged database');
  const result = await rebuildFromBackup(filename, backupDir);
  assert.equal(result.invalidBackups, 0);
  const rebuilt = openMemoryDb(filename);
  try {
    const read = createMemoryReader(rebuilt), [hit] = read.search({ query: 'captured prompt', kinds: ['timeline'] }).items;
    const { id, kind, speaker_kind } = read.getEntry(hit).data;
    assert.deepEqual({ id, kind, speaker_kind }, { id: 'input', kind: 'session_input', speaker_kind: 'unknown' });
  } finally { rebuilt.close(); }
});

test('rebuilding an earlier backup preserves one Claude queued input and both IDs before the next write', async t => {
  const { filename, backupDir } = location(t), db = openMemoryDb(filename);
  const body = 'Recovered queued input', at = 1_790_000_000_000;
  const kept = 'terminal-in:claude:provider:12345678-1234-4321-8765-000000000001';
  const enqueue = 'terminal-in:claude:provider:queue-operation:' + (at + 50) + ':' + createHash('sha256').update(body).digest('hex').slice(0, 16);
  try {
    const insert = db.prepare(`INSERT INTO timeline(id,kind,speaker_kind,speaker_agent,provider_session_id,turn_id,body,provenance,occurred_at,recorded_at)
      VALUES(?,'session_input','unknown','claude','provider',?,?,'transcript_backfill',?,?)`);
    insert.run(kept, 'opening-prompt', body, at, at);
    insert.run(enqueue, null, body, at + 50, at + 50);
    await exportBackupJsonl(db);
  } finally { db.close(); }
  fs.writeFileSync(filename, 'damaged database');
  assert.equal((await rebuildFromBackup(filename, backupDir)).invalidBackups, 0);
  const opened = openMemoryDb(filename, { readOnly: true });
  try {
    const read = createMemoryReader(opened);
    assert.deepEqual(read.search({ query: body }).items.map(row => row.entity_id), [kept]);
    assert.equal(read.getEntry({ entity_type: 'timeline', entity_id: enqueue }).data.id, kept);
    assert.deepEqual(opened.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { opened.close(); }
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

test('the scheduler picks up receipts written by another process before and after watching', async t => {
  const { filename, backupDir } = location(t), db = openMemoryDb(filename);
  const file = path.join(backupDir, 'memory-backup.jsonl');
  const writeElsewhere = id => execFileSync(process.execPath, ['--no-warnings', '-e', `
    const db = require('./electron/features/memory/db.cjs').openMemoryDb(process.argv[1]);
    const writer = require('./electron/features/memory/write.cjs').createMemoryWriter(db);
    writer.planTask({ title: process.argv[2], description: 'Written outside the desktop' });
    db.close();
  `, filename, id], { cwd: path.join(__dirname, '..'), windowsHide: true, stdio: 'pipe' });
  const scheduler = createBackupScheduler({ getDb: () => db, backupDirOf: () => backupDir, pollMs: 100 });
  t.mock.timers.enable({ apis: ['setInterval'] });
  try {
    timeline(createMemoryWriter(db), 'first', 'Existing snapshot');
    await exportBackupJsonl(db);
    const before = fs.readFileSync(file, 'utf8');
    writeElsewhere('First external task');
    await scheduler.watch('project');
    await scheduler.flushAll();
    const first = fs.readFileSync(file, 'utf8');
    assert.match(first, /First external task/);
    assert.equal(fs.readFileSync(path.join(backupDir, 'memory-backup.1.jsonl'), 'utf8'), before);
    t.mock.timers.tick(100);
    await scheduler.flushAll();
    assert.equal(fs.readFileSync(path.join(backupDir, 'memory-backup.1.jsonl'), 'utf8'), before);
    writeElsewhere('Second external task');
    // An exit can occur before the next watcher tick.
    await scheduler.flushAll();
    assert.match(fs.readFileSync(file, 'utf8'), /Second external task/);
    assert.equal(fs.readFileSync(path.join(backupDir, 'memory-backup.1.jsonl'), 'utf8'), first);
  } finally { scheduler.dispose(); db.close(); }
});

test('rebuilding an old backup also cleans its derived search text', async t => {
  const { filename, backupDir } = location(t), db = openMemoryDb(filename);
  try {
    db.exec(`
      INSERT INTO tasks(id,title,description,status,created_by,origin_source,updated_at)
        VALUES ('old-task','Archived task','unknown','handed_back','legacy','legacy_journal',1);
      INSERT INTO runs(id,task_id,role_type,agent,origin_source) VALUES ('old-run','old-task','test','codex','legacy_journal');
    `);
    await exportBackupJsonl(db);
  } finally { db.close(); }
  fs.writeFileSync(filename, 'damaged database');
  await rebuildFromBackup(filename, backupDir);
  const reopened = openMemoryDb(filename, { readOnly: true });
  try {
    const read = createMemoryReader(reopened);
    assert.deepEqual(read.search({ query: 'unknown' }).items, []);
    const found = read.search({ query: 'archived task' }).items;
    assert.deepEqual(found.map(row => row.entity_id).sort(), ['old-run', 'old-task']);
    assert.ok(found.every(row => row.snippet === ''));
  } finally { reopened.close(); }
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

test('discarding a rebuild leaves queued writes available to the healthy database', async t => {
  const { filename, backupDir } = location(t), db = openMemoryDb(filename);
  try {
    timeline(createMemoryWriter(db), 'existing', 'Existing healthy record');
    await exportBackupJsonl(db);
    const queued = timeline(createMemoryWriter(null, { spoolDir: db.spoolDir }), 'queued', 'Queued before a redundant rebuild');
    assert.equal(queued.spooled, true);
    assert.equal((await rebuildFromBackup(filename, backupDir)).alreadyRecovered, true);
  } finally { db.close(); }
  const opened = openMemoryDb(filename);
  try {
    assert.equal(opened.prepare("SELECT body FROM timeline WHERE id='queued'").get()?.body, 'Queued before a redundant rebuild');
    assert.equal(opened.spoolResult.applied, 1);
  } finally { opened.close(); }
});
