// The refs mark and the unfinished step a server sends with its status: the real worker (integration/remote-worker.py) and the app's own
// reading, side by side on repositories of this computer.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { ProjectGit, gitEnvironment } = require('../electron/project-git.cjs');

const worker = path.resolve(__dirname, '../integration/remote-worker.py'), python = process.platform === 'win32' ? 'python' : 'python3';
const skip = spawnSync(python, ['--version'], { windowsHide: true }).status === 0 ? false : 'Python is not installed';
// One status for each folder named on a line. calls: how many times git ran for it.
const script = `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("w", sys.argv[1]); w = importlib.util.module_from_spec(spec); spec.loader.exec_module(w)
worker = w.Worker(lambda message: None); worker.git_version(); calls = []; run = w.subprocess.run
w.subprocess.run = lambda *args, **options: calls.append(1) or run(*args, **options)
for line in sys.stdin.buffer:
    calls.clear(); worker.root = json.loads(line)
    print(json.dumps({"value": worker.git("status"), "calls": len(calls)}), flush=True)`;
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.editor=true', '-c', 'core.autocrlf=false',
  '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-C', cwd, ...args], { env: gitEnvironment(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

function fixture(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-worker-status-'))), dir = path.join(base, '项目'), tree = path.join(base, 'tree');
  const child = spawn(python, ['-B', '-c', script, worker], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const ended = new Promise(resolve => child.once('close', resolve)), lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(async () => { child.stdin.end(); await ended; await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const request = async at => { child.stdin.write(`${JSON.stringify(at)}\n`); return JSON.parse((await lines.next()).value); };
  const both = async at => {
    const { value, calls } = await request(at);
    assert.equal(calls, 2, 'the place and the status, as before');
    const read = (kind, connection) => new ProjectGit(connection).read({ id: 'p', kind, path: at }, 'status');
    return { server: await read('ssh', () => ({ request: async () => value })), local: await read('local') };
  };
  const commit = text => { fs.writeFileSync(path.join(dir, 'a.txt'), text); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', text.trim()); };
  fs.mkdirSync(dir); git(dir, 'init', '-q', '-b', 'main');
  commit('base\n'); git(dir, 'checkout', '-qb', 'other'); commit('theirs\n'); commit('theirs again\n');
  git(dir, 'checkout', '-q', 'main'); commit('ours\n'); fs.mkdirSync(path.join(dir, 'sub'));
  git(dir, 'worktree', 'add', '-q', '-b', 'third', tree);
  return { base, dir, tree, both };
}

test('the server’s mark changes with the refs exactly where the local one does, in a worktree and a subfolder too', { skip }, async t => {
  const { dir, tree, both } = fixture(t), sub = path.join(dir, 'sub');
  for (const [at, ...step] of [[dir, 'tag', 'v1'], [tree, 'branch', 'deep/er/name'], [sub, 'branch', '-f', 'deep/er/name', 'HEAD~1'], [dir, 'pack-refs', '--all'],
    [tree, 'tag', '-d', 'v1'], [dir, 'status']]) {
    const before = await both(at);
    assert.match(before.server.refs, /^[a-f\d]+$/);
    git(at, ...step);
    const after = await both(at);
    assert.deepEqual([after.server.refs !== before.server.refs, after.local.refs !== before.local.refs], Array(2).fill(step[0] !== 'status'), step.join(' '));
  }
  const marks = [await both(dir), await both(tree), await both(sub)].map(read => read.server.refs);
  assert.equal(new Set(marks).size, 1, 'they share one repository’s refs');
});

test('the server names each unfinished step as the local reading does, for the worktree it stands in only', { skip }, async t => {
  const { base, dir, tree, both } = fixture(t), named = async at => { const read = await both(at); return [read.server.underWay, read.local.underWay]; };
  const stop = (...step) => { assert.throws(() => git(tree, ...step)); git(tree, 'checkout', 'HEAD', '--', 'a.txt'); };
  assert.deepEqual(await named(tree), [null, null]);
  for (const [name, ...step] of [['merge', 'other'], ['rebase', 'other'], ['rebase', '--apply', 'other'], ['revert', '--no-edit', 'HEAD~1'], ['cherry-pick', 'other~1', 'other']]) {
    stop(name, ...step);
    assert.deepEqual([await named(tree), await named(dir)], [[name, name], [null, null]], step.join(' '));
    if (name === 'cherry-pick') {
      git(tree, 'commit', '-q', '--allow-empty', '-m', 'first of two');
      assert.deepEqual(await named(tree), [name, name], 'the second is still to come');
    }
    git(tree, name, '--abort');
  }
  git(dir, 'format-patch', '-q', '-1', '-o', base, 'other~1');
  assert.throws(() => git(tree, 'am', path.join(base, '0001-theirs.patch')));
  assert.deepEqual(await named(tree), [null, null], 'git am is no rebase');
});

test('files of .git that cannot be read leave the status whole, and at most 200 folders of refs are looked at', { skip }, t => {
  const { dir } = fixture(t);
  const check = `import importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location("w", sys.argv[1]); w = importlib.util.module_from_spec(spec); spec.loader.exec_module(w)
worker = w.Worker(lambda message: None); worker.root = sys.argv[2]; seen = []; scan, lstat = os.scandir, os.lstat
for at in range(250): os.makedirs(os.path.join(worker.root, ".git", "refs", "heads", "f%d" % at))
def counted(folder): seen.append(folder); return scan(folder)
def refused(*args, **options): raise PermissionError(13, "refused")
os.scandir = counted; whole = worker.git("status"); os.scandir = refused; unlisted = worker.git("status")
worker.lstat_or_none = refused; unread = worker.git("status")
print(json.dumps([len(seen), whole["output"] == unlisted["output"] == unread["output"] != "", bool(unlisted["refs"]), unread["refs"], unread["underWay"]]))`;
  const run = spawnSync(python, ['-B', '-c', check, worker, dir], { encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), [200, true, true, null, null]);
});
