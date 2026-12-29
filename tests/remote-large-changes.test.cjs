// The server's side of large Git answers and of a rename that only changes capitals: the real worker (integration/remote-worker.py)
// on a repository of this computer, its answers read by the app's own ProjectGit.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ProjectGit } = require('../electron/project-git.cjs');

const worker = path.resolve(__dirname, '../integration/remote-worker.py');
// Runs each [method, ...arguments] on a Worker and prints what it answered, or its refusal, as one JSON line of the connection.
const script = `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("w", sys.argv[1]); w = importlib.util.module_from_spec(spec); spec.loader.exec_module(w)
worker = w.Worker(lambda message: None); worker.root = sys.argv[2]
for method, *args in json.load(sys.stdin):
    try: answer = {"value": getattr(worker, method)(*args)}
    except (OSError, ValueError) as error: answer = {"error": str(error)}
    print(json.dumps(answer))`;

function project(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-remote-large-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const cwd = path.join(root, 'project'), file = path.join(root, 'ask.py');
  fs.mkdirSync(cwd);
  fs.writeFileSync(file, script);
  const git = (args, input) => {
    const run = spawnSync('git', args, { cwd, input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  const ask = (...calls) => {
    const run = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', file, worker, cwd],
      { input: JSON.stringify(calls), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (run.error?.code === 'ENOENT') { t.skip('Python is not installed'); return null; }
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim().split(/\r?\n/).map(line => ({ bytes: line.length, ...JSON.parse(line) }));
  };
  return { cwd, git, ask };
}
const REPLY_LIMIT = 2 * 1024 * 1024;
const read = (raw, action, value) => new ProjectGit(() => ({ request: async () => raw })).read({ id: 'p', kind: 'ssh', path: '/srv/p' }, action, value);
function assertShortened(answer) {
  assert.equal(answer.error, undefined);
  assert.equal(answer.value.truncated, true);
  assert.ok(answer.bytes < REPLY_LIMIT, `${answer.bytes} bytes fit one reply`);
}

test('a change list and a commit’s file list above 1 MB arrive shortened, with whole entries only', async t => {
  const { git, ask } = project(t), count = 5000, name = (folder, at) => `${folder}/${String(at).padStart(5, '0')}-${'x'.repeat(140)}`;
  git(['init', '-q']);
  const files = Array.from({ length: count }, (_, at) => at);
  const commit = (mark, body) => `commit refs/heads/work\nmark :${mark}\ncommitter T <t@example.invalid> ${mark} +0000\ndata 1\nx\n${body}\n`;
  git(['fast-import', '--quiet'], commit(1, files.map(at => `M 100644 inline ${name('old', at)}\ndata ${String(at).length}\n${at}\n`).join('')) + commit(2, 'R old new\n'));
  git(['symbolic-ref', 'HEAD', 'refs/heads/work']);
  // Nothing is staged and no file is on the disk: every file of the commit is a staged deletion.
  const [status, commitFiles, small] = ask(['git', 'status'], ['git', 'files', git(['rev-parse', 'work'])], ['git', 'history', 0]) ?? [];
  if (!status) return;
  assertShortened(status); assertShortened(commitFiles);
  const list = await read(status.value, 'status'), moved = await read(commitFiles.value, 'files', git(['rev-parse', 'work']));
  assert.equal(list.branch, 'work');
  assert.ok(list.files.length > 3000 && list.files.length < count);
  assert.ok(list.files.every((file, at) => file.path === name('new', at) && file.index === 'D'));
  assert.ok(moved.files.length > 3000 && moved.files.length < count);
  assert.ok(moved.files.every((file, at) => file.status === 'R' && file.path === name('new', at) && file.originalPath === name('old', at)));
  assert.ok(!('truncated' in small.value), 'an answer that is whole carries no mark');
});

test('a comparison above 1 MB, or above one reply once encoded, arrives shortened at a line and is never applied in part', async t => {
  const { cwd, git, ask } = project(t), big = path.join(cwd, 'big.txt'), coloured = path.join(cwd, 'log.txt');
  const text = word => Array.from({ length: 30000 }, (_, at) => `${word} 字 ${at} ${'y'.repeat(12)}\n`).join('');
  git(['init', '-q']); git(['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(big, text('before')); fs.writeFileSync(coloured, 'x\n');
  git(['add', '.']);
  fs.writeFileSync(big, text('after')); fs.writeFileSync(coloured, `${'\x1b'.repeat(99)}\n`.repeat(6000));
  const [large, wide] = ask(['git', 'diff', { path: 'big.txt' }], ['git', 'diff', { path: 'log.txt' }]) ?? [];
  if (!large) return;
  assertShortened(large); assertShortened(wide);
  for (const [answer, lines] of [[large, 30000], [wide, 3000]]) {
    const diff = await read(answer.value, 'diff', { path: 'big.txt' });
    assert.deepEqual([diff.text, diff.hunks.length], [true, 1]);
    assert.ok(diff.hunks[0].lines.length > lines && answer.value.output.endsWith('\n'));
  }
  const before = [fs.readFileSync(big, 'utf8'), fs.readFileSync(coloured, 'utf8')];
  const refused = ask(...[['big.txt', large], ['log.txt', wide]].map(([file, answer]) => ['git', 'apply', { path: file, patch: answer.value.output.slice(0, 900000), reverse: true }]));
  assert.ok(refused.every(answer => answer.error));
  assert.deepEqual([fs.readFileSync(big, 'utf8'), fs.readFileSync(coloured, 'utf8')], before);
});

test('the complete parts of a shortened comparison can be staged one at a time, the shortened whole cannot', async t => {
  const { cwd, git, ask } = project(t), file = path.join(cwd, 'many.txt');
  const text = word => Array.from({ length: 40000 }, (_, at) => `${at % 10 ? 'same' : word} ${at} ${'z'.repeat(20)}\n`).join('');
  git(['init', '-q']); git(['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(file, text('before')); git(['add', '.']); fs.writeFileSync(file, text('after'));
  const [shown] = ask(['git', 'diff', { path: 'many.txt' }]) ?? [];
  if (!shown) return;
  assertShortened(shown);
  const { hunks } = await read(shown.value, 'diff', { path: 'many.txt' });
  const apply = patch => ['git', 'apply', { path: 'many.txt', patch, cached: true }];
  const shownWhole = hunks[0].patch + hunks.slice(1, -1).map(hunk => hunk.patch.slice(hunk.patch.indexOf('@@ '))).join('');
  const [whole, last, second] = ask(apply(shownWhole), apply(hunks.at(-1).patch), apply(hunks[1].patch));
  assert.ok(whole.error && last.error);
  assert.equal(second.error, undefined);
  assert.equal(git(['show', ':many.txt']).match(/^after /gm).length, 1);
});

test('a rename that only changes capitals works for files and folders, and still replaces no other file', t => {
  const { cwd, ask } = project(t);
  const write = name => fs.writeFileSync(path.join(cwd, name), name);
  fs.mkdirSync(path.join(cwd, 'docs')); ['readme.md', 'docs/a.txt', 'a.txt', 'c.txt'].forEach(write);
  fs.linkSync(path.join(cwd, 'a.txt'), path.join(cwd, 'b.txt'));
  const answers = ask(['rename', 'readme.md', 'README.md'], ['rename', 'docs', 'Docs'], ['rename', 'Docs/a.txt', 'A.txt'], ['rename', 'a.txt', 'b.txt'], ['rename', 'a.txt', 'c.txt']);
  if (!answers) return;
  assert.deepEqual(answers.map(answer => answer.value?.path ?? answer.error), ['README.md', 'Docs', 'Docs/A.txt', '已存在同名文件。', '已存在同名文件。']);
  assert.deepEqual([fs.readdirSync(cwd).sort(), fs.readdirSync(path.join(cwd, 'Docs'))], [['Docs', 'README.md', 'a.txt', 'b.txt', 'c.txt'], ['A.txt']]);
  assert.equal(fs.readFileSync(path.join(cwd, 'c.txt'), 'utf8'), 'c.txt');
});
