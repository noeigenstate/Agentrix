// Renames, deletes, saves and links in the file tree: nothing typed is lost to one that fails, and a file keeps what Windows knows of it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { FileOperations } = require('../electron/file-operations.cjs');
const { registerFilesIpc } = require('../electron/features/files/ipc.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {}, icons = new Proxy({}, { get: () => noop }), words = { t: text => text };
const windows = { skip: process.platform !== 'win32' && 'Windows only' };
const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

// The real file operations and IPC over a folder of its own; asked counts the questions about unsaved text, all answered yes.
async function files(t, { remote, ...options } = {}) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'files-keep-text-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const project = { id: 'p', kind: remote ? 'ssh' : 'local', path: path.join(directory, 'project') }, handles = new Map(), asked = [];
  await fs.mkdir(project.path);
  const connection = { request: remote };
  const service = new FileOperations({ integrationDir: path.resolve(__dirname, '../integration'), remote: () => connection, confirmDelete: async () => true,
    trash: async () => assert.fail('nothing is deleted'), ...options });
  registerFilesIpc({ handle: (name, fn) => handles.set(name, fn), listen: noop, send: noop, findProject: () => project, remoteFor: () => connection, fileOperations: service,
    affectsEditor: () => true, allowEditorClose: async () => { asked.push(true); return true; }, previewResources: {} });
  return { directory, project, asked, call: (name, ...args) => handles.get(`project:${name}`)('p', ...args), at: (...parts) => path.join(project.path, ...parts) };
}

test('a rename or delete that cannot work is refused before the unsaved text is asked about', async t => {
  const { asked, call, at } = await files(t);
  await fs.writeFile(at('a.txt'), 'a'); await fs.writeFile(at('b.txt'), 'b');
  await assert.rejects(call('rename-entry', 'a.txt', 'b.txt'), /已存在同名文件/);
  await assert.rejects(call('rename-entry', 'a.txt', 'bad:name'), /文件名/);
  await assert.rejects(call('rename-entry', 'gone.txt', 'c.txt'));
  assert.deepEqual(await call('rename-entry', 'a.txt', 'a.txt'), { path: 'a.txt' });
  await assert.rejects(call('delete-entries', ['a.txt', 'gone.txt']), /未找到此路径/);
  assert.equal(asked.length, 0);
  assert.deepEqual(await call('rename-entry', 'a.txt', 'c.txt'), { path: 'c.txt' });
  assert.equal(asked.length, 1);
});

test('on a server a taken name is refused before the question, and one that differs only in capitals is left to the server', async t => {
  let revisions = { 'src/a.txt': '1', 'src/A.txt': '1' };
  const sent = [], { asked, call } = await files(t, { remote: async (op, data) => {
    if (op === 'exists') return data.names.filter(name => ['a.txt', 'A.txt', 'b.txt'].includes(name)).map(name => ({ name, kind: 'file' }));
    if (op === 'stat') return { revision: revisions[data.path] };
    sent.push([op, data]); return { path: 'src/A.txt' };
  } });
  await assert.rejects(call('rename-entry', 'src/a.txt', 'b.txt'), /已存在同名文件/);
  await assert.rejects(call('rename-entry', 'src/gone.txt', 'c.txt'), /未找到此路径/);
  await assert.rejects(call('delete-entries', ['src/a.txt', 'src/gone.txt']), /未找到此路径/);
  revisions = { 'src/a.txt': '1', 'src/A.txt': '2' };
  await assert.rejects(call('rename-entry', 'src/a.txt', 'A.txt'), /已存在同名文件/);
  assert.deepEqual([asked.length, sent], [0, []]);
  revisions['src/A.txt'] = '1';
  assert.deepEqual(await call('rename-entry', 'src/a.txt', 'A.txt'), { path: 'src/A.txt' });
  assert.deepEqual([asked.length, sent], [1, [['rename', { path: 'src/a.txt', name: 'A.txt' }]]]);
});

const target = (...paths) => ({ projectId: 'p', paths, local: true });

// The real editor with 'mine' typed over 'text'; the owner answers its question with "Don't save".
async function editor(t, filePath = 'a.txt') {
  const dirty = []; let guard, tree, onAsk = noop;
  const value = { kind: 'text', content: 'text', revision: 'r1', name: 'a.txt', path: 'a.txt', size: 4, modifiedAt: 1,
    page: { index: 0, count: 1, byteStart: 0, byteEnd: 4, bom: 0, encoding: 'utf-8' } };
  const ui = hookHarness('src/features/files/FilePreview.tsx', { '@phosphor-icons/react': icons, './platform': { commandShortcut: noop, isWindows: true }, './i18n': words,
    './CodeEditor': { CodeEditor: noop, findConflicts: () => [] }, './editor-commands': {}, 'react-dom': { flushSync(run) { run(); draw(); } } });
  stubGlobals(t, { document: { hasFocus: () => false }, requestAnimationFrame: noop, window: { addEventListener: noop, removeEventListener: noop, agentrix: {
    readFile: async () => ({ ok: true, value }), editorDirty: state => dirty.push(state), closePreview: async () => {}, gitStatus: async () => ({ ok: false }),
    confirmEditorClose: async () => { await onAsk(); return { ok: true, value: 'discard' }; } } } }, () => ui.dispose());
  const props = { projectId: 'p', filePath, autoSave: false, onClose: noop, onError: noop, onOpenLink: noop, registerGuard: value => { guard = value; } };
  const draw = () => { tree = elements(ui.render('FilePreview', props).result); return tree; };
  const box = () => draw().find(node => node.type === 'textarea').props;
  draw(); await settle();
  box().onChange({ target: { value: 'mine' } });
  assert.equal(box().value, 'mine');
  return { box, dirty, leave: () => guard(), ask: run => { onAsk = run; } };
}

test('text given up for a rename or delete comes back when that fails, and only then', async t => {
  const { changeFile } = require('../src/features/files/file-change.ts');
  const { box, dirty, leave } = await editor(t);
  await assert.rejects(changeFile(target('a.txt'), async () => {
    assert.equal(await leave(), true);
    assert.deepEqual([box().value, dirty.at(-1)], ['text', false]);
    box().onChange({ target: { value: 'typed meanwhile' } });
    throw new Error('the recycle bin refused');
  }), /refused/);
  assert.deepEqual([box().value, dirty.at(-1)], ['mine', true]);
  await changeFile(target('a.txt'), leave);
  assert.equal(box().value, 'text');
});

test('"Don\'t save" answered after the rename was given up, or a delete that deleted nothing, leaves the text alone', async t => {
  const { changeFile } = require('../src/features/files/file-change.ts');
  const { box, leave, ask } = await editor(t);
  let answer, left; ask(() => new Promise(resolve => { answer = resolve; }));
  await changeFile(target('a.txt'), async () => { left = leave(); await settle(); return { deleted: [] }; }, result => !!result.deleted.length);
  answer();
  assert.deepEqual([await left, box().value], [false, 'mine']);
});

test('a rename or delete of another file neither holds the editor nor stops it from being left', async t => {
  const { changeFile } = require('../src/features/files/file-change.ts');
  for (const [name, end, elsewhere] of [['done', async () => {}, target('b.txt', 'a.txt.bak')], ['failed', async () => { throw new Error('refused'); }, { ...target('a.txt'), projectId: 'q' }]]) {
    const { box, leave, ask } = await editor(t);
    let answer, left; ask(() => new Promise(resolve => { answer = resolve; }));
    await changeFile(elsewhere, async () => { left = leave(); await settle(); await end(); }).catch(noop);
    answer();
    assert.deepEqual([await left, box().value], [true, 'text'], `${name} before the answer`);
    box().onChange({ target: { value: 'typed on' } });
    assert.equal(box().value, 'typed on', `${name} before the answer`);
  }
  const { box, leave } = await editor(t);
  await assert.rejects(changeFile(target('b.txt'), async () => {
    assert.equal(await leave(), true);
    box().onChange({ target: { value: 'typed on' } });
    assert.equal(box().value, 'typed on', 'still pending');
    throw new Error('refused');
  }), /refused/);
  assert.equal(box().value, 'typed on', 'nothing is put back');
});

test('a rename of this file that ended well before the answer does not hold the editor', async t => {
  const { changeFile } = require('../src/features/files/file-change.ts');
  const { box, leave, ask } = await editor(t);
  let answer, left; ask(() => new Promise(resolve => { answer = resolve; }));
  await changeFile(target('a.txt'), async () => { left = leave(); await settle(); });
  answer();
  assert.deepEqual([await left, box().value], [true, 'text']);
  box().onChange({ target: { value: 'typed on' } });
  assert.equal(box().value, 'typed on');
});

test('text comes back after a failed delete of a parent folder, under other capitals, and beside a later change of another file', async t => {
  const { changeFile } = require('../src/features/files/file-change.ts');
  const { box, leave } = await editor(t, 'Folder/a.txt');
  await assert.rejects(changeFile(target('b.txt', '.\\folder'), async () => {
    await changeFile(target('b.txt'), async () => {});
    assert.equal(await leave(), true);
    box().onChange({ target: { value: 'typed meanwhile' } });
    assert.equal(box().value, 'text');
    throw new Error('refused');
  }), /refused/);
  assert.equal(box().value, 'mine');
});

test('the editor and main agree on which file a change touches', async () => {
  const { changeFile, fileChange } = require('../src/features/files/file-change.ts');
  const { createEditorGuard } = require('../electron/features/files/editor-guard.cjs');
  for (const platform of ['win32', 'linux']) {
    let dirty; const guard = createEditorGuard({ platform });
    guard.registerEditorIpc({ handle: noop, listen: (name, run) => { if (name === 'editor:dirty') dirty = run; } });
    for (const file of ['Src/a.txt', './src\\A.txt', '/srv/a.txt']) for (const path of ['src', 'Src/', 'src/a.txt', 'Src\\a.txt', 'Src/a', '/', '/srv', '', '.']) {
      for (const local of [true, false]) for (const projectId of ['p', 'q']) {
        dirty(true, 'p', file);
        await changeFile({ projectId, paths: [path], local }, async () => {
          assert.equal(!!fileChange('p', file, platform === 'win32'), guard.affectsEditor(projectId, [path], local), JSON.stringify({ platform, file, path, local, projectId }));
        });
      }
    }
  }
});

test('a refused rename or delete in the tree tells the editor, and a link shows the folder it names in the tree', async t => {
  const { fileChange } = require('../src/features/files/file-change.ts');
  const settled = [], shown = [], picked = []; let link = { ok: true, value: { kind: 'directory', path: 'real' } };
  const refuse = async () => { fileChange('p', 'a.txt', false).settled = failed => settled.push(failed); return { ok: false, error: 'refused' }; };
  stubGlobals(t, { document: { addEventListener: noop, removeEventListener: noop }, window: { agentrix: { onFileProgress: () => noop, getFileProgress: async () => ({ ok: true, value: null }),
    fileTreeFocus: noop, renameEntry: refuse, deleteEntries: refuse, openLink: async (_id, target) => { shown.push(target); return link; } } } }, () => view.dispose());
  const view = hookHarness('src/features/files/ExplorerFileActions.tsx', { '@phosphor-icons/react': icons, 'react-dom': { createPortal: node => node }, './i18n': words,
    './platform': { commandShortcut: noop }, './held-turns.ts': { showModalHeld: noop } });
  const actions = () => view.render('useExplorerFileActions', { id: 'p', name: 'P', kind: 'local' }, noop, path => picked.push(path), noop, noop, path => shown.push(path)).result;
  const entry = { name: 'a.txt', path: 'a.txt', kind: 'file' }, event = { preventDefault: noop, stopPropagation: noop, clientX: 0, clientY: 0 };
  const item = name => { actions().contextMenu(entry, event); return elements(actions().overlays).find(node => node.props.role === 'menuitem' && [node.props.children].flat().includes(name)); };
  item('删除').props.onClick(); await settle();
  item('重命名').props.onClick();
  await assert.rejects(elements(actions().overlays).find(node => node.props.edit).props.save('b.txt'), /refused/);
  assert.deepEqual(settled, [true, true]);

  await actions().openLink('www.linked');
  assert.deepEqual(shown, ['./www.linked', 'real'], 'never read as a web address');
  link = { ok: true, value: { kind: 'file', path: 'note.txt' } }; await actions().openLink('note.txt');
  link = { ok: false, error: 'outside the project' }; await actions().openLink('out');
  assert.deepEqual([picked, shown.length, actions().status.props.children], [['note.txt'], 4, 'outside the project']);
});

test('a click on a link in the tree asks for what it names; one inside the project gives its folder, one outside is refused', async t => {
  const opened = [], selected = [];
  const view = hookHarness('src/features/files/ProjectExplorer.tsx', { '@phosphor-icons/react': icons, './file-icons': {}, './entry-noise': { isQuiet: noop }, './i18n': words, './tree-reveal.ts': {},
    './GitPanel': {}, './git-status': {}, './useGitStatus': {}, './ExplorerFileActions': {}, 'react-dom': {} });
  t.after(() => view.dispose());
  const row = elements(view.render('TreeNode', { projectId: 'p', entry: { name: 'linked', path: 'linked', kind: 'link' }, depth: 0, expanded: new Set(), selected: new Set(), decorations: new Map(),
    reveal: null, choose: () => false, onOpenLink: path => opened.push(path), onSelect: path => selected.push(path) }).result).find(node => node.props.role === 'treeitem');
  row.props.onClick({});
  assert.deepEqual([opened, selected], [['linked'], []]);

  const { directory, call, at } = await files(t);
  await fs.mkdir(at('real')); await fs.mkdir(path.join(directory, 'outside'));
  await fs.symlink(at('real'), at('linked'), 'junction'); await fs.symlink(path.join(directory, 'outside'), at('out'), 'junction');
  assert.deepEqual(await call('open-link', './linked'), { kind: 'directory', path: 'real' });
  await assert.rejects(call('open-link', './out'), /项目目录之外/);
});

test('renaming and pasting work past 260 characters, and a move never overwrites', windows, async t => {
  let sources; const { call, at } = await files(t, { clipboard: async () => sources });
  const deep = ['a', 'b', 'c'].map(letter => letter.repeat(80)).join('/');
  await fs.mkdir(at(deep, 'folder'), { recursive: true });
  await fs.writeFile(at(deep, 'note.txt'), 'note'); await fs.writeFile(at('short.txt'), 'short');
  assert.deepEqual(await call('rename-entry', `${deep}/note.txt`, 'renamed.txt'), { path: `${deep}/renamed.txt` });
  await call('rename-entry', `${deep}/folder`, 'moved');
  sources = [at('short.txt'), at(deep, 'moved')];
  assert.deepEqual((await call('paste-entries', deep)).pasted, [`${deep}/short.txt`, `${deep}/moved - 副本`]);
  assert.deepEqual((await fs.readdir(at(deep))).sort(), ['moved', 'moved - 副本', 'renamed.txt', 'short.txt']);
  const { fileClipboard } = require('../electron/file-clipboard.cjs');
  await assert.rejects(fileClipboard(path.resolve(__dirname, '../integration'), 'move', [at('short.txt'), at(deep, 'renamed.txt')]));
  assert.equal(await fs.readFile(at(deep, 'renamed.txt'), 'utf8'), 'note');
});

const save = async ({ call }, text) => call('save-file', 'a.txt', 0, (await call('file', 'a.txt')).revision, text);

test('saving keeps the hidden and system attributes and the file\'s own permissions on Windows', windows, async t => {
  const kept = await files(t), file = kept.at('a.txt');
  await fs.writeFile(file, 'one');
  execFileSync('icacls', [file, '/inheritance:r', '/grant:r', `${os.userInfo().username}:F`, '/grant', '*S-1-5-32-546:R']);
  execFileSync('attrib', ['+H', '+S', file]);
  const look = () => execFileSync('icacls', [file], { encoding: 'utf8' }) + execFileSync('attrib', [file], { encoding: 'utf8' });
  const before = look();
  await save(kept, 'two');
  assert.deepEqual([await fs.readFile(file, 'utf8'), look()], ['two', before]);
  assert.deepEqual(await fs.readdir(kept.project.path), ['a.txt']);
});

test('saving keeps the file\'s mode elsewhere', { skip: process.platform === 'win32' && 'POSIX only' }, async t => {
  const kept = await files(t), file = kept.at('a.txt');
  await fs.writeFile(file, 'one'); await fs.chmod(file, 0o750);
  await save(kept, 'two');
  assert.deepEqual([await fs.readFile(file, 'utf8'), (await fs.stat(file)).mode & 0o777], ['two', 0o750]);
});
