const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { promisify } = require('node:util');
require('./fixtures/team-isolation.cjs');
const { assertLatency } = require('./helpers/latency-budget.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { installKnowledgeLayer } = require('./fixtures/memory-knowledge-v5.cjs');
const { acquireInitLock, openMemoryDb, repairStaleRecords, spoolWrite, resolveDbPath, runInTx, SCHEMA_VERSION } = require('../electron/features/memory/db.cjs');
const { codeFingerprint, createMemoryReader } = require('../electron/features/memory/query.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');

const exec = promisify(execFile);
const dbModule = require.resolve('../electron/features/memory/db.cjs');
const writerModule = require.resolve('../electron/features/memory/write.cjs');
const p95 = times => times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1];

function makeDir(t, { git = true } = {}) {
  const base = fs.realpathSync.native(os.tmpdir()), dir = fs.mkdtempSync(path.join(base, 'agentrix-memory-db-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(dir)), base);
    const objects = path.join(dir, '.git', 'objects');
    if (process.platform === 'win32' && fs.existsSync(objects)) {
      // Git marks loose objects read-only. Electron's Node refuses to remove them recursively.
      for (const entry of fs.readdirSync(objects, { withFileTypes: true, recursive: true })) {
        if (entry.isFile()) fs.chmodSync(path.join(entry.parentPath, entry.name), 0o600);
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  if (git) initMemoryTestGit(dir);
  return dir;
}

function memory(t) {
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  return { db, write: createMemoryWriter(db), read: createMemoryReader(db) };
}

function begin(write, title, input = {}) {
  const { task_id } = write.planTask({ title, description: title, ...input });
  const { run_id } = write.createRun({ task_id, seat: 'developer/core', agent: 'codex', requested_model: 'gpt-requested' });
  write.confirmRun(run_id, { observed_model: 'gpt-observed', provider_session_id: 'session-example', routing_verdict: 'ok' });
  return { task_id, run_id };
}

test('Codex ultrafast survives role confirmation and handback with the existing acceleration column', t => {
  const { db, write } = memory(t);
  const { task_id } = write.planTask({ title: 'Inspect', description: 'Inspect the code' });
  const { run_id } = write.createRun({ task_id, agent: 'codex', fast: 'ultrafast' });
  const run = () => db.prepare('SELECT fast, end_reason FROM runs WHERE id = ?').get(run_id);
  assert.equal(run().fast, 1);
  write.confirmRun(run_id, { observed_model: 'gpt-6.2-sol', fast: false });
  assert.equal(run().fast, 0);
  write.confirmRun(run_id, { observed_model: 'gpt-6.2-sol', fast: 'ultrafast' });
  assert.equal(run().fast, 1);
  write.finalizeRun({ run_id, reason: 'exit', fast: 'ultrafast', answer: 'Reviewed' });
  assert.equal(run().fast, 1);
  assert.equal(run().end_reason, 'exit');
});

test('four processes initialize and write the same WAL database without losing records', async t => {
  const filename = path.join(makeDir(t), 'memory.db');
  const program = [
    'const {openMemoryDb}=require(process.argv[1]);',
    'const {createMemoryWriter}=require(process.argv[2]);',
    'const db=openMemoryDb(process.argv[3]);if(!db.available)throw db.error;',
    'const writer=createMemoryWriter(db), times=[];',
    'for(let n=0;n<40;n++){const start=performance.now();const id=process.argv[4]+"-"+n;',
    'const row=writer.appendTimeline({id,kind:"orchestrator_reply",speaker_kind:"orchestrator",body:id,provenance:"native_event"});',
    'if(!row.inserted)throw new Error(JSON.stringify(row));times.push(performance.now()-start);}',
    'db.close();process.stdout.write(JSON.stringify(times));',
  ].join('\n');
  const results = await Promise.all(Array.from({ length: 4 }, (_, i) =>
    exec(process.execPath, ['-e', program, dbModule, writerModule, filename, String(i)], { windowsHide: true })));
  const db = openMemoryDb(filename);
  try {
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
    assert.equal(db.prepare('SELECT count(*) AS n FROM timeline').get().n, 160);
    assert.equal(db.prepare('SELECT count(*) AS n FROM memory_writes').get().n, 160);
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    t.diagnostic('Concurrent timeline commit P95 ' + p95(results.flatMap(result => JSON.parse(result.stdout))).toFixed(2) + ' ms (160 writes)');
  } finally { db.close(); }
});

test('a writable v5 open restores WAL after VACUUM INTO so a reader cannot block a new write', t => {
  const dir = makeDir(t), filename = path.join(dir, 'memory.db'), restored = path.join(dir, 'restored.db');
  using original = openMemoryDb(filename);
  createMemoryWriter(original, { spoolDir: null }).planTask({ title: 'Before backup', description: 'Snapshot evidence' });
  original.prepare('VACUUM INTO ?').run(restored);
  {
    using readOnly = openMemoryDb(restored, { readOnly: true });
    assert.equal(readOnly.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
    assert.equal(readOnly.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  }
  using db = openMemoryDb(restored, { waitForLock: false });
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  using reader = openMemoryDb(restored, { readOnly: true });
  reader.exec('BEGIN');
  assert.equal(reader.prepare('SELECT count(*) AS n FROM tasks').get().n, 1);
  const added = createMemoryWriter(db).planTask({ title: 'After restore', description: 'Commit with a reader' });
  assert.ok(added.task_id);
  assert.equal(added.spooled, undefined);
  assert.equal(reader.prepare('SELECT count(*) AS n FROM tasks').get().n, 1);
  reader.exec('COMMIT');
  assert.equal(reader.prepare('SELECT count(*) AS n FROM tasks').get().n, 2);
});

test('writable startup repairs exact duplicate backfilled replies while keeping old IDs and links', t => {
  const filename = path.join(makeDir(t), 'memory.db');
  {
    using seed = openMemoryDb(filename);
    const insert = seed.prepare(`INSERT INTO timeline (id,kind,speaker_kind,speaker_agent,provider_session_id,turn_id,body,provenance,occurred_at,recorded_at)
      VALUES (?,'orchestrator_reply','orchestrator','claude','session',?,?, 'transcript_backfill',?,?)`);
    insert.run('kept-reply', 'turn-one', 'Exact backfilled reply', 10, 11);
    insert.run('copied-reply', 'turn-two', 'Exact backfilled reply', 10, 12);
    insert.run('later-reply', 'turn-three', 'Exact backfilled reply', 20, 21);
    insert.run('different-reply', 'turn-four', 'Different backfilled reply', 10, 12);
    seed.prepare('INSERT INTO timeline_aliases (id,timeline_id) VALUES (?,?)').run('historic-reply', 'copied-reply');
    createMemoryWriter(seed, { spoolDir: null }).appendTimeline({ id: 'followup', kind: 'system_notice',
      body: 'Correction', provenance: 'system_recovery', supersedes_id: 'copied-reply' });
  }
  using db = openMemoryDb(filename, { quickCheck: true });
  const read = createMemoryReader(db);
  assert.deepEqual(db.prepare("SELECT id FROM timeline WHERE kind='orchestrator_reply' ORDER BY seq").all().map(row => row.id),
    ['kept-reply', 'later-reply', 'different-reply']);
  for (const id of ['copied-reply', 'historic-reply']) assert.equal(read.getEntry({ entity_type: 'timeline', entity_id: id }).data.id, 'kept-reply');
  assert.equal(db.prepare("SELECT supersedes_id FROM timeline WHERE id='followup'").get().supersedes_id, 'kept-reply');
  assert.deepEqual(read.search({ query: 'Exact backfilled reply' }).items.map(row => row.entity_id).sort(), ['kept-reply', 'later-reply']);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  using reopened = openMemoryDb(filename);
  assert.equal(reopened.repairedReplies, 0);
});

test('unavailable runtimes queue writes, then opening replays dependencies and deduplicates receipts', async t => {
  const dir = makeDir(t), filename = path.join(dir, 'memory.db');
  const remote = openMemoryDb(filename, { env: { AGENTRIX_REMOTE_ROLE_TOOLS: '1' } });
  assert.deepEqual(createMemoryReader(remote).search({ query: 'hello' }), { available: false, reason: 'ssh_memory_on_desktop' });
  const warnings = [], writer = createMemoryWriter(remote, { onWarning: event => warnings.push(event.code) });
  const end = writer.finalizeRun({ run_id: 'run-example', reason: 'exit', answer_text: 'Complete' });
  assert.equal(end.spooled, true);
  const planned = writer.planTask({ task_id: 'task-example', title: 'Buffered task', description: 'Example brief' });
  const started = writer.createRun({ run_id: 'run-example', task_id: 'task-example', seat: 'developer/core' });
  assert.deepEqual([planned.spooled, started.spooled], [true, true]);
  assert.equal(fs.existsSync(filename), false);
  assert.deepEqual(warnings, Array(3).fill('memory_write_spooled'));
  const program = [
    'const {openMemoryDb}=require(process.argv[1]);',
    'const {createMemoryWriter}=require(process.argv[2]);',
    'const db=openMemoryDb(process.argv[3]);',
    'const row=createMemoryWriter(db).appendTimeline({id:"old-node",kind:"system_notice",body:"Old Node",provenance:"system_recovery"});',
    'process.stdout.write(JSON.stringify({reason:db.reason,spooled:row.spooled}));',
  ].join('\n');
  const old = await exec(process.execPath, ['--no-experimental-sqlite', '-e', program, dbModule, writerModule, filename]);
  assert.deepEqual(JSON.parse(old.stdout), { reason: 'node_sqlite_unavailable', spooled: true });
  const open = openMemoryDb(filename);
  assert.deepEqual(open.spoolResult, { applied: 4, failed: 0 });
  assert.equal(open.prepare("SELECT answer_text FROM runs WHERE id='run-example'").get().answer_text, 'Complete');
  assert.equal(open.prepare("SELECT status FROM tasks WHERE id='task-example'").get().status, 'handed_back');
  open.close();
  const archived = fs.readdirSync(path.join(dir, 'recovery-writes')).find(name => name.endsWith(path.basename(end.file)));
  fs.copyFileSync(path.join(dir, 'recovery-writes', archived), end.file);
  const second = openMemoryDb(filename);
  try {
    assert.deepEqual(second.spoolResult, { applied: 0, failed: 0 });
    assert.equal(second.prepare('SELECT count(*) AS n FROM memory_writes').get().n, 4);
    assert.equal(fs.readdirSync(path.dirname(end.file)).length, 0);
  } finally { second.close(); }
});

test('failed writes roll back and replay', t => {
  const dir = makeDir(t), filename = path.join(dir, 'memory.db');
  const db = openMemoryDb(filename);
  try {
    db.exec("CREATE TRIGGER reject_example BEFORE INSERT ON timeline BEGIN SELECT raise(ABORT,'example failure'); END");
    assert.throws(() => createMemoryWriter(db).appendTimeline({ kind: 'system_notice', body: 'Example', provenance: 'system_recovery' }), /example failure/);
    assert.throws(() => runInTx(db, () => {
      db.exec("INSERT INTO meta VALUES('rolled_back','true',0)");
      throw new Error('abort');
    }), /abort/);
    assert.equal(db.prepare('SELECT count(*) n FROM meta').get().n, 0);
    const ro = openMemoryDb(filename, { readOnly: true });
    try {
      const result = createMemoryWriter(ro).planTask({ title: 'Read-only fallback', description: 'Buffer operational failures' });
      assert.equal(result.spooled, true);
    } finally { ro.close(); }
    db.exec('DROP TRIGGER reject_example');
  } finally { db.close(); }
  const applied = openMemoryDb(filename);
  assert.equal(applied.spoolResult.applied, 1);
  const blocked = path.join(dir, 'occupied');
  fs.writeFileSync(blocked, 'Already used');
  const unpersisted = createMemoryWriter(applied, { spoolDir: blocked }).planTask({ title: 'Keep retry data', description: 'Spool unavailable' });
  assert.equal(unpersisted.spooled, false);
  assert.equal(unpersisted.pending.op, 'planTask');
  assert.equal(applied.prepare('SELECT count(*) AS n FROM tasks').get().n, 1);
  applied.close();
});

test('a future schema blocks reads and durably queues writes without touching the database', t => {
  const dir = makeDir(t), filename = path.join(dir, 'memory.db'), schema = SCHEMA_VERSION + 1;
  const current = openMemoryDb(filename);
  current.exec('PRAGMA user_version=' + schema);
  current.close();
  const before = fs.readFileSync(filename);
  const readOnly = openMemoryDb(filename, { readOnly: true });
  const readWrite = openMemoryDb(filename);
  for (const handle of [readOnly, readWrite]) {
    assert.equal(handle.available, false);
    assert.equal(handle.error.code, 'memory.unsupported_schema_version');
    assert.equal(createMemoryReader(handle).taskBoard().available, false);
  }
  const result = createMemoryWriter(readWrite).planTask({ title: 'Future schema write', description: 'Keep this for replay' });
  assert.equal(result.spooled, true);
  const { op, payload } = JSON.parse(fs.readFileSync(result.file, 'utf8'));
  assert.equal(op, 'planTask');
  assert.equal(payload.args[0].title, 'Future schema write');
  assert.deepEqual(fs.readFileSync(filename), before);
});

// The older schema fixtures start from a fresh current database.
const setOldSchemaVersion = (db, version) => db.exec('PRAGMA user_version=' + version);

test('an existing v1 database keeps its checks when the fingerprint evidence field is added', t => {
  const dir = makeDir(t), filename = path.join(dir, 'memory.db');
  const original = openMemoryDb(filename);
  try {
    createMemoryWriter(original).recordChecks([{ id: 'old-check', command: 'test', status: 'pass', code_fingerprint: 'old-state' }]);
    original.exec('DROP INDEX idx_checks_state_failed; ALTER TABLE checks DROP COLUMN code_fingerprint_inferred');
    setOldSchemaVersion(original, 1);
  } finally { original.close(); }
  const started = performance.now(), modern = openMemoryDb(filename, { waitForLock: false });
  const migrationMs = performance.now() - started;
  assert.equal(modern.available, true, modern.error);
  try {
    assertLatency(t, 'Migration without waiting for another writer', migrationMs, 1000);
    const check = createMemoryReader(modern).findCheckResult({ command: 'test', code_fingerprint: 'old-state' });
    assert.equal(modern.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    assert.equal(check.id, 'old-check');
    assert.equal(check.code_fingerprint_inferred, 0);
    assert.ok(fs.existsSync(path.join(dir, 'backups', 'memory.v1.pre-migrate.db')));
  } finally { modern.close(); }
});

test('a v3 database backs up duplicate active runs before closing the older ones', t => {
  const dir = makeDir(t), filename = path.join(dir, 'memory.db');
  const original = openMemoryDb(filename);
  try {
    const write = createMemoryWriter(original);
    const { task_id } = begin(write, 'Duplicate admission');
    original.exec('DROP INDEX IF EXISTS idx_runs_active_task');
    setOldSchemaVersion(original, 3);
    const insert = original.prepare("INSERT INTO runs(id,task_id,role_type,agent,started_at,answer_text) VALUES(?,?,'role','codex',?,?)");
    const started = Date.now() + 1;
    insert.run('previous', task_id, started, 'Preserve this record');
    insert.run('surviving', task_id, started, null);
  } finally { original.close(); }
  const db = openMemoryDb(filename);
  try {
    assert.equal(db.available, true, db.error);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    assert.deepEqual(db.prepare('SELECT id FROM runs WHERE ended_at IS NULL').all().map(row => row.id), ['surviving']);
    assert.equal(db.prepare("SELECT answer_text FROM runs WHERE id='previous'").get().answer_text, 'Preserve this record');
    assert.equal(db.prepare("SELECT end_reason FROM runs WHERE id='previous'").get().end_reason, 'superseded');
    assert.equal(db.prepare("SELECT count(*) AS n FROM task_events WHERE id LIKE 'migration:duplicate-run:%'").get().n, 2);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    const backup = new DatabaseSync(path.join(dir, 'backups', 'memory.v3.pre-migrate.db'), { readOnly: true });
    try {
      assert.equal(backup.prepare('PRAGMA user_version').get().user_version, 3);
      assert.equal(backup.prepare('SELECT count(*) AS n FROM runs WHERE ended_at IS NULL').get().n, 3);
    } finally { backup.close(); }
  } finally { db.close(); }
});

test('opening a v2 database merges proven reply copies and repairs old terminal IDs', t => {
  const dir = makeDir(t), filename = path.join(dir, 'memory.db');
  const old = openMemoryDb(filename), at = 1_790_000_000_000;
  const key = 'claude:session:' + createHash('sha1').update(at + '\nThe matching prompt').digest('hex').slice(0, 16);
  const legacy = 'legacy:round:' + key + ':reply:archived';
  const live = 'terminal:undefined:session:known:reply', input = 'terminal-in:undefined:session:prompt';
  const unknown = 'terminal:undefined:session:unproven:reply';
  const reply = 'A distinctive reply that remains searchable';
  const insert = old.prepare(`INSERT INTO timeline(id,kind,speaker_kind,speaker_agent,provider_session_id,turn_id,body,files_json,
    metadata_json,provenance,occurred_at,recorded_at,supersedes_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  try {
    insert.run(legacy, 'legacy_round', 'orchestrator', 'claude', 'session', null, reply, '["old.cjs"]',
      JSON.stringify({ key, part: 'reply' }), 'legacy_import', at, at, null);
    insert.run(input, 'system_notice', 'unknown', null, 'session', 'known', 'The matching prompt', '[]', '{}', 'transcript_backfill', at, at, null);
    insert.run(live, 'orchestrator_reply', 'orchestrator', null, 'session', 'known', reply, '["new.cjs"]', '{}', 'transcript_backfill', at + 10, at, null);
    insert.run(unknown, 'orchestrator_reply', 'orchestrator', null, 'session', 'unproven', 'Other reply', '[]', '{}', 'transcript_backfill', at + 20, at, null);
    insert.run('note', 'system_notice', 'system', null, null, null, 'Follow-up', '[]', '{}', 'system_recovery', at, at, legacy);
    setOldSchemaVersion(old, 2);
  } finally { old.close(); }
  const db = openMemoryDb(filename);
  try {
    const read = createMemoryReader(db), id = 'terminal:claude:session:known:reply';
    assert.deepEqual(read.search({ query: 'distinctive reply' }).items.map(row => row.entity_id), [id]);
    const entry = entity_id => read.getEntry({ entity_type: 'timeline', entity_id }).data;
    assert.equal(entry(legacy).id, id);
    assert.equal(entry(live).speaker_agent, 'claude');
    assert.deepEqual(JSON.parse(entry(id).files_json), ['new.cjs', 'old.cjs']);
    assert.equal(entry(input).id, 'terminal-in:claude:session:prompt');
    assert.equal(entry(input).kind, 'session_input');
    assert.equal(entry('note').supersedes_id, id);
    assert.equal(entry(unknown).id, 'terminal:unknown:session:unproven:reply');
    assert.equal(entry(unknown).speaker_agent, 'unknown');
    assert.equal(db.prepare('SELECT count(*) AS n FROM timeline').get().n, 4);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    const before = new DatabaseSync(path.join(dir, 'backups', 'memory.v2.pre-migrate.db'), { readOnly: true });
    try {
      assert.equal(before.prepare('PRAGMA user_version').get().user_version, 2);
      assert.equal(before.prepare('SELECT count(*) AS n FROM timeline WHERE id IN (?,?)').get(live, legacy).n, 2);
    } finally { before.close(); }
    assert.throws(() => db.exec("DELETE FROM timeline WHERE id='note'"), /append-only/);
  } finally { db.close(); }
});

test('v4 migration reclassifies captured inputs while preserving timeline links and sequence', t => {
  const filename = path.join(makeDir(t), 'memory.db'), original = openMemoryDb(filename);
  try {
    original.exec(`
      INSERT INTO timeline(seq,id,kind,speaker_kind,body,provenance,supersedes_id,occurred_at,recorded_at) VALUES
        (1,'backfill','system_notice','unknown','Unattributed prompt in transcript','transcript_backfill',NULL,1,1),
        (2,'native','system_notice','unknown','Native input','native_event','backfill',2,2),
        (3,'system','system_notice','system','Known system prompt','transcript_backfill',NULL,3,3),
        (4,'recovery','system_notice','unknown','Recovery notice','system_recovery',NULL,4,4),
        (5,'owner','owner_ask','owner','Known owner prompt','ipc_send',NULL,5,5);
      INSERT INTO timeline_aliases VALUES('old-backfill','backfill');
      UPDATE sqlite_sequence SET seq=25 WHERE name='timeline';
    `);
    setOldSchemaVersion(original, 4);
  } finally { original.close(); }

  const db = openMemoryDb(filename, { waitForLock: false });
  try {
    const read = createMemoryReader(db), entry = entity_id => read.getEntry({ entity_type: 'timeline', entity_id }).data;
    assert.equal(entry('old-backfill').kind, 'session_input');
    assert.equal(entry('native').kind, 'session_input');
    assert.equal(entry('native').supersedes_id, 'backfill');
    assert.equal(entry('system').kind, 'system_notice');
    assert.equal(entry('recovery').kind, 'system_notice');
    assert.equal(entry('owner').kind, 'owner_ask');
    assert.equal(entry('backfill').seq, 1);
    assert.deepEqual(read.search({ query: 'unattributed prompt', kinds: ['timeline'] }).items.map(row => row.entity_id), ['backfill']);
    const added = createMemoryWriter(db).appendTimeline({ kind: 'session_input', body: 'New prompt for search', provenance: 'native_event' });
    assert.equal(added.seq, 26);
    assert.equal(read.search({ query: 'new prompt' }).items[0].entity_id, added.id);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.throws(() => db.exec("UPDATE timeline SET body='changed' WHERE id='backfill'"), /append-only/);
    const backup = new DatabaseSync(path.join(path.dirname(filename), 'backups', 'memory.v4.pre-migrate.db'), { readOnly: true });
    try {
      assert.equal(backup.prepare('PRAGMA user_version').get().user_version, 4);
      assert.equal(backup.prepare("SELECT kind FROM timeline WHERE id='backfill'").get().kind, 'system_notice');
    } finally { backup.close(); }
  } finally { db.close(); }
});

const queuedBackfillId = (session, at, body) => 'terminal-in:claude:' + session + ':queue-operation:' + at + ':'
  + createHash('sha256').update(body).digest('hex').slice(0, 16);

function seedClaudeBackfill(db, session, at, body, suffix = 1, turn = 'opening-prompt') {
  const key = '12345678-1234-4321-8765-' + String(suffix).padStart(12, '0'), id = 'terminal-in:claude:' + session + ':' + key;
  db.prepare(`INSERT INTO timeline(id,kind,speaker_kind,speaker_agent,provider_session_id,turn_id,body,provenance,occurred_at,recorded_at)
    VALUES(?,'session_input','unknown','claude',?, ?,?,'transcript_backfill',?,?)`).run(id, session, turn === 'self' ? key : turn, body, at, at);
  return id;
}

test('opening an existing memory repairs only unambiguous Claude queue copies and redirects their aliases and links', t => {
  const filename = path.join(makeDir(t), 'memory.db'), original = openMemoryDb(filename);
  const at = 1_790_000_000_000, body = 'Synthetic restoration prompt';
  let retained, duplicate, olderRepeat, laterRepeat, ordinary, distinct;
  try {
    const enqueue = (session, time, text) => {
      const id = queuedBackfillId(session, time, text);
      original.prepare(`INSERT INTO timeline(id,kind,speaker_kind,speaker_agent,provider_session_id,body,provenance,occurred_at,recorded_at,metadata_json)
        VALUES(?,'session_input','unknown','claude',?,?,'transcript_backfill',?,?,'{"terminalId":"terminal"}')`).run(id, session, text, time, time);
      return id;
    };
    retained = seedClaudeBackfill(original, 'provider', at, body);
    duplicate = enqueue('provider', at + 55, body);
    olderRepeat = seedClaudeBackfill(original, 'repeat', at, 'Continue again');
    laterRepeat = enqueue('repeat', at + 27000, 'Continue again');
    ordinary = seedClaudeBackfill(original, 'ordinary', at, 'Ordinary opening input', 1, 'self');
    distinct = enqueue('ordinary', at + 55, 'Ordinary opening input');
    seedClaudeBackfill(original, 'ambiguous', at, 'Two possible matches');
    seedClaudeBackfill(original, 'ambiguous', at + 10, 'Two possible matches', 2);
    enqueue('ambiguous', at + 55, 'Two possible matches');
    seedClaudeBackfill(original, 'other-session', at, body);
    original.prepare('INSERT INTO timeline_aliases VALUES(?,?)').run('old-receipt-alias', duplicate);
    original.prepare(`INSERT INTO timeline(id,kind,speaker_kind,body,provenance,supersedes_id,occurred_at,recorded_at)
      VALUES('follow-up','system_notice','system','Follow-up notice','system_recovery',?,?,?)`).run(duplicate, at + 56, at + 56);
    const control = original.prepare(`INSERT INTO timeline(id,kind,speaker_kind,provider_session_id,body,provenance,occurred_at,recorded_at)
      VALUES(?,'owner_intervention','owner','provider','Continue again','intervention_ipc',?,?)`);
    control.run('first-control', at, at);
    control.run('second-control', at + 27000, at + 27000);
  } finally { original.close(); }

  for (let reopen = 0; reopen < 2; reopen++) {
    const db = openMemoryDb(filename);
    try {
      const read = createMemoryReader(db);
      const entry = entity_id => read.getEntry({ entity_type: 'timeline', entity_id }).data;
      assert.equal(entry(duplicate).id, retained);
      assert.equal(entry('old-receipt-alias').id, retained);
      assert.equal(entry('follow-up').supersedes_id, retained);
      assert.equal(entry(retained).speaker_kind, 'unknown');
      for (const id of [olderRepeat, laterRepeat, ordinary, distinct, 'first-control', 'second-control']) assert.equal(entry(id).id, id);
      assert.equal(read.search({ query: 'Two possible matches', kinds: ['timeline'] }).items.length, 3);
      const ids = read.search({ query: body, kinds: ['timeline'] }).items.map(row => row.entity_id);
      assert.deepEqual(new Set(ids), new Set([retained, 'terminal-in:claude:other-session:12345678-1234-4321-8765-000000000001']));
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      assert.throws(() => db.exec("DELETE FROM timeline WHERE id='follow-up'"), /append-only/);
    } finally { db.close(); }
  }
});

test('an enqueue by itself on startup finds its earlier round backfill and keeps both IDs usable', t => {
  const { db, read, write } = memory(t);
  const at = 1_790_000_000_000, body = 'Queued without its delivery in the history window', session = 'provider';
  const retained = seedClaudeBackfill(db, session, at, body), id = queuedBackfillId(session, at + 52, body);
  const enqueue = { id, kind: 'session_input', speaker_agent: 'claude', provider_session_id: session, body,
    provenance: 'transcript_backfill', occurred_at: at + 52, metadata: { terminalId: 'terminal' } };
  assert.equal(write.appendTimeline(enqueue).id, retained);
  assert.equal(write.appendTimeline(enqueue).id, retained);
  assert.equal(read.getEntry({ entity_type: 'timeline', entity_id: id }).data.id, retained);
  assert.deepEqual(read.search({ query: body }).items.map(row => row.entity_id), [retained]);
});

test('a writable open upgrades queued reply extensions, quarantines conflicts and resolves later run dependencies', t => {
  const dir = makeDir(t), filename = path.join(dir, 'memory.db');
  const base = { id: 'reply', kind: 'orchestrator_reply', speaker_kind: 'orchestrator', speaker_agent: 'claude',
    provenance: 'transcript_backfill', provider_session_id: 'provider', turn_id: 'turn', body: 'Opening', occurred_at: 10, metadata: { phase: 'early' } };
  const complete = { ...base, body: 'Opening and continuation', occurred_at: 12, metadata: { phase: 'complete' } };
  {
    using db = openMemoryDb(filename);
    const write = createMemoryWriter(db, { spoolDir: null });
    write.appendTimeline(base);
    const { task_id } = write.planTask({ title: 'Queued run', description: 'Queued run' });
    const queued = createMemoryWriter(null, { spoolDir: dir });
    queued.appendTimeline(complete);
    queued.appendTimeline({ ...base, body: 'A different reply' });
    queued.appendTimeline({ ...base, id: 'linked', body: 'Written for the later run', run_id: 'later-run' });
    queued.appendTimeline({ ...base, id: 'unlinked', body: 'Written without the absent run', run_id: 'absent-run' });
    queued.createRun({ run_id: 'later-run', task_id, seat: 'developer/core', agent: 'codex' });
  }
  for (let pass = 0; pass < 2; pass++) {
    using db = openMemoryDb(filename);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'pending-writes')), []);
    assert.equal(fs.readdirSync(path.join(dir, 'quarantined-writes')).length, 1);
    const entry = id => db.prepare('SELECT * FROM timeline WHERE id=?').get(id);
    assert.equal(entry('reply').body, 'Opening and continuation');
    assert.equal(JSON.parse(entry('reply').metadata_json).roundCapture.body, base.body);
    assert.equal(entry('linked').run_id, 'later-run');
    assert.equal(entry('unlinked').run_id, null);
    const writer = createMemoryWriter(db, { spoolDir: null });
    assert.equal(writer.appendTimeline(base).inserted, false);
    assert.equal(writer.appendTimeline(complete).inserted, false);
    assert.equal(entry('reply').body, complete.body);
    assert.equal(db.prepare('SELECT count(*) AS n FROM memory_writes').get().n, 4);
  }
});

test('writable opens replay orphaned writes with durable receipts and quarantine invalid orphaned evidence', t => {
  const dir = makeDir(t), filename = path.join(dir, 'memory.db');
  const orphaned = path.join(dir, 'recovery-writes', 'orphaned');
  openMemoryDb(filename).close();
  const queued = createMemoryWriter(null, { spoolDir: dir });
  const { file } = queued.appendTimeline({ id: 'orphan', kind: 'system_notice', speaker_kind: 'system', provenance: 'system_recovery', body: 'Recovered notice' });
  fs.mkdirSync(orphaned, { recursive: true });
  const saved = path.join(orphaned, '0000000000000007-' + path.basename(file));
  const evidence = fs.readFileSync(file);
  fs.renameSync(file, saved);
  fs.writeFileSync(path.join(orphaned, 'invalid.json'), '{}');
  const marker = queued.appendTimeline({ id: 'fixture', kind: 'system_notice', speaker_kind: 'system',
    provenance: 'system_recovery', body: 'Synthetic fixture', metadata: { terminalId: 'pane' } }).file;
  fs.renameSync(marker, path.join(orphaned, path.basename(marker)));
  for (let pass = 0; pass < 2; pass++) {
    using db = openMemoryDb(filename);
    assert.equal(db.prepare('SELECT body FROM timeline WHERE id=?').get('orphan')?.body, 'Recovered notice');
    assert.equal(db.prepare('SELECT 1 FROM timeline WHERE id=?').get('fixture'), undefined);
    assert.equal(db.prepare('SELECT count(*) AS n FROM memory_writes').get().n, 1);
    assert.deepEqual(fs.readdirSync(orphaned), []);
    assert.equal(fs.readdirSync(path.join(dir, 'quarantined-writes')).length, 2);
    if (pass === 0) fs.writeFileSync(saved, evidence);
  }
  fs.rmdirSync(orphaned);
  fs.writeFileSync(orphaned, 'The recovery folder cannot be read');
  queued.appendTimeline({ id: 'pending', kind: 'system_notice', speaker_kind: 'system', provenance: 'system_recovery', body: 'Independent pending write' });
  using db = openMemoryDb(filename);
  assert.equal(db.spoolResult.orphanedFailed, true);
  assert.equal(db.spoolResult.failed, 1);
  assert.equal(db.prepare('SELECT body FROM timeline WHERE id=?').get('pending')?.body, 'Independent pending write');
});

test('progress queued under a write lock is quarantined if the run hands back before replay', t => {
  const dir = makeDir(t), filename = path.join(dir, 'memory.db');
  {
    using db = openMemoryDb(filename, { waitForLock: false });
    using lock = new DatabaseSync(filename);
    const writer = createMemoryWriter(db), binding = { ...begin(writer, 'Buffered progress'), seat: 'developer/core' };
    const progress = { status: 'waiting', note: 'Waiting for input' };
    assert.equal(runInTx(lock, () => writer.updateMyTask(binding, progress)).spooled, true);
    writer.finalizeRun({ ...binding, reason: 'exit' });
    assert.throws(() => writer.updateMyTask(binding, progress), { code: 'memory.unbound_task' });
  }
  using db = openMemoryDb(filename);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'pending-writes')), []);
  assert.equal(fs.readdirSync(path.join(dir, 'quarantined-writes')).length, 1);
  assert.equal(db.prepare('SELECT status FROM tasks').get().status, 'handed_back');
});

test('progress replay keeps mismatched bindings pending and waits for a later run', t => {
  const dir = makeDir(t), filename = path.join(dir, 'memory.db');
  const queued = createMemoryWriter(null, { spoolDir: dir }), progress = { status: 'waiting', note: 'Waiting' };
  {
    using db = openMemoryDb(filename);
    const writer = createMemoryWriter(db), binding = { ...begin(writer, 'Finished'), seat: 'developer/core' };
    writer.finalizeRun({ ...binding, reason: 'exit' });
    queued.updateMyTask({ ...binding, seat: 'reviewer' }, progress);
    queued.updateMyTask({ ...binding, task_id: 'another' }, progress);
    const later = { ...binding, run_id: 'later' };
    queued.updateMyTask(later, progress);
    queued.createRun(later);
    queued.confirmRun(later.run_id, {});
  }
  using db = openMemoryDb(filename);
  assert.equal(fs.readdirSync(path.join(dir, 'pending-writes')).length, 2);
  assert.equal(db.prepare('SELECT status FROM tasks').get().status, 'waiting');
});

test('a queued handback adds compatible evidence and preserves a conflicting handback in quarantine', t => {
  const dir = makeDir(t), filename = path.join(dir, 'memory.db'), run_id = 'queued-handback';
  const handback = { run_id, reason: 'exit', answer: 'Delivered' };
  {
    using db = openMemoryDb(filename);
    const writer = createMemoryWriter(db);
    writer.createRun({ run_id, seat: 'developer/core', agent: 'codex', title: 'Queued handback', cwd: dir });
    writer.finalizeRun({ ...handback, findings: ['Existing finding'] });
    const queued = createMemoryWriter(null, { spoolDir: dir });
    queued.finalizeRun({ ...handback, findings: ['Existing finding', 'Recovered finding'], checks: [{ command: 'node --test', status: 'pass' }] });
    queued.finalizeRun({ ...handback, findings: ['Conflicting finding'] });
  }
  using db = openMemoryDb(filename);
  assert.equal(db.spoolResult.applied, 1);
  assert.equal(db.spoolResult.quarantined, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM checks WHERE run_id=?').get(run_id).n, 1);
  assert.equal(db.prepare('SELECT body FROM timeline WHERE id=?').get('finding:' + run_id + ':1').body, 'Recovered finding');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'pending-writes')), []);
});

test('writable opens repair marked beta databases with two differently timed Claude queue observations', t => {
  const filename = path.join(makeDir(t), 'memory.db'), at = 1_790_000_000_000, body = 'Continue the fixture';
  const ids = [];
  {
    using db = openMemoryDb(filename);
    db.prepare('INSERT INTO meta VALUES(?,?,?)').run('memory.claude_queue_backfill_repaired', '1', at);
    const insert = db.prepare(`INSERT INTO timeline(id,kind,speaker_kind,speaker_agent,provider_session_id,turn_id,body,provenance,occurred_at,recorded_at,metadata_json)
      VALUES(?,'session_input','unknown','claude','provider',?,?,'transcript_backfill',?,?,?)`);
    for (const [index, gap] of [145, 163, 27000].entries()) {
      const time = at + index * 60000, delivered = `terminal-in:claude:provider:attachment-${index}`;
      const enqueue = queuedBackfillId('provider', time + gap, body);
      insert.run(enqueue, null, body, time + gap, time, JSON.stringify({ claudeQueue: { format: 'enqueue', at: time + gap } }));
      insert.run(delivered, 'turn', body, time, time, JSON.stringify({ claudeQueue: { format: 'attachment', at: time, commandUuid: delivered } }));
      ids.push([enqueue, delivered]);
    }
  }
  using db = openMemoryDb(filename);
  assert.equal(db.repairedInputs, 2);
  assert.deepEqual(db.prepare('SELECT id,timeline_id FROM timeline_aliases ORDER BY id').all().map(Object.values), ids.slice(0, 2));
  assert.equal(db.prepare('SELECT count(*) AS n FROM timeline').get().n, 4);
});

test('writable opens reconnect a Claude crash continuation with its system receipt', t => {
  const filename = path.join(makeDir(t), 'memory.db'), continuation = '\u7ee7\u7eed', at = 1_790_000_000_000;
  const session = 'provider', id = 'terminal-in:claude:provider:restore-input';
  const { inputReceiptId } = require('../electron/features/terminal-events/memory-input.cjs');
  const receipt = inputReceiptId('claude-terminal', session, 'restore-hook');
  {
    using db = openMemoryDb(filename);
    const write = createMemoryWriter(db, { spoolDir: null });
    const entry = { speaker_agent: 'claude', provider_session_id: session, body: continuation,
      provenance: 'transcript_backfill', metadata: { terminalId: 'terminal' } };
    write.appendTimeline({ ...entry, id: receipt, kind: 'system_notice', speaker_kind: 'system', occurred_at: at + 46 });
    write.appendTimeline({ ...entry, id, kind: 'session_input', turn_id: 'turn', occurred_at: at });
    write.appendTimeline({ ...entry, id: 'terminal-in:claude:provider:separate-input', kind: 'session_input', occurred_at: at + 27000 });
  }
  using db = openMemoryDb(filename);
  assert.deepEqual(db.prepare('SELECT id,kind FROM timeline ORDER BY occurred_at').all().map(Object.values),
    [[id, 'system_notice'], ['terminal-in:claude:provider:separate-input', 'session_input']]);
  assert.equal(db.prepare('SELECT timeline_id FROM timeline_aliases WHERE id=?').get(receipt).timeline_id, id);
});

test('CLI migration and later writes keep archived placeholders out of search', t => {
  const filename = path.join(makeDir(t), 'memory.db'), original = openMemoryDb(filename);
  try {
    original.exec(`
      INSERT INTO tasks(id,title,description,status,created_by,origin_source,created_at,updated_at) VALUES
        ('archived-task','unknown','unreported','handed_back','legacy','legacy_journal',1,1),
        ('live-task','Live literal','unknown','planned','orchestrator','live',1,1);
      INSERT INTO runs(id,task_id,role_type,agent,brief_text,origin_source,ended_at) VALUES
        ('archived-run','archived-task','test','codex','unknown','legacy_journal',1),
        ('empty-run','archived-task','test','codex','','legacy_journal',1);
      UPDATE search_keys SET title='unknown',body='unreported' WHERE entity_id='archived-task';
      UPDATE search_keys SET title='unknown',body='unknown'||char(10)||char(10)||'[]' WHERE entity_id='archived-run';
      UPDATE search_keys SET title='unknown',body=char(10)||char(10)||'[]' WHERE entity_id='empty-run';
    `);
    setOldSchemaVersion(original, 4);
  } finally { original.close(); }

  const db = openMemoryDb(filename, { waitForLock: false });
  try {
    const read = createMemoryReader(db);
    const hits = query => read.search({ query, kinds: ['task', 'run'] }).items.map(row => row.entity_id);
    assert.deepEqual(hits('unknown'), ['live-task']);
    assert.deepEqual(hits('unreported'), []);
    assert.deepEqual(hits('un'), ['live-task']);
    const projected = id => ({ ...db.prepare('SELECT title,body FROM search_keys WHERE entity_id=?').get(id) });
    assert.deepEqual(projected('empty-run'), { title: null, body: null });
    db.exec(`
      UPDATE tasks SET title='Archived title',updated_at=2 WHERE id='archived-task';
      UPDATE runs SET answer_text='Useful result',brief_text='unreported' WHERE id='archived-run';
    `);
    assert.deepEqual(hits('unreported'), []);
    assert.deepEqual(hits('useful result'), ['archived-run']);
    assert.deepEqual(projected('empty-run'), { title: 'Archived title', body: null });
    assert.equal(read.getEntry({ entity_type: 'task', entity_id: 'archived-task' }).data.description, 'unreported');
  } finally { db.close(); }
});

test('later same-turn provider evidence repairs an already stored unknown reply', t => {
  const { write, read } = memory(t);
  const entry = { provider_session_id: 'session', turn_id: 'round', occurred_at: 100, kind: 'orchestrator_reply',
    provenance: 'transcript_backfill', body: 'A single distinct reply' };
  const outdated = 'terminal:undefined:session:round:reply', corrected = 'terminal:claude:session:round:reply';
  assert.equal(write.appendTimeline({ ...entry, id: outdated }).id, 'terminal:unknown:session:round:reply');
  write.appendTimeline({ ...entry, id: corrected, speaker_agent: 'claude' });
  assert.deepEqual(read.search({ query: 'single distinct' }).items.map(row => row.entity_id), [corrected]);
  assert.equal(read.getEntry({ entity_type: 'timeline', entity_id: outdated }).data.id, corrected);
});

test('search returns a usable first page when a result names many long paths', t => {
  const { write, read } = memory(t);
  const files = Array.from({ length: 20 }, (_, index) => 'generated/' + 'nested/'.repeat(140) + 'file-' + index);
  write.appendTimeline({ id: 'many-paths', kind: 'orchestrator_reply', body: 'Searchable large change', provenance: 'native_event', files });
  const result = read.search({ query: 'Searchable large' });
  assert.deepEqual(result.items.map(row => row.entity_id), ['many-paths']);
  assert.equal(result.has_more, false);
  assert.ok(result.items[0].paths.every(file => files.includes(file)));
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 12 * 1024);
});

test('role completion keeps realization unverified and only the owner can accept', t => {
  const { db, write, read } = memory(t);
  const run = begin(write, 'Task with evidence');
  const binding = { taskId: run.task_id, runId: run.run_id, seat: 'developer/core' };
  assert.throws(() => write.updateMyTask({ ...binding, seat: 'reviewer' }, { status: 'waiting', note: 'Waiting' }), { code: 'memory.unbound_task' });
  assert.throws(() => write.updateMyTask(binding, { status: 'verified', note: 'Claim' }), { code: 'memory.role_status_forbidden' });
  assert.equal(write.updateMyTask(binding, { status: 'waiting', note: 'Waiting' }).status, 'waiting');
  const ended_at = Date.now() + 1;
  const result = { ...run, end_reason: 'exit', ended_at, needs_decision_json: [], answer_text: 'Done', checks: [{ command: 'node --test', status: 'pass' }] };
  const end = write.finalizeRun(result);
  assert.equal(end.checks_written, 1);
  assert.equal(write.finalizeRun(result).checks_written, 0);
  assert.throws(() => write.finalizeRun({ ...result, answer_text: 'Different proof' }), { code: 'memory.run_already_finalized' });
  assert.equal(read.getMyTask(binding).status, 'handed_back');
  assert.equal(read.getMyTask(binding).realized_state, 'unverified');
  assert.throws(() => write.updateMyTask(binding, { status: 'running', note: 'Again' }), { code: 'memory.unbound_task' });
  assert.throws(() => write.transitionTask({ kind: 'orchestrator' }, { task_id: run.task_id, status: 'accepted', evidence_kind: 'owner_grade', evidence_ref: 'grade' }));
  const checkId = db.prepare('SELECT id FROM checks WHERE run_id=?').get(run.run_id).id;
  assert.throws(() => write.transitionTask({ kind: 'orchestrator' }, {
    task_id: run.task_id, status: 'verified', evidence_kind: 'check_pass', evidence_ref: 'missing-check',
  }), { code: 'memory.unverified_task' });
  write.transitionTask({ kind: 'orchestrator' }, { task_id: run.task_id, status: 'verified', evidence_kind: 'check_pass', evidence_ref: checkId });
  const proof = write.appendTimeline({
    task_id: run.task_id, kind: 'owner_acceptance', speaker_kind: 'owner', provenance: 'grade_ipc', body: 'Accepted',
    occurred_at: ended_at + 1, metadata: { outcome: 'passed' },
  });
  write.transitionTask({ kind: 'owner' }, { task_id: run.task_id, status: 'accepted', evidence_kind: 'owner_grade', evidence_ref: proof.id });
  assert.equal(read.getMyTask(binding).realized_state, 'accepted');
  assert.throws(() => db.exec("UPDATE task_events SET note='changed'"), /append-only/);
  const event = db.prepare("SELECT evidence_ref FROM task_events WHERE to_status='accepted'").get();
  assert.equal(event.evidence_ref, proof.id);
});

test('rules refuse non-owner writes and keep every owner-confirmed version', t => {
  const { db, write, read } = memory(t);
  const evidence = name => ({ kind: 'owner', evidence: 'ipc:memory:rule-confirm:' + name });
  const rule = { title: 'Review the parser', body: 'Use the parsing fixture.', scope: 'module', scope_paths: ['src/**/reader*.cjs'] };
  assert.throws(() => write.proposeRule({ kind: 'role' }, rule), { code: 'memory.owner_confirmation_required' });
  assert.throws(() => write.confirmRule({ ...evidence('forged'), kind: 'role' }, rule), { code: 'memory.owner_confirmation_required' });
  const first = write.confirmRule(evidence('one'), rule);
  assert.equal(read.listActiveRules(['src/io/read*.cjs'])[0].id, first.rule_id);
  assert.equal(read.listActiveRules(['src/io/reader.cjs'])[0].id, first.rule_id);
  assert.deepEqual(read.listActiveRules(['tests/**']), []);
  const second = write.confirmRule(evidence('two'), { rule_id: first.rule_id, body: 'Use the new fixture.' });
  assert.deepEqual(write.confirmRule(evidence('two'), { rule_id: first.rule_id, body: 'Use the new fixture.' }), second);
  assert.equal(read.listActiveRules()[0].id, second.rule_id);
  assert.throws(() => write.revokeRule({ kind: 'orchestrator' }, second.rule_id), { code: 'memory.owner_confirmation_required' });
  write.revokeRule({ kind: 'owner', evidence: 'ipc:memory:rule-revoke:three' }, second.rule_id);
  assert.deepEqual(read.listActiveRules(), []);
  assert.deepEqual(db.prepare('SELECT status FROM rules ORDER BY version').all().map(row => row.status), ['active', 'active', 'revoked']);
  assert.throws(() => db.exec('DELETE FROM rules'), /append-only/);
});

test('code state detects tracked and relevant untracked changes and reuses an exact check result', t => {
  const directory = makeDir(t);
  const git = (...args) => execFileSync('git', ['-C', directory, ...args], { stdio: 'pipe', windowsHide: true });
  fs.writeFileSync(path.join(directory, 'code.txt'), 'same code');
  fs.writeFileSync(path.join(directory, '.gitignore'), 'ignored.txt\n');
  git('add', '.');
  const { db, write, read } = memory(t);
  const state = codeFingerprint(directory);
  assert.match(state, /^sha256-v1:[a-f0-9]{64}$/);
  git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'First snapshot');
  assert.equal(codeFingerprint(directory), state);
  fs.writeFileSync(path.join(directory, 'ignored.txt'), 'do not use');
  assert.equal(codeFingerprint(directory), state);
  write.recordChecks([
    { id: 'unknown-state', command: 'npm test', status: 'pass' },
    { id: 'known-state', command: 'npm test', status: 'pass', code_fingerprint: state },
    { id: 'check-did-not-run', command: 'npm test', status: 'error', code_fingerprint: state },
  ]);
  assert.equal(read.findCheckResult({ command: 'npm test', cwd: directory }).id, 'known-state');
  assert.equal(read.findCheckResult({ command: 'npm test ', cwd: directory }), null);
  fs.writeFileSync(path.join(directory, 'code.txt'), 'new code');
  assert.equal(read.findCheckResult({ command: 'npm test', cwd: directory }), null);
  fs.writeFileSync(path.join(directory, 'code.txt'), 'same code');
  const newFile = path.join(directory, 'new.txt');
  fs.writeFileSync(newFile, 'untracked');
  assert.notEqual(codeFingerprint(directory), state);
  fs.rmSync(newFile);
  assert.equal(codeFingerprint(directory), state);
  assert.equal(resolveDbPath(directory).dbPath, path.join(directory, '.git', 'agentrix', 'memory.db'));
  assert.equal(db.prepare("SELECT code_fingerprint FROM checks WHERE id='unknown-state'").get().code_fingerprint, null);
});

test('initializing Git retains the standalone database and excludes its private files', t => {
  const dir = makeDir(t, { git: false });
  const location = resolveDbPath(dir, { create: true });
  assert.equal(location.isGit, false);
  initMemoryTestGit(dir);
  const db = openMemoryDb(location.dbPath);
  const record = createMemoryWriter(db).appendTimeline({ kind: 'system_notice', body: 'Kept across Git init', provenance: 'system_recovery' });
  db.close();
  const gitLocation = resolveDbPath(dir, { create: true });
  assert.equal(gitLocation.isGit, true);
  assert.equal(gitLocation.dbPath, location.dbPath);
  execFileSync('git', ['check-ignore', '-q', '.agentrix/memory.db'], { cwd: dir, stdio: 'pipe' });
  const reopened = openMemoryDb(gitLocation.dbPath);
  try { assert.equal(createMemoryReader(reopened).getEntry({ entity_type: 'timeline', entity_id: record.id }).data.body, 'Kept across Git init'); }
  finally { reopened.close(); }
});

test('initializing Git keeps queued writes when the standalone database has not been created', t => {
  const dir = makeDir(t, { git: false });
  const location = resolveDbPath(dir, { create: true });
  assert.equal(location.isGit, false);
  const writer = createMemoryWriter(null, { spoolDir: location.dir });
  const result = writer.appendTimeline({ id: 'queued-before-git', kind: 'system_notice', provenance: 'system_recovery', body: 'Pending' });
  assert.equal(result.spooled, true);
  assert.equal(fs.existsSync(location.dbPath), false);
  initMemoryTestGit(dir);
  const gitLocation = resolveDbPath(dir, { create: true });
  assert.equal(gitLocation.dbPath, location.dbPath);
  const db = openMemoryDb(gitLocation.dbPath);
  try { assert.equal(createMemoryReader(db).getEntry({ entity_type: 'timeline', entity_id: 'queued-before-git' }).data.body, 'Pending'); }
  finally { db.close(); }
});

test('recent failures follow transitive dependencies and shared files, with summaries', t => {
  const { write, read } = memory(t);
  const a = begin(write, 'Base task');
  write.finalizeRun({ ...a, reason: 'exit' });
  const b = begin(write, 'Middle task', { depends_on: [a.task_id] });
  write.finalizeRun({ ...b, reason: 'exit' });
  const c = begin(write, 'Leaf task', { depends_on: [b.task_id] });
  const fileTask = begin(write, 'Other owner of a file');
  write.recordChange({ run_id: c.run_id, files: ['src/shared/leaf.cjs'] });
  write.recordChecks([
    { run_id: a.run_id, command: 'dependency check', status: 'fail', summary: 'Dependency stopped' },
    { run_id: b.run_id, command: 'middle check', status: 'fail', summary: 'Middle stopped' },
    { run_id: c.run_id, command: 'own check', status: 'fail', summary: 'Own check stopped' },
    { run_id: fileTask.run_id, command: 'shared check', status: 'fail', summary: 'Shared regression', files: ['src/shared/leaf.cjs'] },
    { run_id: fileTask.run_id, command: 'unrelated check', status: 'fail', summary: 'Other file', files: ['src/other.cjs'] },
  ]);
  const related = read.recentFailedChecks({ task_id: c.task_id }).checks;
  assert.deepEqual(new Set(related.map(row => row.command)), new Set(['dependency check', 'middle check', 'own check', 'shared check']));
  assert.equal(related.find(row => row.command === 'shared check').summary, 'Shared regression');
});

test('fixed bugs expose protection commands and a failed protection records the actual run seat and model', t => {
  const { db, write, read } = memory(t);
  const repair = begin(write, 'Fix reader');
  const change = write.recordChange({ run_id: repair.run_id, files: ['src/reader.cjs'] });
  const bug = write.reportBug({ kind: 'owner' }, { title: 'Reader skips a row', description: 'Exact reproduction', files: ['src/reader.cjs'] });
  write.recordChecks([{ id: 'protect-pass', run_id: repair.run_id, command: 'node --test reader', status: 'pass' }]);
  write.updateBug({ kind: 'orchestrator' }, { ...bug, status: 'fixed', fixed_by_change_id: change.change_id, verified_by_check_id: 'protect-pass' });
  assert.deepEqual(read.protectedBugs({ files: ['src/**'] }).bugs[0].protections.map(item => item.command), ['node --test reader']);
  assert.deepEqual(read.protectedBugs({ files: ['tests/**'] }).bugs, []);
  const second = begin(write, 'Follow-up edit');
  write.recordChecks([{ id: 'protect-fail', run_id: second.run_id, command: 'node --test reader', status: 'fail', actor_model: 'claimed' }]);
  assert.equal(write.recordRegression({ ...bug, run_id: second.run_id, check_id: 'protect-fail' }).inserted, false);
  assert.throws(() => write.recordRegression({ ...bug, run_id: repair.run_id, check_id: 'protect-fail' }), { code: 'memory.invalid_evidence' });
  const [observed] = read.getEntry({ entity_type: 'bug', entity_id: bug.bug_id }).data.regressions;
  assert.equal(observed.run_id, second.run_id);
  assert.equal(observed.seat, 'developer/core');
  assert.equal(observed.model, 'gpt-observed');
  assert.equal(db.prepare('SELECT count(*) AS n FROM bug_regressions').get().n, 1);
  assert.equal(read.getEntry({ entity_type: 'bug', entity_id: bug.bug_id }).data.introduced_by_run_id, null);
});

test('Chinese search, file filters, capped contexts and UTF-8 pages preserve the original text', t => {
  const { db, write, read } = memory(t);
  const run = begin(write, '登录页面', { allow: ['src/**'] });
  const long = '已验证登录页面。\n"\\'.repeat(15_000);
  const item = write.appendTimeline({
    task_id: run.task_id, kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: long, files: ['src/login.ts'],
  });
  assert.equal(read.search({ query: '登录页', file: 'src' }).items[0].entity_id, item.id);
  assert.equal(read.search({ query: '登录', kinds: ['timeline'] }).mode, 'like_fallback');
  assert.equal(read.search({ query: '登录页', file: 'other' }).items.length, 0);
  let offset = 0, data = '';
  do {
    const page = read.getEntry({ entity_type: 'timeline', entity_id: item.id, byte_offset: offset });
    assert.equal(page.encoding, 'json');
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 64 * 1024);
    data += page.data;
    offset = page.next_byte_offset;
  } while (offset !== null);
  assert.equal(JSON.parse(data).body, long);
  const original = db.prepare('SELECT body FROM timeline WHERE id=?').get(item.id).body;
  assert.equal(original, long);
  for (const [result, maximum] of [
    [read.buildBriefContext({ taskId: run.task_id, allow: ['src/**'], brief: '登录页面' }), 4096],
    [read.buildBriefContext({ taskId: run.task_id, allow: ['src/**'], small: true }), 1536],
    [read.buildHandoffContext({ folderLabel: 'Example' }), 16384],
  ]) {
    assert.equal(result.bytes, Buffer.byteLength(result.markdown));
    assert.ok(result.bytes <= maximum);
  }
});

test('finalizeRun marks exit with pending decisions as handed_back and keeps needs_decision_json on the run', t => {
  const { db, write } = memory(t);
  const run = begin(write, 'Task with owner decision');
  const decisions = [{ question: 'Pick a default', recommendation: 'Option A' }];
  write.finalizeRun({ ...run, end_reason: 'exit', needs_decision: true, needs_decision_json: decisions, answer_text: 'Ready for choice' });
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(run.task_id).status, 'handed_back');
  assert.deepEqual(JSON.parse(db.prepare('SELECT needs_decision_json FROM runs WHERE id=?').get(run.run_id).needs_decision_json), decisions);
});

test('reportBug rejects blank, short and placeholder titles with memory.invalid_input', t => {
  const { write } = memory(t), actor = { kind: 'orchestrator' };
  for (const title of ['', '   ', 'x', '错', 'unknown', 'Unknown', ' incident ', 'FINDING']) {
    assert.throws(() => write.reportBug(actor, { title, description: 'Real description' }), { code: 'memory.invalid_input' }, JSON.stringify(title));
  }
  assert.ok(write.reportBug(actor, { title: '闪退', description: 'Two-character Chinese title is valid' }).bug_id);
});

test('writable startup repairs stale waiting tasks and legacy placeholder bugs idempotently', t => {
  const dir = makeDir(t), dbDir = path.join(dir, 'store');
  fs.mkdirSync(dbDir, { recursive: true, mode: 0o700 });
  const filename = path.join(dbDir, 'memory.db');
  {
    using seed = openMemoryDb(filename);
    const write = createMemoryWriter(seed, { spoolDir: null });
    const exitRun = begin(write, 'Stale exit waiting');
    write.finalizeRun({ ...exitRun, end_reason: 'exit', answer_source: 'finish-role', answer_text: 'Done', ended_at: 1000 });
    seed.prepare("UPDATE tasks SET status='waiting' WHERE id=?").run(exitRun.task_id);
    const scopeRun = begin(write, 'Stale scope waiting');
    write.finalizeRun({ ...scopeRun, end_reason: 'scope', ended_at: 1001 });
    seed.prepare("UPDATE tasks SET status='waiting' WHERE id=?").run(scopeRun.task_id);
    const noRun = write.planTask({ title: 'Orphaned waiting without runs', description: 'Seed' }).task_id;
    seed.prepare("UPDATE tasks SET status='waiting' WHERE id=?").run(noRun);
    const live = begin(write, 'Live waiting task');
    write.updateMyTask({ taskId: live.task_id, runId: live.run_id, seat: 'developer/core' }, { status: 'waiting', note: 'Still running' });

    const insertBug = seed.prepare(`INSERT INTO bugs(id,title,description,severity,status,found_by_kind,created_at,updated_at)
      VALUES(?,?,?,'unknown','open','legacy',100,100)`);
    insertBug.run('legacy:bug:fixed', 'incident', JSON.stringify({ type: 'incident', cause: 'WAL file grew', fix: 'checkpoint after import' }));
    insertBug.run('legacy:bug:open', 'unknown', JSON.stringify({ type: 'incident', cause: 'Missing timeout guard' }));
    insertBug.run('legacy:bug:empty', 'incident', JSON.stringify({ type: 'incident' }));
  }
  let snapshot;
  for (let pass = 0; pass < 2; pass++) {
    using db = openMemoryDb(filename);
    assert.deepEqual(db.repairedStale, pass === 0 ? { tasks: 3, bugs: 3 } : { tasks: 0, bugs: 0 });
    const tasks = Object.fromEntries(db.prepare('SELECT title,status FROM tasks').all().map(row => [row.title, row.status]));
    assert.deepEqual(tasks, {
      'Stale exit waiting': 'handed_back', 'Stale scope waiting': 'changes_requested',
      'Orphaned waiting without runs': 'handed_back', 'Live waiting task': 'waiting',
    });
    const bugs = Object.fromEntries(db.prepare('SELECT id,title,status FROM bugs').all().map(row => [row.id, [row.title, row.status]]));
    assert.deepEqual(bugs, {
      'legacy:bug:fixed': ['WAL file grew', 'fixed'],
      'legacy:bug:open': ['Missing timeout guard', 'open'],
      'legacy:bug:empty': ['incident', 'wontfix'],
    });
    assert.equal(db.prepare("SELECT count(*) AS n FROM task_events WHERE id LIKE 'repair:stale-waiting:%'").get().n, 3);
    assert.equal(db.prepare("SELECT count(*) AS n FROM bug_events WHERE id LIKE 'repair:legacy-bug:%'").get().n, 3);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    const state = {
      tasks: db.prepare('SELECT id,status,updated_at FROM tasks ORDER BY id').all(),
      bugs: db.prepare('SELECT id,title,status,updated_at FROM bugs ORDER BY id').all(),
      events: db.prepare('SELECT id FROM task_events ORDER BY id').all(),
    };
    if (pass === 0) snapshot = state;
    else assert.deepEqual(state, snapshot);
  }
  // Removing the meta flag and running the repair again is still a no-op with identical state.
  using db = openMemoryDb(filename);
  db.exec("DELETE FROM meta WHERE key='memory.stale_records_repaired_v1'");
  assert.deepEqual(repairStaleRecords(db), { tasks: 0, bugs: 0 });
  assert.deepEqual(db.prepare('SELECT id,status,updated_at FROM tasks ORDER BY id').all(), snapshot.tasks);
  assert.deepEqual(db.prepare('SELECT id,title,status,updated_at FROM bugs ORDER BY id').all(), snapshot.bugs);
});

const KNOWLEDGE_NAME = /^(memory_(digest|annotation|extraction|key)|digest_search|extraction_search|consolidation_|idx_memory_|idx_consolidation_)/;
const schemaNames = db => db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
// Every row of every table that is not part of the knowledge layer, the search tables of the evidence included.
function evidenceRows(db) {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map(row => row.name).filter(name => !KNOWLEDGE_NAME.test(name));
  return Object.fromEntries(tables.map(name => [name, db.prepare('SELECT * FROM ' + name).all().map(row => JSON.stringify(row)).sort()]));
}

test('a writable open drops the retired knowledge layer in place on v5 and leaves every evidence row; a read-only open leaves the file alone', t => {
  const dir = makeDir(t), filename = path.join(dir, 'memory.db');
  openMemoryDb(filename).close();
  {
    // The second writable open has already recorded the one-time startup repairs, as in a database that has been in use.
    using seed = openMemoryDb(filename);
    const write = createMemoryWriter(seed, { spoolDir: null });
    const rule = write.confirmRule({ kind: 'owner', evidence: 'ipc:memory:rule-confirm:drop' },
      { title: 'Compare the numbers', body: 'Every optimisation is measured before and after', scope: 'project' });
    const task = write.planTask({ title: 'Measure the cache', description: 'Edit src/cache.cjs', allow: ['src/cache.cjs'] }).task_id;
    const run = write.createRun({ task_id: task, seat: 'backend', agent: 'codex' }).run_id;
    write.confirmRun(run, { observed_model: 'gpt' });
    write.appendTimeline({ id: 'tl-owner', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: 'Always compare the numbers' });
    write.recordChecks([{ id: 'chk-cache', task_id: task, command: 'node --test tests/cache.test.cjs', status: 'fail', summary: 'Cache miss' }]);
    write.reportBug({ kind: 'orchestrator' }, { title: 'Cache returns stale rows', description: 'Seen after a restart', severity: 'high' });
    write.finalizeRun({ run_id: run, end_reason: 'exit', answer_text: 'Measured' });
    installKnowledgeLayer(seed, { ruleId: rule.rule_id, timelineId: 'tl-owner' });
    assert.equal(seed.prepare('SELECT count(*) AS n FROM memory_key_current').get().n, 2);
    assert.equal(seed.prepare('SELECT count(*) AS n FROM extraction_search_index').get().n, 1);
  }
  const fileBefore = fs.readFileSync(filename);
  let before;
  {
    using readOnly = openMemoryDb(filename, { readOnly: true });
    assert.equal(readOnly.available, true);
    assert.ok(schemaNames(readOnly).some(name => name === 'memory_key_current'), 'a read-only open removes nothing');
    const read = createMemoryReader(readOnly);
    assert.deepEqual(read.listActiveRules([]).map(rule => rule.title), ['Compare the numbers']);
    assert.deepEqual(read.search({ query: 'compare the numbers' }).items.map(item => item.entity_type).sort(), ['rule', 'timeline']);
    assert.equal(read.getEntry({ entity_type: 'extraction', entity_id: 'ext-1' }), null);
    assert.match(read.buildHandoffContext({ folderLabel: 'Repo' }).markdown, /Measure the cache[\s\S]*Cache returns stale rows/);
    assert.doesNotMatch(read.buildHandoffContext({ folderLabel: 'Repo' }).markdown, /Numeric baseline|Candidate rule|release-steps/);
    before = evidenceRows(readOnly);
  }
  assert.deepEqual(fs.readFileSync(filename), fileBefore);
  assert.ok(before.rules.length === 1 && before.tasks.length === 1 && before.runs.length === 1 && before.checks.length === 1
    && before.bugs.length === 1 && before.timeline.length >= 1);

  for (let pass = 0; pass < 2; pass++) {
    using writable = openMemoryDb(filename);
    assert.equal(writable.available, true);
    assert.equal(writable.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    assert.deepEqual(schemaNames(writable).filter(name => KNOWLEDGE_NAME.test(name)), []);
    assert.deepEqual(evidenceRows(writable), before);
    assert.deepEqual(writable.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(writable.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  }
  using fresh = openMemoryDb(path.join(makeDir(t), 'memory.db'));
  assert.deepEqual(schemaNames(fresh).filter(name => KNOWLEDGE_NAME.test(name)), [], 'a new database never gets the knowledge layer');
});

test('a write to the retired keyed memories that an older release left in the queue is acknowledged on replay and stores nothing', t => {
  const dir = makeDir(t), filename = path.join(dir, 'memory.db');
  openMemoryDb(filename).close();
  spoolWrite(dir, 'remember', { id: 'remember-1', at: 5, args: [{ key: 'release-steps', summary: 'How to release', body: 'Tag, then publish' }] }, 'remember-1');
  createMemoryWriter(null, { spoolDir: dir }).appendTimeline({ id: 'after', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send',
    body: 'Queued behind the retired write' });
  assert.equal(fs.readdirSync(path.join(dir, 'pending-writes')).length, 2);
  using db = openMemoryDb(filename);
  assert.deepEqual({ applied: db.spoolResult.applied, failed: db.spoolResult.failed, quarantined: db.spoolResult.quarantined }, { applied: 2, failed: 0, quarantined: undefined });
  assert.deepEqual(fs.readdirSync(path.join(dir, 'pending-writes')), []);
  assert.equal(fs.existsSync(path.join(dir, 'quarantined-writes')), false);
  assert.equal(db.prepare("SELECT body FROM timeline WHERE id='after'").get().body, 'Queued behind the retired write');
  assert.equal(db.prepare("SELECT count(*) AS n FROM memory_writes WHERE id='remember-1'").get().n, 1, 'the write is not replayed again');
  assert.deepEqual(createMemoryReader(db).search({ query: 'release-steps' }).items, []);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'memory_key%'").all(), []);
});

test('a committed write leaves one receipt named by its sequence, flushed outside the write lock, and checks its folder once', t => {
  const dir = makeDir(t);
  using db = openMemoryDb(path.join(dir, 'memory.db'));
  const writer = createMemoryWriter(db);
  const write = id => writer.appendTimeline({ id, kind: 'system_notice', body: 'Receipt ' + id, provenance: 'system_recovery' });
  write('first');
  const exec = db.exec.bind(db), realpath = fs.realpathSync.native, fsync = fs.fsyncSync, rename = fs.renameSync;
  let locked = false;
  const flushes = [], renames = [], resolved = [];
  t.mock.method(db, 'exec', sql => {
    const result = exec(sql);
    locked = sql === 'BEGIN IMMEDIATE' || locked && !/^(COMMIT|ROLLBACK)/.test(sql);
    return result;
  });
  t.mock.method(fs, 'fsyncSync', fd => { flushes.push(locked); return fsync(fd); });
  t.mock.method(fs, 'renameSync', (from, to) => { renames.push(path.basename(path.dirname(to))); return rename(from, to); });
  t.mock.method(fs.realpathSync, 'native', file => { resolved.push(file); return realpath(file); });
  write('second');
  write('third');
  assert.ok(flushes.length >= 2 && !flushes.includes(true), 'no receipt is flushed while the write lock is held');
  assert.deepEqual(renames, ['recovery-writes', 'recovery-writes']);
  assert.deepEqual(resolved, []);
  assert.equal(fs.existsSync(path.join(dir, 'pending-writes')), false);
  const seqs = db.prepare('SELECT seq FROM memory_writes ORDER BY seq').all().map(row => String(row.seq).padStart(16, '0'));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'recovery-writes')).map(name => name.slice(0, 16)), seqs);
});

test('resolveDbPath strips inherited GIT_* repo overrides so another repository cannot hijack the database path', t => {
  const repoA = makeDir(t), repoB = makeDir(t);
  const overrides = {
    GIT_DIR: path.join(repoB, '.git'),
    GIT_WORK_TREE: repoB,
    GIT_COMMON_DIR: path.join(repoB, '.git'),
    GIT_INDEX_FILE: path.join(repoB, '.git', 'index'),
    GIT_NAMESPACE: 'other',
    GIT_OBJECT_DIRECTORY: path.join(repoB, '.git', 'objects'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(repoB, '.git', 'objects'),
  };
  const saved = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  try {
    const resolved = resolveDbPath(repoA);
    assert.equal(resolved.isGit, true);
    assert.equal(fs.realpathSync.native(resolved.gitRoot), fs.realpathSync.native(repoA));
    assert.equal(path.resolve(resolved.dbPath), path.join(fs.realpathSync.native(repoA), '.git', 'agentrix', 'memory.db'));
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('acquireInitLock unlock ignores ENOENT if the lock was already removed so original errors are not masked', t => {
  const dir = makeDir(t, { git: false });
  const unlock = acquireInitLock(dir, { waitForLock: false });
  fs.rmSync(path.join(dir, 'db-init.lock'), { recursive: true, force: true });
  assert.doesNotThrow(() => unlock());
  assert.doesNotThrow(() => unlock());
});
