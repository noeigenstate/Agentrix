const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { syncNewCommits, syncGitHubCi } = require('../electron/features/memory/git-ci-sync.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-git-'));
  const db = openMemoryDb(path.join(root, 'db', 'memory.db'), { spoolDir: path.join(root, 'db') });
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, db, writer: createMemoryWriter(db) };
}

function initGit(root) {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'unused-global-config'),
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '--quiet', '--template=');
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

function github(list, jobs = []) {
  return async (file, args, { env }) => {
    if (file === 'git') { assert.ok(args.includes('rev-parse')); return { stdout: SHA + '\n' }; }
    assert.equal(file, 'gh');
    assert.equal(env.GH_PROMPT_DISABLED, '1');
    if (args[1] === 'list') {
      assert.equal(args[args.indexOf('--commit') + 1], SHA);
      return { stdout: JSON.stringify(list) };
    }
    assert.equal(args[1], 'view');
    return { stdout: JSON.stringify({ headSha: SHA, jobs }) };
  };
}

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
