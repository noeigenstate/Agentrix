const assert = require('node:assert/strict');
const test = require('node:test');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { handoffFailedChecks } = require('../electron/features/memory/query.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { createCheckEvaluationContext, normalizeCommandKey, supersededCheckVerdict } = require('../electron/features/memory/predicates.cjs');

const NOW = Date.now(), SHA = ['a', 'b'].map(letter => letter.repeat(40));

function openFixture(t, checks) {
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  createMemoryWriter(db, { spoolDir: null }).recordChecks(checks.map((check, index) => ({
    id: 'check-' + index, source: 'finish_role', summary: 'Result ' + index, finished_at: NOW, recorded_at: NOW, ...check,
  })));
  return db;
}

// Counts the passed-check rows the evaluation takes from the database, however its statement is prepared.
function countPassReads(t, db) {
  const seen = { queries: 0, rows: 0 }, prepare = db.prepare.bind(db);
  t.mock.method(db, 'prepare', sql => {
    const statement = prepare(sql);
    if (!/FROM checks\s+WHERE status='pass'/.test(sql)) return statement;
    const all = statement.all.bind(statement);
    statement.all = (...args) => { const rows = all(...args); seen.queries++; seen.rows += rows.length; return rows; };
    return statement;
  });
  return seen;
}

test('a handoff reads the passed checks once however many checks failed, and only those of its own period', t => {
  const failed = Array.from({ length: 40 }, (_, index) => ({ command: 'node --test tests/f' + index + '.test.cjs', status: 'fail', recorded_at: NOW - 5000 + index }));
  const passed = Array.from({ length: 30 }, (_, index) => ({ command: 'node --test .\\tests\\f' + index + '.test.cjs', status: 'pass', recorded_at: NOW - 1000 + index }));
  const old = Array.from({ length: 25 }, () => ({ command: 'npm test', status: 'pass', recorded_at: NOW - 30 * 864e5 }));
  const db = openFixture(t, [...old, ...failed, ...passed]), seen = countPassReads(t, db);
  const result = handoffFailedChecks(db, { head: null, limit: 100 });
  assert.deepEqual(result.checks.map(check => check.command), failed.slice(30).map(check => check.command).reverse());
  assert.deepEqual(seen, { queries: 1, rows: 30 });
});

test('the grouped passes give every failed check the verdict a scan of all later passes gives', t => {
  const commands = ['node .\\tests\\a.test.cjs', 'node tests/a.test.cjs', 'node  tests/a.test.cjs', 'node --test -g .\\tests\\a.cjs', 'npm test'];
  // Equal times are frequent, so the row order decides too.
  const checks = Array.from({ length: 240 }, (_, index) => ({
    command: commands[index * 7 % 5], status: ['pass', 'fail', 'error', 'fail'][index * 5 % 4 ^ index % 3 % 2], recorded_at: NOW - 1000 + Math.floor(index * 13 % 240 / 6),
    ...(index % 3 === 0 ? { source: 'ci_github', commit_sha: SHA[index % 2], ci_run_id: 'run-' + index, ci_job_name: 'job' } : {}),
  }));
  const db = openFixture(t, checks), rows = db.prepare('SELECT rowid, * FROM checks ORDER BY recorded_at, rowid').all();
  const ctx = createCheckEvaluationContext(db, { skipGit: true, repoHead: null });
  const found = { pass: 0, none: 0 };
  for (const check of rows.filter(row => row.status !== 'pass')) {
    const later = rows.slice(rows.indexOf(check) + 1).find(row => row.status === 'pass' && normalizeCommandKey(row.command) === normalizeCommandKey(check.command)
      && !(check.source === 'ci_github' && row.source === 'ci_github' && row.commit_sha !== check.commit_sha));
    const verdict = supersededCheckVerdict(db, check, ctx);
    assert.equal(verdict?.reason === 'later_pass' ? verdict.evidenceId : undefined, later?.id);
    found[later ? 'pass' : 'none']++;
  }
  assert.ok(found.pass > 20 && found.none > 0, JSON.stringify(found));
});

// Counts the timeline rows that lookups read, whatever index leads to them: the counter is a condition of every lookup.
function countTimelineReads(t, db) {
  const seen = { rows: 0 }, prepare = db.prepare.bind(db);
  db.function('counted', { varargs: true }, () => { seen.rows++; return 1; });
  t.mock.method(db, 'prepare', sql => prepare(sql.replace(/(FROM timeline(?: INDEXED BY \w+)?\s+WHERE )/, '$1counted(seq) AND ')));
  return seen;
}

test('saving a round reads no more stored rows in a long conversation than in a short one', t => {
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  const seen = countTimelineReads(t, db), writer = createMemoryWriter(db, { spoolDir: null }), session = '11111111-1111-4111-8111-111111111111';
  const shapes = {
    native: { input: n => `native-in:claude:${session}:${n}`, reply: n => `native:claude:${session}:t${n}:reply`, from: { provenance: 'native_event' },
      ask: { kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send' } },
    terminal: { input: n => `terminal-in:claude:${session}:${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`, reply: n => `terminal:claude:${session}:u${n}:reply`,
      from: { provenance: 'transcript_backfill' }, ask: { kind: 'session_input', speaker_kind: 'unknown', provenance: 'transcript_backfill' } },
  };
  const save = ({ input, reply, from, ask }, n) => {
    const row = { speaker_agent: 'claude', provider_session_id: session, turn_id: reply(n).split(':')[3] }, before = seen.rows;
    writer.appendTimeline({ ...row, ...ask, id: input(n), body: 'question ' + n, occurred_at: NOW + n * 1000 });
    const asked = seen.rows - before;
    writer.appendTimeline({ ...row, ...from, kind: 'orchestrator_reply', speaker_kind: 'orchestrator', id: reply(n), body: 'answer ' + n, occurred_at: NOW + n * 1000 + 500 });
    return { asked, replied: seen.rows - before - asked };
  };
  const early = {}, late = {};
  for (let n = 0; n < 200; n++) for (const [name, shape] of Object.entries(shapes)) {
    const reads = save(shape, n);
    if (n === 10) early[name] = reads;
    late[name] = reads;
  }
  assert.ok(early.native.replied > 0, 'the lookups are counted');
  assert.deepEqual(late.native, early.native);
  assert.equal(late.terminal.replied, early.terminal.replied);
  // A terminal input is compared with the session's earlier inputs, which are short, and never with the 400 replies.
  assert.ok(late.terminal.asked <= 200 + early.terminal.asked, `${late.terminal.asked} rows`);
});
