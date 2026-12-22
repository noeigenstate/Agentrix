const assert = require('node:assert/strict');
const test = require('node:test');
require('./fixtures/team-isolation.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryReader, handoffFailedChecks, handoffOpenBugs } = require('../electron/features/memory/query.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const {
  SETTLED_TASK_AGE_MS, createCheckEvaluationContext, isPlaceholderBug, isSettledTask, isStaleWaitingTask,
  isSupersededFailedCheck, normalizeCommandKey, supersededCheckVerdict,
} = require('../electron/features/memory/predicates.cjs');

const NOW = Date.now(), DAY_MS = 24 * 60 * 60 * 1000;

function openFixture(t) {
  const db = openMemoryDb(':memory:');
  t.after(() => db.close());
  return { db, write: createMemoryWriter(db, { spoolDir: null }), read: createMemoryReader(db) };
}

test('read-time predicates answer stale waiting, settled tasks, placeholder bugs and superseded checks from the rows alone', () => {
  assert.equal(isStaleWaitingTask({ status: 'waiting' }, false), true);
  assert.equal(isStaleWaitingTask({ status: 'waiting' }, true), false);
  assert.equal(isStaleWaitingTask({ status: 'handed_back' }, false), false);

  const old = NOW - SETTLED_TASK_AGE_MS, quiet = { hasActiveRun: false, hasOpenBug: false, hasOpenChild: false, now: NOW };
  for (const status of ['handed_back', 'verified', 'accepted', 'cancelled']) assert.equal(isSettledTask({ status, updated_at: old }, quiet), true, status);
  assert.equal(isSettledTask({ status: 'running', updated_at: old }, quiet), false);
  assert.equal(isSettledTask({ status: 'accepted', updated_at: old + 1 }, quiet), false, 'younger than a week');
  for (const busy of ['hasActiveRun', 'hasOpenBug', 'hasOpenChild']) {
    assert.equal(isSettledTask({ status: 'accepted', updated_at: old }, { ...quiet, [busy]: true }), false, busy);
  }

  assert.equal(isPlaceholderBug({ title: 'unknown', description: 'desc' }), true);
  assert.equal(isPlaceholderBug({ title: ' incident ', description: 'desc' }), true);
  assert.equal(isPlaceholderBug({ title: 'x', description: 'desc' }), true);
  assert.equal(isPlaceholderBug({ title: 'Real bug', description: '   ' }), true);
  assert.equal(isPlaceholderBug({ title: '闪退', description: 'Crash on start' }), false);

  assert.equal(isSupersededFailedCheck({ status: 'pass', command: 'npm test' }, { laterPass: { id: 'p1' } }), null);
  assert.equal(isSupersededFailedCheck({ status: 'fail', command: 'npm test' }, { laterPass: { id: 'p1' } }).reason, 'later_pass');
  const oldSha = 'a'.repeat(40), newSha = 'b'.repeat(40);
  assert.equal(
    isSupersededFailedCheck({ status: 'fail', command: 'ci', commit_sha: oldSha }, { activeCommit: newSha, isAncestor: (a, b) => a === oldSha && b === newSha }).reason,
    'commit_superseded',
  );
  assert.equal(
    isSupersededFailedCheck({ status: 'fail', command: 'ci', commit_sha: newSha }, { activeCommit: newSha, isAncestor: () => true }), null,
  );
  assert.equal(normalizeCommandKey('  node  .\\tests\\a.test.cjs '), 'node tests/a.test.cjs');
});

test('the handoff board, open issues and failed checks are filtered from evidence at read time and nothing derived is stored', t => {
  const { db, write, read } = openFixture(t);
  const board = () => read.taskBoard({ exclude_stale_waiting: true, exclude_settled: true });
  const shown = id => board().tasks.some(task => task.id === id);

  // A waiting task is left out once no run of it is open, and shown again while one is.
  const waiting = write.planTask({ task_id: 't-wait', title: 'Waiting on input', description: 'Desc', at: NOW - 2000 }).task_id;
  const run = write.createRun({ run_id: 'r-wait', task_id: waiting, seat: 'backend', agent: 'codex', at: NOW - 1900 }).run_id;
  write.confirmRun(run, { observed_model: 'gpt' });
  write.updateMyTask({ taskId: waiting, runId: run, seat: 'backend' }, { status: 'waiting', note: 'Need input' });
  assert.equal(shown(waiting), true, 'a waiting task with a living run stays on the board');
  db.prepare("UPDATE runs SET ended_at=?, end_reason='exit' WHERE id=?").run(NOW - 1000, run);
  assert.equal(shown(waiting), false);
  assert.equal(board().omitted, 1);

  // A task delivered more than a week ago is left out; an open bug against it, or a recent change, brings it back.
  const settled = write.planTask({ task_id: 't-settled', title: 'Old delivered task', description: 'Shipped long ago' }).task_id;
  const settledRun = write.createRun({ run_id: 'r-settled', task_id: settled, seat: 'backend', agent: 'codex' }).run_id;
  write.finalizeRun({ run_id: settledRun, end_reason: 'exit', answer_text: 'Delivered', ended_at: NOW - 9 * DAY_MS });
  assert.equal(shown(settled), true, 'delivered a moment ago');
  db.prepare('UPDATE tasks SET updated_at=? WHERE id=?').run(NOW - 9 * DAY_MS, settled);
  assert.equal(shown(settled), false);
  assert.equal(board().omitted, 2);
  const bug = write.reportBug({ kind: 'orchestrator' }, { bug_id: 'bug-on-settled', title: 'Regression in old task', description: 'Body' }).bug_id;
  db.prepare('UPDATE bugs SET fixed_by_task_id=? WHERE id=?').run(settled, bug);
  assert.equal(shown(settled), true, 'an open bug keeps the task on the board');
  assert.equal(read.taskBoard({}).omitted, undefined, 'the plain board leaves nothing out');

  // Placeholder bugs never reach the handoff; a real one does.
  db.prepare(`INSERT INTO bugs(id,title,description,severity,status,found_by_kind,created_at,updated_at)
    VALUES('bug-placeholder','unknown','Legacy empty','unknown','open','legacy',?,?)`).run(NOW - 3000, NOW - 3000);
  assert.deepEqual(handoffOpenBugs(db).bugs.map(item => item.id), [bug]);
  assert.equal(handoffOpenBugs(db).total, 1);

  // A failed check is shown until the same command passes later.
  write.recordChecks([{ id: 'chk-fail', command: 'npm run unique-fail', status: 'fail', summary: 'Broken', recorded_at: NOW - 1000 }]);
  assert.deepEqual(handoffFailedChecks(db).checks.map(check => check.id), ['chk-fail']);
  write.recordChecks([{ id: 'chk-pass', command: 'npm run unique-fail', status: 'pass', summary: 'Fixed', recorded_at: NOW - 500 }]);
  assert.deepEqual(handoffFailedChecks(db), { checks: [], total: 0 });

  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type IN ('table','view') ORDER BY name").all().map(row => row.name);
  for (const name of ['memory_annotations', 'memory_digests', 'memory_extractions', 'memory_key_revisions', 'memory_key_current', 'consolidation_state']) {
    assert.equal(tables.includes(name), false, name);
  }
});

test('supersededCheckVerdict marks a failed CI check superseded when a newer non-pass rerun replaces it', t => {
  const { db, write } = openFixture(t);
  const sha = 'c'.repeat(40);
  write.recordChecks([
    {
      id: 'ci-fail-old', source: 'ci_github', commit_sha: sha, command: 'CI / test', ci_run_id: '100', ci_job_name: 'unit',
      status: 'fail', summary: 'Attempt 1 failed', finished_at: NOW - 2000, recorded_at: NOW - 2000,
    },
    {
      id: 'ci-fail-new', source: 'ci_github', commit_sha: sha, command: 'CI / test', ci_run_id: '101', ci_job_name: 'unit',
      status: 'fail', summary: 'Attempt 2 failed', finished_at: NOW - 1000, recorded_at: NOW - 1000,
    },
  ]);
  const readCheck = id => db.prepare('SELECT rowid, * FROM checks WHERE id=?').get(id);
  const ctx = createCheckEvaluationContext(db, { skipGit: true, repoHead: sha });

  const oldVerdict = supersededCheckVerdict(db, readCheck('ci-fail-old'), ctx);
  assert.ok(oldVerdict);
  assert.equal(oldVerdict.reason, 'ci_rerun');
  assert.equal(oldVerdict.evidenceId, 'ci-fail-new');
  assert.equal(supersededCheckVerdict(db, readCheck('ci-fail-new'), ctx), null);
  assert.deepEqual(handoffFailedChecks(db, { skipGit: true, repoHead: sha }).checks.map(check => check.id), ['ci-fail-new']);
});
