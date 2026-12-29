const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { ProjectGit, gitEnvironment, parseFiles, parsePatchPaths, parseStatus } = require('../electron/project-git.cjs');

const load = rendererLoader();
const modules = { './git-diff': load('src/features/git/git-diff.ts'), './git-status': load('src/features/git/git-status.ts') };
const KEEP = { cached: true }, UNSTAGE = { cached: true, reverse: true }, REVERT = { reverse: true };
const TEXT = Array.from({ length: 30 }, (_, at) => `line ${at}\n`).join('');

// A repository in a folder of its own; the project is `sub` inside it when given.
function fixture(t, sub = '') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-git-large-')), dir = path.join(root, sub);
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  fs.mkdirSync(dir, { recursive: true });
  const git = (args, input) => execFileSync('git', ['-C', dir, '-c', 'core.quotepath=false', ...args],
    { env: gitEnvironment(), windowsHide: true, encoding: 'utf8', input, maxBuffer: 1 << 28, stdio: ['pipe', 'pipe', 'ignore'] });
  git(['init', '-b', 'main']);
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.invalid'], ['core.autocrlf', 'false']]) git(['config', key, value]);
  const write = (name, text) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };
  const project = { id: 'p', path: dir, kind: 'local' }, reader = new ProjectGit();
  const read = (action, value) => reader.read(project, action, value);
  return { root, dir, git, write, project, reader, read, diff: (name, options) => read('diff', { path: name, ...options }),
    apply: (name, patch, options) => read('apply', { path: name, patch, ...options }),
    list: async () => (await read('status')).files.map(file => `${file.index}${file.worktree} ${file.originalPath ? `${file.originalPath} > ` : ''}${file.path}`).sort() };
}
// Files that stand in the index only, so a long list needs no files on disk.
function stageMany(f, count, depth = 14) {
  const blob = f.git(['hash-object', '-w', '--stdin'], 'x\n').trim();
  f.git(['update-index', '--index-info'], Array.from({ length: count }, (_, at) => `100644 ${blob}\t${'folder-name/'.repeat(depth)}module-${at}.js\n`).join(''));
}

test('a file past 260 characters is listed, compared, kept and unstaged, and the owner\'s configuration stays as it was', async t => {
  const f = fixture(t), name = `${['a', 'b', 'c'].map(letter => letter.repeat(80)).join('/')}/note.txt`;
  f.write(name, 'x\n');
  const config = fs.readFileSync(path.join(f.dir, '.git/config'), 'utf8');
  assert.deepEqual(await f.list(), [`?? ${name}`]);
  const diff = await f.diff(name, { untracked: true });
  assert.equal(diff.added, 1);
  await f.apply(name, diff.patch, KEEP);
  assert.deepEqual(await f.list(), [`A. ${name}`]);
  await f.apply(name, diff.patch, UNSTAGE);
  await f.apply(name, diff.patch, REVERT);
  assert.deepEqual(await f.list(), []);
  assert.equal(fs.readFileSync(path.join(f.dir, '.git/config'), 'utf8'), config);
});

test('lists above 1 MB are read whole, and longer ones are cut and say so', async t => {
  const f = fixture(t);
  stageMany(f, 8000);
  const whole = await f.read('status');
  assert.deepEqual([whole.total, whole.files.length, whole.truncated, whole.totalCut], [8000, 5000, true, undefined]);
  stageMany(f, 26000);
  const cut = await f.read('status');
  assert.deepEqual([cut.files.length, cut.truncated, cut.totalCut, cut.branch], [5000, true, true, 'main']);
  assert.ok(cut.total > 5000 && cut.total < 26000);
  f.git(['commit', '-qm', 'many']);
  const files = await f.read('files', f.git(['rev-parse', 'HEAD']).trim());
  assert.deepEqual([files.files.length, files.truncated, files.totalCut], [5000, true, true]);
});

test('a list cut inside a rename drops that rename instead of showing half of it', () => {
  const record = `2 R. N... 100644 100644 100644 ${'1'.repeat(40)} ${'1'.repeat(40)} R100 new.txt\0`;
  assert.deepEqual(parseStatus({ repository: true, prefix: '', output: `? a.txt\0${record}`, truncated: true }).files.map(file => file.path), ['a.txt']);
  assert.deepEqual(parseFiles({ prefix: '', output: 'M\0a.txt\0R100\0old.txt\0', truncated: true }).files.map(file => file.path), ['a.txt']);
});

test('a comparison above 1 MB is whole and can be kept', async t => {
  const f = fixture(t), lines = tag => Array.from({ length: 12000 }, (_, at) => `"resolved-${at}": "${tag}-0123456789abcdef0123456789abcdef",\n`).join('');
  f.write('lock.json', lines('old')); f.git(['add', '.']); f.git(['commit', '-qm', 'x']); f.write('lock.json', lines('new'));
  const diff = await f.diff('lock.json');
  assert.ok(diff.patch.length > 1024 * 1024);
  assert.deepEqual([diff.added, diff.truncated], [12000, undefined]);
  await f.apply('lock.json', diff.patch, KEEP);
  assert.deepEqual(await f.list(), ['M. lock.json']);
});

test('a longer comparison is cut: its whole hunks can be kept, the last one and the whole cannot', async t => {
  const f = fixture(t), big = letter => `${letter.repeat(99)}\n`.repeat(30000);
  f.write('big.txt', `first\n${TEXT}${big('a')}`); f.git(['add', '.']); f.git(['commit', '-qm', 'x']); f.write('big.txt', `FIRST\n${TEXT}${big('b')}`);
  const diff = await f.diff('big.txt');
  assert.deepEqual([diff.truncated, diff.hunks.length], [true, 2]);
  assert.ok(diff.patch.length <= 4 * 1024 * 1024);
  await assert.rejects(f.apply('big.txt', diff.hunks[1].patch, KEEP), /无效的补丁/);
  await assert.rejects(f.apply('big.txt', diff.patch, KEEP), /无效的补丁/);
  assert.deepEqual(await f.list(), ['.M big.txt']);
  await f.apply('big.txt', diff.hunks[0].patch, KEEP);
  assert.match(f.git(['show', ':big.txt']).slice(0, 6), /FIRST/);
});

for (const [kind, after] of [['only renamed', TEXT], ['renamed and edited twice', TEXT.replace('line 2\n', 'two\n').replace('line 25\n', 'x\n')]]) {
  test(`a file ${kind}: unstaging takes both names out, in a project below the repository's top`, async t => {
    const f = fixture(t, 'sub 项目'), before = '旧 name.txt', name = '新 name.txt';
    f.write(before, TEXT); f.git(['add', '.']); f.git(['commit', '-qm', 'x']);
    f.git(['mv', before, name]); f.write(name, after); f.git(['add', name]);
    assert.deepEqual(await f.list(), [`R. ${before} > ${name}`]);
    const raw = await f.diff(name, { staged: true }), diff = modules['./git-diff'].fileDiff(raw, name);
    assert.deepEqual([diff.originalPath, diff.patch], [before, raw.patch]);
    assert.deepEqual([diff.added, diff.removed], after === TEXT ? [0, 0] : [2, 2]);
    assert.deepEqual(await f.reader.patchTarget(f.project, diff.patch), [name, before]);
    if (raw.hunks.length > 1) await assert.rejects(f.apply(name, raw.hunks[0].patch, UNSTAGE), /无效的补丁/);
    await f.apply(name, diff.patch, UNSTAGE);
    assert.equal(f.git(['diff', '--cached', '--name-only']), '');
    assert.deepEqual(await f.list(), [`.D ${before}`, `?? ${name}`]);
    assert.equal(fs.readFileSync(path.join(f.dir, name), 'utf8'), after);
  });
}

test('a rename git reads in the working tree is kept or reverted under both names', async t => {
  const f = fixture(t);
  f.write('old.txt', TEXT); f.git(['add', '.']); f.git(['commit', '-qm', 'x']);
  const rename = () => { fs.renameSync(path.join(f.dir, 'old.txt'), path.join(f.dir, 'new.txt')); f.git(['add', '-N', 'new.txt']); };
  rename();
  assert.deepEqual(await f.list(), ['.R old.txt > new.txt']);
  await f.apply('new.txt', (await f.diff('new.txt')).patch, REVERT);
  assert.deepEqual([await f.list(), fs.readdirSync(f.dir).filter(name => name !== '.git')], [[], ['old.txt']]);
  rename();
  await f.apply('new.txt', (await f.diff('new.txt')).patch, KEEP);
  assert.deepEqual(await f.list(), ['R. old.txt > new.txt']);
});

const EDITED = TEXT.replace('line 2\n', 'two\n'), TAKEN = { message: '原来的位置已被占用，无法恢复原文件；没有改动任何内容。' };
// A committed file, renamed in the working tree, edited and announced with git add -N.
function moved(t, before, name) {
  const f = fixture(t);
  f.write(before, TEXT); f.git(['add', '.']); f.git(['commit', '-qm', 'x']);
  fs.mkdirSync(path.dirname(path.join(f.dir, name)), { recursive: true });
  fs.renameSync(path.join(f.dir, before), path.join(f.dir, name));
  f.write(name, EDITED); f.git(['add', '-N', name]);
  return { ...f, text: file => fs.readFileSync(path.join(f.dir, file), 'utf8') };
}
for (const [what, before, block, kept] of [
  ['a folder stands at the old name', 'a.txt', f => f.write('a.txt/inner', 'mine'), 'a.txt/inner'],
  ['a file stands where the old folder was', 'docs/a.txt', f => { fs.rmdirSync(path.join(f.dir, 'docs')); f.write('docs', 'mine'); }, 'docs'],
  ['a new file stands at the old name', 'a.txt', f => f.write('a.txt', 'mine'), 'a.txt'],
]) {
  test(`reverting a rename is refused and touches nothing when ${what}`, async t => {
    const f = moved(t, before, 'b.txt'), { patch } = await f.diff('b.txt');
    assert.match(patch, /\nrename from /);
    block(f);
    const list = await f.list();
    await assert.rejects(f.apply('b.txt', patch, REVERT), TAKEN);
    assert.deepEqual([f.text('b.txt'), f.text(kept), await f.list()], [EDITED, 'mine', list]);
  });
}

test('reverting a rename removes the new file only after the old one is back', async t => {
  const f = moved(t, 'old/a.txt', 'new/b.txt'), { patch } = await f.diff('new/b.txt');
  f.write('.git/index.lock', '');
  await assert.rejects(f.apply('new/b.txt', patch, REVERT), /index\.lock/);
  assert.equal(f.text('new/b.txt'), EDITED);
  fs.rmSync(path.join(f.dir, '.git/index.lock'));
  await f.apply('new/b.txt', patch, REVERT);
  assert.deepEqual([f.text('old/a.txt'), fs.existsSync(path.join(f.dir, 'new')), await f.list()], [TEXT, false, []]);
});

test('a file whose rename a cut change list does not show is not reverted as a new one; an untracked file still is', async t => {
  const f = moved(t, 'zz-old.txt', 'zz-new.txt');
  f.write('loose.txt', 'x\n');
  stageMany(f, 4500, 75);
  const { patch } = await f.diff('zz-new.txt');
  assert.match(patch, /\nnew file mode /);
  await assert.rejects(f.apply('zz-new.txt', patch, REVERT), /结果过大/);
  assert.equal(f.text('zz-new.txt'), EDITED);
  await f.apply('loose.txt', (await f.diff('loose.txt', { untracked: true })).patch, REVERT);
  assert.equal(fs.existsSync(path.join(f.dir, 'loose.txt')), false);
});

test('reverting a deletion is refused while a file stands where the old folder was, and works once it is gone', async t => {
  const f = fixture(t), at = name => path.join(f.dir, name);
  f.write('docs/a.txt', TEXT); f.git(['add', '.']); f.git(['commit', '-qm', 'x']);
  fs.rmSync(at('docs'), { recursive: true }); f.write('docs', 'mine');
  const { patch } = await f.diff('docs/a.txt');
  assert.match(patch, /\ndeleted file mode /);
  await assert.rejects(f.apply('docs/a.txt', patch, REVERT), TAKEN);
  assert.deepEqual([fs.readFileSync(at('docs'), 'utf8'), await f.list()], ['mine', ['.D docs/a.txt', '?? docs']]);
  fs.rmSync(at('docs'));
  await f.apply('docs/a.txt', patch, REVERT);
  assert.deepEqual([fs.readFileSync(at('docs/a.txt'), 'utf8'), await f.list()], [TEXT, []]);
});

for (const [before, name] of [['notes.txt', 'Notes.txt'], ['dir/notes.txt', 'Dir/notes.txt'], ['[é] notes.txt', '[É] notes.txt']]) {
  test(`reverting ${before} > ${name} keeps the only file, also with core.ignorecase=false`, async t => {
    const f = fixture(t), at = file => path.join(f.dir, file);
    f.git(['config', 'core.ignorecase', 'false']);
    f.write(before, TEXT); f.git(['add', '.']); f.git(['commit', '-qm', 'x']);
    const oneFile = fs.existsSync(at(name));
    const [from, to] = [before, name].map(file => file.split('/')[0]);
    fs.renameSync(at(from), at('between')); fs.renameSync(at('between'), at(to));
    f.write(name, EDITED);
    if (oneFile) {
      const untracked = await f.diff(name, { untracked: true });
      await assert.rejects(f.apply(name, untracked.patch, REVERT), TAKEN);
      assert.equal(fs.readFileSync(at(name), 'utf8'), EDITED);
    }
    f.git(['add', '-N', name]);
    await f.apply(name, (await f.diff(name)).patch, REVERT);
    assert.equal(fs.readFileSync(at(before), 'utf8'), oneFile ? EDITED : TEXT);
    // A folder keeps its capitals on disk, which git then lists as an untracked name.
    const folder = oneFile && from !== before ? [`?? ${name}`] : [];
    assert.deepEqual(await f.list(), oneFile ? [`.M ${before}`, ...folder] : []);
    if (oneFile) await f.apply(before, (await f.diff(before)).patch, REVERT);
    assert.deepEqual([fs.readFileSync(at(before), 'utf8'), await f.list()], [TEXT, folder]);
  });
}

test('a rename patch names both files, also when a hunk follows', () => {
  const patch = 'diff --git a/s/a.txt b/s/b.txt\nsimilarity index 90%\nrename from s/a.txt\nrename to s/b.txt\n--- a/s/a.txt\n+++ b/s/b.txt\n@@ -1 +1 @@\n-x\n+y\n';
  assert.deepEqual(parsePatchPaths(patch, 's/'), ['b.txt', 'a.txt']);
});

// Every button the view draws and its text; its hunks' bars included.
function drawn(node, found = { buttons: [], text: '' }) {
  if (Array.isArray(node)) { for (const child of node) drawn(child, found); return found; }
  if (typeof node === 'string') found.text += node;
  if (!node || typeof node !== 'object') return found;
  if (typeof node.type === 'function' && node.type.name === 'HunkView') return drawn(node.type(node.props), found);
  if (node.type === 'button') found.buttons.push(node.props);
  return drawn(node.props?.children, found);
}
// The changes view on the real repository of f.
async function view(t, f, filePath, mode) {
  const ok = async run => { try { return { ok: true, value: await run }; } catch (error) { return { ok: false, error: error.message }; } };
  stubGlobals(t, { window: { agentrix: { gitStatus: () => ok(f.read('status')), gitDiff: (_id, name, options) => ok(f.diff(name, options)),
    gitApply: (_id, patch, { path: name, ...options }) => ok(f.apply(name, patch, options)) } } });
  let changed = Promise.withResolvers();
  const h = hookHarness('src/features/git/GitDiffView.tsx', { ...modules, './i18n': { t: text => text }, '@phosphor-icons/react': new Proxy({}, { get: () => () => null }) }, {},
    () => { changed.resolve(); changed = Promise.withResolvers(); });
  t.after(() => h.dispose());
  const errors = [], props = { projectId: 'p', filePath, mode, onClose() {}, onOpenFile() {}, onError: error => errors.push(error), onChanged() {} };
  const draw = () => drawn(h.render('GitDiffView', props).result);
  const settle = async () => { while (draw().buttons.some(button => button.title === '刷新更改' && (button.disabled || button.children.props.className))) await changed.promise; return draw(); };
  return { settle, errors, count: (now, kind) => now.buttons.filter(button => button.className.includes(kind)).length };
}

test('the view shows a rename as one change with one button, which unstages both names', async t => {
  const f = fixture(t);
  f.write('old.txt', TEXT); f.git(['add', '.']); f.git(['commit', '-qm', 'x']);
  f.git(['mv', 'old.txt', 'new.txt']); f.write('new.txt', TEXT.replace('line 2\n', 'two\n').replace('line 25\n', 'x\n')); f.git(['add', '.']);
  const v = await view(t, f, 'new.txt', 'staged'), now = await v.settle();
  assert.match(now.text, /old\.txt {2}→ {2}new\.txt.*已重命名.* · \+2 −2/);
  assert.equal(v.count(now, 'git-keep'), 0, 'no hunk is taken out of the index alone');
  const button = now.buttons.find(({ children }) => Array.isArray(children) && children.includes('全部取消暂存'));
  button.onClick();
  await v.settle();
  assert.deepEqual([v.errors, f.git(['diff', '--cached', '--name-only'])], [[], '']);
});

test('the view of a cut comparison says so and leaves its last hunk without buttons', async t => {
  const f = fixture(t), big = letter => `${letter.repeat(99)}\n`.repeat(30000);
  f.write('big.txt', `first\n${TEXT}${big('a')}`); f.git(['add', '.']); f.git(['commit', '-qm', 'x']); f.write('big.txt', `FIRST\n${TEXT}${big('b')}`);
  const v = await view(t, f, 'big.txt', 'worktree'), now = await v.settle();
  assert.match(now.text, /只显示了前面一部分/);
  assert.deepEqual([v.count(now, 'git-keep'), v.count(now, 'git-revert')], [1, 1]);
});

test('a nested repository says that it is a separate repository', async t => {
  const f = fixture(t);
  f.write('vendor/a.txt', 'a\n'); f.git(['-C', 'vendor', 'init', '-q']);
  assert.deepEqual(await f.list(), ['?? vendor/']);
  const v = await view(t, f, 'vendor/', 'untracked'), now = await v.settle();
  assert.match(now.text, /这是一个单独的 Git 仓库/);
  assert.doesNotMatch(now.text, /没有待处理的更改/);
  assert.ok(!now.buttons.some(({ children }) => Array.isArray(children) && children.includes('打开文件')));
});
