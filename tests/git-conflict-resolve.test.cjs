// A merge's conflicts in the Git panel: each has a way out, main asks about markers left behind, and the merge itself stays the owner's.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ProjectGit } = require('../electron/project-git.cjs');
const { registerGitIpc } = require('../electron/features/git/ipc.cjs');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const load = rendererLoader(), icons = new Proxy({}, { get: () => () => null }), noop = () => {};
const settle = async () => { for (let turn = 0; turn < 40; turn++) await null; };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'protocol.file.allow=always',
  '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-c', 'merge.conflictStyle=merge', '-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

// A merge stopped on every kind of conflict, in a project that is a subfolder of the repository.
function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-conflict-'));
  t.after(() => fs.promises.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const lib = path.join(base, 'lib'), root = path.join(base, 'root'), dir = path.join(root, 'app');
  const at = name => path.join(dir, name), write = (name, text) => fs.writeFileSync(at(name), text), commit = cwd => { git(cwd, 'add', '-A'); git(cwd, 'commit', '-qm', 'c'); };
  for (const folder of [lib, root, dir]) fs.mkdirSync(folder);
  for (const folder of [lib, root]) git(folder, 'init', '-q');
  fs.writeFileSync(path.join(lib, 's.txt'), '1\n'); commit(lib);
  git(root, 'submodule', '--quiet', 'add', lib, 'app/sub');
  write('.gitattributes', 'wide.txt conflict-marker-size=12\n');
  for (const name of ['uu [1].txt', 'wide.txt', 'ud.txt', 'dd.txt']) write(name, `base ${name}\n`);
  commit(root);
  const main = git(root, 'branch', '--show-current').trim();
  const side = word => {
    for (const name of ['uu [1].txt', 'wide.txt']) write(name, `${word}\n`);
    git(dir, 'mv', 'dd.txt', `dd-${word}.txt`);
    git(at('sub'), 'checkout', '-q', '--detach', git(root, 'rev-parse', `${main}:app/sub`).trim()); fs.writeFileSync(at('sub/s.txt'), `${word}\n`); commit(at('sub'));
  };
  git(root, 'checkout', '-qb', 'other'); side('theirs'); fs.rmSync(at('ud.txt')); commit(root);
  git(root, 'checkout', '-q', main); side('ours'); write('ud.txt', 'ours\n'); commit(root);
  assert.throws(() => git(root, 'merge', 'other'));
  return { root, at, write, ...open(dir) };
}

// The panel of the project in dir, with main's side of it. page.during: what happens while a question is open.
function open(dir) {
  const project = { id: 'p', kind: 'local', path: dir }, panel = new ProjectGit(), handlers = new Map(), asked = [], page = { answer: 0, unsaved: '' };
  registerGitIpc({ handle: (name, run) => handlers.set(name, run), findProject: () => project, projectGit: panel, setBranch: noop, getEditorFile: () => null, getWindow: noop,
    affectsEditor: (_id, paths) => paths.includes(page.unsaved), allowEditorClose: () => assert.fail('the editor was asked to close'), t: (text, values) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]),
    dialog: { showMessageBox: async (_window, box) => { asked.push(box.message); page.during?.(); return { response: page.answer }; } } });
  const resolve = (name, step = 'add') => handlers.get('project:git-apply')('p', '', { path: name, resolve: step });
  const files = async () => new Map((await panel.read(project, 'status')).files.map(file => [file.path, file]));
  const state = async name => { const file = (await files()).get(name); return file && file.index + file.worktree; };
  return { project, panel, asked, page, resolve, files, state };
}

// A merge stopped on small files, each given as [base, ours, theirs]; before runs ahead of the first commit, between ahead of ours.
function merging(t, files, { before = noop, between = noop } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-conflict-')), root = path.join(base, 'root'), outside = path.join(base, 'outside');
  t.after(() => fs.promises.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const at = name => path.join(root, name), write = (name, text) => { fs.mkdirSync(path.dirname(at(name)), { recursive: true }); fs.writeFileSync(at(name), text); };
  const commit = side => { for (const name of Object.keys(files)) write(name, files[name][side]); git(root, 'add', '-A'); if (side === 1) between(root); git(root, 'commit', '-qm', 'c'); };
  for (const folder of [root, outside]) fs.mkdirSync(folder);
  fs.writeFileSync(path.join(outside, 'f.txt'), 'SECRET\n');
  git(root, 'init', '-q', '-b', 'main'); git(root, 'config', 'core.autocrlf', 'false'); before({ root, write });
  commit(0); git(root, 'checkout', '-qb', 'other'); commit(2); git(root, 'checkout', '-q', 'main'); commit(1);
  assert.throws(() => git(root, 'merge', 'other'));
  const link = name => { fs.rmSync(at(name), { recursive: true }); fs.symlinkSync(outside, at(name), 'junction'); };
  return { root, at, write, link, outside, index: () => git(root, 'ls-files', '-s'), ...open(root) };
}
const SIDES = ['base\n', 'ours\n', 'theirs\n'];

test('a conflicted file is staged as it is on disk, the merge stays open, and a second time is refused', async t => {
  const f = fixture(t); f.write('uu [1].txt', 'both\n');
  assert.equal((await f.resolve('uu [1].txt')).applied, true);
  assert.equal(await f.state('uu [1].txt'), 'M.'); assert.equal(git(f.root, 'show', ':app/uu [1].txt'), 'both\n');
  assert.deepEqual(f.asked, []); assert.ok(fs.existsSync(path.join(f.root, '.git', 'MERGE_HEAD')), 'the merge is not finished');
  await assert.rejects(f.resolve('uu [1].txt'), /已经没有合并冲突了/);
  assert.equal((await f.resolve('ud.txt')).applied, true, 'deleted on one side only: the file on disk is kept');
  assert.equal(git(f.root, 'show', ':app/ud.txt'), 'ours\n');
});

test('markers left in the file are asked about, also in the length its attributes set; only a yes stages it', async t => {
  const f = fixture(t);
  for (const name of ['uu [1].txt', 'wide.txt']) {
    f.page.answer = 0; const before = fs.readFileSync(f.at(name), 'utf8');
    assert.equal((await f.resolve(name)).applied, false);
    assert.equal(f.asked.at(-1), `“${name}”里还有 3 行冲突标记，仍要标为已解决吗？`); assert.equal(await f.state(name), 'UU');
    f.page.answer = 1; assert.equal((await f.resolve(name)).applied, true);
    assert.equal(await f.state(name), 'M.'); assert.equal(fs.readFileSync(f.at(name), 'utf8'), before);
  }
});

test('a file with unsaved text is never staged, not even after the question about markers', async t => {
  const f = fixture(t); f.page.unsaved = 'uu [1].txt';
  await assert.rejects(f.resolve('uu [1].txt'), /未保存的修改/); assert.deepEqual(f.asked, []);
  f.page.unsaved = ''; Object.defineProperty(f.page, 'answer', { get() { f.page.unsaved = 'uu [1].txt'; return 1; } });
  await assert.rejects(f.resolve('uu [1].txt'), /未保存的修改/); assert.equal(await f.state('uu [1].txt'), 'UU');
});

test('a deletion is confirmed only while nothing is on disk, and a file that is gone is never staged as resolved', async t => {
  const f = fixture(t);
  assert.deepEqual([...(await f.files()).values()].filter(file => file.missing).map(file => file.path), ['dd.txt']);
  await assert.rejects(f.resolve('dd.txt'), /不在磁盘上/); await assert.rejects(f.resolve('ud.txt', 'remove'), /还在磁盘上/);
  f.write('dd.txt', 'back\n'); await assert.rejects(f.resolve('dd.txt', 'remove'), /还在磁盘上/); fs.rmSync(f.at('dd.txt'));
  assert.equal((await f.resolve('dd.txt', 'remove')).applied, true); assert.equal(await f.state('dd.txt'), undefined);
  fs.rmSync(f.at('ud.txt')); assert.equal((await f.files()).get('ud.txt').missing, true);
  assert.equal((await f.resolve('ud.txt', 'remove')).applied, true); assert.equal(await f.state('ud.txt'), 'D.');
  await assert.rejects(f.resolve('../lib', 'remove'), /无效的文件路径/);
});

test('a submodule in conflict is recorded as the commit it stands on; without its repository nothing is staged', async t => {
  const f = fixture(t), moved = f.at('sub/.git-away');
  fs.renameSync(f.at('sub/.git'), moved); await assert.rejects(f.resolve('sub'), /是一个文件夹/); fs.renameSync(moved, f.at('sub/.git'));
  assert.equal((await f.resolve('sub')).applied, true);
  assert.equal(git(f.root, 'rev-parse', ':app/sub'), git(f.at('sub'), 'rev-parse', 'HEAD'));
});

test('a link to a folder in place of the file, of its folder or of a submodule is refused, and nothing outside is staged', async t => {
  const f = merging(t, { 'f.txt': SIDES, 'd/f.txt': SIDES }), before = f.index();
  f.link('f.txt'); await assert.rejects(f.resolve('f.txt'), /是一个文件夹/);
  f.link('d'); await assert.rejects(f.resolve('d/f.txt'), /所在的文件夹现在是一个链接/);
  assert.equal(f.index(), before);
  const s = fixture(t), moved = path.join(s.root, '..', 'moved');
  fs.renameSync(s.at('sub'), moved); fs.symlinkSync(moved, s.at('sub'), 'junction');
  await assert.rejects(s.resolve('sub'), /是一个文件夹/); assert.equal(await s.state('sub'), 'UU');
});

test('a file that changes while the question is open is asked about again, and only what was asked about is staged', async t => {
  const f = merging(t, { 'f.txt': SIDES }), marked = '<<<<<<< a\n1\n=======\n2\n>>>>>>> b\n';
  const texts = [marked + marked, 'clean\n']; f.page.answer = 1;
  f.page.during = () => { if (texts.length) f.write('f.txt', texts.shift()); else f.page.answer = 0; };
  assert.equal((await f.resolve('f.txt')).applied, false); assert.equal(await f.state('f.txt'), 'UU');
  assert.deepEqual(f.asked, ['“f.txt”里还有 3 行冲突标记，仍要标为已解决吗？', '“f.txt”里还有 6 行冲突标记，仍要标为已解决吗？', '“f.txt”里现在没有冲突标记了，要标为已解决吗？']);
  f.write('f.txt', marked); f.page.answer = 1; f.page.during = () => { f.page.during = noop; f.write('f.txt', marked + 'new\n'); };
  assert.equal((await f.resolve('f.txt')).applied, true);
  assert.equal(f.asked.length, 5); assert.equal(git(f.root, 'show', ':f.txt'), marked + 'new\n'); assert.equal(await f.state('f.txt'), 'M.');
});

test('markers are found in the content as Git stores it, whatever encoding the file has on disk', async t => {
  const wide = SIDES.map(text => Buffer.from('\ufeff' + text, 'utf16le'));
  const f = merging(t, { 'w.txt': wide }, { before: ({ write }) => write('.gitattributes', 'w.txt text working-tree-encoding=UTF-16LE-BOM\n') });
  assert.equal((await f.resolve('w.txt')).applied, false); assert.deepEqual(f.asked, ['“w.txt”里还有 3 行冲突标记，仍要标为已解决吗？']);
  f.write('w.txt', Buffer.from('\ufeffboth\n', 'utf16le')); assert.equal((await f.resolve('w.txt')).applied, true);
  assert.equal(git(f.root, 'show', ':w.txt'), 'both\n'); assert.equal(await f.state('w.txt'), 'M.');
});

test('the mode, line endings and filters of what is staged are those of git add', async t => {
  const f = merging(t, { 'x.sh': SIDES, 'crlf.txt': SIDES.map(text => text.replace('\n', '\r\n')), 'lf.txt': SIDES, 'up.txt': SIDES }, {
    before: ({ root, write }) => { git(root, 'config', 'core.filemode', 'false'); write('.gitattributes', 'up.txt filter=up\n'); },
    between: root => git(root, 'update-index', '--chmod=+x', 'x.sh') });
  git(f.root, 'config', 'core.autocrlf', 'true'); git(f.root, 'config', 'filter.up.clean', 'tr a-z A-Z');
  for (const name of ['x.sh', 'crlf.txt', 'lf.txt', 'up.txt']) { f.write(name, 'both\r\n'); fs.utimesSync(f.at(name), 1e9, 1e9); assert.equal((await f.resolve(name)).applied, true); }
  // A file Git already holds with CRLF keeps it; the others are stored with LF.
  assert.deepEqual(['x.sh', 'crlf.txt', 'lf.txt', 'up.txt'].map(name => git(f.root, 'show', `:${name}`)), ['both\n', 'both\r\n', 'both\n', 'BOTH\n']);
  assert.match(git(f.root, 'ls-files', '-s', 'x.sh'), /^100755 /); assert.match(git(f.root, 'ls-files', '-s', 'lf.txt'), /^100644 /);
  assert.equal(git(f.root, 'diff-files', '--name-only'), '', 'later reads of the status need not compare the content again');
});

test('a symbolic link to a file is staged as the link', async t => {
  const f = merging(t, { 'f.txt': SIDES }); fs.rmSync(f.at('f.txt'));
  try { fs.symlinkSync('target.txt', f.at('f.txt'), 'file'); } catch (error) { if (error.code === 'EPERM') return t.skip('links need a right this account lacks'); throw error; }
  f.write('target.txt', '<<<<<<< a\n'); assert.equal((await f.resolve('f.txt')).applied, true);
  assert.match(git(f.root, 'ls-files', '-s', 'f.txt'), /^120000 /); assert.equal(git(f.root, 'show', ':f.txt'), 'target.txt');
});

test('of two conflicts whose names differ only in case, the one that was clicked is settled', async t => {
  const f = merging(t, { 'z.txt': SIDES }), id = git(f.root, 'rev-parse', ':2:z.txt').trim();
  execFileSync('git', ['-C', f.root, 'update-index', '--index-info'], { input: `100644 ${id} 2\tNew.txt\n100644 ${id} 3\tnew.txt\n`, windowsHide: true });
  git(f.root, 'config', 'core.ignorecase', String(fs.existsSync(f.at('Z.TXT'))));
  f.write('New.txt', 'both\n'); f.write('new.txt', 'both\n');
  assert.equal((await f.resolve('New.txt')).applied, true); assert.equal(git(f.root, 'show', ':New.txt'), 'both\n');
  assert.equal(git(f.root, 'ls-files', '-u', '--', 'new.txt').trim(), `100644 ${id} 3\tnew.txt`);
  assert.equal((await f.resolve('new.txt')).applied, true); assert.equal(git(f.root, 'show', ':new.txt'), 'both\n');
});

test('a server project says that conflicts are settled in its terminal, and offers no step', async t => {
  const output = `u UU N... 100644 100644 100644 100644 ${'1 '.repeat(3)}a.txt\0`;
  const remote = new ProjectGit(() => ({ request: async (_op, { action }) => action === 'status' ? { repository: true, prefix: '', output } : assert.fail('the server was asked') }));
  const project = { id: 's', kind: 'ssh', path: '/srv' }, status = await remote.read(project, 'status');
  assert.equal(status.remote, true);
  await assert.rejects(remote.read(project, 'resolve', { path: 'a.txt' }), /服务器的终端/);
  const panel = drawPanel(t, status);
  assert.equal(panel.nodes().some(node => node.type.name === 'ResolveButton'), false); assert.match(panel.text(), /服务器的终端/);
});

// The panel with its groups drawn; the history is left out.
function drawPanel(t, status, onOpen = noop) {
  const jsx = require('react/jsx-runtime'), inside = new Set(['Conflicts', 'ChangeGroup']);
  const make = plain => (type, props, key) => typeof type === 'function' && inside.has(type.name) ? type(props) : plain(type, props, key);
  const panel = hookHarness('src/features/git/GitPanel.tsx', { 'react/jsx-runtime': { ...jsx, jsx: make(jsx.jsx), jsxs: make(jsx.jsxs) }, '@phosphor-icons/react': icons,
    './git-status': load('src/features/git/git-status.ts'), './i18n': { t: text => text, currentLanguage: () => 'zh' } });
  t.after(() => panel.dispose());
  const nodes = () => elements(panel.render('GitPanel', { projectId: 'p', status, error: '', loading: false, revision: 0, onRefresh: noop, onOpen }).result);
  return { nodes, text: () => nodes().map(node => node.props.children).flat().filter(child => typeof child === 'string').join('\n') };
}

test('the list offers the way out beside each conflict that has a file, and opens the others as an explanation', async t => {
  const f = fixture(t), opened = [], panel = drawPanel(t, await f.panel.read(f.project, 'status'), (name, mode) => opened.push(`${name} ${mode}`));
  assert.deepEqual(panel.nodes().filter(node => node.type.name === 'ResolveButton').map(node => node.props.file.path).sort(), ['dd-ours.txt', 'dd-theirs.txt', 'sub', 'ud.txt', 'uu [1].txt', 'wide.txt']);
  for (const node of panel.nodes()) if (/^存在冲突 (?:dd|sub|ud)(?:\.txt)?$/.test(node.props['aria-label'])) node.props.onClick();
  assert.deepEqual(opened.sort(), ['dd.txt worktree', 'sub worktree', 'ud.txt file']);
});

test('the view of a file deleted on both sides explains it, and its button settles it', async t => {
  const f = fixture(t), answer = async run => { try { return { ok: true, value: await run() }; } catch (error) { return { ok: false, error: error.message }; } };
  const errors = [], sent = [];
  stubGlobals(t, { window: { agentrix: { fileState: async () => ({ ok: true, value: { state: 'missing' } }), gitStatus: () => answer(() => f.panel.read(f.project, 'status')),
    gitDiff: (_id, name, options) => answer(() => f.panel.read(f.project, 'diff', { path: name, ...options })),
    gitApply: (_id, _patch, options) => { sent.push(options); return answer(() => f.resolve(options.path, options.resolve)); } } } }, () => view.dispose());
  let changed = Promise.withResolvers();
  const view = hookHarness('src/features/git/GitDiffView.tsx', { '@phosphor-icons/react': icons, './i18n': { t: text => text }, './git-diff': load('src/features/git/git-diff.ts'),
    './git-status': load('src/features/git/git-status.ts') }, {}, () => { changed.resolve(); changed = Promise.withResolvers(); });
  const props = { projectId: 'p', filePath: 'dd.txt', mode: 'worktree', onClose: noop, onOpenFile: noop, onError: error => errors.push(error), onChanged: noop };
  const draw = () => elements(view.render('GitDiffView', props).result), note = () => draw().find(node => node.type.name === 'ConflictNote');
  while (!note()) await changed.promise;
  const shown = elements(note().type(note().props)), button = shown.filter(node => node.type === 'button');
  assert.match(shown.find(node => node.type === 'p').props.children, /两边都删除或改名/);
  assert.equal(button.length, 1); assert.ok(button[0].props.children.includes('确认删除'));
  button[0].props.onClick();
  while (note()) await changed.promise;
  await settle();
  assert.deepEqual([errors, sent], [[], [{ path: 'dd.txt', resolve: 'remove' }]]); assert.equal(await f.state('dd.txt'), undefined);
});
