const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { createRunFacts } = require('../electron/app/run-facts.cjs');
const { openMemoryDb, resolveDbPath, spoolWrite } = require('../electron/features/memory/db.cjs');
const { createMemoryReader, listRunFacts } = require('../electron/features/memory/query.cjs');
const { createMemoryWriter, recordRunFact } = require('../electron/features/memory/write.cjs');

function location(t) {
  const base = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(base, 'agentrix-run-facts-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(dir)), base);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  initMemoryTestGit(dir);
  return { dir, filename: path.join(dir, 'memory.db') };
}

const input = (id, sessionId, at) => ({ type: 'dispatch-input', id, sessionId, at, entryId: 'entry', inputId: null, origin: 'owner', ownerMessageIds: ['msg'] });
const receipt = { type: 'control-receipt', id: 'run-a', messageId: 'msg', status: 'rejected', reason: 'role ended', at: 4 };

test('a 1.6.8-shaped database stays at v5 and remains writable by a v5 client after run facts are added', t => {
  const { dir, filename } = location(t);
  const v5 = openMemoryDb(filename);
  createMemoryWriter(v5).appendTimeline({ id: 'retained', kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: 'Retained record' });
  v5.exec('DROP TABLE IF EXISTS run_facts; PRAGMA user_version = 5');
  v5.close();
  const readOnly = openMemoryDb(filename, { readOnly: true });
  try {
    assert.equal(readOnly.available, true);
    assert.equal(readOnly.prepare("SELECT name FROM sqlite_schema WHERE name='run_facts'").get(), undefined);
    assert.deepEqual(listRunFacts(readOnly, { runId: receipt.id }), []);
  } finally { readOnly.close(); }

  const restored = openMemoryDb(filename);
  try {
    assert.equal(restored.prepare('PRAGMA user_version').get().user_version, 5);
    assert.equal(restored.prepare('SELECT id FROM timeline').get().id, 'retained');
    assert.equal(recordRunFact(restored, receipt).added, 1);
    assert.equal(restored.prepare('SELECT count(*) AS n FROM runs').get().n, 0);
    assert.throws(() => restored.exec('UPDATE run_facts SET occurred_at = 42'), /append-only/);
    assert.throws(() => restored.exec('DELETE FROM run_facts'), /append-only/);
  } finally { restored.close(); }
  assert.equal(fs.existsSync(path.join(dir, 'backups', 'memory.v5.pre-migrate.db')), false);

  const old = new DatabaseSync(filename);
  try {
    assert.equal(old.prepare('PRAGMA user_version').get().user_version, 5);
    assert.equal(old.prepare('PRAGMA quick_check(1)').get().quick_check, 'ok');
    old.exec(`INSERT INTO timeline(id,kind,speaker_kind,body,provenance,occurred_at,recorded_at)
      VALUES ('v5-writer','owner_ask','owner','Old client still writes','ipc_send',1,1)`);
    assert.deepEqual(old.prepare('SELECT id FROM timeline ORDER BY seq').all().map(row => row.id), ['retained', 'v5-writer']);
  } finally { old.close(); }

  const reopened = openMemoryDb(filename);
  try { assert.deepEqual(listRunFacts(reopened, { runId: receipt.id }), [receipt]); }
  finally { reopened.close(); }
});

test('an open of an upgraded v5 project needs no write lock to check run facts', t => {
  const { filename } = location(t);
  openMemoryDb(filename).close();
  using owner = openMemoryDb(filename);
  owner.exec('BEGIN IMMEDIATE');
  const opened = openMemoryDb(filename, { waitForLock: false });
  try {
    assert.equal(opened.available, true, opened.error?.message);
    assert.deepEqual(listRunFacts(opened, { runId: 'empty' }), []);
  } finally {
    opened.close();
    owner.exec('ROLLBACK');
  }
});

test('facts retain the full input, deduplicate by identity and read by run or session in time order', t => {
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  const withdrawn = { type: 'withdrawn', id: 'run-a', messageId: 'msg' };
  const control = { type: 'intervention', id: 'run-a', messageId: 'msg', at: 3, text: 'UniqueControlFixture', custom: { value: true } };
  const preferences = input('run-b', 'session-x', 2), unrelated = input('run-c', 'session-y', 1);
  const queued = { ...receipt, at: 1, status: 'queued' };
  delete queued.reason;
  for (const fact of [receipt, control, preferences, queued, withdrawn, unrelated]) assert.equal(recordRunFact(db, fact).added, 1);
  for (const fact of [{ ...receipt, at: 10 }, { ...control, type: 'stop' }, { ...preferences, inputId: 'retry' }, withdrawn]) {
    assert.deepEqual(recordRunFact(db, fact), { added: 0, dropped: 0 });
  }
  assert.deepEqual(listRunFacts(db, { runId: 'run-a', sessionId: 'session-x' }), [withdrawn, queued, preferences, control, receipt]);
  assert.deepEqual(listRunFacts(db, { runId: 'run-a', types: ['control-receipt'], limit: 1 }), [queued]);
  assert.deepEqual(listRunFacts(db, { sessionId: 'session-y' }), [unrelated]);
  assert.deepEqual(listRunFacts(db, { types: ['withdrawn'] }), []);
  assert.deepEqual(db.prepare("SELECT id FROM run_facts WHERE message_id='msg' ORDER BY id").all().map(row => row.id),
    ['ct:run-a:msg', 'rc:run-a:msg:queued', 'rc:run-a:msg:rejected', 'wd:run-a:msg']);
  assert.equal(db.prepare('SELECT count(*) AS n FROM timeline').get().n, 0);
  assert.deepEqual(createMemoryReader(db).search({ query: 'UniqueControlFixture' }).items, []);
});

test('session reads include controls of every associated run and exact message matches from unlinked runs', t => {
  const db = openMemoryDb(':memory:'), writer = createMemoryWriter(db);
  t.after(() => db.close());
  for (const [run_id, session] of [['first', 'resumed'], ['second', 'resumed'], ['unrelated', 'elsewhere']]) {
    writer.createRun({ run_id, title: run_id, description: 'Synthetic run' });
    writer.confirmRun(run_id, { provider_session_id: session });
  }
  const facts = [
    { type: 'intervention', id: 'first', messageId: 'first-message', at: 1, text: 'Earlier owner message' },
    { type: 'withdrawn', id: 'first', messageId: 'first-message', at: 2 },
    { type: 'stop', id: 'second', messageId: 'worker-stop', at: 3 },
    input('orphan-input-run', 'resumed', 4),
    { type: 'intervention', id: 'orphan-input-run', messageId: 'orphan-input-msg', at: 5 },
    { type: 'intervention', id: 'oldest', messageId: 'legacy-message', at: 6 },
    { type: 'intervention', id: 'oldest', messageId: 'different-message', at: 7 },
    { type: 'stop', id: 'unrelated', messageId: 'unrelated-stop', at: 8 },
  ];
  for (const fact of facts) assert.equal(writer.run_fact(fact).added, 1);
  assert.deepEqual(listRunFacts(db, { sessionId: 'resumed' }), facts.slice(0, 5));
  assert.deepEqual(listRunFacts(db, { messageIds: ['legacy-message', 1, null, ''] }), [facts[5]]);
  assert.deepEqual(listRunFacts(db, { runId: 'first', sessionId: 'resumed', messageIds: ['first-message', 'legacy-message'],
    types: ['intervention', 'withdrawn', 'stop'] }), facts.slice(0, 6).filter(fact => fact.type !== 'dispatch-input'));
});

test('invalid or oversized facts are counted and discarded', t => {
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  const valid = input('run-a', 'session-x', 1);
  const cyclic = { ...receipt }; cyclic.extra = cyclic;
  const invalid = [null, { ...valid, id: '' }, { ...valid, inputId: undefined }, { ...valid, sessionId: 42 },
    { ...valid, ownerMessageIds: [null] }, { ...valid, at: -1 }, { ...receipt, status: 'never' },
    { ...receipt, reason: 42 }, { ...receipt, reason: '字'.repeat(22000) }, { ...receipt, type: 'end' }, cyclic];
  for (const fact of invalid) assert.deepEqual(recordRunFact(db, fact), { added: 0, dropped: 1 });
  assert.deepEqual(recordRunFact(db, valid), { added: 1, dropped: 0 });
  assert.deepEqual(listRunFacts(db, { runId: 'run-a' }), [valid]);
});

test('run_fact spool operations recover once even if two writes report the same fact', t => {
  const { dir, filename } = location(t);
  for (const id of ['one', 'two']) spoolWrite(dir, 'run_fact', { id, at: 100, args: [receipt] }, id);
  const db = openMemoryDb(filename);
  try {
    assert.deepEqual(db.spoolResult, { applied: 2, failed: 0 });
    assert.deepEqual(listRunFacts(db, { runId: 'run-a' }), [receipt]);
    assert.equal(db.prepare('SELECT count(*) AS n FROM memory_writes').get().n, 2);
  } finally { db.close(); }
});

test('existing v5 run_facts upgrades in place for role-result-read facts without losing rows or storing answer text', t => {
  const { filename } = location(t);
  const initial = openMemoryDb(filename);
  initial.exec('DROP TABLE IF EXISTS run_facts');
  initial.exec(`
    CREATE TABLE run_facts (
      id TEXT PRIMARY KEY NOT NULL,
      run_id TEXT NOT NULL,
      provider_session_id TEXT,
      type TEXT NOT NULL CHECK(type IN ('dispatch-input','control-receipt','intervention','stop','withdrawn')),
      message_id TEXT,
      occurred_at INTEGER,
      fact_json TEXT NOT NULL
    );
    CREATE INDEX idx_run_facts_run ON run_facts(run_id, occurred_at);
    CREATE INDEX idx_run_facts_session ON run_facts(provider_session_id, occurred_at);
    CREATE INDEX idx_run_facts_message ON run_facts(message_id, occurred_at);
    CREATE TRIGGER protect_run_facts_UPDATE BEFORE UPDATE ON run_facts
      BEGIN SELECT raise(ABORT, 'memory history is append-only'); END;
    CREATE TRIGGER protect_run_facts_DELETE BEFORE DELETE ON run_facts
      BEGIN SELECT raise(ABORT, 'memory history is append-only'); END;
  `);
  assert.equal(recordRunFact(initial, receipt).added, 1);
  initial.close();

  const upgraded = openMemoryDb(filename);
  try {
    assert.equal(upgraded.prepare('PRAGMA user_version').get().user_version, 5);
    const readOne = { type: 'role-result-read', id: 'run-a', callId: 'call-1', found: true, source: 'finish-role', empty: false, at: 10 };
    const readTwo = { type: 'role-result-read', id: 'run-a', callId: 'call-2', found: false, source: 'not-found', empty: true, at: 20 };
    assert.deepEqual(recordRunFact(upgraded, readOne), { added: 1, dropped: 0 });
    assert.deepEqual(recordRunFact(upgraded, readTwo), { added: 1, dropped: 0 });
    assert.deepEqual(recordRunFact(upgraded, readOne), { added: 0, dropped: 0 });
    assert.deepEqual(recordRunFact(upgraded, { ...readOne, callId: 'call-3', answer: 'secret text' }), { added: 0, dropped: 1 });
    assert.deepEqual(recordRunFact(upgraded, { ...readOne, callId: 'call-4', source: 'bogus' }), { added: 0, dropped: 1 });
    assert.deepEqual(listRunFacts(upgraded, { runId: 'run-a' }), [receipt, readOne, readTwo]);
    assert.throws(() => upgraded.exec('DELETE FROM run_facts'), /append-only/);
  } finally { upgraded.close(); }
});

// Every shape of folder a project can be, by name.
function projectFolders(t) {
  const { dir } = location(t), at = name => path.join(dir, name);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', windowsHide: true });
  for (const name of ['repo/sub', 'early', 'bare', 'broken/.git', 'repo/half/.git/objects', 'no-head/.git', 'set-bare', 'elsewhere']) fs.mkdirSync(at(name), { recursive: true });
  for (const name of ['repo', 'no-head', 'set-bare', 'elsewhere']) initMemoryTestGit(at(name));
  // A `.git` that is not whole is none to Git, which looks further up; a repository's own settings can take its work tree away or move it.
  fs.writeFileSync(at('repo/half/.git/HEAD'), 'ref: refs/heads/main\n'); fs.writeFileSync(at('no-head/.git/HEAD'), '');
  git(at('set-bare'), 'config', 'core.bare', 'true'); git(at('elsewhere'), 'config', 'core.worktree', at('early'));
  git(at('repo'), '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'first');
  git(at('repo'), 'worktree', 'add', '-q', at('linked'));
  openMemoryDb(resolveDbPath(at('repo'), { create: true }).dbPath).close();
  // A record begun before the folder became a repository stays where it is.
  fs.mkdirSync(at('early/.agentrix')); openMemoryDb(at('early/.agentrix/memory.db')).close(); initMemoryTestGit(at('early'));
  git(at('bare'), 'init', '-q', '--bare');
  const plain = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agentrix-plain-'));
  t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
  return { plain, repo: at('repo'), sub: at('repo/sub'), linked: at('linked'), early: at('early'), bare: at('bare'), broken: at('broken'), missing: at('missing'),
    half: at('repo/half'), noHead: at('no-head'), setBare: at('set-bare'), elsewhere: at('elsewhere') };
}

test('the record’s place read from Git’s files is the one Git names, for every shape of project folder', t => {
  const physical = found => found && { ...found, dir: path.normalize(found.dir), gitRoot: found.gitRoot && path.normalize(found.gitRoot) };
  for (const [name, folder] of Object.entries(projectFolders(t))) {
    assert.deepEqual(physical(resolveDbPath(folder, { fromFiles: true })), physical(resolveDbPath(folder)), name);
  }
});

test('a folder whose Git files cannot be read is left to Git', t => {
  const { repo, sub } = projectFolders(t), stat = fs.statSync;
  t.mock.method(fs, 'statSync', (file, options) => {
    if (file === path.join(repo, '.git')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return stat(file, options);
  });
  assert.equal(resolveDbPath(sub, { fromFiles: true })?.isGit, true);
});

test('a project’s past seats are read without starting Git, which holds the window for each project', t => {
  const { repo, linked, plain } = projectFolders(t), saved = process.env.PATH;
  const db = openMemoryDb(resolveDbPath(repo).dbPath);
  createMemoryWriter(db).createRun({ seat: 'devops', title: 'Prior run', started_at: 20 });
  db.close();
  t.after(() => { process.env.PATH = saved; });
  process.env.PATH = '';
  assert.equal(resolveDbPath(repo), null, 'no Git can start here');
  const read = folder => createRunFacts({}).readUsedSeats({ kind: 'local', path: folder });
  assert.deepEqual([read(repo), read(linked), read(plain)], [['devops'], ['devops'], []]);
});

test('recordControlFact and memory worker resolve standard Git repos without spawning Git', async t => {
  const { dir } = location(t);
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-mem-nofork-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
  const savedPath = process.env.PATH;
  t.after(() => { process.env.PATH = savedPath; });
  process.env.PATH = '';
  const memory = createMainMemory({ userData, report: assert.fail });
  const project = { id: 'p-nofork', kind: 'local', path: dir };
  try {
    assert.equal(memory.recordControlFact(project, dir, { type: 'stop', id: 'run-nf', messageId: 'm-nf', at: 10 }), true);
    const seats = await memory.openProjectMemory(project, 'used-seats', {}, dir);
    assert.deepEqual(seats, { available: true, seats: [] });
  } finally {
    await memory.releaseProject(project);
    await memory.flush();
  }
});

test('readUsedSeatsAsync reads through memory worker, deduplicates in-flight calls, caches on hit and retries after unavailability', async () => {
  const project = { id: 'p-async', kind: 'local', path: path.join(os.tmpdir(), 'agx-async-seats') };
  let calls = 0, release;
  let nextResult = { available: false, seats: [] };
  const memory = {
    openProjectMemory(_project, op) {
      assert.equal(op, 'used-seats');
      calls++;
      return new Promise(resolve => { release = () => resolve(nextResult); });
    },
  };
  const facts = createRunFacts({ memory, projectOf: () => project });
  const first = facts.readUsedSeatsAsync(project), second = facts.readUsedSeatsAsync(project);
  await Promise.resolve();
  assert.equal(calls, 1, 'concurrent reads share one worker call');
  release();
  assert.deepEqual(await Promise.all([first, second]), [[], []]);
  nextResult = { available: true, seats: ['devops', 'security'] };
  const retry = facts.readUsedSeatsAsync(project);
  await Promise.resolve();
  assert.equal(calls, 2, 'unavailable result is not cached so a later call retries');
  release();
  assert.deepEqual(await retry, ['devops', 'security']);
  assert.deepEqual(await facts.readUsedSeatsAsync(project), ['devops', 'security']);
  assert.deepEqual(facts.readUsedSeats(project), ['devops', 'security']);
  assert.equal(calls, 2, 'cached seats satisfy both async and sync reads without reopening SQLite');
});

test('batched teamEntries and single-query listRules match anchors, revert flags, outdated contracts and revoke reasons', t => {
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  const writer = createMemoryWriter(db, { spoolDir: null });
  const reader = createMemoryReader(db);
  const author = writer.createRun({ run_id: 'r-author', seat: 'backend', title: 'Build API', description: 'desc', started_at: 10 });
  writer.createRun({ run_id: 'r-open', seat: 'frontend', title: 'Consume API', description: 'desc', started_at: 20 });
  const actor = { kind: 'role', run_id: 'r-author', task_id: author.task_id };
  const c1 = writer.proposeEntry(actor, { kind: 'contract', key: 'api-v', title: 'API v1', paths: ['src/**'],
    subject: 'API', provider_paths: ['src/api/**'], consumer_paths: ['src/ui/**'], terms: ['v1'] });
  writer.confirmEntry({ kind: 'owner', evidence: 'ipc:memory:entry-confirm:c1' }, { entry_id: c1.entry_id });
  writer.run_fact({ type: 'contracts-delivered', id: 'r-open', source: 'brief', at: 25, contracts: [{ key: 'api-v', version: 1 }] });
  const c2 = writer.proposeEntry(actor, { kind: 'contract', key: 'api-v', title: 'API v2', paths: ['src/**'],
    subject: 'API', provider_paths: ['src/api/**'], consumer_paths: ['src/ui/**'], terms: ['v2'] });
  writer.confirmEntry({ kind: 'owner', evidence: 'ipc:memory:entry-confirm:c2' }, { entry_id: c2.entry_id });
  const r1 = writer.confirmRule({ kind: 'owner', evidence: 'ipc:memory:rule-confirm:r1' }, { title: 'Rule', body: 'Body v1', scope: 'project', scope_paths: [] });
  const r2 = writer.confirmRule({ kind: 'owner', evidence: 'ipc:memory:rule-confirm:r2' }, { rule_id: r1.rule_id, title: 'Rule', body: 'Body v2', scope: 'project', scope_paths: [] });
  writer.revokeRule({ kind: 'owner', evidence: 'ipc:memory:rule-revoke:r2' }, r2.rule_id, 'No longer needed');

  const { entries } = reader.teamEntries({ lead: true, all: true }, { history: true, limit: 50 });
  const live = entries.find(e => e.id === c2.entry_id);
  assert.equal(live.task?.title, 'Build API');
  assert.ok(live.events.length >= 2);
  assert.deepEqual(live.flags, ['contract_outdated']);
  assert.deepEqual(live.outdated_runs, [{ run_id: 'r-open', seat: 'frontend', version: 1 }]);

  const rules = reader.listRules();
  const superseded = rules.find(r => r.id === r1.rule_id);
  const revoked = rules.find(r => r.status === 'revoked');
  assert.equal(superseded.status, 'superseded');
  assert.ok(revoked);
  assert.equal(revoked.reason, 'No longer needed');
});
