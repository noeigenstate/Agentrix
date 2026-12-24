const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createGitRuntime, readHeadFromFiles } = require('../electron/features/git/runtime.cjs');
const { registerGitIpc } = require('../electron/features/git/ipc.cjs');
const { createEditorGuard } = require('../electron/features/files/editor-guard.cjs');
const { ProjectGit, gitEnvironment } = require('../electron/project-git.cjs');

test('the branch probe reads the same repository as the panel when the launcher sets GIT_DIR', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-仓库 '));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', '--template='], { cwd: folder, env: gitEnvironment(), windowsHide: true });
  t.mock.property(process, 'env', { ...gitEnvironment(), GIT_DIR: path.join(folder, 'missing') });
  const project = { id: 'p', path: folder }, ready = Promise.withResolvers();
  const runtime = createGitRuntime({ getProjects: () => [project], execFile, broadcast: ready.resolve });
  runtime.captureBranch(project);
  await ready.promise;
  assert.equal(runtime.getBranch('p'), (await new ProjectGit().read(project, 'status')).branch);
});

test('a delayed detached HEAD result cannot undo a newer status even if the displayed branch did not change', () => {
  const project = { id: 'p', path: '/repo' }, callbacks = [];
  const runtime = createGitRuntime({ getProjects: () => [project], broadcast() {}, execFile: (_file, _args, _options, done) => callbacks.push(done) });
  runtime.setBranch('p', 'main');
  runtime.captureBranch(project);
  callbacks.shift()(new Error('detached'));
  runtime.setBranch('p', 'main');
  callbacks.shift()(null, '1234567890');
  assert.equal(runtime.getBranch('p'), 'main');
  runtime.captureBranch(project);
  runtime.captureBranch(project);
  callbacks.pop()(null, 'new');
  callbacks.shift()(null, 'old');
  assert.equal(runtime.getBranch('p'), 'new');
});

test('Git revert respects the unsaved editor on case-insensitive Windows paths and keeps SSH case-sensitive', async () => {
  const handlers = new Map(), handle = (name, fn) => handlers.set(name, fn);
  const guard = createEditorGuard({ platform: 'win32' });
  guard.registerEditorIpc({ handle, listen: handle });
  handlers.get('editor:dirty')(true, 'p', '文档/Plan A.txt');
  const project = { id: 'p', kind: 'local' };
  registerGitIpc({ handle, findProject: () => project, affectsEditor: guard.affectsEditor, allowEditorClose: async () => false,
    projectGit: { read: async () => ({ applied: true }) } });
  const revert = () => handlers.get('project:git-apply')('p', 'patch', { path: '文档/plan a.txt', reverse: true });
  assert.deepEqual(await revert(), { applied: false });
  project.kind = 'ssh';
  assert.deepEqual(await revert(), { applied: true });
});

test('applyPatch normalizes suppressed blank context lines from parseDiff on LF and CRLF files', async t => {
  const { readGitRaw, parseDiff } = require('../electron/project-git.cjs');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-git-blank-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', folder, ...args], { env: gitEnvironment(), windowsHide: true, encoding: 'utf8' });
  git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  git('config', 'core.autocrlf', 'false'); git('config', 'diff.suppressBlankEmpty', 'true');
  for (const [name, eol] of [['lf.txt', '\n'], ['crlf.txt', '\r\n']]) {
    const base = ['start', '', 'first', ...Array(10).fill('same'), 'last'].join(eol) + eol;
    fs.writeFileSync(path.join(folder, name), base);
    git('add', name);
    const firstOnly = base.replace('first', 'FIRST');
    fs.writeFileSync(path.join(folder, name), firstOnly.replace('last', 'LAST'));
    const diff = parseDiff(await readGitRaw(folder, 'diff', { path: name }));
    assert.equal(diff.hunks.length, 2);
    await readGitRaw(folder, 'apply', { path: name, patch: diff.hunks[0].patch, cached: true });
    assert.equal(git('show', ':' + name), firstOnly);
    await assert.rejects(readGitRaw(folder, 'apply', { path: name, patch: diff.hunks[1].patch.replace('LAST', 'TAMPERED'), cached: true }), /无效的补丁/);
  }
});

test('project:git-apply resolves the real patch target for dirty-editor protection when options.path is omitted', async t => {
  const { readGitRaw, parseDiff } = require('../electron/project-git.cjs');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-git-guard-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', folder, ...args], { env: gitEnvironment(), windowsHide: true, encoding: 'utf8' });
  git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  git('config', 'core.autocrlf', 'false');
  const sub = path.join(folder, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, '文档 A.txt'), 'base\n');
  git('add', '.'); git('commit', '-m', 'base');
  fs.writeFileSync(path.join(sub, '文档 A.txt'), 'edited\n');
  const patch = parseDiff(await readGitRaw(sub, 'diff', { path: '文档 A.txt' })).patch;
  const handlers = new Map(), handle = (name, fn) => handlers.set(name, fn);
  const guard = createEditorGuard({ platform: 'win32' });
  guard.registerEditorIpc({ handle, listen: handle });
  handlers.get('editor:dirty')(true, 'p', './文档 a.txt');
  registerGitIpc({ handle, findProject: () => ({ id: 'p', kind: 'local', path: sub }), affectsEditor: guard.affectsEditor,
    allowEditorClose: async () => false, projectGit: new ProjectGit() });
  assert.deepEqual(await handlers.get('project:git-apply')('p', patch, { reverse: true }), { applied: false });
  assert.equal(fs.readFileSync(path.join(sub, '文档 A.txt'), 'utf8'), 'edited\n', 'dirty editor declined close so file stays untouched');
  // Mock/SSH path without local git still extracts quoted target from patch headers.
  const sshHandlers = new Map(), sshHandle = (name, fn) => sshHandlers.set(name, fn);
  const sshGuard = createEditorGuard({ platform: 'linux' });
  sshGuard.registerEditorIpc({ handle: sshHandle, listen: sshHandle });
  sshHandlers.get('editor:dirty')(true, 'ssh', 'sub/文档 A.txt');
  registerGitIpc({ handle: sshHandle, findProject: () => ({ id: 'ssh', kind: 'ssh', path: '/srv' }), affectsEditor: sshGuard.affectsEditor,
    allowEditorClose: async () => false, projectGit: { read: async () => ({ applied: true }) } });
  assert.deepEqual(await sshHandlers.get('project:git-apply')('ssh', patch, { reverse: true }), { applied: false });
});

test('readHeadFromFiles and captureBranch resolve branches, detached HEAD, worktrees and non-git dirs without spawning git', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-head-read-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo'), sub = path.join(repo, 'nested', 'dir');
  const wt = path.join(root, 'worktree'), plain = path.join(root, 'plain'), bare = path.join(root, 'bare');
  for (const d of [repo, sub, plain, bare]) fs.mkdirSync(d, { recursive: true });
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnvironment(), windowsHide: true, encoding: 'utf8' });
  git(repo, 'init', '-q', '-b', 'feat/ui-polish', '--template=');
  git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  const headHash = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'worktree', 'add', '-q', '--detach', wt, headHash);
  git(bare, 'init', '-q', '--bare', '--template=');

  const savedPath = process.env.PATH;
  t.after(() => { process.env.PATH = savedPath; });
  process.env.PATH = '';
  assert.deepEqual(await readHeadFromFiles(repo), { branch: 'feat/ui-polish' });
  assert.deepEqual(await readHeadFromFiles(sub), { branch: 'feat/ui-polish' });
  assert.deepEqual(await readHeadFromFiles(wt), { branch: `HEAD ${headHash.slice(0, 8)}` });
  assert.deepEqual(await readHeadFromFiles(plain), { branch: '' });
  assert.equal(await readHeadFromFiles(bare), null, 'bare repos fall back to git');

  const projects = [{ id: 'p1', path: repo }, { id: 'p2', path: wt }];
  let updates = 0;
  const done = Promise.withResolvers();
  const runtime = createGitRuntime({ getProjects: () => projects, execFile, broadcast: () => { if (++updates === 2) done.resolve(); } });
  for (const p of projects) runtime.captureBranch(p);
  await done.promise;
  assert.equal(runtime.getBranch('p1'), 'feat/ui-polish');
  assert.equal(runtime.getBranch('p2'), `HEAD ${headHash.slice(0, 8)}`);
});

test('project:git-apply skips patchTarget git probes when no dirty editor exists for that project, and still guards when dirty', async () => {
  const handlers = new Map(), handle = (name, fn) => handlers.set(name, fn);
  const guard = createEditorGuard({ platform: 'linux' });
  guard.registerEditorIpc({ handle, listen: handle });
  let patchTargetCalls = 0, applyCalls = 0;
  registerGitIpc({
    handle,
    findProject: id => ({ id, kind: 'local', path: '/repo' }),
    affectsEditor: guard.affectsEditor,
    getEditorFile: guard.getEditorFile,
    allowEditorClose: async () => false,
    projectGit: {
      patchTarget: async () => { patchTargetCalls++; return ['src/a.ts']; },
      read: async () => { applyCalls++; return { applied: true }; },
    },
  });
  assert.deepEqual(await handlers.get('project:git-apply')('p1', 'diff --git a/src/a.ts b/src/a.ts', {}), { applied: true });
  assert.deepEqual([patchTargetCalls, applyCalls], [0, 1], 'skips patchTarget when no dirty editor is open');

  handlers.get('editor:dirty')(true, 'p1', 'src/a.ts');
  assert.deepEqual(await handlers.get('project:git-apply')('p1', 'diff --git a/src/a.ts b/src/a.ts', {}), { applied: false });
  assert.deepEqual([patchTargetCalls, applyCalls], [1, 1], 'runs patchTarget and blocks apply when editor in project is dirty');
});

test('readHeadFromFiles falls back to git for reftable repos, extensions.refstorage config and invalid branch names', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-head-reftable-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnvironment(), windowsHide: true, encoding: 'utf8' });

  const reftable = path.join(root, 'reftable');
  fs.mkdirSync(reftable);
  let supportsReftable = true;
  try { git(reftable, 'init', '-q', '--ref-format=reftable', '-b', 'main', '--template='); }
  catch { supportsReftable = false; }
  if (supportsReftable) {
    git(reftable, 'config', 'user.name', 'Test');
    git(reftable, 'config', 'user.email', 'test@example.invalid');
    git(reftable, 'commit', '-q', '--allow-empty', '-m', 'init');
    assert.equal(await readHeadFromFiles(reftable), null, 'reftable repo falls back instead of returning .invalid');
    const ready = Promise.withResolvers();
    const project = { id: 'rt', path: reftable };
    const runtime = createGitRuntime({ getProjects: () => [project], execFile, broadcast: ready.resolve });
    runtime.captureBranch(project);
    await ready.promise;
    assert.equal(runtime.getBranch('rt'), 'main');
  }

  // Config with extensions.refstorage falls back even when HEAD looks normal.
  const cfgRepo = path.join(root, 'cfg-refstorage');
  fs.mkdirSync(cfgRepo);
  git(cfgRepo, 'init', '-q', '-b', 'main', '--template=');
  fs.appendFileSync(path.join(cfgRepo, '.git', 'config'), '\n[extensions]\n\trefStorage = files\n');
  assert.equal(await readHeadFromFiles(cfgRepo), null, 'extensions.refstorage forces git fallback');

  // Invalid ref names in HEAD fall back to git, while valid names still resolve directly.
  const headRepo = path.join(root, 'invalid-head');
  fs.mkdirSync(headRepo);
  git(headRepo, 'init', '-q', '-b', 'main', '--template=');
  const headFile = path.join(headRepo, '.git', 'HEAD');
  for (const bad of ['.invalid', 'feat/.hidden', 'main.lock', 'a..b', 'a@{b', '@', 'bad name', 'a//b', 'main.', 'a~1', 'a^2', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b']) {
    fs.writeFileSync(headFile, `ref: refs/heads/${bad}\n`);
    assert.equal(await readHeadFromFiles(headRepo), null, `invalid branch "${bad}" falls back`);
  }
  for (const good of ['main', 'feat/v1.2', '发布/测试', 'foo@bar']) {
    fs.writeFileSync(headFile, `ref: refs/heads/${good}\n`);
    assert.deepEqual(await readHeadFromFiles(headRepo), { branch: good }, `valid branch "${good}" resolves`);
  }
});
