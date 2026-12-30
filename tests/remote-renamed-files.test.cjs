// A renamed file on a server is one change under both of its names: the app's own ProjectGit asks the real worker
// (integration/remote-worker.py), which runs on a repository of this computer.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ProjectGit } = require('../electron/project-git.cjs');

const worker = path.resolve(__dirname, '../integration/remote-worker.py'), python = process.platform === 'win32' ? 'python' : 'python3';
const skip = spawnSync(python, ['--version']).error ? 'Python is not installed' : false;
const KEEP = { cached: true }, UNSTAGE = { cached: true, reverse: true }, REVERT = { reverse: true };
const TEXT = Array.from({ length: 30 }, (_, at) => `line ${at}\n`).join('');
const EDITED = TEXT.replace('line 2\n', 'two\n').replace('line 25\n', 'x\n');
const script = `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("w", sys.argv[1]); w = importlib.util.module_from_spec(spec); spec.loader.exec_module(w)
worker = w.Worker(lambda message: None); worker.root = sys.argv[2]
request = json.load(sys.stdin.buffer)
try: answer = {"value": worker.git(request["action"], request.get("value"))}
except ValueError as error: answer = {"error": str(error)}
print(json.dumps(answer))`;

// A repository whose only commit holds files; the project is `sub` inside it when given.
function fixture(t, files, sub = '') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-remote-renamed-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const dir = path.join(root, 'project', sub), file = path.join(root, 'ask.py');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, script);
  const git = (...args) => {
    const run = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  };
  const request = async (_op, message) => {
    const run = spawnSync(python, ['-B', file, worker, dir], { input: JSON.stringify(message), encoding: 'utf8', maxBuffer: 1 << 24 });
    assert.equal(run.status, 0, run.stderr);
    const answer = JSON.parse(run.stdout);
    if (answer.error) throw new Error(answer.error);
    return answer.value;
  };
  const project = { id: 'p', kind: 'ssh', path: '/srv/p' }, reader = new ProjectGit(() => ({ request }));
  const write = (name, text) => fs.writeFileSync(path.join(dir, name), text);
  spawnSync('git', ['init', '-q', path.join(root, 'project')]);
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.invalid'], ['core.autocrlf', 'false']]) git('config', key, value);
  for (const [name, text] of Object.entries(files)) write(name, text);
  git('add', '.'); git('commit', '-qm', 'x');
  return { dir, git, write, project, reader, request, diff: (name, options) => reader.read(project, 'diff', { path: name, ...options }),
    apply: (name, patch, options) => reader.read(project, 'apply', { path: name, patch, ...options }),
    list: async () => (await reader.read(project, 'status')).files.map(item => `${item.index}${item.worktree} ${item.originalPath ? `${item.originalPath} > ` : ''}${item.path}`).sort() };
}

for (const [kind, after, counts] of [['only renamed', TEXT, [0, 0]], ['renamed and edited twice', EDITED, [2, 2]]]) {
  test(`a file ${kind}: it reads as one change and unstaging takes both names out, below the repository's top`, { skip }, async t => {
    const before = '旧 name.txt', name = '新 name.txt', f = fixture(t, { [before]: TEXT }, 'sub 项目');
    f.git('mv', before, name); f.write(name, after); f.git('add', name);
    assert.deepEqual(await f.list(), [`R. ${before} > ${name}`]);
    const diff = await f.diff(name, { staged: true });
    assert.deepEqual([diff.added, diff.removed], counts);
    assert.deepEqual(await f.reader.patchTarget(f.project, diff.patch), [name, before]);
    if (diff.hunks.length) await assert.rejects(f.apply(name, diff.hunks[0].patch, UNSTAGE), /无效的补丁/);
    await f.apply(name, diff.patch, UNSTAGE);
    assert.deepEqual(await f.list(), [`.D ${before}`, `?? ${name}`]);
    assert.equal(fs.readFileSync(path.join(f.dir, name), 'utf8'), after);
    await assert.rejects(f.apply(name, diff.patch, UNSTAGE), /无效的补丁/);
  });
}

test('a rename git reads in the working tree is kept or reverted under both names', { skip }, async t => {
  const f = fixture(t, { 'old.txt': TEXT });
  const rename = () => { fs.renameSync(path.join(f.dir, 'old.txt'), path.join(f.dir, 'new.txt')); f.git('add', '-N', 'new.txt'); };
  rename();
  assert.deepEqual(await f.list(), ['.R old.txt > new.txt']);
  await f.apply('new.txt', (await f.diff('new.txt')).patch, REVERT);
  assert.equal(fs.readFileSync(path.join(f.dir, 'old.txt'), 'utf8'), TEXT);
  assert.deepEqual([await f.list(), fs.readdirSync(f.dir).filter(name => name !== '.git')], [[], ['old.txt']]);
  rename();
  await f.apply('new.txt', (await f.diff('new.txt')).patch, KEEP);
  assert.deepEqual(await f.list(), ['R. old.txt > new.txt']);
});

test('a renamed file above 1 MB whose edit is small is compared whole and can be unstaged', { skip }, async t => {
  const big = `first\n${`${'a'.repeat(99)}\n`.repeat(12000)}`, f = fixture(t, { 'old.txt': big });
  f.git('mv', 'old.txt', 'new.txt'); f.write('new.txt', big.replace('first', 'FIRST')); f.git('add', '.');
  const diff = await f.diff('new.txt', { staged: true });
  assert.deepEqual([diff.added, diff.removed, diff.truncated], [1, 1, undefined]);
  await f.apply('new.txt', diff.patch, UNSTAGE);
  assert.equal(f.git('diff', '--cached', '--name-only'), '');
});

test('a new file, and a rename the change list does not show as one, still read as new', { skip }, async t => {
  const f = fixture(t, { 'old.txt': TEXT });
  f.write('extra.txt', 'x\n'); f.git('mv', 'old.txt', 'new.txt'); f.git('add', '.');
  const extra = await f.diff('extra.txt', { staged: true });
  assert.match(extra.patch, /^new file mode/m);
  await f.apply('extra.txt', extra.patch, UNSTAGE);
  f.git('config', 'status.renames', 'false');
  assert.deepEqual(await f.list(), ['?? extra.txt', 'A. new.txt', 'D. old.txt']);
  assert.match((await f.diff('new.txt', { staged: true })).patch, /^new file mode/m);
});

test('the patch an older app read before, with the new name alone, is refused and leaves the index as it was', { skip }, async t => {
  const f = fixture(t, { 'old.txt': TEXT });
  f.git('mv', 'old.txt', 'new.txt');
  const patch = f.git('diff', '--cached', '--no-renames', '--', 'new.txt');
  await assert.rejects(f.request('git', { action: 'apply', value: { path: 'new.txt', patch, ...UNSTAGE } }), /无效的补丁/);
  assert.deepEqual(await f.list(), ['R. old.txt > new.txt']);
  const answer = await f.request('git', { action: 'diff', value: { path: 'new.txt', staged: true } });
  assert.deepEqual(Object.keys(answer), ['repository', 'prefix', 'output']);
});

const TAKEN = { message: '原来的位置已被占用，无法恢复原文件；没有改动任何内容。' };
// Every file below dir but git's own, with its content.
const files = (dir, base = '') => Object.fromEntries(fs.readdirSync(path.join(dir, base), { withFileTypes: true }).filter(item => item.name !== '.git')
  .flatMap(item => item.isDirectory() ? Object.entries(files(dir, `${base}${item.name}/`)) : [[base + item.name, fs.readFileSync(path.join(dir, base, item.name), 'utf8')]]));
// Commits `from`, moves it to `to` with edits, and announces the new name.
function moved(t, from, to, sub) {
  const f = fixture(t, { 'other.txt': 'x\n' }, sub), at = name => path.join(f.dir, name);
  for (const name of [from, to]) fs.mkdirSync(path.dirname(at(name)), { recursive: true });
  f.write(from, TEXT); f.git('add', '.'); f.git('commit', '-qm', 'y');
  fs.renameSync(at(from), at(to)); f.write(to, EDITED); f.git('add', '-N', to);
  return { ...f, at };
}

for (const [name, from, to, block, refused = TAKEN] of [
  ['a folder stands at the old name', 'build', 'build.sh', at => { fs.mkdirSync(at('build')); fs.writeFileSync(at('build/out.o'), 'mine'); }],
  ['a file stands where the old folder was', 'docs/a.txt', 'b.txt', at => { fs.rmdirSync(at('docs')); fs.writeFileSync(at('docs'), 'mine'); }],
  ['a link stands where the old folder was', 'docs/a.txt', 'b.txt', at => { fs.rmdirSync(at('docs')); fs.mkdirSync(at('else')); fs.symlinkSync(at('else'), at('docs'), 'dir'); }, /是一个链接/],
]) test(`a renamed file is not reverted when ${name}, and nothing changes`, { skip }, async t => {
  const f = moved(t, from, to);
  try { block(f.at); } catch (error) { if (error.code !== 'EPERM') throw error; return t.skip('this account may not make links'); }
  const { patch } = await f.diff(to), list = await f.list();
  assert.match(patch, /^rename from /m);
  const before = fs.readdirSync(f.dir).sort();
  await assert.rejects(f.apply(to, patch, REVERT), refused);
  assert.deepEqual([fs.readdirSync(f.dir).sort(), await f.list()], [before, list]);
  assert.equal(fs.readFileSync(f.at(to), 'utf8'), EDITED);
});

test('a reverted rename brings the old folder back and takes the emptied new one away, below the repository\'s top', { skip }, async t => {
  const f = moved(t, '旧 docs/a.txt', 'new/deep/b.txt', 'sub');
  fs.rmdirSync(f.at('旧 docs'));
  await f.apply('new/deep/b.txt', (await f.diff('new/deep/b.txt')).patch, REVERT);
  assert.deepEqual([files(f.dir), fs.existsSync(f.at('new')), await f.list()], [{ 'other.txt': 'x\n', '旧 docs/a.txt': TEXT }, false, []]);
});

test('the new file stays when the old one does not come back with its content', { skip }, async t => {
  const f = moved(t, 'old.txt', 'new.txt'), { patch } = await f.diff('new.txt');
  // A filter writes something else than the content, and git still reports success.
  f.git('config', 'filter.broken.smudge', 'echo broken'); f.write('.gitattributes', 'old.txt filter=broken\n');
  await assert.rejects(f.apply('new.txt', patch, REVERT), /远程文件已变化/);
  assert.equal(fs.readFileSync(f.at('new.txt'), 'utf8'), EDITED);
});

test('a file whose rename a cut change list does not show is not reverted as a new one', { skip }, async t => {
  const f = moved(t, 'zz-old.txt', 'zz-new.txt'), blob = f.git('hash-object', 'other.txt').trim();
  const index = Array.from({ length: 4600 }, (_, at) => `100644 ${blob}\t${at}-${'x'.repeat(140)}\n`).join('');
  assert.equal(spawnSync('git', ['update-index', '--index-info'], { cwd: f.dir, input: index }).status, 0);
  const { patch } = await f.diff('zz-new.txt');
  assert.match(patch, /^new file mode/m);
  await assert.rejects(f.apply('zz-new.txt', patch, REVERT), /Git 结果过大/);
  assert.equal(fs.readFileSync(f.at('zz-new.txt'), 'utf8'), EDITED);
});

for (const [from, to] of [['notes.txt', 'Notes.txt'], ['dir/notes.txt', 'Dir/notes.txt'], ['é.txt', 'É.txt']]) for (const ignorecase of ['true', 'false']) {
  test(`${from} renamed to ${to} with core.ignorecase=${ignorecase}: a revert never deletes the only file`, { skip }, async t => {
    const f = fixture(t, { 'other.txt': 'x\n' }), at = name => path.join(f.dir, name), [top, renamed] = [from, to].map(name => name.split('/')[0]);
    fs.mkdirSync(path.dirname(at(from)), { recursive: true });
    f.write(from, TEXT); f.git('add', '.'); f.git('commit', '-qm', 'y'); f.git('config', 'core.ignorecase', ignorecase);
    fs.renameSync(at(top), at('between')); fs.renameSync(at('between'), at(renamed)); f.write(to, EDITED);
    if (!fs.existsSync(at(from))) return t.skip('this disk keeps both names apart');
    // Not announced, git still lists the new name as a file of its own when it is told that case matters.
    const untracked = (await f.list()).includes(`?? ${to}`);
    if (untracked) await assert.rejects(f.diff(to, { untracked: true }).then(diff => f.apply(to, diff.patch, REVERT)), TAKEN);
    f.git('-c', 'core.ignorecase=false', 'add', '-N', to);
    await assert.rejects(f.diff(to).then(diff => f.apply(to, diff.patch, REVERT)), (await f.list()).some(item => item.includes(' > ')) ? /无效的文件路径/ : TAKEN);
    assert.deepEqual(files(f.dir), { 'other.txt': 'x\n', [to]: EDITED });
    // Under the name git knows, the edits are reverted as ever.
    f.git('update-index', '--force-remove', to);
    await f.apply(from, (await f.diff(from)).patch, REVERT);
    assert.equal(fs.readFileSync(at(from), 'utf8'), TEXT);
  });
}
