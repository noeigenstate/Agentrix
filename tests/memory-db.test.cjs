const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { promisify } = require('node:util');
require('./fixtures/team-isolation.cjs');
const { openMemoryDb, resolveDbPath, runInTx, SCHEMA_VERSION } = require('../electron/features/memory/db.cjs');
const { codeFingerprint, createMemoryReader } = require('../electron/features/memory/query.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');

const exec = promisify(execFile);
const dbModule = require.resolve('../electron/features/memory/db.cjs');
const writerModule = require.resolve('../electron/features/memory/write.cjs');
const p95 = times => times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1];

function makeDir(t) {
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

test('failed writes roll back and replay, while a newer schema refuses the connection', t => {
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
  applied.exec('PRAGMA user_version=' + (SCHEMA_VERSION + 1));
  applied.close();
  assert.throws(() => openMemoryDb(filename), { code: 'memory.unsupported_schema_version' });
});

test('an existing v1 database keeps its checks when the fingerprint evidence field is added', t => {
  const dir = makeDir(t), filename = path.join(dir, 'memory.db');
  const original = openMemoryDb(filename);
  try {
    createMemoryWriter(original).recordChecks([{ id: 'old-check', command: 'test', status: 'pass', code_fingerprint: 'old-state' }]);
    original.exec('DROP INDEX idx_checks_state_failed; ALTER TABLE checks DROP COLUMN code_fingerprint_inferred; PRAGMA user_version=1');
  } finally { original.close(); }
  const modern = openMemoryDb(filename, { waitForLock: false });
  assert.equal(modern.available, true, modern.error);
  try {
    const check = createMemoryReader(modern).findCheckResult({ command: 'test', code_fingerprint: 'old-state' });
    assert.equal(modern.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    assert.equal(check.id, 'old-check');
    assert.equal(check.code_fingerprint_inferred, 0);
    assert.ok(fs.existsSync(path.join(dir, 'backups', 'memory.v1.pre-migrate.db')));
  } finally { modern.close(); }
});

test('role completion keeps realization unverified and only the owner can accept', t => {
  const { db, write, read } = memory(t);
  const run = begin(write, 'Task with evidence');
  const binding = { taskId: run.task_id, runId: run.run_id, seat: 'developer/core' };
  assert.throws(() => write.updateMyTask({ ...binding, seat: 'reviewer' }, { status: 'waiting', note: 'Waiting' }), { code: 'memory.unbound_task' });
  assert.throws(() => write.updateMyTask(binding, { status: 'verified', note: 'Claim' }), { code: 'memory.role_status_forbidden' });
  assert.equal(write.updateMyTask(binding, { status: 'waiting', note: 'Waiting' }).status, 'waiting');
  const result = { ...run, end_reason: 'exit', needs_decision_json: [], answer_text: 'Done', checks: [{ command: 'node --test', status: 'pass' }] };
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
  }), { code: 'unverified_task' });
  write.transitionTask({ kind: 'orchestrator' }, { task_id: run.task_id, status: 'verified', evidence_kind: 'check_pass', evidence_ref: checkId });
  const proof = write.appendTimeline({
    task_id: run.task_id, kind: 'owner_acceptance', speaker_kind: 'owner', provenance: 'grade_ipc', body: 'Accepted',
    metadata: { outcome: 'passed' },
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
  git('init', '-q');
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
  const dir = makeDir(t);
  const location = resolveDbPath(dir, { create: true });
  assert.equal(location.isGit, false);
  const db = openMemoryDb(location.dbPath);
  const record = createMemoryWriter(db).appendTimeline({ kind: 'system_notice', body: 'Kept across Git init', provenance: 'system_recovery' });
  db.close();
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'pipe' });
  const gitLocation = resolveDbPath(dir, { create: true });
  assert.equal(gitLocation.isGit, true);
  assert.equal(gitLocation.dbPath, location.dbPath);
  execFileSync('git', ['check-ignore', '-q', '.agentrix/memory.db'], { cwd: dir, stdio: 'pipe' });
  const reopened = openMemoryDb(gitLocation.dbPath);
  try { assert.equal(createMemoryReader(reopened).getEntry({ entity_type: 'timeline', entity_id: record.id }).data.body, 'Kept across Git init'); }
  finally { reopened.close(); }
});

test('initializing Git keeps queued writes when the standalone database has not been created', t => {
  const dir = makeDir(t);
  const location = resolveDbPath(dir, { create: true });
  const writer = createMemoryWriter(null, { spoolDir: location.dir });
  const result = writer.appendTimeline({ id: 'queued-before-git', kind: 'system_notice', provenance: 'system_recovery', body: 'Pending' });
  assert.equal(result.spooled, true);
  assert.equal(fs.existsSync(location.dbPath), false);
  execFileSync('git', ['init', '-q', '--template='], { cwd: dir, stdio: 'pipe' });
  const gitLocation = resolveDbPath(dir, { create: true });
  assert.equal(gitLocation.dbPath, location.dbPath);
  const db = openMemoryDb(gitLocation.dbPath);
  try { assert.equal(createMemoryReader(db).getEntry({ entity_type: 'timeline', entity_id: 'queued-before-git' }).data.body, 'Pending'); }
  finally { db.close(); }
});

test('recent failures follow transitive dependencies and shared files, with summaries', t => {
  const { write, read } = memory(t);
  const a = begin(write, 'Base task');
  const b = begin(write, 'Middle task', { depends_on: [a.task_id] });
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
