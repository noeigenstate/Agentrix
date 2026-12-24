require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTeamLocator } = require('../electron/features/team/team-locate.cjs');

// Main's team lookup with Git and the clock stood in: a project folder whose Git directory is its own .git, and a fake execFile that
// counts the calls and answers as `git rev-parse --git-common-dir` does. Only the team folder is looked at on the real disk.
function project(t, { team = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-team-locate-'))); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.git'));
  if (team) fs.mkdirSync(path.join(root, '.git', 'agentrix', 'board'), { recursive: true });
  return root;
}
function git(answer = () => ({ stdout: '.git\n' })) {
  const calls = [];
  const execFile = (file, args, options, done) => {
    calls.push({ file, args, options });
    const reply = answer(calls.length);
    setImmediate(() => reply.error ? done(reply.error) : done(null, reply.stdout));
  };
  return { calls, execFile };
}
let clock = 0;
const locator = fake => createTeamLocator({ execFile: fake.execFile, now: () => clock });

test('the common directory is remembered for 30 s by the folder\'s real path, and asked again at 30 s', async t => {
  const root = project(t), fake = git(), locate = locator(fake);
  clock = 1000;
  assert.ok(await locate(root)); assert.equal(fake.calls.length, 1);
  assert.deepEqual(fake.calls[0].args, ['rev-parse', '--git-common-dir']); assert.equal(fake.calls[0].file, 'git');
  assert.equal(fake.calls[0].options.cwd, root);
  clock = 1000 + 29_999;
  assert.ok(await locate(root)); assert.equal(fake.calls.length, 1, 'inside the 30 s Git is not asked again');
  clock = 1000 + 30_000;
  assert.ok(await locate(root)); assert.equal(fake.calls.length, 2, 'at 30 s it is asked again');
});

test('a failed lookup and a folder outside Git are not remembered', async t => {
  const root = project(t), missing = path.join(root, 'gone');
  const fake = git(call => call === 1 ? { error: new Error('git failed') } : call === 2 ? { error: Object.assign(new Error('not a repository'), { code: 128 }) } : { stdout: '.git\n' });
  const locate = locator(fake); clock = 0;
  assert.equal(await locate(root), null); assert.equal(await locate(root), null);
  assert.equal(fake.calls.length, 2, 'each failure is asked about again at once');
  assert.ok(await locate(root), 'the third answer is the repository'); assert.equal(fake.calls.length, 3);
  assert.equal(await locate(missing), null, 'a folder that does not exist is no team'); assert.equal(fake.calls.length, 3, 'and costs no Git call');
});

test('three lookups at the same time run Git once and share its answer', async t => {
  const root = project(t), fake = git(), locate = locator(fake); clock = 0;
  const teams = await Promise.all([locate(root), locate(root), locate(root)]);
  assert.equal(fake.calls.length, 1);
  assert.ok(teams.every(team => team && team.board === teams[0].board));
});

test('a team created after the first lookup is found at once: only Git\'s answer is remembered, never whether the team exists', async t => {
  const root = project(t, { team: false }), fake = git(), locate = locator(fake); clock = 0;
  assert.equal(await locate(root), null, 'no team folder yet'); assert.equal(fake.calls.length, 1);
  fs.mkdirSync(path.join(root, '.git', 'agentrix', 'board'), { recursive: true });
  const team = await locate(root);
  assert.ok(team, 'the helper has just made it'); assert.equal(fake.calls.length, 1, 'found without asking Git again');
  fs.rmSync(path.join(root, '.git', 'agentrix'), { recursive: true });
  assert.equal(await locate(root), null, 'and gone again when it is removed');
});

test('Git that never answers gives null after 10 s and is asked again next time', async t => {
  const root = project(t);
  // Git is asked to give up after 10 s (node kills it and reports an error); the stand-in does the same.
  const calls = [];
  // The lookup reaches Git only after the folder's real path is read on the thread pool, which takes however long it takes: wait for the call.
  let onCall; const called = new Promise(resolve => { onCall = resolve; });
  const execFile = (file, args, options, done) => {
    calls.push(options); onCall();
    if (calls.length === 1) setTimeout(() => done(Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' })), options.timeout);
    else setImmediate(() => done(null, '.git\n'));
  };
  const locate = createTeamLocator({ execFile, now: () => 0 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = locate(root);
  await called;
  assert.equal(calls.length, 1); assert.equal(calls[0].timeout, 10_000, 'Git is told to stop after 10 s');
  t.mock.timers.tick(9_999);
  assert.equal(await Promise.race([pending.then(() => 'answered'), new Promise(resolve => setImmediate(() => resolve('waiting')))]), 'waiting', 'before 10 s it still waits');
  t.mock.timers.tick(1);
  assert.equal(await pending, null);
  t.mock.timers.reset();
  assert.ok(await locate(root), 'the timeout was not remembered'); assert.equal(calls.length, 2);
});

test('default team locator resolves repo, subdir, worktree and outside-git directly from .git files and invalidates on removal or recreation', async t => {
  const { execFileSync } = require('node:child_process');
  const { gitEnvironment } = require('../electron/project-git.cjs');
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-team-files-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, 'repo'), sub = path.join(repo, 'nested', 'dir');
  const wt = path.join(base, 'wt'), plain = path.join(base, 'plain'), bare = path.join(base, 'bare.git');
  for (const d of [repo, sub, plain, bare]) fs.mkdirSync(d, { recursive: true });
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnvironment(), windowsHide: true, encoding: 'utf8' });
  git(repo, 'init', '-q', '-b', 'main', '--template=');
  git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(repo, 'worktree', 'add', '-q', '-b', 'wt-branch', wt);
  git(bare, 'init', '-q', '--bare', '--template=');
  fs.mkdirSync(path.join(repo, '.git', 'agentrix', 'board'), { recursive: true });

  const locate = createTeamLocator();
  const savedPath = process.env.PATH;
  t.after(() => { process.env.PATH = savedPath; });
  process.env.PATH = '';

  const atRepo = await locate(repo, { details: true });
  const atSub = await locate(sub, { details: true });
  const atWt = await locate(wt, { details: true });
  const atPlain = await locate(plain, { details: true });
  assert.equal(atRepo.status, 'found');
  assert.equal(atSub.status, 'found');
  assert.equal(atWt.status, 'found');
  assert.equal(atSub.common, atRepo.common);
  assert.equal(atWt.common, atRepo.common);
  assert.deepEqual(atPlain, { status: 'outside_git', common: null, team: null });

  // Deleting .git invalidates the cached common dir immediately.
  fs.rmSync(path.join(repo, '.git'), { recursive: true, force: true });
  assert.deepEqual(await locate(repo, { details: true }), { status: 'outside_git', common: null, team: null });

  // Restoring PATH lets bare repos fall back to git and re-init of repo is detected immediately.
  process.env.PATH = savedPath;
  git(repo, 'init', '-q', '-b', 'main', '--template=');
  assert.equal((await locate(repo, { details: true })).status, 'no_team');
  const atBare = await locate(bare, { details: true });
  assert.equal(atBare.status, 'no_team');
  assert.equal(atBare.common, fs.realpathSync(bare));
});

test('default team locator invalidates on worktree commondir rewrite, env changes, nested git init and single-line config', async t => {
  const { execFileSync } = require('node:child_process');
  const { gitEnvironment } = require('../electron/project-git.cjs');
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-team-inv-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const mainA = path.join(base, 'mainA'), mainB = path.join(base, 'mainB');
  const wt = path.join(base, 'wt'), incRepo = path.join(base, 'incRepo'), incSub = path.join(incRepo, 'sub');
  const oneLine = path.join(base, 'oneLine'), extWt = path.join(base, 'extWt');
  for (const d of [mainA, mainB, incSub, oneLine, extWt]) fs.mkdirSync(d, { recursive: true });
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnvironment(), windowsHide: true, encoding: 'utf8' });
  for (const d of [mainA, mainB, incRepo, oneLine]) {
    git(d, 'init', '-q', '-b', 'main', '--template=');
    git(d, 'config', 'user.name', 'Test'); git(d, 'config', 'user.email', 'test@example.invalid');
    git(d, 'commit', '-q', '--allow-empty', '-m', 'init');
  }
  git(mainA, 'worktree', 'add', '-q', '-b', 'wt-branch', wt);
  fs.appendFileSync(path.join(incRepo, '.git', 'config'), '\n[include]\n\tpath = nonexistent.conf\n');

  const locate = createTeamLocator();
  const savedEnv = {
    PATH: process.env.PATH, GIT_DIR: process.env.GIT_DIR,
    GIT_COMMON_DIR: process.env.GIT_COMMON_DIR, GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES,
  };
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  // 1. Worktree commondir rewrite invalidates cached common dir immediately.
  const commonA = fs.realpathSync(path.join(mainA, '.git'));
  const commonB = fs.realpathSync(path.join(mainB, '.git'));
  assert.equal((await locate(wt, { details: true })).common, commonA);
  const commondirFile = path.join(mainA, '.git', 'worktrees', 'wt', 'commondir');
  fs.writeFileSync(commondirFile, path.relative(path.dirname(commondirFile), commonB) + '\n');
  assert.equal((await locate(wt, { details: true })).common, commonB);

  // 2. Fallback commonOnly cache ([include] repo) must invalidate on nested git init and env changes.
  const incCommon = fs.realpathSync(path.join(incRepo, '.git'));
  assert.equal((await locate(incSub, { details: true })).common, incCommon);
  git(incSub, 'init', '-q', '-b', 'nested', '--template=');
  assert.equal((await locate(incSub, { details: true })).common, fs.realpathSync(path.join(incSub, '.git')));
  fs.rmSync(path.join(incSub, '.git'), { recursive: true, force: true });
  assert.equal((await locate(incSub, { details: true })).common, incCommon);

  process.env.GIT_CEILING_DIRECTORIES = incRepo;
  assert.equal((await locate(incSub, { details: true })).status, 'outside_git');
  delete process.env.GIT_CEILING_DIRECTORIES;
  assert.equal((await locate(incSub, { details: true })).common, incCommon);

  process.env.GIT_DIR = commonB;
  assert.equal((await locate(incSub, { details: true })).common, commonB);
  process.env.GIT_COMMON_DIR = commonA;
  assert.equal((await locate(incSub, { details: true })).common, commonA);
  delete process.env.GIT_COMMON_DIR;
  delete process.env.GIT_DIR;
  assert.equal((await locate(incSub, { details: true })).common, incCommon);

  // 3. Unverifiable GIT_DIR override is not cached when its commondir target changes.
  const wtGitDir = path.join(mainA, '.git', 'worktrees', 'wt');
  process.env.GIT_DIR = wtGitDir;
  assert.equal((await locate(incSub, { details: true })).common, commonB);
  fs.writeFileSync(commondirFile, '../..\n');
  assert.equal((await locate(incSub, { details: true })).common, commonA);
  delete process.env.GIT_DIR;

  // 4. Single-line [core] bare / worktree falls back to git instead of taking the file probe fast path.
  fs.writeFileSync(path.join(oneLine, '.git', 'config'), '[core] bare = true\n');
  process.env.PATH = '';
  assert.equal((await locate(oneLine, { details: true })).status, 'git_error');
  fs.writeFileSync(path.join(oneLine, '.git', 'config'), `[core] worktree = ${path.relative(path.join(oneLine, '.git'), extWt).replace(/\\/g, '/')}\n`);
  assert.equal((await locate(oneLine, { details: true })).status, 'git_error');
  process.env.PATH = savedEnv.PATH;
  assert.equal((await locate(oneLine, { details: true })).common, fs.realpathSync(path.join(oneLine, '.git')));
});
