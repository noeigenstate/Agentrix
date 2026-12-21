const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { syncNewCommits, syncGitHubCi } = require('../electron/features/memory/git-ci-sync.cjs');
const { importLegacyProject } = require('../electron/features/memory/import-legacy.cjs');
const { createMemoryReader } = require('../electron/features/memory/query.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'memory-git-'));
  initMemoryTestGit(root);
  const db = openMemoryDb(path.join(root, 'db', 'memory.db'), { spoolDir: path.join(root, 'db') });
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, db, writer: createMemoryWriter(db) };
}

function isolatedGit(root) {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'unused-global-config'),
    GIT_DEFAULT_HASH: 'sha1',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  for (const key of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|NAMESPACE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i.test(key)) delete env[key];
  }
  return (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', windowsHide: true }).trim();
}

function initGit(root) {
  const git = isolatedGit(root);
  return (description, parent) => {
    git('add', '--all', '--', 'work');
    const tree = git('write-tree');
    const sha = git('commit-tree', tree, '-m', description, ...(parent ? ['-p', parent] : []));
    git('update-ref', 'HEAD', sha);
    return sha;
  };
}

test('Git sync reads verified commits, including renames and binary file counts, and resumes from its saved head', async t => {
  const { db, root } = fixture(t), commit = initGit(root);
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, '旧文件.txt'), 'one\ntwo\nthree\n');
  fs.writeFileSync(path.join(work, 'binary.dat'), Buffer.from([0, 1, 2, 3]));
  const first = commit('first');
  assert.deepEqual(await syncNewCommits(db, work), { added: 1, head: first });
  fs.renameSync(path.join(work, '旧文件.txt'), path.join(work, '新文件.txt'));
  fs.appendFileSync(path.join(work, '新文件.txt'), 'four\n');
  const second = commit('rename', first);
  assert.deepEqual(await syncNewCommits(db, work), { added: 1, head: second });
  assert.deepEqual(await syncNewCommits(db, work), { added: 0, head: second });
  const rows = db.prepare('SELECT file_path, old_path, op, lines_added, lines_deleted FROM change_files WHERE change_id = ?');
  const names = Object.fromEntries(rows.all('commit:' + first).map(row => [row.file_path, { ...row }]));
  assert.deepEqual(names['work/binary.dat'], { file_path: 'work/binary.dat', old_path: null, op: 'A', lines_added: null, lines_deleted: null });
  assert.equal(names['work/旧文件.txt'].lines_added, 3);
  assert.deepEqual({ ...rows.get('commit:' + second) },
    { file_path: 'work/新文件.txt', old_path: 'work/旧文件.txt', op: 'R', lines_added: 1, lines_deleted: 0 });
  const changes = db.prepare('SELECT commit_sha, parent_sha, task_id, attribution_confidence FROM changes ORDER BY recorded_at').all();
  assert.deepEqual(changes.map(row => [row.commit_sha, row.parent_sha, row.task_id, row.attribution_confidence]),
    [[first, null, null, 'unknown'], [second, first, null, 'unknown']]);
});

const SHA = 'f'.repeat(40);
const run = (id, conclusion, extra = {}) => ({
  databaseId: id, headSha: SHA, workflowName: 'Checks', status: 'completed', conclusion,
  url: 'https://example.invalid/actions/runs/' + id, startedAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:01:00Z', ...extra,
});

test('legacy Git import does not duplicate a commit already synced live', async t => {
  const { db, root } = fixture(t), commit = initGit(root);
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'file.txt'), 'one\n');
  const sha = commit('Single change');
  assert.equal((await syncNewCommits(db, work)).added, 1);
  assert.equal((await importLegacyProject(db, { repoRoot: work })).git_commits, 0);
  assert.deepEqual(createMemoryReader(db).fileHistory({ path: 'work/file.txt' }).entries.map(row => row.change_id), ['commit:' + sha]);
});

function github(list, jobs = []) {
  return async (file, args, { env }) => {
    if (file === 'git') { assert.ok(args.includes('rev-parse')); return { stdout: SHA + '\n' }; }
    assert.equal(file, 'gh');
    assert.equal(env.GH_PROMPT_DISABLED, '1');
    if (args[1] === 'list') {
      assert.equal(args[args.indexOf('--commit') + 1], SHA);
      return { stdout: JSON.stringify(list.slice(0, Number(args[args.indexOf('--limit') + 1]))) };
    }
    assert.equal(args[1], 'view');
    return { stdout: JSON.stringify({ headSha: SHA, jobs }) };
  };
}

test('CI details count checks past the display limit and flag an incomplete read', async t => {
  const { db, root } = fixture(t);
  for (const limit of [1, undefined, 30]) {
    const count = limit ?? 10;
    const list = Array.from({ length: count }, (_, i) => run(i + 1, 'success'));
    list.push(run(count + 1, '', { status: 'in_progress' }), run(count + 2, 'failure'));
    const result = await syncGitHubCi(db, root, { details: true, limit, execFile: github(list) });
    assert.deepEqual([result.runs.length, result.total, result.passed, result.running, result.failed], [count, count + 2, count, 1, 1]);
    assert.ok(!result.incomplete);
  }
  const full = Array.from({ length: 101 }, (_, i) => run(i + 1, 'success'));
  const result = await syncGitHubCi(db, root, { details: true, execFile: github(full) });
  assert.equal(result.incomplete, true);
  const complete = await syncGitHubCi(db, root, { details: true, execFile: github(full.slice(0, 100)) });
  assert.deepEqual([complete.total, complete.passed, !!complete.incomplete], [100, 100, false]);
});

test('CI reads only the requested commit and records bounded failure evidence for a linked task', async t => {
  const { db, root, writer } = fixture(t);
  const task = writer.planTask({ title: 'linked', description: 'test this change' }).task_id;
  const unrelated = writer.planTask({ title: 'unrelated', description: 'unlinked' }).task_id;
  writer.linkCommit({ sha: SHA, task_ids: [task] });
  const execFile = github([run(123, 'failure'), run(456, 'success', { headSha: 'a'.repeat(40) })],
    [{ name: 'Build ' + '失败'.repeat(5000), status: 'completed', conclusion: 'failure' }]);
  assert.deepEqual(await syncGitHubCi(db, root, { sha: SHA, execFile }), { available: true, checksAdded: 1 });
  assert.deepEqual(await syncGitHubCi(db, root, { sha: SHA, execFile }), { available: true, checksAdded: 0 });
  const check = db.prepare('SELECT * FROM checks').get();
  assert.equal(check.ci_run_id, '123');
  assert.equal(check.status, 'fail');
  assert.match(check.summary, /Build 失败/);
  assert.ok(Buffer.byteLength(check.summary) <= 4096);
  assert.equal(db.prepare('SELECT realized_state FROM tasks WHERE id = ?').get(task).realized_state, 'regressed');
  assert.equal(db.prepare('SELECT realized_state FROM tasks WHERE id = ?').get(unrelated).realized_state, 'unverified');
  assert.equal(db.prepare("SELECT evidence_ref FROM task_events WHERE actor_kind = 'ci'").get().evidence_ref, check.id);
});

test('CI advances verification only when every result is final and green', async t => {
  const { db, root, writer } = fixture(t);
  const task = writer.planTask({ title: 'linked', description: 'test this change' }).task_id;
  writer.linkCommit({ sha: SHA, task_ids: [task] });
  const from = result => syncGitHubCi(db, root, { limit: 2, execFile: github(result) });
  const state = () => db.prepare('SELECT realized_state FROM tasks WHERE id = ?').get(task).realized_state;
  await from([run(1, 'success'), run(2, '', { status: 'in_progress' })]);
  assert.equal(state(), 'unverified');
  await from([run(1, 'success'), run(2, 'success'), run(3, 'success')]);
  assert.equal(state(), 'unverified');
  await from([run(1, 'success'), run(2, 'success')]);
  assert.equal(state(), 'verified_ci');
});

test('CI degrades cleanly when gh is missing and rejects arbitrary revision arguments', async t => {
  const { db, root } = fixture(t);
  const execFile = async (file, args, options) => {
    if (file === 'gh') throw Object.assign(new Error('not installed'), { code: 'ENOENT' });
    return github([])(file, args, options);
  };
  assert.deepEqual(await syncGitHubCi(db, root, { execFile }), { available: false, checksAdded: 0, reason: 'gh_unavailable' });
  assert.deepEqual(await syncGitHubCi(db, root, { sha: '--help', execFile: () => assert.fail('ran command') }),
    { available: false, checksAdded: 0, reason: 'invalid_commit' });
});

test('a successful rerun can verify a task after an earlier failure of the same workflow run', async t => {
  const { db, root, writer } = fixture(t);
  const task = writer.planTask({ title: 'Rerun', description: 'Verify the latest attempt' }).task_id;
  writer.linkCommit({ sha: SHA, task_ids: [task] });
  await syncGitHubCi(db, root, { execFile: github([run(123, 'failure')]) });
  await syncGitHubCi(db, root, { execFile: github([run(123, 'success', { updatedAt: '2026-01-01T00:03:00Z' })]) });
  assert.deepEqual(db.prepare('SELECT status FROM checks ORDER BY finished_at').all().map(row => row.status), ['fail', 'pass']);
  assert.equal(db.prepare('SELECT realized_state FROM tasks WHERE id = ?').get(task).realized_state, 'verified_ci');
});

test('a CI sync retry keeps the recorded result when optional job details change', async t => {
  const { db, root } = fixture(t), runs = [run(123, 'failure')];
  await syncGitHubCi(db, root, { execFile: github(runs) });
  const result = await syncGitHubCi(db, root, {
    execFile: github(runs, [{ name: 'Jobs arrived later', status: 'completed', conclusion: 'failure' }]),
  });
  assert.deepEqual(result, { available: true, checksAdded: 0 });
  assert.equal(db.prepare('SELECT count(*) AS n FROM checks').get().n, 1);
});

test('verification checks the latest result of every workflow on the referenced commit', t => {
  const { db, writer } = fixture(t);
  const task = writer.planTask({ title: 'All workflows', description: 'Verify the commit' }).task_id;
  writer.linkCommit({ sha: SHA, task_ids: [task] });
  const row = (id, command, status, ci_run_id, finished_at, extra = {}) => ({
    id, command, status, source: 'ci_github', ci_run_id, finished_at, commit_sha: SHA, ...extra,
  });
  writer.recordChecks([row('linux-pass', 'Linux', 'pass', '10', 100), row('windows-fail', 'Windows', 'fail', '11', 100)]);
  const verify = evidence_ref => writer.transitionTask({ kind: 'ci' }, { task_id: task, status: 'verified', evidence_kind: 'ci_github', evidence_ref });
  assert.throws(() => verify('linux-pass'), { code: 'memory.unverified_task' });
  assert.throws(() => writer.transitionTask({ kind: 'orchestrator' }, {
    task_id: task, status: 'verified', evidence_kind: 'check_pass', evidence_ref: 'linux-pass',
  }), { code: 'memory.unverified_task' });
  writer.recordChecks([row('windows-pass', 'Windows', 'pass', '12', 100), row('other-commit', 'Windows', 'fail', '13', 200, { commit_sha: 'a'.repeat(40) })]);
  verify('linux-pass');
  assert.equal(db.prepare('SELECT realized_state FROM tasks WHERE id=?').get(task).realized_state, 'verified_ci');
});

test('CI defers verification if a different job of the same workflow failed', async t => {
  const { db, root, writer } = fixture(t);
  const task = writer.planTask({ title: 'Wait for CI jobs', description: 'Keep failed job evidence' }).task_id;
  writer.linkCommit({ sha: SHA, task_ids: [task] });
  writer.recordChecks([{ id: 'failed-job', command: 'Checks', source: 'ci_github', ci_run_id: '123', ci_job_name: 'Build',
    commit_sha: SHA, status: 'fail', finished_at: Date.parse(run(123, 'success').updatedAt) }]);
  const evidence = { task_id: task, status: 'verified', evidence_kind: 'ci_github', evidence_ref: 'failed-job' };
  assert.throws(() => writer.transitionTask({ kind: 'ci' }, evidence), { code: 'memory.unverified_task' });
  const result = await syncGitHubCi(db, root, { execFile: github([run(123, 'success')]) });
  assert.deepEqual(result, { available: true, checksAdded: 1, reason: 'ci_task_update_deferred' });
});

test('old failed workflow runs cannot send a task back after a newer run passed', async t => {
  const { db, root, writer } = fixture(t);
  const task = writer.planTask({ title: 'Rerun with a new ID', description: 'Keep newer workflow evidence' }).task_id;
  writer.linkCommit({ sha: SHA, task_ids: [task] });
  const older = run(123, 'failure'), newer = run(124, 'success', { updatedAt: '2026-01-01T00:02:00Z' });
  await syncGitHubCi(db, root, { execFile: github([older]) });
  await syncGitHubCi(db, root, { execFile: github([newer]) });
  await syncGitHubCi(db, root, { execFile: github([older, newer]) });
  assert.equal(db.prepare('SELECT realized_state FROM tasks WHERE id=?').get(task).realized_state, 'verified_ci');
  assert.deepEqual(db.prepare("SELECT to_status FROM task_events WHERE actor_kind='ci' ORDER BY seq").all().map(row => row.to_status),
    ['changes_requested', 'verified']);
});

test('CI restores verification when the same sync includes an older failure and the newer pass', async t => {
  const { db, root, writer } = fixture(t);
  const task = writer.planTask({ title: 'Recover verification', description: 'Use the latest result' }).task_id;
  writer.linkCommit({ sha: SHA, task_ids: [task] });
  const older = run(123, 'failure'), newer = run(124, 'success', { updatedAt: '2026-01-01T00:02:00Z' });
  await syncGitHubCi(db, root, { execFile: github([older]) });
  assert.equal(db.prepare('SELECT realized_state FROM tasks WHERE id=?').get(task).realized_state, 'regressed');
  assert.deepEqual(await syncGitHubCi(db, root, { execFile: github([older, newer]) }), { available: true, checksAdded: 1 });
  assert.equal(db.prepare('SELECT realized_state FROM tasks WHERE id=?').get(task).realized_state, 'verified_ci');
});

test('bug writes resolve unique Git abbreviations and mark unresolved commit IDs', async t => {
  const { root } = fixture(t), commit = initGit(root);
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'file.txt'), 'one\n');
  const introduced = commit('Introduce a defect');
  fs.appendFileSync(path.join(work, 'file.txt'), 'two\n');
  const fixed = commit('Fix the defect', introduced);
  const db = openMemoryDb(path.join(root, '.git', 'agentrix', 'memory.db'));
  try {
    await syncNewCommits(db, fs.realpathSync.native(work));
    const write = createMemoryWriter(db), lead = { kind: 'orchestrator' };
    const details = { id: 'introduced-bug', title: 'Bug linked to a commit', description: 'Both commits are known',
      introduced_by_commit: introduced.slice(0, 7).toUpperCase(), attribution_evidence: 'Observed in Git' };
    const { bug_id } = write.reportBug(lead, details);
    assert.equal(write.reportBug(lead, details).bug_id, bug_id);
    write.updateBug(lead, { bug_id, status: 'fixed', fixed_by_commit: fixed.slice(0, 7) });
    const row = db.prepare('SELECT introduced_by_commit,fixed_by_commit,attribution_evidence FROM bugs WHERE id=?');
    assert.deepEqual({ ...row.get(bug_id) }, { introduced_by_commit: introduced, fixed_by_commit: fixed, attribution_evidence: 'Observed in Git' });
    const history = createMemoryReader(db).fileHistory({ path: 'work/file.txt', include_bugs: true });
    assert.equal(history.entries.length, 2);
    assert.ok(history.entries.every(entry => entry.bugs.some(bug => bug.id === bug_id)));
    const absent = 'F'.repeat(20);
    const unresolved = write.reportBug(lead, { ...details, id: 'unresolved-bug', introduced_by_commit: absent }).bug_id;
    assert.equal(row.get(unresolved).introduced_by_commit, absent);
    assert.match(row.get(unresolved).attribution_evidence, /Unresolved Git commit ID/);
    fs.writeFileSync(path.join(root, 'first-blob'), '142');
    fs.writeFileSync(path.join(root, 'second-blob'), '784');
    const git = isolatedGit(root), ambiguous = '8324';
    git('hash-object', '-w', 'first-blob', 'second-blob');
    assert.ok(git('rev-parse', '--disambiguate=' + ambiguous).split(/\s+/).length >= 2);
    write.updateBug(lead, { bug_id: unresolved, status: 'fixed', fixed_by_commit: ambiguous });
    assert.equal(row.get(unresolved).fixed_by_commit, ambiguous);
    const evidence = db.prepare("SELECT payload_json FROM bug_events WHERE bug_id=? AND event_kind='fixed'").get(unresolved);
    assert.equal(JSON.parse(evidence.payload_json).unresolved_fixed_by_commit, ambiguous);
    git('tag', '-a', 'fixture-tag', '-m', 'Points to a commit', introduced);
    const tag = git('rev-parse', 'refs/tags/fixture-tag').slice(0, 12);
    const tagged = write.reportBug(lead, { ...details, id: 'tagged-bug', introduced_by_commit: tag }).bug_id;
    assert.equal(row.get(tagged).introduced_by_commit, tag);
    assert.match(row.get(tagged).attribution_evidence, /Unresolved Git commit ID/);
  } finally { db.close(); }
});

test('syncGitHubCi details reports head and superseded using Git ancestry without altering non-detail results', async t => {
  const { execFile: execFileCb } = require('node:child_process');
  const { promisify } = require('node:util');
  const realExec = promisify(execFileCb);
  const { db, root } = fixture(t), commit = initGit(root);
  const work = path.join(root, 'work');
  fs.mkdirSync(work, { mode: 0o700 });
  fs.writeFileSync(path.join(work, 'file.txt'), 'v1\n', { mode: 0o600 });
  const first = commit('first');
  fs.writeFileSync(path.join(work, 'file.txt'), 'v2\n', { mode: 0o600 });
  const second = commit('second', first);

  const mockExec = (runsByCommit, { ghUnavailable = false } = {}) => async (file, args, options) => {
    if (file === 'git') return realExec(file, args, options);
    assert.equal(file, 'gh');
    if (ghUnavailable) throw Object.assign(new Error('not installed'), { code: 'ENOENT' });
    const sha = args[args.indexOf('--commit') + 1];
    return { stdout: JSON.stringify(runsByCommit(sha)) };
  };
  const ghRun = sha => [run(10, 'success', { headSha: sha })];

  // Current HEAD commit: head === commit, superseded === false.
  const atHead = await syncGitHubCi(db, root, { sha: second, details: true, execFile: mockExec(ghRun) });
  assert.equal(atHead.available, true);
  assert.equal(atHead.head, second);
  assert.equal(atHead.superseded, false);

  // Ancestor commit behind HEAD: head === second, superseded === true.
  const behind = await syncGitHubCi(db, root, { sha: first, details: true, execFile: mockExec(ghRun) });
  assert.equal(behind.available, true);
  assert.equal(behind.commit, first);
  assert.equal(behind.head, second);
  assert.equal(behind.superseded, true);

  // Even when gh is unavailable, details still reports commit, head and superseded.
  const offline = await syncGitHubCi(db, root, { sha: first, details: true, execFile: mockExec(ghRun, { ghUnavailable: true }) });
  assert.deepEqual(offline, { available: false, checksAdded: 0, reason: 'gh_unavailable', commit: first, head: second, superseded: true });

  // Diverged commit (sibling branch from first): second is NOT an ancestor of diverged HEAD, so superseded === false.
  fs.writeFileSync(path.join(work, 'file.txt'), 'diverged\n', { mode: 0o600 });
  const diverged = commit('diverged', first);
  const sibling = await syncGitHubCi(db, root, { sha: second, details: true, execFile: mockExec(ghRun) });
  assert.equal(sibling.head, diverged);
  assert.equal(sibling.superseded, false);

  // Non-details callers still do not receive head or superseded.
  const plain = await syncGitHubCi(db, root, { sha: diverged, execFile: mockExec(ghRun) });
  assert.deepEqual(plain, { available: true, checksAdded: 1 });
  assert.equal('head' in plain, false);
  assert.equal('superseded' in plain, false);
});
