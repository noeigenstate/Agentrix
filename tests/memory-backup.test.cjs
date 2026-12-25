const assert = require('node:assert/strict');
const { execFile, execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { promisify } = require('node:util');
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

const HEADER_FIELD = { run_facts: 'runFacts', team_entries: 'teamEntries', team_entry_anchors: 'teamEntryAnchors', team_entry_events: 'teamEntryEvents' };
const readRecords = file => fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));

function writeRecords(file, records) {
  const body = records.map(record => JSON.stringify(record) + '\n').join('');
  fs.writeFileSync(file, body + JSON.stringify({ rows: records.length - 1, sha256: createHash('sha256').update(body).digest('hex') }) + '\n');
  return records.length - 1;
}

// The layout an older release wrote: no backupVersion, run facts and team memory in the header.
function legacyRecords(file) {
  const [header, ...records] = readRecords(file);
  records.pop();
  delete header.backupVersion;
  const rows = records.filter(record => {
    if (!HEADER_FIELD[record.table]) return true;
    (header[HEADER_FIELD[record.table]] ??= []).push(record.row);
    return false;
  });
  return [header, ...rows];
}

function rewriteBackupVersion(file, version, edit = () => {}) {
  const records = legacyRecords(file);
  records[0].version = version;
  for (const { table, row } of records.slice(1)) edit(table, row);
  return writeRecords(file, records);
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
    const text = fs.readFileSync(path.join(backupDir, name), 'utf8'), [header, ...records] = text.trimEnd().split('\n').map(JSON.parse);
    assert.ok(text.startsWith('{"format":"agentrix.memory-backup","version":5,"backupVersion":2}\n'));
    assert.deepEqual(records.filter(row => row.table === 'run_facts').map(({ row }) => JSON.parse(row.fact_json)), [fact]);
    assert.equal(records.at(-1).rows, records.length - 1);
    assert.equal(header.runFacts, undefined);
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
  // The header an older release wrote: the same checksum covers its run facts and keyed memories.
  const records = legacyRecords(file);
  assert.deepEqual(Object.keys(records[0]).sort(), ['format', 'runFacts', 'version']);
  records[0].memoryKeyRevisions = [{ id: 'rev-1', key: 'release-steps', summary: 'How to release', body: 'Tag, then publish', quote: null,
    aliases_json: '[]', actor: 'orchestrator', seat: null, session_id: 'session-1', run_id: null, saved_at: 5 }];
  records[0].memoryKeyEdits = [{ id: 'edit-1', key: 'release-steps', revision: 'rev-1', summary: 'Release steps', replacement: null, edited_at: 6 }];
  writeRecords(file, records);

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
    assert.deepEqual(JSON.parse(fs.readFileSync(next.file, 'utf8').split('\n')[0]), { format: 'agentrix.memory-backup', version: 5, backupVersion: 2 });
  } finally { rebuilt.close(); }
  // A header field of the wrong shape is still an invalid backup, as before.
  records[0].memoryKeyEdits = 'none';
  writeRecords(file, records);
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

test('a busy rename during replacement preserves the database and backup, clears the marker and permits a retry', async t => {
  const { filename, backupDir } = location(t);
  const db = openMemoryDb(filename);
  timeline(createMemoryWriter(db, { spoolDir: null }), 'saved', 'From backup');
  const { file } = await exportBackupJsonl(db);
  db.close();
  const backup = fs.readFileSync(file), damaged = Buffer.from('damaged database'), rename = fs.renameSync;
  fs.writeFileSync(filename, damaged);
  for (const busy of ['original', 'replacement']) {
    const lock = t.mock.method(fs, 'renameSync', (from, to) => {
      if (busy === 'original' ? from === filename : to === filename && path.basename(from).startsWith('memory.rebuild-')) {
        throw Object.assign(new Error('File in use'), { code: 'EBUSY' });
      }
      return rename(from, to);
    });
    await assert.rejects(rebuildFromBackup(filename, backupDir), { code: 'EBUSY' });
    lock.mock.restore();
    assert.deepEqual([fs.readFileSync(filename), fs.readFileSync(file), fs.existsSync(filename + '.recovering')], [damaged, backup, false]);
  }
  const result = await rebuildFromBackup(filename, backupDir);
  assert.deepEqual([result.usedBackup, fs.readFileSync(result.corruptCopy)], [file, damaged]);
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

function receiptsOf(folder) {
  try { return fs.readdirSync(folder).filter(name => name.endsWith('.json')).sort(); } catch { return []; }
}

// Every export into backupDir fails as on a full disk; writes elsewhere still succeed.
function failExports(t, backupDir) {
  const open = fs.promises.open;
  return t.mock.method(fs.promises, 'open', async (...args) => {
    if (args[1] === 'wx' && String(args[0]).startsWith(backupDir)) throw Object.assign(new Error('Backup disk is full'), { code: 'ENOSPC' });
    return open(...args);
  });
}

test('a large export streams rows in 256 KiB chunks under a header without tables and restores every row', async t => {
  const { filename, backupDir } = location(t), open = fs.promises.open, chunks = [];
  let file, timelineRows;
  {
    using db = openMemoryDb(filename);
    const insert = db.prepare(`INSERT INTO timeline(id,kind,speaker_kind,body,provenance,occurred_at,recorded_at)
      VALUES(?,'owner_ask','owner',?,'ipc_send',?,?)`);
    db.exec('BEGIN');
    for (let index = 0; index < 1500; index++) insert.run('bulk-' + index, 'Bulk evidence ' + index + ' ' + 'x'.repeat(400), index, index);
    db.exec('COMMIT');
    const intercept = t.mock.method(fs.promises, 'open', async (...args) => {
      const fd = await open(...args);
      if (args[1] !== 'wx') return fd;
      return { close: () => fd.close(), sync: () => fd.sync(), writeFile: chunk => { chunks.push(Buffer.byteLength(chunk)); return fd.writeFile(chunk); } };
    });
    ({ file } = await exportBackupJsonl(db));
    intercept.mock.restore();
    timelineRows = db.prepare('SELECT count(*) AS n FROM timeline').get().n;
  }
  assert.ok(chunks.length >= 3);
  assert.ok(chunks.slice(0, -1).every(size => size >= 256 * 1024 && size < 257 * 1024));
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  assert.equal(lines[0], '{"format":"agentrix.memory-backup","version":5,"backupVersion":2}');
  const trailer = JSON.parse(lines.at(-2));
  assert.equal(trailer.rows, lines.length - 3);
  assert.equal(trailer.sha256, createHash('sha256').update(lines.slice(0, -2).join('\n') + '\n').digest('hex'));
  fs.writeFileSync(filename, 'damaged database');
  const rebuilt = await rebuildFromBackup(filename, backupDir);
  assert.deepEqual([rebuilt.restoredRows, rebuilt.invalidBackups], [trailer.rows, 0]);
  using restored = openMemoryDb(filename, { readOnly: true });
  assert.equal(restored.prepare("SELECT count(*) AS n FROM timeline WHERE provenance<>'system_recovery'").get().n, timelineRows);
});

test('a layout 2 backup with header tables, an unknown layout, an older version, data after the trailer or no final newline is invalid', async t => {
  const { filename, backupDir } = location(t);
  let file;
  {
    using db = openMemoryDb(filename);
    assert.equal(recordRunFact(db, { type: 'intervention', id: 'run', messageId: 'message', at: 1, text: 'Control' }).added, 1);
    ({ file } = await exportBackupJsonl(db));
  }
  const records = readRecords(file).slice(0, -1);
  const text = fs.readFileSync(file, 'utf8');
  const cases = [
    () => writeRecords(file, [{ ...records[0], runFacts: [] }, ...records.slice(1)]),
    () => writeRecords(file, [{ ...records[0], backupVersion: 3 }, ...records.slice(1)]),
    () => writeRecords(file, [{ ...records[0], version: 4 }, ...records.slice(1)]),
    () => writeRecords(file, [{ format: records[0].format, version: 5 }, ...records.slice(1)]),
    () => fs.writeFileSync(file, text + '{}\n'),
    () => fs.writeFileSync(file, text.slice(0, -1)),
  ];
  for (const rewrite of cases) {
    rewrite();
    fs.writeFileSync(filename, 'damaged database');
    const result = await rebuildFromBackup(filename, backupDir);
    assert.deepEqual([result.invalidBackups, result.restoredRows], [1, 0]);
  }
});

test('a failed export prunes receipts both backups hold, past the soft limit copies the current backup over the older one, and degrades without it', async t => {
  const { filename, backupDir } = location(t), recovery = path.join(path.dirname(filename), 'recovery-writes');
  const current = path.join(backupDir, 'memory-backup.jsonl'), previous = path.join(backupDir, 'memory-backup.1.jsonl');
  using db = openMemoryDb(filename);
  const writer = createMemoryWriter(db), soft = { recoveryBudget: { softMaxFiles: 1 } };
  const write = id => { const before = receiptsOf(recovery); timeline(writer, id, 'Evidence ' + id); return receiptsOf(recovery).find(name => !before.includes(name)); };
  const failing = async budget => {
    const mock = failExports(t, backupDir);
    try { await assert.rejects(exportBackupJsonl(db, backupDir, budget), { code: 'ENOSPC' }); } finally { mock.mock.restore(); }
  };
  write('one');
  await exportBackupJsonl(db, backupDir, { pruneRecovery: false });
  write('two');
  await exportBackupJsonl(db, backupDir, { pruneRecovery: false, refreshPrevious: true });
  const three = write('three');
  await failing({});
  assert.deepEqual(receiptsOf(recovery), [three]);

  await exportBackupJsonl(db, backupDir, { pruneRecovery: false });
  const four = write('four');
  await failing(soft);
  assert.deepEqual(receiptsOf(recovery), [four]);
  assert.equal(fs.readFileSync(previous, 'utf8'), fs.readFileSync(current, 'utf8'));

  write('five');
  await exportBackupJsonl(db, backupDir, { pruneRecovery: false });
  const six = write('six'), older = fs.readFileSync(previous, 'utf8');
  t.mock.method(fs.promises, 'copyFile', async () => { throw Object.assign(new Error('Read-only backup folder'), { code: 'EACCES' }); });
  await failing(soft);
  assert.deepEqual(receiptsOf(recovery), [six]);
  assert.equal(fs.readFileSync(previous, 'utf8'), older);
});

test('past the hard limit a failed export deletes the oldest receipts to the low water mark, keeps the newest, and a rebuild reports the eviction', async t => {
  const { filename, backupDir } = location(t), dir = path.dirname(filename), recovery = path.join(dir, 'recovery-writes');
  const quarantined = path.join(dir, 'quarantined-writes'), stateFile = path.join(recovery, '.retention-state');
  fs.mkdirSync(quarantined);
  for (let index = 0; index < 3; index++) fs.writeFileSync(path.join(quarantined, String(index).padStart(16, '0') + '-kept.json'), '{}');
  const db = openMemoryDb(filename), writer = createMemoryWriter(db);
  for (let index = 0; index < 8; index++) timeline(writer, 'write-' + index, 'Evidence ' + index);
  const all = receiptsOf(recovery), seqOf = name => Number(name.slice(0, 16));
  const failing = failExports(t, backupDir);
  const evict = recoveryBudget => assert.rejects(exportBackupJsonl(db, backupDir, { recoveryBudget }), { code: 'ENOSPC' });
  try {
    await evict({ hardMaxFiles: 5, lowWaterFiles: 3, minRetainedFiles: 2 });
    assert.deepEqual(receiptsOf(recovery), all.slice(-3));
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.deepEqual({ ...state, lastEvictedAt: typeof state.lastEvictedAt },
      { version: 1, evictedCount: all.length - 3, evictedUpToSeq: seqOf(all.at(-4)), lastEvictedAt: 'number', reason: 'backup_failure_budget' });
    await evict({ hardMaxFiles: 1, lowWaterFiles: 0, minRetainedFiles: 2 });
    assert.deepEqual(receiptsOf(recovery), all.slice(-2));
    await evict({ hardMaxBytes: 1, lowWaterBytes: 0, minRetainedFiles: 0 });
    assert.deepEqual(receiptsOf(recovery), all.slice(-1));
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).evictedCount, all.length - 1);
    assert.equal(receiptsOf(quarantined).length, 3);
  } finally { failing.mock.restore(); db.close(); }
  fs.writeFileSync(filename, 'damaged database');
  const rebuilt = await rebuildFromBackup(filename, backupDir);
  assert.equal(rebuilt.evictedRecoveryWrites, all.length - 1);
  using restored = openMemoryDb(filename);
  const notice = restored.prepare("SELECT metadata_json FROM timeline WHERE provenance='system_recovery'").get();
  assert.equal(JSON.parse(notice.metadata_json).evictedRecoveryWrites, all.length - 1);
  await exportBackupJsonl(restored);
  assert.equal(fs.existsSync(stateFile), false);
});

test('a second rebuild before the rebuilt database is exported still reports the evicted writes', async t => {
  const { filename, backupDir } = location(t), recovery = path.join(path.dirname(filename), 'recovery-writes');
  const db = openMemoryDb(filename), writer = createMemoryWriter(db);
  for (let index = 1; index <= 2; index++) timeline(writer, 'write-' + index, 'Evidence ' + index);
  await exportBackupJsonl(db, backupDir, { refreshPrevious: true });
  for (let index = 3; index <= 10; index++) timeline(writer, 'write-' + index, 'Evidence ' + index);
  const failing = failExports(t, backupDir);
  try {
    await assert.rejects(exportBackupJsonl(db, backupDir, { recoveryBudget: { hardMaxFiles: 2, lowWaterFiles: 2, minRetainedFiles: 2 } }), { code: 'ENOSPC' });
  } finally { failing.mock.restore(); db.close(); }
  assert.equal(receiptsOf(recovery).length, 2);
  const rebuildDamaged = async () => {
    fs.writeFileSync(filename, 'damaged database');
    const rebuilt = await rebuildFromBackup(filename, backupDir);
    using restored = openMemoryDb(filename);
    const rows = restored.prepare("SELECT count(*) AS n FROM timeline WHERE kind='owner_ask'").get().n;
    const notices = restored.prepare("SELECT metadata_json FROM timeline WHERE provenance='system_recovery'").all();
    return [rows, rebuilt.evictedRecoveryWrites, JSON.parse(notices.at(-1).metadata_json).evictedRecoveryWrites];
  };
  assert.deepEqual(await rebuildDamaged(), [4, 6, 6]);
  assert.deepEqual(await rebuildDamaged(), [4, 6, 6]);
});

test('the orphaned receipts have their own hard limit and keep their newest', async t => {
  const { filename, backupDir } = location(t), recovery = path.join(path.dirname(filename), 'recovery-writes');
  const orphaned = path.join(recovery, 'orphaned');
  using db = openMemoryDb(filename);
  const writer = createMemoryWriter(db);
  for (let index = 0; index < 4; index++) timeline(writer, 'write-' + index, 'Evidence ' + index);
  const moved = receiptsOf(recovery).slice(-4);
  fs.mkdirSync(orphaned);
  for (const name of moved) fs.renameSync(path.join(recovery, name), path.join(orphaned, name));
  const kept = receiptsOf(recovery), failing = failExports(t, backupDir);
  try {
    await assert.rejects(exportBackupJsonl(db, backupDir, { recoveryBudget: { orphanedHardMaxFiles: 2, orphanedLowWaterFiles: 1, minRetainedFiles: 1 } }));
  } finally { failing.mock.restore(); }
  assert.deepEqual([receiptsOf(orphaned), receiptsOf(recovery)], [moved.slice(-1), kept]);
});

test('a backup folder that cannot be locked still bounds the receipts under the recovery lock, from an export and from the scheduler', async t => {
  const { filename, backupDir } = location(t), recovery = path.join(path.dirname(filename), 'recovery-writes');
  const recoveryBudget = { hardMaxFiles: 4, lowWaterFiles: 2, minRetainedFiles: 2 };
  using db = openMemoryDb(filename);
  const writer = createMemoryWriter(db), writeTen = from => { for (let index = from; index < from + 10; index++) timeline(writer, 'write-' + index, 'Evidence ' + index); };
  fs.rmSync(backupDir, { recursive: true, force: true });
  fs.writeFileSync(backupDir, 'a file in place of the backup folder');
  writeTen(0);
  const newest = receiptsOf(recovery).slice(-2);
  await assert.rejects(exportBackupJsonl(db, backupDir, { recoveryBudget }), { code: 'EEXIST' });
  assert.deepEqual(receiptsOf(recovery), newest);
  assert.ok(fs.existsSync(path.join(recovery, '.retention-state')));

  const errors = [];
  const scheduler = createBackupScheduler({ getDb: () => db, backupDirOf: () => backupDir, onError: (_id, error) => errors.push(error.code), recoveryBudget });
  t.after(() => scheduler.dispose());
  writeTen(10);
  scheduler.markDirty('project');
  await scheduler.flushAll();
  assert.deepEqual([receiptsOf(recovery).length, errors], [2, ['EEXIST']]);
  writeTen(20);
  const latest = receiptsOf(recovery).slice(-2);
  scheduler.markDirty('project');
  for (let wait = 0; receiptsOf(recovery).length > 2 && wait < 200; wait++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual([receiptsOf(recovery), errors], [latest, ['EEXIST']]);
});

test('the scheduler backs off after each failed export, flushes at once on exit, and bounds receipts once per debounce period meanwhile', async t => {
  // The clock stands still and every timer the scheduler arms is captured, so each wait is read from the timer itself.
  t.mock.timers.enable({ apis: ['Date'] });
  let armed, trimmed, failures = 0, trims = 0;
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    const handle = { fn, ms, unref() {} };
    if (ms !== 7) armed?.(handle);
    return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', () => {});
  const scheduler = createBackupScheduler({
    getDb: () => ({ available: false }), onError: () => { failures++; },
    backupDirOf: () => { trims++; trimmed(); return null; }, debounceMs: 100, maxDelayMs: 1000, maxBackoffMs: 300,
  });
  t.after(() => scheduler.dispose());
  const nextTimer = () => new Promise(resolve => { armed = resolve; });
  let timer = nextTimer();
  scheduler.markDirty('project');
  let handle = await timer;
  const waits = [handle.ms];
  for (let index = 0; index < 4; index++) {
    timer = nextTimer();
    handle.fn();
    handle = await timer;
    waits.push(handle.ms);
  }
  assert.deepEqual([waits, failures], [[100, 100, 200, 300, 300], 4]);
  const trim = new Promise(resolve => { trimmed = resolve; });
  for (let index = 0; index < 3; index++) scheduler.markDirty('project');
  await trim;
  assert.equal(trims, 1);
  await scheduler.flushAll(7);
  assert.equal(failures, 5);
});

// A trim that cannot lock the backup folder: the same database and recovery folder, with a file in place of the backup folder.
function degradedTrim(db, dir, recoveryBudget) {
  const blocked = path.join(dir, 'unlockable-backups');
  if (!fs.existsSync(blocked)) fs.writeFileSync(blocked, 'a file in place of the backup folder');
  const handle = { dbPath: db.dbPath, spoolDir: db.spoolDir, backupDir: blocked };
  return assert.rejects(exportBackupJsonl(handle, blocked, { recoveryBudget }), { code: 'EEXIST' });
}

const evictToTwo = { hardMaxFiles: 4, lowWaterFiles: 2, minRetainedFiles: 2 };

test('a trim that evicts writes newer than a concurrent export keeps its record, and a rebuild reports it', async t => {
  const { filename, backupDir } = location(t), dir = path.dirname(filename);
  const db = openMemoryDb(filename), writer = createMemoryWriter(db), rename = fs.promises.rename;
  for (let index = 0; index < 20; index++) timeline(writer, 'write-' + index, 'Evidence ' + index);
  let raced = false;
  t.mock.method(fs.promises, 'rename', async (from, to) => {
    if (!raced && path.basename(to) === 'memory-backup.jsonl') {
      raced = true;
      for (let index = 20; index < 30; index++) timeline(writer, 'write-' + index, 'Evidence ' + index);
      await degradedTrim(db, dir, evictToTwo);
    }
    return rename(from, to);
  });
  try { await exportBackupJsonl(db); } finally { db.close(); }
  t.mock.restoreAll();
  fs.writeFileSync(filename, 'damaged database');
  const rebuilt = await rebuildFromBackup(filename, backupDir);
  using restored = openMemoryDb(filename);
  const rows = restored.prepare("SELECT count(*) AS n FROM timeline WHERE kind='owner_ask'").get().n;
  assert.deepEqual([rebuilt.evictedRecoveryWrites, rows], [28, 22]);
});

test('an export waits for a running trim before it clears the eviction record its snapshot covers', async t => {
  const { filename } = location(t), dir = path.dirname(filename), recovery = path.join(dir, 'recovery-writes');
  using db = openMemoryDb(filename);
  const writer = createMemoryWriter(db);
  for (let index = 0; index < 20; index++) timeline(writer, 'write-' + index, 'Evidence ' + index);
  const evicting = Promise.withResolvers(), resume = Promise.withResolvers();
  const { unlink, rm } = fs.promises, mkdirSync = fs.mkdirSync;
  let exporting = false;
  t.mock.method(fs.promises, 'unlink', async file => { evicting.resolve(); await resume.promise; return unlink(file); });
  // The trim goes on once the export clears the record unlocked or asks for the recovery lock the trim holds.
  t.mock.method(fs.promises, 'rm', async (file, options) => {
    await rm(file, options);
    if (path.basename(file) === '.retention-state') resume.resolve();
  });
  t.mock.method(fs, 'mkdirSync', (folder, ...rest) => {
    if (exporting && path.basename(path.dirname(folder)) === 'recovery-writes' && path.basename(folder).startsWith('db-init.lock.')) resume.resolve();
    return mkdirSync(folder, ...rest);
  });
  const trim = degradedTrim(db, dir, evictToTwo);
  await evicting.promise;
  exporting = true;
  await exportBackupJsonl(db);
  await trim;
  assert.deepEqual([receiptsOf(recovery).length, fs.existsSync(path.join(recovery, '.retention-state'))], [2, false]);
});

test('a trim treats an unreadable backup as none and still evicts past the hard limit', async t => {
  const { filename, backupDir } = location(t), recovery = path.join(path.dirname(filename), 'recovery-writes');
  using db = openMemoryDb(filename);
  const writer = createMemoryWriter(db);
  fs.mkdirSync(path.join(backupDir, 'memory-backup.jsonl'), { recursive: true });
  for (let index = 0; index < 10; index++) timeline(writer, 'write-' + index, 'Evidence ' + index);
  const newest = receiptsOf(recovery).slice(-2);
  await assert.rejects(exportBackupJsonl(db, backupDir, { recoveryBudget: evictToTwo }), { code: 'EISDIR' });
  assert.deepEqual(receiptsOf(recovery), newest);
});

test('older v5 backups missing incremental run and team-memory columns restore with defaults while unknown or required gaps still fail', async t => {
  const { filename, backupDir } = location(t);
  let file;
  {
    using db = openMemoryDb(filename);
    const writer = createMemoryWriter(db, { spoolDir: null });
    const { task_id: taskId } = writer.planTask({ title: 'Restore older v5', description: 'Backup compat fixture' });
    const { run_id: runId } = writer.createRun({ task_id: taskId, seat: 'backend', agent: 'codex', helper_pid: process.pid });
    writer.finalizeRun({ run_id: runId, reason: 'exit', answer_text: 'Done' });
    writer.proposeEntry({ kind: 'orchestrator', agent: 'claude', model: 'opus' }, {
      kind: 'decision', title: 'Keep v5 compat', statement: 'Fill omitted incremental columns', reason: 'Prevent empty rebuild',
      anchors: [{ type: 'file', ref: 'electron/features/memory/backup.cjs' }],
    });
    ({ file } = await exportBackupJsonl(db, backupDir));
  }
  const baseRecords = readRecords(file);
  baseRecords.pop();
  for (const mode of ['legacy-v5-header', 'layout2-all-missing', 'layout2-missing-helper-pid']) {
    const records = mode === 'legacy-v5-header' ? legacyRecords(file) : structuredClone(baseRecords);
    const stripRow = (table, row) => {
      if (table === 'runs') {
        const omit = mode === 'layout2-missing-helper-pid'
          ? ['helper_pid'] : ['lead_id', 'end_detail', 'pending_handback_json', 'stopped_by', 'helper_pid'];
        for (const col of omit) delete row[col];
      } else if (table === 'team_entry_anchors') delete row.origin;
      else if (table === 'team_entry_events') delete row.note;
    };
    if (mode === 'legacy-v5-header') {
      for (const row of records[0].teamEntryAnchors ?? []) stripRow('team_entry_anchors', row);
      for (const row of records[0].teamEntryEvents ?? []) stripRow('team_entry_events', row);
    }
    for (const { table, row } of records.slice(1)) stripRow(table, row);
    writeRecords(file, records);
    fs.rmSync(path.join(backupDir, 'memory-backup.1.jsonl'), { force: true });
    fs.writeFileSync(filename, 'corrupted database');
    const rebuilt = await rebuildFromBackup(filename, backupDir);
    assert.equal(rebuilt.invalidBackups, 0, mode);
    assert.ok(rebuilt.restoredRows > 0, mode);
    using restored = openMemoryDb(filename);
    const run = restored.prepare('SELECT lead_id, end_detail, pending_handback_json, stopped_by, helper_pid FROM runs').get();
    assert.deepEqual({ ...run }, { lead_id: null, end_detail: null, pending_handback_json: null, stopped_by: null, helper_pid: null }, mode);
    assert.equal(restored.prepare('SELECT origin FROM team_entry_anchors').get().origin, 'proposal', mode);
    assert.equal(restored.prepare('SELECT note FROM team_entry_events').get().note, null, mode);
    assert.deepEqual(restored.prepare('PRAGMA foreign_key_check').all(), [], mode);
  }
  // A missing required column or an unknown extra column is still rejected as an invalid backup.
  for (const corrupt of [row => { delete row.agent; }, row => { row.unknown_column = 'bad'; }]) {
    const records = structuredClone(baseRecords);
    corrupt(records.find(record => record.table === 'runs').row);
    writeRecords(file, records);
    fs.writeFileSync(filename, 'corrupted database');
    assert.equal((await rebuildFromBackup(filename, backupDir)).invalidBackups, 1);
  }
});

const generations = backupDir => ['memory-backup.jsonl', 'memory-backup.1.jsonl'].map(name => {
  const file = path.join(backupDir, name);
  return { file, text: fs.readFileSync(file, 'utf8'), ino: fs.statSync(file, { bigint: true }).ino };
});
const temporaries = backupDir => fs.readdirSync(backupDir).filter(name => name.includes('.tmp'));
const askIds = db => db.prepare("SELECT id FROM timeline WHERE kind='owner_ask' ORDER BY id").all().map(row => row.id);

test('an export keeps the previous backup as a link and writes only its own snapshot, and a refreshed one is a separate copy', async t => {
  const { filename, backupDir } = location(t);
  using db = openMemoryDb(filename);
  const writer = createMemoryWriter(db), copy = t.mock.method(fs.promises, 'copyFile');
  timeline(writer, 'first', 'Older state');
  const { file } = await exportBackupJsonl(db);
  let kept = { text: fs.readFileSync(file, 'utf8'), ino: fs.statSync(file, { bigint: true }).ino };
  for (const id of ['second', 'third']) {
    timeline(writer, id, 'Newer state');
    await exportBackupJsonl(db);
    const [current, previous] = generations(backupDir);
    assert.deepEqual([previous.text, previous.ino], [kept.text, kept.ino]);
    assert.notEqual(current.ino, previous.ino);
    kept = current;
  }
  assert.equal(copy.mock.callCount(), 0);
  await exportBackupJsonl(db, backupDir, { refreshPrevious: true });
  const [current, previous] = generations(backupDir);
  assert.equal(previous.text, current.text);
  assert.notEqual(previous.ino, current.ino);
  assert.deepEqual(temporaries(backupDir), []);
});

test('where the backup folder refuses links the previous backup is copied', async t => {
  const { filename, backupDir } = location(t);
  using db = openMemoryDb(filename);
  const writer = createMemoryWriter(db);
  timeline(writer, 'first', 'Older state');
  await exportBackupJsonl(db);
  for (const code of ['EPERM', 'ENOTSUP', 'EEXIST', 'EBUSY']) {
    const kept = fs.readFileSync(path.join(backupDir, 'memory-backup.jsonl'), 'utf8');
    const link = t.mock.method(fs.promises, 'link', async () => { throw Object.assign(new Error('No links here'), { code }); });
    timeline(writer, code, 'Newer state');
    await exportBackupJsonl(db);
    link.mock.restore();
    assert.equal(link.mock.callCount(), 1);
    assert.equal(generations(backupDir)[1].text, kept);
    assert.deepEqual(temporaries(backupDir), []);
  }
});

// Kills the exporting process right before or after one file operation, named by the end of a path it takes.
const CRASHING_EXPORT = `
const fsp = require('node:fs/promises');
const [dbModule, backupModule, filename, when, name, target] = process.argv.slice(1);
const original = fsp[name];
if (name === 'copyFile') fsp.link = async () => { throw Object.assign(new Error('No links here'), { code: 'EPERM' }); };
fsp[name] = async (...args) => {
  if (!args.slice(0, 2).some(value => String(value).endsWith(target))) return original(...args);
  if (when === 'after') await original(...args);
  process.kill(process.pid, 'SIGKILL');
  return new Promise(() => {});
};
require(backupModule).exportBackupJsonl(require(dbModule).openMemoryDb(filename));`;
const DB_MODULE = require.resolve('../electron/features/memory/db.cjs'), BACKUP_MODULE = require.resolve('../electron/features/memory/backup.cjs');

for (const [when, name, target, moved] of [
  ['after', 'open', '.tmp', 0],
  ['before', 'link', '.previous', 0],
  ['after', 'link', '.previous', 0],
  ['after', 'copyFile', '.previous', 0],
  ['after', 'rename', 'memory-backup.1.jsonl', 1],
  ['after', 'rename', 'memory-backup.jsonl', 2],
]) {
  test(`an export killed ${when} ${name} of ${target} leaves a whole backup that restores, and the next export keeps it`, async t => {
    const { filename, backupDir } = location(t);
    using db = openMemoryDb(filename);
    const writer = createMemoryWriter(db);
    timeline(writer, 'a', 'Oldest state');
    await exportBackupJsonl(db);
    timeline(writer, 'b', 'Older state');
    await exportBackupJsonl(db);
    const [before, oldest] = generations(backupDir);
    timeline(writer, 'c', 'Newer state');
    const child = spawnSync(process.execPath, ['-e', CRASHING_EXPORT, DB_MODULE, BACKUP_MODULE, filename, when, name, target], { windowsHide: true, encoding: 'utf8' });
    assert.ok(child.signal === 'SIGKILL' || child.status === 1, child.stderr);
    assert.equal(child.stderr, '');

    const [current, previous] = generations(backupDir);
    assert.equal(previous.text, moved ? before.text : oldest.text);
    if (moved < 2) assert.equal(current.text, before.text);
    else assert.ok(current.text.includes('Newer state'));
    assert.equal(temporaries(backupDir).length > 0, moved < 2);

    const restored = path.join(path.dirname(filename), 'restored.db');
    const rebuilt = await rebuildFromBackup(restored, backupDir);
    assert.deepEqual([path.basename(rebuilt.usedBackup), rebuilt.invalidBackups], ['memory-backup.jsonl', 0]);
    { using copy = openMemoryDb(restored); assert.deepEqual(askIds(copy), ['a', 'b', 'c']); }
    assert.deepEqual(temporaries(backupDir), []);
    assert.deepEqual(generations(backupDir).map(item => item.text), [current.text, previous.text]);

    timeline(writer, 'd', 'Newest state');
    await exportBackupJsonl(db);
    const next = generations(backupDir);
    assert.equal(next[1].text, current.text);
    assert.notEqual(next[0].ino, next[1].ino);
    assert.deepEqual(temporaries(backupDir), []);
  });
}

test('two processes exporting at once leave two whole backups and no temporary file', async t => {
  const { filename, backupDir } = location(t);
  openMemoryDb(filename).close();
  const program = `
const [dbModule, writerModule, backupModule, filename, name] = process.argv.slice(1);
const db = require(dbModule).openMemoryDb(filename), writer = require(writerModule).createMemoryWriter(db);
(async () => {
  for (let n = 0; n < 8; n++) {
    writer.appendTimeline({ id: name + n, kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: name + n });
    await require(backupModule).exportBackupJsonl(db);
  }
  db.close();
})();`;
  const writerModule = require.resolve('../electron/features/memory/write.cjs');
  await Promise.all(['left', 'right'].map(name =>
    promisify(execFile)(process.execPath, ['-e', program, DB_MODULE, writerModule, BACKUP_MODULE, filename, name], { windowsHide: true })));
  const [current, previous] = generations(backupDir);
  assert.notEqual(current.ino, previous.ino);
  assert.deepEqual(temporaries(backupDir), []);
  for (const { file } of [current, previous]) {
    const restored = path.join(path.dirname(filename), path.basename(file) + '.db');
    const rebuilt = await rebuildFromBackup(restored, backupDir);
    assert.deepEqual([rebuilt.usedBackup, rebuilt.invalidBackups], [file, 0]);
    using copy = openMemoryDb(restored);
    assert.equal(askIds(copy).length, 16);
    fs.rmSync(current.file, { force: true });
  }
});
