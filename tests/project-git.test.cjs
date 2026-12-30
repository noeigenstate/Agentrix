const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { promisify } = require('node:util');
const exec = promisify(require('node:child_process').execFile);
const { readGitRaw, parseStatus, parseHistory, parseFiles, parseDiff, parsePatchPaths, ProjectGit, gitEnvironment } = require('../electron/project-git.cjs');
const { registerGitIpc } = require('../electron/features/git/ipc.cjs');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-git-'));
  t.after(async () => { assert.equal(path.dirname(path.resolve(root)).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase()); assert.ok(path.basename(root).startsWith('agentrix-git-')); await fs.rm(root, { recursive: true, force: true }); });
  const dir = path.join(root, '项目 repo'); await fs.mkdir(dir);
  const git = async (...args) => (await exec('git', ['-C', dir, ...args], { env: gitEnvironment(), windowsHide: true, encoding: 'utf8', timeout: 10000 })).stdout.trim();
  await git('init', '-b', 'main'); await git('config', 'user.name', 'Test 用户'); await git('config', 'user.email', 'test@example.invalid');
  await git('config', 'core.autocrlf', 'false');
  const write = async (name, value) => { await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true }); await fs.writeFile(path.join(dir, name), value); };
  const status = async (directory = dir) => parseStatus(await readGitRaw(directory, 'status'));
  const history = async (directory = dir, offset = 0) => parseHistory(await readGitRaw(directory, 'history', offset), offset);
  return { dir, root, git, write, status, history };
}

test('D5 an unborn Git branch has empty history', async t => {
  const { dir } = await fixture(t);
  assert.deepEqual(await readGitRaw(dir, 'history', 0), { repository: true, prefix: '', output: '' });
});
test('Git status distinguishes stages, worktree edits, renames, deletions and Unicode untracked files', async t => {
  const f = await fixture(t);
  assert.equal((await f.status()).unborn, true); assert.deepEqual((await f.history()).commits, []);
  for (const name of ['修改.txt', 'delete.txt', 'old name.txt', 'sub/inner.txt', 'outside.txt']) await f.write(name, `${name} initial\n`);
  await f.write('.gitignore', 'ignored/\n*.log\n'); await f.git('add', '.'); await f.git('commit', '-m', '首次提交 中文');
  await f.write('修改.txt', 'staged\n'); await f.git('add', '修改.txt'); await f.write('修改.txt', 'staged + unstaged\n');
  await fs.unlink(path.join(f.dir, 'delete.txt')); await f.git('mv', 'old name.txt', 'new name.txt');
  await f.write('new 文件 [1].txt', 'untracked'); await f.write('ignored/cache.log', 'ignored'); await f.write('sub/inner.txt', 'inside'); await f.write('outside.txt', 'outside');
  const indexBefore = await fs.readFile(path.join(f.dir, '.git/index'));
  const state = await f.status();
  assert.equal(state.branch, 'main'); assert.equal(state.repository, true); assert.equal(state.total, 6);
  assert.deepEqual(state.files.find(file => file.path === '修改.txt'), { path: '修改.txt', index: 'M', worktree: 'M', originalPath: null, submodule: false, conflict: false, untracked: false });
  assert.equal(state.files.find(file => file.path === 'delete.txt').worktree, 'D');
  assert.equal(state.files.find(file => file.path === 'new name.txt').originalPath, 'old name.txt');
  assert.equal(state.files.find(file => file.path === 'new 文件 [1].txt').untracked, true);
  assert.ok(!state.files.some(file => file.path.includes('ignored')));
  assert.deepEqual(await fs.readFile(path.join(f.dir, '.git/index')), indexBefore, 'background status does not rewrite the index');
  assert.deepEqual((await f.status(path.join(f.dir, 'sub'))).files.map(file => file.path), ['inner.txt']);
  await f.git('add', '.'); await f.git('commit', '-m', '第二次提交'); await f.git('config', 'diff.relative', 'true');
  const log = await f.history(); assert.equal(log.commits.length, 2); assert.equal(log.commits[0].subject, '第二次提交'); assert.equal(log.commits[0].author, 'Test 用户');
  const files = parseFiles(await readGitRaw(f.dir, 'files', log.commits[0].hash));
  assert.ok(files.files.some(file => file.path === 'new name.txt' && file.status === 'R' && file.originalPath === 'old name.txt'));
  assert.deepEqual(parseFiles(await readGitRaw(path.join(f.dir, 'sub'), 'files', log.commits[0].hash)).files.map(file => file.path), ['inner.txt']);
  assert.equal((await f.status()).total, 0);
  await f.git('checkout', '--detach'); assert.equal((await f.status()).detached, true);
});
test('Git history carries actual merge parents and commit file changes, and status reports conflicts', async t => {
  const f = await fixture(t); await f.write('conflict.txt', 'base\n'); await f.git('add', '.'); await f.git('commit', '-m', 'base');
  const initial = (await f.history()).commits[0];
  assert.equal(parseFiles(await readGitRaw(f.dir, 'files', initial.hash)).files[0].status, 'A');
  await f.git('checkout', '-b', 'feature'); await f.write('feature.txt', 'feature'); await f.git('add', '.'); await f.git('commit', '-m', 'feature');
  await f.git('checkout', 'main'); await f.write('main.txt', 'main'); await f.git('add', '.'); await f.git('commit', '-m', 'main');
  await f.git('merge', '--no-ff', 'feature', '-m', 'merge feature');
  const merged = (await f.history()).commits[0]; assert.equal(merged.parents.length, 2);
  assert.deepEqual(parseFiles(await readGitRaw(f.dir, 'files', merged.hash)).files.map(file => file.path), ['feature.txt']);
  await f.git('checkout', 'feature'); await f.write('conflict.txt', 'feature change\n'); await f.git('add', '.'); await f.git('commit', '-m', 'conflict on feature');
  await f.git('checkout', 'main'); await f.write('conflict.txt', 'main change\n'); await f.git('add', '.'); await f.git('commit', '-m', 'conflict on main');
  await assert.rejects(f.git('merge', 'feature'));
  const status = await f.status(); assert.equal(status.conflicts, 1); assert.equal(status.files.find(file => file.path === 'conflict.txt').conflict, true);
});
test('Git supports linked worktrees and branch tracking without fetching, and rejects unsafe revisions', async t => {
  const f = await fixture(t); await f.write('a.txt', 'a'); await f.git('add', '.'); await f.git('commit', '-m', 'first');
  await f.git('branch', 'upstream'); await f.git('branch', '--set-upstream-to=upstream');
  await f.write('a.txt', 'b'); await f.git('commit', '-am', 'ahead');
  const status = await f.status(); assert.equal(status.ahead, 1); assert.equal(status.behind, 0);
  const linked = path.join(f.root, 'linked'); await f.git('worktree', 'add', '-b', 'linked', linked);
  await fs.writeFile(path.join(linked, 'a.txt'), 'linked edit'); assert.equal((await f.status(linked)).branch, 'linked');
  const empty = path.join(f.root, 'plain'); await fs.mkdir(empty); assert.equal((await f.status(empty)).repository, false);
  await assert.rejects(readGitRaw(f.dir, 'files', '--output=oops'));
  await assert.rejects(readGitRaw(f.dir, 'history', -1));
  const cleaned = gitEnvironment({ GIT_DIR: 'wrong', GIT_INDEX_FILE: 'wrong', PATH: 'keep', CUSTOM: 'keep' });
  assert.equal(cleaned.GIT_DIR, undefined); assert.equal(cleaned.CUSTOM, 'keep'); assert.equal(cleaned.GIT_OPTIONAL_LOCKS, '0');
});
test('concurrent Git requests share one read and release failed or completed requests', async () => {
  let calls = 0, release;
  const reader = new ProjectGit(() => ({ request: async () => { calls++; await new Promise(resolve => { release = resolve; }); return { repository: true, prefix: '', output: '# branch.head main\0' }; } }));
  const project = { id: 'ssh', path: '/project', kind: 'ssh' };
  const a = reader.read(project, 'status'), b = reader.read(project, 'status');
  assert.equal(calls, 1); release(); await Promise.all([a, b]);
  const c = reader.read(project, 'status'); assert.equal(calls, 2); release(); await c;
});

test('signed commits remain machine-readable when user config enables signature verification', async t => {
  const f = await fixture(t); await f.write('signed.txt', 'signed change'); await f.git('add', '.');
  const tree = await f.git('write-tree');
  const raw = `tree ${tree}\nauthor Test <test@example.invalid> 1700000000 +0000\ncommitter Test <test@example.invalid> 1700000000 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n invalid-test-signature\n -----END PGP SIGNATURE-----\n\nsigned fixture\n`;
  const object = path.join(f.root, 'signed-commit'); await fs.writeFile(object, raw);
  const hash = await f.git('hash-object', '-t', 'commit', '-w', object); await f.git('update-ref', 'refs/heads/main', hash);
  await f.git('config', 'log.showSignature', 'true');
  const history = await f.history(); assert.equal(history.commits[0].hash, hash); assert.equal(history.commits[0].subject, 'signed fixture');
  assert.deepEqual(parseFiles(await readGitRaw(f.dir, 'files', hash)).files.map(file => file.path), ['signed.txt']);
});

test('history pages include empty commits and graph lanes follow real parents', async t => {
  const f = await fixture(t);
  for (let index = 0; index < 42; index++) await f.git('commit', '--allow-empty', '-m', `empty ${index}`);
  const first = await f.history(), second = await f.history(f.dir, first.nextOffset);
  assert.equal(first.commits.length, 40); assert.equal(first.nextOffset, 40); assert.equal(second.commits.length, 2); assert.equal(second.nextOffset, null);
  assert.equal(new Set([...first.commits, ...second.commits].map(commit => commit.hash)).size, 42);
  const { commitGraph, gitDecorations } = await import('../src/features/git/git-status.ts');
  const commit = (hash, parents) => ({ hash, parents, subject: '', author: '', date: '', refs: '' });
  const graph = commitGraph([commit('merge', ['main', 'feature']), commit('main', ['base']), commit('feature', ['base']), commit('base', []), commit('unrelated', [])]);
  assert.equal(graph.rows[0].edges.length, 2); assert.equal(graph.rows[0].incoming, false);
  assert.equal(graph.rows[1].incoming, true); assert.equal(graph.rows[1].color, graph.rows[0].color);
  assert.equal(graph.rows[3].after, 0); assert.equal(graph.rows[4].incoming, false);
  const decorations = gitDecorations({ files: [
    { path: 'src/a.txt', index: 'D', worktree: '.', conflict: false, untracked: false },
    { path: 'src/a.txt', index: '?', worktree: '?', conflict: false, untracked: true },
  ] });
  assert.equal(decorations.get('src').count, 1);
});

test('a file\'s changes come as hunks that can be kept (staged) or reverted one at a time, also from a subfolder', async t => {
  const f = await fixture(t);
  const lines = count => Array.from({ length: count }, (_, index) => `line ${index}`);
  await f.write('sub/notes.txt', lines(20).join('\n') + '\n'); await f.write('image.bin', Buffer.from([0, 1, 2, 255]));
  await f.git('add', '.'); await f.git('commit', '-m', '基础');
  await f.write('sub/notes.txt', lines(20).map((line, index) => index === 2 ? 'LINE 2' : index === 15 ? 'LINE 15' : line).join('\n') + '\n');
  await f.write('sub/new.txt', '新文件\n'); await f.write('image.bin', Buffer.from([0, 1, 2, 254]));
  const sub = path.join(f.dir, 'sub');
  const diff = parseDiff(await readGitRaw(sub, 'diff', { path: 'notes.txt' }));
  assert.equal(diff.hunks.length, 2); assert.equal(diff.added, 2); assert.equal(diff.removed, 2); assert.equal(diff.text, true);
  assert.deepEqual(diff.hunks[0].lines.filter(line => line.type !== ' ').map(line => line.type + line.text), ['-line 2', '+LINE 2']);
  assert.equal(diff.hunks[1].oldStart, 13);
  await readGitRaw(sub, 'apply', { patch: diff.hunks[0].patch, reverse: true });
  assert.equal((await fs.readFile(path.join(sub, 'notes.txt'), 'utf8')).split('\n')[2], 'line 2', 'the first hunk is undone in the working tree');
  const rest = parseDiff(await readGitRaw(sub, 'diff', { path: 'notes.txt' }));
  assert.equal(rest.hunks.length, 1);
  await readGitRaw(sub, 'apply', { patch: rest.hunks[0].patch, cached: true });
  assert.equal(parseDiff(await readGitRaw(sub, 'diff', { path: 'notes.txt' })).hunks.length, 0, 'a kept hunk leaves the working tree list');
  assert.equal(parseDiff(await readGitRaw(sub, 'diff', { path: 'notes.txt', staged: true })).hunks.length, 1, 'and is staged');
  const fresh = parseDiff(await readGitRaw(sub, 'diff', { path: 'new.txt', untracked: true }));
  assert.equal(fresh.hunks.length, 1); assert.equal(fresh.hunks[0].lines[0].text, '新文件');
  await readGitRaw(sub, 'apply', { patch: fresh.patch, cached: true });
  assert.ok((await f.status()).files.find(file => file.path === 'sub/new.txt').index === 'A', 'a kept new file is added');
  await readGitRaw(sub, 'apply', { patch: fresh.patch, cached: true, reverse: true }); await readGitRaw(sub, 'apply', { patch: fresh.patch, reverse: true });
  await assert.rejects(fs.stat(path.join(sub, 'new.txt')), 'a reverted new file is removed');
  assert.equal(parseDiff(await readGitRaw(f.dir, 'diff', { path: 'image.bin' })).binary, true);
  await assert.rejects(readGitRaw(sub, 'diff', { path: '../notes.txt' }), /无效的文件路径/);
  await assert.rejects(readGitRaw(sub, 'apply', { patch: '' }), /无效的补丁/);
});

test('Git stages only the selected hunk when diff.suppressBlankEmpty omits the context space', async t => {
  const { fileDiff } = await import('../src/features/git/git-diff.ts');
  const f = await fixture(t), name = 'notes.txt';
  await f.git('config', 'diff.suppressBlankEmpty', 'true');
  const base = 'start\n\nfirst\n' + 'unchanged\n'.repeat(12) + 'last\n';
  await f.write(name, base); await f.git('add', name);
  const first = base.replace('first', 'FIRST');
  await f.write(name, first.replace('last', 'LAST'));
  const diff = fileDiff(parseDiff(await readGitRaw(f.dir, 'diff', { path: name })), name);
  await readGitRaw(f.dir, 'apply', { path: name, patch: diff.hunks[0].patch, cached: true });
  assert.equal(await f.git('show', ':' + name), first.trim());
});

test('Git keeps, unstages and reverts only the literal file with brackets, spaces and Unicode', async t => {
  const f = await fixture(t), name = '目录/页面 [id].tsx', neighbor = '目录/页面 i.tsx';
  for (const file of [name, neighbor]) await f.write(file, 'base\n');
  await f.git('add', '.'); await f.git('commit', '-m', 'base');
  for (const file of [name, neighbor]) await f.write(file, 'edited\n');
  const diff = async (path, staged = false) => (await readGitRaw(f.dir, 'diff', { path, staged })).output;
  const patch = await diff(name);
  await readGitRaw(f.dir, 'apply', { path: name, patch, reverse: true });
  const read = file => fs.readFile(path.join(f.dir, file), 'utf8');
  assert.deepEqual(await Promise.all([read(name), read(neighbor)]), ['base\n', 'edited\n']);
  await f.write(name, 'edited\n');
  await readGitRaw(f.dir, 'apply', { path: name, patch, cached: true });
  assert.equal(await f.git('show', ':' + neighbor), 'base');
  await f.git('add', '.');
  await readGitRaw(f.dir, 'apply', { path: name, patch: await diff(name, true), cached: true, reverse: true });
  assert.deepEqual(await Promise.all([f.git('show', ':' + name), f.git('show', ':' + neighbor)]), ['base', 'edited']);
});

test('Git treats * and ? literally even for index-only names on Windows', async t => {
  const f = await fixture(t);
  await f.write('item1.txt', 'one\n'); await f.git('add', '.');
  const blob = await f.git('rev-parse', ':item1.txt');
  // Windows cannot create these on disk. Only put them in the disposable index.
  await f.git('config', 'core.protectNTFS', 'false');
  for (const name of ['item*.txt', 'item?.txt']) {
    await f.git('update-index', '--add', '--cacheinfo', '100644,' + blob + ',' + name);
    const { output } = await readGitRaw(f.dir, 'diff', { path: name, staged: true });
    await readGitRaw(f.dir, 'apply', { path: name, patch: output, cached: true, reverse: true });
    assert.equal(await f.git('ls-files'), 'item1.txt');
  }
});

test('Git rejects directory, mismatched and multiple paths before applying a patch', async t => {
  const f = await fixture(t), handlers = new Map();
  registerGitIpc({ handle: (key, fn) => handlers.set(key, fn), findProject: id => ({ id, path: f.dir }), projectGit: new ProjectGit(), affectsEditor: () => false });
  for (const name of ['a', 'b']) await f.write('sub/' + name, 'before\n');
  await f.git('add', '.');
  for (const name of ['a', 'b']) await f.write('sub/' + name, 'after\n');
  const a = await readGitRaw(f.dir, 'diff', { path: 'sub/a' }), b = await readGitRaw(f.dir, 'diff', { path: 'sub/b' });
  for (const patch of [b.output, a.output + b.output]) {
    await assert.rejects(handlers.get('project:git-apply')('p', patch, { path: 'sub/a', reverse: true }), /无效的补丁/);
  }
  await assert.rejects(readGitRaw(f.dir, 'diff', { path: 'sub' }), /无效的文件路径/);
  assert.equal(await f.git('diff', '--name-only'), 'sub/a\nsub/b');
});

for (const content of ['fresh\n', '']) test(`Git rejects stale untracked actions after staging a ${content ? 'new' : 'blank'} file`, async t => {
  const f = await fixture(t), name = '新 [a].txt', query = { path: name, untracked: true };
  await f.write(name, content);
  const fresh = parseDiff(await readGitRaw(f.dir, 'diff', query));
  assert.equal(fresh.hunks.length, content ? 1 : 0);
  await readGitRaw(f.dir, 'apply', { patch: fresh.patch, cached: true });
  assert.equal((await readGitRaw(f.dir, 'diff', query)).output, '');
  await assert.rejects(readGitRaw(f.dir, 'apply', { patch: fresh.patch, reverse: true }), /无效的补丁/);
  assert.equal(await fs.readFile(path.join(f.dir, name), 'utf8'), content);
  const staged = await readGitRaw(f.dir, 'diff', { path: name, staged: true });
  await readGitRaw(f.dir, 'apply', { patch: staged.output, cached: true, reverse: true });
  await readGitRaw(f.dir, 'apply', { patch: fresh.patch, reverse: true });
  await assert.rejects(fs.stat(path.join(f.dir, name)), { code: 'ENOENT' });
  assert.equal((await f.status()).total, 0);
});

test('Git stages an intent-to-add file and rejects its old worktree patch after staging', async t => {
  const f = await fixture(t), name = 'held.txt';
  await f.write(name, 'held\n'); await f.git('add', '-N', '--', name);
  const { output: patch } = await readGitRaw(f.dir, 'diff', { path: name });
  await readGitRaw(f.dir, 'apply', { path: name, patch, cached: true });
  assert.equal(await f.git('show', ':' + name), 'held');
  await assert.rejects(readGitRaw(f.dir, 'apply', { path: name, patch, reverse: true }), /无效的补丁/);
  assert.equal(await fs.readFile(path.join(f.dir, name), 'utf8'), 'held\n');
});

test('Git unstages a type change with delete and add records for the same path only once', async t => {
  const f = await fixture(t), name = 'link.txt';
  await f.write(name, 'regular\n'); await f.git('add', name); await f.git('commit', '-m', 'base');
  await f.write('target.txt', 'target.txt');
  const target = await f.git('hash-object', '-w', 'target.txt');
  await f.git('update-index', '--add', '--cacheinfo', '120000,' + target + ',' + name);
  const { output: patch } = await readGitRaw(f.dir, 'diff', { path: name, staged: true });
  const undo = () => readGitRaw(f.dir, 'apply', { path: name, patch, cached: true, reverse: true });
  await undo();
  assert.equal(await f.git('diff', '--cached'), '');
  await assert.rejects(undo(), /无效的补丁/);
});

test('Git applies a deleted empty file as a whole without hunks', async t => {
  const f = await fixture(t), name = 'empty';
  await f.write(name, ''); await f.git('add', '.'); await f.git('commit', '-m', 'empty');
  await fs.unlink(path.join(f.dir, name));
  const { output: patch } = await readGitRaw(f.dir, 'diff', { path: name });
  await readGitRaw(f.dir, 'apply', { patch, cached: true });
  assert.equal((await f.status()).files[0].index, 'D');
  await readGitRaw(f.dir, 'apply', { patch, cached: true, reverse: true });
  await readGitRaw(f.dir, 'apply', { patch, reverse: true });
  assert.equal(await fs.readFile(path.join(f.dir, name), 'utf8'), '');
});

test('ProjectGit serializes concurrent apply calls per project without failing on index.lock', async t => {
  const f = await fixture(t);
  const pg = new ProjectGit();
  const project = { id: 'p', kind: 'local', path: f.dir };
  const base = Array.from({ length: 24 }, (_, i) => `line ${i}`).join('\n') + '\n';
  await f.write('multi.txt', base);
  for (let i = 0; i < 6; i++) await f.write(`file-${i}.txt`, 'old\n');
  await f.git('add', '.'); await f.git('commit', '-m', 'base');
  await f.write('multi.txt', base.replace('line 2', 'LINE 2').replace('line 20', 'LINE 20'));
  for (let i = 0; i < 6; i++) await f.write(`file-${i}.txt`, 'new\n');

  const multiDiff = await pg.read(project, 'diff', { path: 'multi.txt' });
  assert.equal(multiDiff.hunks.length, 2);
  const fileDiffs = await Promise.all(Array.from({ length: 6 }, (_, i) => pg.read(project, 'diff', { path: `file-${i}.txt` })));

  // Two concurrent hunks on one file serialize: the first stages, the second sees the updated index and rejects cleanly
  // (never index.lock), without blocking six separate files queued right after it.
  const results = await Promise.allSettled([
    ...multiDiff.hunks.map(hunk => pg.read(project, 'apply', { path: 'multi.txt', patch: hunk.patch, cached: true })),
    ...fileDiffs.map((diff, i) => pg.read(project, 'apply', { path: `file-${i}.txt`, patch: diff.patch, cached: true })),
  ]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  assert.match(results[1].reason.message, /无效的补丁/);
  assert.ok(results.slice(2).every(item => item.status === 'fulfilled'), 'subsequent separate-file stages all succeed');
  const staged = (await f.status()).files.filter(entry => entry.index === 'M').map(entry => entry.path).sort();
  assert.deepEqual(staged, ['file-0.txt', 'file-1.txt', 'file-2.txt', 'file-3.txt', 'file-4.txt', 'file-5.txt', 'multi.txt']);
});

test('Git diff returns an empty diff instead of an invalid-path error for UU and AA merge conflicts', async t => {
  const f = await fixture(t);
  await f.write('uu.txt', 'base\n');
  await f.git('add', '.'); await f.git('commit', '-m', 'base');
  await f.git('checkout', '-b', 'feature');
  await f.write('uu.txt', 'feature\n'); await f.write('aa.txt', 'feature\n');
  await f.git('add', '.'); await f.git('commit', '-m', 'feature');
  await f.git('checkout', 'main');
  await f.write('uu.txt', 'main\n'); await f.write('aa.txt', 'main\n');
  await f.git('add', '.'); await f.git('commit', '-m', 'main');
  await assert.rejects(f.git('merge', 'feature'));
  for (const name of ['uu.txt', 'aa.txt']) {
    const diff = parseDiff(await readGitRaw(f.dir, 'diff', { path: name }));
    assert.deepEqual([diff.repository, diff.hunks, diff.patch], [true, [], '']);
  }
});

test('ProjectGit runs stage -> unstage -> stage in order and only deduplicates an adjacent tail duplicate', async t => {
  const f = await fixture(t);
  await f.write('a.txt', 'line1\n');
  await f.git('add', 'a.txt'); await f.git('commit', '-m', 'init');
  await f.write('a.txt', 'line1\nline2\n');

  const pg = new ProjectGit();
  const project = { id: 'p1', path: f.dir };
  const { patch } = await pg.read(project, 'diff', { path: 'a.txt' });

  const calls = [
    pg.read(project, 'apply', { path: 'a.txt', patch, cached: true, reverse: false }),
    pg.read(project, 'apply', { path: 'a.txt', patch, cached: true, reverse: true }),
    pg.read(project, 'apply', { path: 'a.txt', patch, cached: true, reverse: false }),
    pg.read(project, 'apply', { path: 'a.txt', patch, cached: true, reverse: false }),
  ];
  const results = await Promise.all(calls);
  assert.ok(results.every(result => result.applied === true));
  const entry = (await f.status()).files.find(file => file.path === 'a.txt');
  assert.equal(entry.index, 'M');
  assert.equal(entry.worktree, '.');
  assert.equal(pg.applyQueues.size, 0);
});

test('ProjectGit SSH apply queue deduplicates only adjacent tail calls, keeps per-project queues, and continues after failure', async () => {
  const seen = [];
  let active = 0, maxActive = 0, failNext = false, begun, open;
  const bothBegun = new Promise(resolve => { begun = resolve; }), opened = new Promise(resolve => { open = resolve; });
  const pg = new ProjectGit(id => ({
    request: async (_method, { value }) => {
      active++; maxActive = Math.max(maxActive, active);
      seen.push([id, value.path, Boolean(value.reverse)]);
      if (active === 2) begun();
      try {
        await opened;
        if (failNext) { failNext = false; throw new Error('remote apply failed'); }
        return { repository: true, prefix: '', output: '' };
      } finally { active--; }
    },
  }));
  const sshA = { id: 'ssh-a', kind: 'ssh', path: '/srv/repo' };
  const sshB = { id: 'ssh-a', kind: 'ssh', path: '/srv/repo/' };
  const patch = 'diff --git a/a.txt b/a.txt\n';

  const burst = [
    pg.read(sshA, 'apply', { path: 'a.txt', patch, cached: true, reverse: false }),
    pg.read(sshA, 'apply', { path: 'a.txt', patch, cached: true, reverse: false }),
    pg.read(sshA, 'apply', { path: 'a.txt', patch, cached: true, reverse: true }),
    pg.read(sshA, 'apply', { path: 'a.txt', patch, cached: true, reverse: false }),
    pg.read(sshA, 'apply', { path: 'a.txt', patch, cached: true, reverse: false }),
  ];
  const other = pg.read(sshB, 'apply', { path: 'b.txt', patch, cached: true, reverse: false });
  assert.equal(pg.applyQueues.size, 2);
  await bothBegun;
  open();
  await Promise.all([...burst, other]);
  assert.equal(maxActive, 2);
  assert.deepEqual(seen.filter(([id, file]) => id === 'ssh-a' && file === 'a.txt').map(([, , rev]) => rev), [false, true, false]);
  assert.equal(pg.applyQueues.size, 0);

  failNext = true;
  const bad = pg.read(sshA, 'apply', { path: 'a.txt', patch, cached: true, reverse: false });
  const ok = pg.read(sshA, 'apply', { path: 'b.txt', patch, cached: true, reverse: false });
  const [badResult, okResult] = await Promise.allSettled([bad, ok]);
  assert.equal(badResult.status, 'rejected');
  assert.equal(okResult.status, 'fulfilled');
  assert.equal(pg.applyQueues.size, 0);
});

test('ProjectGit shares one local apply queue across path spellings, project ids, subfolders and symlinks', async t => {
  const f = await fixture(t);
  const rootFiles = Array.from({ length: 6 }, (_, i) => `r${i}.txt`);
  const subFiles = Array.from({ length: 4 }, (_, i) => `s${i}.txt`);
  for (const name of rootFiles) await f.write(name, 'v1\n');
  for (const name of subFiles) await f.write(`sub/${name}`, 'v1\n');
  await f.git('add', '.'); await f.git('commit', '-m', 'init');
  for (const name of rootFiles) await f.write(name, 'v2\n');
  for (const name of subFiles) await f.write(`sub/${name}`, 'v2\n');

  const linkDir = path.join(f.root, 'repo-link');
  await fs.symlink(f.dir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  const pg = new ProjectGit();
  const pRoot = { id: 'p1', path: f.dir };
  const pAlt = { id: 'p1', path: f.dir.replace(/\\/g, '/') + '/' };
  const pOther = { id: 'p2', path: f.dir };
  const pSub = { id: 'p3', path: path.join(f.dir, 'sub') };
  const pLink = { id: 'p4', path: linkDir };

  const rootDiffs = await Promise.all(rootFiles.map(name => pg.read(pRoot, 'diff', { path: name })));
  const subDiffs = await Promise.all(subFiles.map(name => pg.read(pSub, 'diff', { path: name })));
  const badPatch = '--- a/r0.txt\n+++ b/r0.txt\n@@ -1 +1 @@\n-wrong\n+nope\n';
  const rootProjects = [pRoot, pAlt, pOther, pLink];
  const calls = [
    ...rootFiles.slice(0, 3).map((name, i) => pg.read(rootProjects[i % rootProjects.length], 'apply', { path: name, patch: rootDiffs[i].patch, cached: true })),
    pg.read(pAlt, 'apply', { path: 'r0.txt', patch: badPatch, cached: true }),
    ...rootFiles.slice(3).map((name, i) => pg.read(rootProjects[(i + 3) % rootProjects.length], 'apply', { path: name, patch: rootDiffs[i + 3].patch, cached: true })),
    ...subFiles.map((name, i) => pg.read(pSub, 'apply', { path: name, patch: subDiffs[i].patch, cached: true })),
  ];
  const queueCount = pg.applyQueues.size;
  const outcomes = await Promise.allSettled(calls);
  assert.equal(queueCount, 1);
  assert.equal(outcomes[3].status, 'rejected');
  assert.match(outcomes[3].reason.message, /无效的补丁/);
  const validOutcomes = outcomes.filter((_, i) => i !== 3);
  assert.ok(validOutcomes.every(item => item.status === 'fulfilled'), `unexpected failures: ${validOutcomes.filter(i => i.status === 'rejected').map(i => i.reason.message).join('; ')}`);
  assert.equal(pg.applyQueues.size, 0);

  const expected = [...rootFiles, ...subFiles.map(name => `sub/${name}`)].sort();
  const staged = (await f.status()).files.filter(entry => entry.index === 'M' && entry.worktree === '.').map(entry => entry.path).sort();
  assert.deepEqual(staged, expected);
});

function trackGitCommands(t, stub = null) {
  const { execFile } = require('node:child_process');
  const { loadWithStubs } = require('./helpers/load-with-stubs.cjs');
  const log = [];
  let inFlight = 0, maxInFlight = 0;
  const subcommand = args => {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '-c' || args[i] === '-C') { i++; continue; }
      if (!args[i].startsWith('-')) return args[i];
    }
    return '';
  };
  const wrapExec = fn => {
    const wrapped = (file, args, options, callback) => {
      log.push(subcommand(args));
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      return fn(file, args, options, (...cbArgs) => { inFlight--; callback(...cbArgs); });
    };
    wrapped[promisify.custom] = (file, args, options) => {
      let child;
      const promise = new Promise((resolve, reject) => {
        child = wrapped(file, args, options, (error, stdout, stderr) => {
          if (error) { error.stdout = stdout; error.stderr = stderr; reject(error); }
          else resolve({ stdout, stderr });
        });
      });
      promise.child = child;
      return promise;
    };
    return wrapped;
  };
  const tracked = loadWithStubs(require.resolve('../electron/project-git.cjs'), (name, load) => {
    const mod = load(name);
    // The steps that write.
    if (name === './features/git/binary-step.cjs') return { ...mod, runStep: (file, args, options) => { log.push(subcommand(args)); return mod.runStep(file, args, options); } };
    return name === 'node:child_process' ? { ...mod, execFile: wrapExec(stub || execFile) } : mod;
  });
  return { tracked, log, reset: () => { log.length = 0; maxInFlight = 0; }, maxInFlight: () => maxInFlight };
}

test('local Git reads skip rev-parse, parallelize untracked diff and keep apply binary safety', async t => {
  const f = await fixture(t);
  await f.write('a.txt', 'v1\n'); await f.write('sub/s.txt', 's1\n'); await f.write('bin.dat', Buffer.from([0, 1, 2, 255]));
  await f.git('add', '.'); await f.git('commit', '-m', 'root');
  await f.git('checkout', '-b', 'feat'); await f.write('feat.txt', 'f1\n'); await f.git('add', '.'); await f.git('commit', '-m', 'feat');
  await f.git('checkout', 'main'); await f.write('main.txt', 'm1\n'); await f.git('add', '.'); await f.git('commit', '-m', 'main');
  await f.git('merge', '--no-ff', 'feat', '-m', 'merge feat');
  const mergeHash = await f.git('rev-parse', 'HEAD');
  await f.write('a.txt', 'v2\n'); await f.write('bin.dat', Buffer.from([0, 1, 2, 254])); await f.write('sub/fresh.txt', 'new line\n');

  const { tracked, log, reset, maxInFlight } = trackGitCommands(t);
  assert.equal(tracked.parseStatus(await tracked.readGitRaw(f.dir, 'status')).branch, 'main');
  assert.deepEqual(log, ['status']);
  reset();
  assert.equal(tracked.parseHistory(await tracked.readGitRaw(f.dir, 'history', 0), 0).commits.length, 4);
  assert.deepEqual(log, ['log']);
  reset();
  assert.deepEqual(tracked.parseFiles(await tracked.readGitRaw(f.dir, 'files', mergeHash)).files.map(file => file.path), ['feat.txt']);
  assert.equal(log.length, 1);
  assert.ok(!log.includes('rev-parse'));

  const sub = path.join(f.dir, 'sub');
  reset();
  const udiff = tracked.parseDiff(await tracked.readGitRaw(sub, 'diff', { path: 'fresh.txt', untracked: true }));
  assert.equal(udiff.hunks.length, 1);
  assert.deepEqual(log.slice().sort(), ['diff', 'ls-files']);
  assert.equal(maxInFlight(), 2);

  const modDiff = await tracked.readGitRaw(f.dir, 'diff', { path: 'a.txt' });
  reset();
  await tracked.readGitRaw(f.dir, 'apply', { path: 'a.txt', patch: modDiff.output, cached: true });
  assert.deepEqual(log, ['diff', 'apply']);
  const binDiff = await tracked.readGitRaw(f.dir, 'diff', { path: 'bin.dat' });
  await assert.rejects(tracked.readGitRaw(f.dir, 'apply', { path: 'bin.dat', patch: binDiff.output, cached: true }), /无效的补丁/);
});

test('local Git discovery handles worktree, bare and plain dirs and invalidates cache on repo changes', async t => {
  const f = await fixture(t);
  await f.write('sub/s.txt', 's1\n'); await f.git('add', '.'); await f.git('commit', '-m', 'root');
  const sub = path.join(f.dir, 'sub'), wt = path.join(f.root, 'wt');
  const bare = path.join(f.root, 'bare.git'), plain = path.join(f.root, 'plain');
  await f.git('worktree', 'add', '-b', 'wt-branch', wt);
  await fs.mkdir(plain);
  await exec('git', ['clone', '--bare', '-q', f.dir, bare], { env: gitEnvironment(), windowsHide: true });

  const { tracked, log, reset } = trackGitCommands(t);
  assert.equal(tracked.parseStatus(await tracked.readGitRaw(wt, 'status')).branch, 'wt-branch');
  assert.deepEqual(log, ['status']);
  assert.equal((await tracked.readGitRaw(bare, 'status')).repository, false);
  assert.equal(tracked.parseHistory(await tracked.readGitRaw(bare, 'history', 0), 0).commits.length, 1);
  reset();
  assert.equal((await tracked.readGitRaw(plain, 'status')).repository, false);
  assert.deepEqual(log, []);

  assert.equal((await tracked.readGitRaw(sub, 'status')).prefix, 'sub/');
  await exec('git', ['-C', sub, 'init', '-b', 'nested'], { env: gitEnvironment(), windowsHide: true });
  assert.equal((await tracked.readGitRaw(sub, 'status')).prefix, '');
  await fs.rm(path.join(sub, '.git'), { recursive: true, force: true });
  assert.equal((await tracked.readGitRaw(sub, 'status')).prefix, 'sub/');
  await fs.rm(path.join(f.dir, '.git'), { recursive: true, force: true });
  assert.equal((await tracked.readGitRaw(f.dir, 'status')).repository, false);
  await exec('git', ['-C', f.dir, 'init', '-b', 'reborn'], { env: gitEnvironment(), windowsHide: true });
  assert.equal(tracked.parseStatus(await tracked.readGitRaw(f.dir, 'status')).branch, 'reborn');
});

test('Git stages, unstages and reverts files with emoji, quotes, spaces and Chinese under quotepath=false', async t => {
  const f = await fixture(t);
  await f.git('config', 'core.quotepath', 'false');
  await f.git('config', 'core.protectNTFS', 'false');

  // Single-quote + emoji + space + Chinese on disk works on every platform under both quotepath settings.
  const diskName = "🌸 '报价' 空格 中文.txt";
  await f.write(diskName, 'base\n');
  await f.git('add', '.'); await f.git('commit', '-m', 'base');
  for (const qp of ['false', 'true']) {
    await f.git('config', 'core.quotepath', qp);
    await f.write(diskName, `edited-${qp}\n`);
    const patch = (await readGitRaw(f.dir, 'diff', { path: diskName })).output;
    await readGitRaw(f.dir, 'apply', { path: diskName, patch, cached: true });
    assert.equal(await f.git('show', ':' + diskName), `edited-${qp}`);
    const staged = (await readGitRaw(f.dir, 'diff', { path: diskName, staged: true })).output;
    await readGitRaw(f.dir, 'apply', { path: diskName, patch: staged, cached: true, reverse: true });
    assert.equal(await f.git('show', ':' + diskName), 'base');
    await readGitRaw(f.dir, 'apply', { path: diskName, patch, reverse: true });
    assert.equal(await fs.readFile(path.join(f.dir, diskName), 'utf8'), 'base\n');
  }

  // Double-quote + emoji + space + Chinese triggers quoted paths containing literal UTF-8 emoji under quotepath=false.
  await f.git('config', 'core.quotepath', 'false');
  const qName = '🌸 "报价" 空格 中文.txt';
  assert.deepEqual(parsePatchPaths(`diff --git "a/🌸 \\"报价\\" 空格 中文.txt" "b/🌸 \\"报价\\" 空格 中文.txt"\nnew file mode 100644\n`), [qName]);
  if (process.platform !== 'win32') {
    await f.write(qName, 'v1\n'); await f.git('add', '--', qName); await f.git('commit', '-m', 'add quoted');
    await f.write(qName, 'v2\n');
    const wtPatch = (await readGitRaw(f.dir, 'diff', { path: qName })).output;
    assert.deepEqual(parsePatchPaths(wtPatch), [qName]);
    await readGitRaw(f.dir, 'apply', { path: qName, patch: wtPatch, cached: true });
    const stPatch = (await readGitRaw(f.dir, 'diff', { path: qName, staged: true })).output;
    await readGitRaw(f.dir, 'apply', { path: qName, patch: stPatch, cached: true, reverse: true });
    await readGitRaw(f.dir, 'apply', { path: qName, patch: wtPatch, reverse: true });
    assert.equal(await fs.readFile(path.join(f.dir, qName), 'utf8'), 'v1\n');
  } else {
    const blob = await f.git('hash-object', '-w', diskName);
    await f.git('update-index', '--add', '--cacheinfo', '100644,' + blob + ',' + qName);
    const staged = (await readGitRaw(f.dir, 'diff', { path: qName, staged: true })).output;
    assert.ok(staged.includes('🌸') && staged.includes('\\"报价\\"'));
    assert.deepEqual(parsePatchPaths(staged), [qName]);
    await readGitRaw(f.dir, 'apply', { path: qName, patch: staged, cached: true, reverse: true });
    assert.equal(await f.git('ls-files', '--', qName), '');
    await f.git('update-index', '--add', '--cacheinfo', '100644,' + blob + ',' + qName);
    await f.git('commit', '-m', 'commit quoted');
    const delPatch = (await readGitRaw(f.dir, 'diff', { path: qName })).output;
    await readGitRaw(f.dir, 'apply', { path: qName, patch: delPatch, cached: true });
    assert.equal(await f.git('ls-files', '--', qName), '');
  }
});

test('a worktree whose main repository is gone is no repository, in the words of Git before and since 2.56', async t => {
  const f = await fixture(t);
  for (const stderr of ['fatal: not a git repository: ../gone\n', 'fatal: gitfile does not point to a valid repository: /tmp/wt/.git\n']) {
    const { tracked } = trackGitCommands(t, (_file, _args, _options, done) => { done(Object.assign(new Error('git'), { code: 128 }), '', stderr); });
    assert.deepEqual(await tracked.readGitRaw(f.dir, 'status'), { repository: false, prefix: '', output: '' });
  }
});

test('local Git cache invalidates on worktree commondir rewrite and falls back for single-line or ambiguous config', async t => {
  const f = await fixture(t);
  await f.write('a.txt', 'v1\n'); await f.git('add', '.'); await f.git('commit', '-m', 'root');
  const wt = path.join(f.root, 'wt');
  const bareB = path.join(f.root, 'bare-b.git');
  await f.git('worktree', 'add', '-b', 'wt-branch', wt);
  await exec('git', ['clone', '--bare', '-q', f.dir, bareB], { env: gitEnvironment(), windowsHide: true });

  const { tracked, log, reset } = trackGitCommands(t);
  assert.equal(tracked.parseStatus(await tracked.readGitRaw(wt, 'status')).branch, 'wt-branch');
  assert.deepEqual(log, ['status']);

  // Redirect worktree commondir to a bare repo; cached worktree entry must invalidate and fall back to git.
  const commondirFile = path.join(f.dir, '.git', 'worktrees', 'wt', 'commondir');
  await fs.writeFile(commondirFile, path.relative(path.dirname(commondirFile), bareB) + '\n');
  assert.equal(await tracked.inspectGitRepo(wt), null);
  reset();
  assert.equal((await tracked.readGitRaw(wt, 'status')).repository, true);
  assert.deepEqual(log, ['rev-parse', 'status']);
  await fs.writeFile(commondirFile, 'missing-common-dir\n');
  assert.equal((await tracked.readGitRaw(wt, 'status')).repository, false);

  // Single-line [core] bare / worktree and ambiguous line continuations must fall back to git.
  const cfgPath = path.join(f.dir, '.git', 'config');
  const originalConfig = await fs.readFile(cfgPath, 'utf8');
  const subWt = path.join(f.dir, 'sub-wt'); await fs.mkdir(subWt);
  for (const snippet of [
    '[core] bare = true\n',
    '[core] bare\n',
    '[core] worktree = ../sub-wt\n',
    '[core]\n\tbare = \\\n\ttrue\n',
    '[core] bare = true # [comment]\n',
  ]) {
    await fs.writeFile(cfgPath, snippet);
    assert.equal(await tracked.inspectGitRepo(f.dir), null, `should fall back for ${JSON.stringify(snippet)}`);
  }
  await fs.writeFile(path.join(subWt, 'from-sub.txt'), 'sub\n');
  await fs.writeFile(cfgPath, '[core] worktree = ../sub-wt\n\trepositoryformatversion = 0\n');
  reset();
  const subRaw = await tracked.readGitRaw(subWt, 'status');
  assert.deepEqual(log, ['rev-parse', 'status']);
  assert.equal(subRaw.prefix, '');
  assert.ok(tracked.parseStatus(subRaw).files.some(file => file.path === 'from-sub.txt'));

  // Restoring normal multiline config resumes the fast path.
  await fs.writeFile(cfgPath, originalConfig);
  reset();
  assert.equal(tracked.parseStatus(await tracked.readGitRaw(f.dir, 'status')).branch, 'main');
  assert.deepEqual(log, ['status']);
});

test('ProjectGit.prefixes isolates project paths and ignores late stale responses', async () => {
  const waiters = [];
  const pg = new ProjectGit(() => ({
    request: () => new Promise(resolve => { waiters.push(resolve); }),
  }));
  const subProj = { id: 'p1', kind: 'ssh', path: '/repo/sub' };
  const rootProj = { id: 'p1', kind: 'ssh', path: '/repo' };
  const binPatch = 'diff --git a/a.bin b/a.bin\nBinary files a/a.bin and b/a.bin differ\n';
  const subBinPatch = 'diff --git a/sub/a.bin b/sub/a.bin\nBinary files a/sub/a.bin and b/sub/a.bin differ\n';

  const rSub = pg.read(subProj, 'status');
  waiters.shift()({ repository: true, prefix: 'sub/', output: '# branch.head main\0' });
  await rSub;
  assert.deepEqual(await pg.patchTarget(rootProj, binPatch), ['a.bin']);
  assert.deepEqual(await pg.patchTarget(subProj, subBinPatch), ['a.bin']);

  // Late response for the same (id, path) must not overwrite a newer response.
  const slow = pg.read(rootProj, 'status');
  const fast = pg.read(rootProj, 'history', 0);
  const [resolveSlow, resolveFast] = waiters.splice(0, 2);
  resolveFast({ repository: true, prefix: 'new/', output: '' });
  await fast;
  resolveSlow({ repository: true, prefix: 'old/', output: '# branch.head main\0' });
  await slow;
  assert.deepEqual(await pg.patchTarget(rootProj, 'diff --git a/new/x.bin b/new/x.bin\nBinary files a/new/x.bin and b/new/x.bin differ\n'), ['x.bin']);
  assert.deepEqual(await pg.patchTarget(rootProj, 'diff --git a/old/x.bin b/old/x.bin\nBinary files a/old/x.bin and b/old/x.bin differ\n'), []);
});

test('applyPatch rejects non-UTF-8 new file patches while keeping valid UTF-8 files containing literal U+FFFD', async t => {
  const f = await fixture(t);
  await f.write('gbk.txt', Buffer.from([0x80, 0x81, 0x0a]));
  await f.write('gbk-ita.txt', Buffer.from([0x80, 0x0a]));
  await f.git('add', '-N', '--', 'gbk-ita.txt');
  await f.write('literal-fffd.txt', Buffer.from('keep \uFFFD literal\n', 'utf8'));

  const gbkDiff = await readGitRaw(f.dir, 'diff', { path: 'gbk.txt', untracked: true });
  assert.equal(parseDiff(gbkDiff).text, false);
  await assert.rejects(readGitRaw(f.dir, 'apply', { path: 'gbk.txt', patch: gbkDiff.output, cached: true }), /无效的补丁/);
  assert.equal(await f.git('ls-files', '--', 'gbk.txt'), '');

  const itaDiff = await readGitRaw(f.dir, 'diff', { path: 'gbk-ita.txt' });
  await assert.rejects(readGitRaw(f.dir, 'apply', { path: 'gbk-ita.txt', patch: itaDiff.output, cached: true }), /无效的补丁/);
  assert.equal(await f.git('diff', '--cached', '--', 'gbk-ita.txt'), '');

  const litDiff = await readGitRaw(f.dir, 'diff', { path: 'literal-fffd.txt', untracked: true });
  await readGitRaw(f.dir, 'apply', { path: 'literal-fffd.txt', patch: litDiff.output, cached: true });
  assert.equal(await f.git('show', ':literal-fffd.txt'), 'keep \uFFFD literal');
  const litStaged = await readGitRaw(f.dir, 'diff', { path: 'literal-fffd.txt', staged: true });
  await readGitRaw(f.dir, 'apply', { path: 'literal-fffd.txt', patch: litStaged.output, cached: true, reverse: true });
  await readGitRaw(f.dir, 'apply', { path: 'literal-fffd.txt', patch: litDiff.output, reverse: true });
  await assert.rejects(fs.stat(path.join(f.dir, 'literal-fffd.txt')), { code: 'ENOENT' });
});
