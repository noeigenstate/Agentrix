// A project whose .agentrix/memory.db is older than `git init` keeps its records there. With an [include] in .git/config only
// Git can tell the folder, so these tests count how often it is started for that.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

const { execFileSync } = childProcess;
let starts = 0, whileGitRuns = null;
childProcess.execFileSync = (file, args, ...rest) => {
  if (file !== 'git' || !args.includes('--git-common-dir')) return execFileSync(file, args, ...rest);
  starts++;
  const answer = execFileSync(file, args, ...rest);
  whileGitRuns?.();
  return answer;
};
const dbMod = require('../electron/features/memory/db.cjs');
const { createMainMemory, createMemoryOperations } = require('../electron/features/memory/ipc.cjs');
childProcess.execFileSync = execFileSync;
const modules = Object.assign({ storage: dbMod }, ...['write', 'query', 'backup', 'import-legacy', 'legacy-files', 'legacy-cleanup']
  .map(name => require(`../electron/features/memory/${name}.cjs`)), { importLegacyProject: async () => ({ skipped: true }), cleanupLegacyFiles() {} });

const git = (cwd, ...args) => execFileSync('git', args, { cwd, windowsHide: true, stdio: 'ignore' });
const createDb = dir => dbMod.openMemoryDb(path.join(dir, 'memory.db')).close();
const include = (repo, text) => fs.appendFileSync(path.join(repo, '.git', 'config'), `\n${text}\n`);

function fixture(t, { included = '[include]\n\tpath = team.conf' } = {}) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-location-')));
  t.after(() => { whileGitRuns = null; return fs.promises.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const repo = path.join(base, 'repo'), userData = path.join(base, 'user-data');
  const own = path.join(repo, '.agentrix'), team = path.join(repo, '.git', 'agentrix');
  createDb(own);
  git(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, '.git', 'team.conf'), '[core]\n\tabbrev = 8\n');
  include(repo, included);
  const worker = { on() {}, ref() {}, unref() {}, postMessage() {}, terminate: async () => {} };
  const memory = createMainMemory({ userData, startWorker: () => worker });
  let count = 0;
  // Queues one fact as the window's main process does and answers where it went and how often Git was started for it.
  const place = (cwd = repo) => {
    const before = starts, runId = 'run-' + ++count, dirs = [own, team, path.join(cwd, '.git', 'agentrix'), path.join(cwd, 'agentrix')];
    memory.recordControlFact({ id: 'p', kind: 'local', path: repo }, cwd, { type: 'stop', id: runId, messageId: 'm', at: 1, origin: 'owner', reason: 'owner_requested' });
    const dir = dirs.find(dir => {
      const pending = path.join(dir, 'pending-writes');
      return fs.existsSync(pending) && fs.readdirSync(pending).some(file => fs.readFileSync(path.join(pending, file), 'utf8').includes(`"${runId}"`));
    });
    return { dir, starts: starts - before };
  };
  return { base, repo, own, team, userData, place };
}

// Git is asked once after a change and the answer is remembered again.
function askedOnce(place, dir, cwd, label) {
  assert.deepEqual(place(cwd), { dir, starts: 1 }, label);
  assert.deepEqual(place(cwd), { dir, starts: 0 }, label + ', then remembered');
}

test('the status checks of five members start Git once, and once more after each change of the config or an included file', async t => {
  const { base, repo, userData } = fixture(t);
  const operate = createMemoryOperations(userData, modules, () => {}, { idleMs: 0 });
  const scope = { projectId: 'p', cwd: repo, folder: repo, remote: false };
  const checks = async rounds => {
    const before = starts;
    for (let index = 0; index < rounds * 5; index++) assert.equal((await operate('run-state', { runId: 'run-' + index % 5 }, scope)).available, true);
    return starts - before;
  };
  try {
    assert.equal(await checks(6), 1, 'thirty checks of an unchanged folder');
    assert.equal(await checks(1), 0);
    const conf = path.join(repo, '.git', 'team.conf'), nested = path.join(base, 'nested.conf');
    for (const [label, change] of Object.entries({
      'the config': () => include(repo, '[user]\n\tname = Test'),
      'an included file, to the same size and time': () => {
        const { atime, mtime } = fs.statSync(conf);
        fs.writeFileSync(conf, '[core]\n\tabbrev = 9\n');
        fs.utimesSync(conf, atime, mtime);
      },
      'an included file that includes one not there yet': () => fs.appendFileSync(conf, `[includeIf "gitdir:**"] path = "${nested.replaceAll('\\', '\\\\')}" # more\n`),
      'the file that was not there': () => fs.writeFileSync(nested, '[core]\n\tabbrev = 7\n'),
      'the removed included file': () => fs.rmSync(conf),
    })) {
      change();
      assert.equal(await checks(2), 1, label);
    }
  } finally {
    await operate('release', null, scope);
    await operate('flush', 1000, scope);
  }
});

test('a change of either database path or of the Git identity asks Git again and the records go to the folder it names', t => {
  const { base, repo, own, team, place } = fixture(t);
  askedOnce(place, own, repo, 'the first record');
  fs.renameSync(own, path.join(base, 'old-own'));
  createDb(own);
  askedOnce(place, own, repo, 'a replaced database');
  fs.renameSync(path.join(repo, '.git'), path.join(base, 'old-git'));
  git(repo, 'init', '-q');
  include(repo, '[include]\n\tpath = team.conf');
  askedOnce(place, own, repo, 'a replaced repository');
  fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), '');
  askedOnce(place, own, repo, 'the lost rules that keep the records out of Git');
  assert.match(fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8'), /^\/\.agentrix\/memory\.db$/m);
  createDb(team);
  askedOnce(place, team, repo, 'a database in the Git folder');
  fs.rmSync(team, { recursive: true });
  askedOnce(place, own, repo, 'the removed database in the Git folder');
  fs.rmSync(own, { recursive: true });
  askedOnce(place, team, repo, 'the removed database of the project folder');
});

test('a repository made in a remembered subfolder takes its records, a bare one too, and a worktree shares the remembered folder', t => {
  const { base, repo, own, place } = fixture(t);
  const [sub, bare] = ['sub', 'bare'].map(name => path.join(repo, name)), worktree = path.join(base, 'worktree');
  for (const dir of [sub, bare]) {
    fs.mkdirSync(dir);
    askedOnce(place, own, dir, 'a subfolder');
  }
  git(sub, 'init', '-q');
  assert.equal(place(sub).dir, path.join(sub, '.git', 'agentrix'));
  git(bare, 'init', '-q', '--bare');
  const { dir, starts: asked } = place(bare);
  assert.notEqual(dir, own, 'a bare repository is not the project around it');
  assert.equal(asked, 1);
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'first');
  git(repo, 'worktree', 'add', '-q', '-b', 'side', worktree);
  askedOnce(place, own, worktree, 'a linked worktree');
});

test('what the files leave in doubt is asked each time', t => {
  for (const included of ['[includeIf "onbranch:main"]\n\tpath = team.conf', '[include]\n\tpath = te\\\nam.conf', '[include]\n\tpath = %(prefix)/team.conf']) {
    const { own, place } = fixture(t, { included });
    for (let round = 0; round < 2; round++) assert.deepEqual(place(), { dir: own, starts: 1 }, included);
  }
  const { repo, own, place } = fixture(t);
  whileGitRuns = () => include(repo, '# changed while Git was reading');
  for (let round = 0; round < 2; round++) assert.deepEqual(place(), { dir: own, starts: 1 }, 'a config changed during the answer');
  whileGitRuns = null;
  askedOnce(place, own, repo, 'the config at rest');
});
