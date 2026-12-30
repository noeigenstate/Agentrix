const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { execFileSync, spawn } = require('node:child_process');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { ProjectGit, gitEnvironment, parseDiff } = require('../electron/project-git.cjs');
const { registerGitIpc } = require('../electron/features/git/ipc.cjs');

const load = rendererLoader();
const modules = { './git-diff': load('src/features/git/git-diff.ts'), './git-status': load('src/features/git/git-status.ts') };
const KEEP = { cached: true }, UNSTAGE = { cached: true, reverse: true }, REVERT = { reverse: true };
const picture = (tail, size = 400) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]), Buffer.alloc(size, 7), Buffer.from(tail)]);
const OLD = picture('old'), NEW = picture('new');
const NAMES = ['plain.png', '图 片/我的 照片 (1).png', "it's [a] 'b'.png", ...(process.platform === 'win32' ? [] : ['a "b" c.png'])];

// A repository whose project is a subfolder of it. steps go through the main process's own handlers; bin stands in for the recycle bin.
function fixture(t, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-git-binary-')), dir = path.join(root, 'repo/子 项目'), bin = path.join(root, 'bin');
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  for (const folder of [dir, bin]) fs.mkdirSync(folder, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'core.quotepath=false', ...args],
    { env: gitEnvironment(), windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  git('init', '-b', 'main', '..');
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.invalid'], ['core.autocrlf', 'false']]) git('config', key, value);
  const at = name => path.join(dir, name), read = name => fs.readFileSync(at(name));
  const write = (name, data) => { fs.mkdirSync(path.dirname(at(name)), { recursive: true }); fs.writeFileSync(at(name), data); };
  for (const [name, data] of Object.entries(files)) write(name, data);
  git('add', '.'); git('commit', '--allow-empty', '-qm', 'base');
  const reader = new ProjectGit(), project = { id: 'p', path: dir, kind: 'local' }, handlers = new Map();
  const f = { trash: async file => fs.renameSync(file, path.join(bin, 'taken')) };
  registerGitIpc({ handle: (name, run) => handlers.set(name, run), findProject: () => project, projectGit: reader, affectsEditor: () => false, trash: file => f.trash(file) });
  const diff = async (name, options) => modules['./git-diff'].fileDiff(await reader.read(project, 'diff', { path: name, ...options }), name);
  const step = async (name, options, from) => handlers.get('project:git-apply')('p', (await diff(name, from)).patch, { path: name, binary: true, ...options });
  const list = async () => (await reader.read(project, 'status')).files.map(({ index, worktree, originalPath, path: name }) => `${index}${worktree} ${originalPath ? `${originalPath} > ` : ''}${name}`).sort();
  return Object.assign(f, { dir, at, git, read, write, bin, reader, project, diff, step, list });
}
const DONE = { applied: true };

for (const name of NAMES) test(`a picture named ${name} is kept, unstaged and reverted, whatever its change`, async t => {
  const f = fixture(t, { [name]: OLD }), other = `新的/另 一张 ${path.posix.basename(name)}`;
  f.write(name, NEW);
  assert.deepEqual(await f.step(name, KEEP), DONE);
  assert.deepEqual([await f.list(), f.git('show', `:./${name}`)], [[`M. ${name}`], NEW]);
  assert.deepEqual(await f.step(name, UNSTAGE, { staged: true }), DONE);
  assert.deepEqual([await f.list(), f.read(name)], [[`.M ${name}`], NEW]);
  assert.deepEqual(await f.step(name, REVERT), DONE);
  assert.deepEqual([await f.list(), f.read(name)], [[], OLD]);

  fs.rmSync(f.at(name));
  assert.deepEqual(await f.step(name, KEEP), DONE);
  assert.deepEqual(await f.list(), [`D. ${name}`]);
  await f.step(name, UNSTAGE, { staged: true }); await f.step(name, REVERT);
  assert.deepEqual([await f.list(), f.read(name)], [[], OLD], 'a deleted picture comes back');

  f.write(other, picture('a third', 90));
  await f.step(other, KEEP, { untracked: true });
  assert.deepEqual(await f.list(), [`A. ${other}`]);
  await f.step(other, UNSTAGE, { staged: true }); await f.step(other, REVERT, { untracked: true });
  assert.deepEqual([await f.list(), fs.readFileSync(path.join(f.bin, 'taken'))], [[], picture('a third', 90)], 'a new one can be taken out of the bin again');

  // Renamed and changed a little, so that git compares the two as a binary file.
  const rename = () => { fs.mkdirSync(path.dirname(f.at(other)), { recursive: true }); fs.renameSync(f.at(name), f.at(other)); fs.appendFileSync(f.at(other), 'x'); f.git('add', '-N', '--', other); };
  rename();
  const renamed = await f.diff(other);
  assert.deepEqual([renamed.binary, renamed.originalPath], [true, name]);
  await f.step(other, REVERT);
  assert.deepEqual([await f.list(), f.read(name), fs.existsSync(f.at(other))], [[], OLD, false]);
  rename(); await f.step(other, KEEP);
  assert.deepEqual(await f.list(), [`R. ${name} > ${other}`]);
  await f.step(other, UNSTAGE, { staged: true });
  assert.deepEqual(await f.list(), [`.D ${name}`, `?? ${other}`]);
});

test('a new picture is never deleted for good: without a recycle bin it stays, and a name git was told of goes with it', async t => {
  const f = fixture(t), move = f.trash;
  f.write('new.png', NEW); f.git('add', '-N', 'new.png');
  f.trash = async () => { throw new Error('Failed to move item to trash'); };
  await assert.rejects(f.step('new.png', REVERT), /没能把文件移入回收站/);
  await assert.rejects(f.reader.read(f.project, 'apply', { path: 'new.png', patch: (await f.diff('new.png')).patch, binary: true, reverse: true }), /没能把文件移入回收站/);
  assert.deepEqual([f.read('new.png'), await f.list()], [NEW, ['.A new.png']]);
  f.trash = move; await f.step('new.png', REVERT);
  assert.deepEqual([fs.readdirSync(f.bin), await f.list()], [['taken'], []]);
});

test('a revert git cannot finish leaves the picture and its folder as they were', async t => {
  const f = fixture(t, { '.gitattributes': '*.png binary filter=broken\n', 'a.png': OLD });
  for (const [key, value] of [['clean', 'cat'], ['smudge', 'false'], ['required', 'true']]) f.git('config', `filter.broken.${key}`, value);
  f.write('a.png', NEW);
  await assert.rejects(f.step('a.png', REVERT));
  assert.deepEqual([f.read('a.png'), fs.readdirSync(f.dir).sort()], [NEW, ['.gitattributes', 'a.png']]);
});

test('a deletion is not reverted over what stands in its place', async t => {
  const f = fixture(t, { 'a.png': OLD });
  fs.rmSync(f.at('a.png')); f.write('a.png/mine.txt', 'mine');
  await assert.rejects(f.step('a.png', REVERT), /原来的位置已被占用/);
  assert.equal(String(f.read('a.png/mine.txt')), 'mine');
});

test('a picture another program holds is not reverted, and stays', { skip: process.platform !== 'win32' && 'only Windows locks open files' }, async t => {
  const f = fixture(t, { 'a.png': OLD });
  f.write('a.png', NEW);
  const holder = spawn('powershell.exe', ['-NoProfile', '-Command',
    "$f = [IO.File]::Open($env:HELD, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); [void][Console]::In.ReadLine(); $f.Close()"],
  { env: { ...process.env, HELD: f.at('a.png') }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = once(holder, 'close');
  try {
    await once(holder.stdout, 'data');
    await assert.rejects(f.step('a.png', REVERT), /文件正被其他程序占用/);
    assert.deepEqual([f.read('a.png'), fs.readdirSync(f.dir)], [NEW, ['a.png']]);
  } finally { holder.stdin.end('\n'); await closed; }
  assert.deepEqual(await f.step('a.png', REVERT), DONE);
  assert.deepEqual(f.read('a.png'), OLD);
});

test('a binary patch is refused without the step for it, and for a server\'s project before the server is asked', async t => {
  const f = fixture(t, { 'a.png': OLD }), asked = [];
  f.write('a.png', NEW);
  await assert.rejects(f.step('a.png', { ...KEEP, binary: false }), /无效的补丁/);
  const { patch } = await f.diff('a.png');
  const remote = new ProjectGit(() => ({ request: async (_op, { action }) => { asked.push(action); return { repository: true, prefix: '', output: patch.replaceAll('子 项目/', '') }; } }));
  const project = { id: 's', kind: 'ssh', path: '/srv' };
  assert.equal((await remote.read(project, 'diff', { path: 'a.png' })).remote, true);
  await assert.rejects(remote.read(project, 'apply', { path: 'a.png', patch, binary: true, cached: true }), /服务器项目不能在这里处理二进制文件/);
  assert.deepEqual(asked, ['diff']);
});

test('the question before a revert says that a new picture goes to the recycle bin, and only of a picture', async () => {
  const handlers = new Map(), asked = [];
  registerGitIpc({ handle: (name, run) => handlers.set(name, run), findProject: id => ({ id }), projectGit: {}, getWindow: () => null, t: text => text,
    dialog: { showMessageBox: async (_window, box) => { asked.push(box.detail); return { response: 0 }; } } });
  for (const [count, deletes] of [[0, true], [1, true], [0, false]]) assert.equal(await handlers.get('project:git-confirm-revert')('p', 'a.png', count, deletes), false);
  assert.deepEqual(asked, ['本地文件会移入回收站。', 'Git 里没有这个文件以前的版本，删除后无法找回。', '工作区里的这些修改会被丢弃，无法撤销。']);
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
const HEAD = 'diff --git a/a.png b/a.png\n';
const CHANGES = {
  已修改: `${HEAD}index 1111111..2222222 100644\nBinary files a/a.png and b/a.png differ\n`,
  已删除: `${HEAD}deleted file mode 100644\nindex 1111111..0000000\nBinary files a/a.png and /dev/null differ\n`,
  已新增: `${HEAD}new file mode 100644\nindex 0000000..1111111\nBinary files /dev/null and b/a.png differ\n`,
  已重命名: 'diff --git a/b.png b/a.png\nsimilarity index 90%\nrename from b.png\nrename to a.png\nindex 1111111..2222222 100644\nBinary files a/b.png and b/a.png differ\n',
};
async function view(t, output, { mode = 'worktree', remote = false } = {}) {
  const calls = [], turns = async () => { for (let turn = 0; turn < 40; turn++) await null; };
  stubGlobals(t, { window: { agentrix: { gitStatus: async () => ({ ok: true, value: { files: [] } }),
    gitDiff: async () => ({ ok: true, value: { ...parseDiff({ repository: true, output }), ...(remote && { remote }) } }),
    confirmGitRevert: async (...asked) => { calls.push(asked); return { ok: true, value: true }; },
    gitApply: async (_id, patch, options) => { calls.push([patch, options]); return { ok: true, value: { applied: true } }; } } } });
  const h = hookHarness('src/features/git/GitDiffView.tsx', { ...modules, './i18n': { t: text => text }, '@phosphor-icons/react': new Proxy({}, { get: () => () => null }) });
  t.after(() => h.dispose());
  const props = { projectId: 'p', filePath: 'a.png', mode, onClose() {}, onOpenFile() {}, onError: assert.fail, onChanged() {} };
  const draw = () => drawn(h.render('GitDiffView', props).result);
  draw(); await turns();
  const labelled = word => draw().buttons.filter(({ children }) => [children].flat().includes(word));
  return { calls, draw, labelled, press: async word => { labelled(word)[0].onClick(); await turns(); draw(); await turns(); } };
}

for (const [title, output] of Object.entries(CHANGES)) test(`the view offers 保留 and 还原 for a picture that is ${title}`, async t => {
  const renamed = title === '已重命名', [keep, revert] = renamed ? ['全部保留', '全部还原'] : ['保留', '还原'], v = await view(t, output);
  assert.match(v.draw().text, new RegExp(`${title}[^]*二进制文件，无法按行显示更改。`));
  assert.deepEqual([v.labelled(keep).length, v.labelled(revert).length], [1, 1]);
  await v.press(keep); await v.press(revert);
  assert.deepEqual(v.calls, [[output, { path: 'a.png', binary: true, cached: true }], ['p', 'a.png', 0, title === '已新增'], [output, { path: 'a.png', binary: true, reverse: true }]]);
});

test('a staged picture is only unstaged, and one on a server says where to go instead of promising a step', async t => {
  const staged = await view(t, CHANGES.已修改, { mode: 'staged' });
  assert.deepEqual([staged.labelled('取消暂存').length, staged.labelled('还原').length], [1, 0]);
  const server = await view(t, CHANGES.已修改, { remote: true }), { buttons, text } = server.draw();
  assert.match(text, /服务器项目不能在这里处理二进制文件/);
  assert.doesNotMatch(text, /保留/);
  assert.equal(buttons.some(({ className }) => /git-keep|git-revert/.test(className)), false);
});
