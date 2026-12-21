const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { explorerView } = require('./helpers/explorer-view.cjs');

const state = rendererLoader()('src/features/files/remote-files-state.ts');

const noop = () => {};
// The words of a node in order, its own strings and numbers and its children's words.
const text = node => [].concat(node.props.children ?? []).flat(Infinity)
  .map(part => part && typeof part === 'object' ? text(part) : typeof part === 'string' || typeof part === 'number' ? String(part) : '').join('');
// A click whose stopPropagation calls are counted.
const click = (extra = {}) => { const event = { stopped: 0, stopPropagation: () => { event.stopped++; }, ...extra }; return event; };
const ssh = { id: 'r', name: 'Remote', path: '/srv/app', kind: 'ssh', ssh: { host: '<host>', configFile: null } };

test('the title is one "Project: name" line with a folder button, and a local project opens in the file manager', async t => {
  const { render } = explorerView(t);
  const revealed = [];
  window.agentrix.revealProject = async id => { revealed.push(id); return { ok: true, value: { kind: 'external' } }; };
  const header = render({}).find(node => node.props.className === 'explorer-title');
  const title = elements(header.props.children).find(node => node.type === 'h2');
  assert.equal(text(title), '项目：Fixture', 'the full-width colon is the gap: no space after it');
  const parts = elements(title.props.children);
  assert.deepEqual(parts.map(node => [node.props.className, text(node)]), [['explorer-title-label', '项目：'], ['explorer-title-name', 'Fixture']],
    'the label and the name are two pieces: the label grey and regular, the name strong');
  assert.equal(header.props.title, 'Fixture\n/project');
  const inside = elements(header.props.children);
  assert.equal(inside.some(node => node.props.className === 'explorer-path'), false);
  const button = inside.find(node => node.type === 'button');
  assert.equal(button.props['aria-label'], '在文件管理器中打开项目目录');
  await button.props.onClick();
  assert.deepEqual(revealed, ['p']);
});

test('in English the title reads "Project: name"', t => {
  const english = require('../electron/locales/en.json');
  const view = hookHarness('src/features/files/ProjectExplorer.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => noop }),
    './file-icons': {}, './entry-noise': {}, './ExplorerFileActions': { useExplorerFileActions: () => ({}) },
    './tree-reveal.ts': { useTreeReveal: noop }, './GitPanel': { GitBadge: noop, GitPanel: noop },
    './git-status': { gitDecorations: () => new Map() }, './useGitStatus': { useGitStatus: () => ({}) },
    './shortcuts': { shortcut: noop }, './i18n': { t: (value, values = {}) => (english[value] ?? value).replace(/\{(\w+)\}/g, (_, key) => values[key]) },
  });
  stubGlobals(t, { window: { addEventListener: noop, removeEventListener: noop, agentrix: { fileTreeFocus: noop } } }, () => view.dispose());
  const project = { id: 'p', name: 'Fixture', path: '/project', kind: 'local' };
  const header = elements(view.render('ProjectExplorer', { project, expandedPaths: [], onCollapse: noop }).result)
    .find(node => node.props.className === 'explorer-title');
  assert.equal(text(elements(header.props.children).find(node => node.type === 'h2')), 'Project: Fixture');
});

test('an SSH project\'s folder button opens the remote files dialog instead of the file manager', async t => {
  const { render } = explorerView(t);
  window.agentrix.revealProject = () => assert.fail('an SSH project never opens the file manager');
  const find = () => render({ project: ssh }).find(node => node.props.className === 'explorer-title');
  const button = elements(find().props.children).find(node => node.type === 'button');
  assert.equal(button.props['aria-label'], '浏览并下载远程文件');
  assert.equal(render({ project: ssh }).some(node => node.props.project === ssh && node.props.onClose), false);
  await button.props.onClick();
  const dialog = render({ project: ssh }).find(node => node.props.project === ssh && node.props.onClose);
  assert.ok(dialog, 'the remote files dialog is mounted');
});

function dialogView(t, listings, download, bridge = {}, props = {}) {
  const listed = [], downloads = [];
  // The dialog awaited the latest listing before answered does, so answered resumes after the dialog stored it.
  let listing = Promise.resolve();
  const view = hookHarness('src/features/files/RemoteFilesDialog.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => noop }),
    './file-icons': { fileIcon: () => null, folderIcon: () => null },
    './i18n': { t: (value, values = {}) => value.replace(/\{(\w+)\}/g, (_, key) => values[key]) },
    './platform': { commandShortcut: key => `Ctrl+${key}` }, './remote-files-state': state,
  });
  stubGlobals(t, { window: { agentrix: { ...bridge,
    listDirectory: (id, path, offset) => { listed.push([id, path, offset]); return listing = Promise.resolve({ ok: true, value: listings[path] }); },
    downloadRemoteFile: (id, path) => { downloads.push([id, path]); return download.promise; },
  } } }, () => view.dispose());
  const render = () => elements(view.render('RemoteFilesDialog', { project: ssh, onClose: noop, ...props }).result);
  return { listed, downloads, render, answered: () => listing.then(noop), dispose: () => view.dispose() };
}

test('the remote files dialog browses into a folder and downloads a file with its progress and saved place', async t => {
  let finish;
  const download = { promise: new Promise(resolve => { finish = resolve; }) };
  const listings = {
    '': { path: '', total: 2, nextOffset: null, entries: [{ name: 'src', path: 'src', kind: 'directory' }, { name: 'a.txt', path: 'a.txt', kind: 'file', size: 2048 }] },
    src: { path: 'src', total: 1, nextOffset: null, entries: [{ name: 'b.ts', path: 'src/b.ts', kind: 'file' }] },
  };
  const { listed, downloads, render, answered } = dialogView(t, listings, download);
  render(); await answered();
  const rows = render().filter(node => node.props.entry);
  assert.deepEqual(rows.map(node => node.props.entry.path), ['src', 'a.txt']);
  // Row is a component: call it to reach its buttons.
  const row = entry => elements(rows.find(node => node.props.entry.path === entry).type(rows.find(node => node.props.entry.path === entry).props));
  assert.equal(row('a.txt').find(node => node.props.className === 'remote-files-size').props.children, '2.0 KB');
  row('src').find(node => node.props.className === 'remote-files-name').props.onClick();
  render(); await answered();
  assert.deepEqual(listed, [['r', '', 0], ['r', 'src', 0]]);
  const inner = render().filter(node => node.props.entry);
  assert.deepEqual(inner.map(node => node.props.entry.path), ['src/b.ts']);
  const file = inner[0];
  const pressed = elements(file.type(file.props)).find(node => node.props.className === 'remote-files-download');
  assert.equal(text(pressed), '下载');
  const running = pressed.props.onClick(click());
  const busy = render().find(node => node.props.entry?.path === 'src/b.ts');
  const busyButton = elements(busy.type(busy.props)).find(node => node.props.className === 'remote-files-download');
  assert.equal(busyButton.props.disabled, true);
  assert.equal(text(busyButton), '下载中…');
  assert.deepEqual(downloads, [['r', 'src/b.ts']]);
  finish({ ok: true, value: { savedTo: '<home>/Downloads/b.ts', bytes: 4 } });
  await running;
  const status = render().find(node => node.props.role === 'status');
  assert.equal(text(status), '已保存到 <home>/Downloads/b.ts');
});

test('the explorer refreshes its tree when the remote files dialog changed the folder', async t => {
  const { render } = explorerView(t);
  await elements(render({ project: ssh }).find(node => node.props.className === 'explorer-title').props.children).find(node => node.type === 'button').props.onClick();
  assert.equal(typeof render({ project: ssh }).find(node => node.props.project === ssh && node.props.onClose).props.onChanged, 'function');
});

test('remote rows select one, toggle with Ctrl or Cmd, run with Shift; shortcuts, conflicts, progress and the paste guard', () => {
  const order = ['a', 'b', 'c', 'd'];
  assert.deepEqual(state.selectRow({ selected: ['a'], anchor: 'a' }, order, 'c', { shiftKey: true }).selected, ['a', 'b', 'c']);
  assert.deepEqual(state.selectRow({ selected: ['a'], anchor: 'a' }, order, 'c', { metaKey: true }), { selected: ['a', 'c'], anchor: 'c' });
  assert.deepEqual(state.selectRow({ selected: ['a', 'c'], anchor: 'c' }, order, 'b'), { selected: ['b'], anchor: 'b' });
  assert.deepEqual(state.moveSelection({ selected: ['b'], anchor: 'b' }, order, 1, true).selected, ['b', 'c']);
  assert.deepEqual(['a', 'c', 'v', 'x'].map(key => state.shortcutOf({ key, ctrlKey: true })), ['all', 'copy', 'paste', null]);
  assert.equal(state.shortcutOf({ key: 'Insert', shiftKey: true }), 'paste');
  assert.equal(state.conflictNames([1, 2, 3, 4].map(n => ({ name: `f${n}` }))), 'f1, f2, f3…');
  assert.equal(state.progressPercent({ projectId: 'r', text: '', transferredBytes: 25, totalBytes: 100, doneFiles: 9, totalFiles: 10 }), 25);
  assert.equal(state.progressPercent({ projectId: 'r', text: '' }), null);
  let now = 0;
  const guard = state.pasteGuard(() => now);
  assert.equal(guard.handled(), false);
  guard.mark(); now = 100;
  assert.equal(guard.handled(), true);
  now = 1000;
  assert.equal(guard.handled(), false);
  assert.deepEqual(state.localPaths([{ p: '/a' }, { p: '' }], file => file.p), ['/a']);
  assert.equal(state.isTextField({ tagName: 'input' }), true);
});

// A transfer has finished once the toolbar stops showing it working: wait on the microtask queue for that, with a bound.
const idle = render => !render().find(node => node.props.pick).props.working;
const settled = async render => {
  for (let n = 0; n < 100 && !idle(render); n++) await null;
  assert.ok(idle(render), 'the transfer finished');
};
const key = (name, extra = {}) => ({ key: name, ctrlKey: true, target: { tagName: 'DIV' }, preventDefault: noop, stopPropagation: noop, ...extra });
const listings = { '': { path: '', total: 2, nextOffset: null, entries: [{ name: 'src', path: 'src', kind: 'directory' }, { name: 'a.txt', path: 'a.txt', kind: 'file' }] } };

test('a drop uploads into the open folder, a conflict asks inline and the answer repeats it, then the folder and the tree refresh', async t => {
  const uploads = [], changed = [], answers = [
    { ok: true, value: { status: 'conflict', conflicts: [{ name: 'a.txt', existingKind: 'file', incomingKind: 'file' }], totalFiles: 1, totalBytes: 2 } },
    { ok: true, value: { status: 'done', uploaded: ['a.txt'], skipped: [], overwritten: ['a.txt'], bytes: 2 } }];
  const bridge = { getFilePath: file => file.path, uploadRemoteEntries: async (...args) => { uploads.push(args); return answers.shift(); } };
  const { listed, render, answered } = dialogView(t, listings, {}, bridge, { onChanged: () => changed.push(true) });
  render(); await answered();
  const dialog = () => render().find(node => node.type === 'dialog');
  const drag = { types: ['Files'], files: [{ path: '<home>/a.txt' }], dropEffect: 'none' };
  dialog().props.onDragOver({ dataTransfer: drag, preventDefault: noop });
  assert.match(render().find(node => node.type === 'ul').props.className, /is-drop-target/);
  dialog().props.onDrop({ dataTransfer: drag, preventDefault: noop }); await settled(render);
  assert.deepEqual(uploads, [['r', '', ['<home>/a.txt'], { conflict: 'ask' }]]);
  const bar = render().find(node => node.props.pending);
  const buttons = elements(bar.type(bar.props)).filter(node => node.type === 'button');
  assert.deepEqual(buttons.map(text), ['保留两者（重命名）', '覆盖', '跳过', '取消']);
  assert.match(text(elements(bar.type(bar.props)).find(node => node.props.role === 'alert')), /1 个同名项：a\.txt/);
  buttons[1].props.onClick(); await settled(render); render(); await answered();
  assert.deepEqual(uploads[1][3], { conflict: 'overwrite' });
  assert.equal(render().some(node => node.props.pending), false);
  assert.deepEqual([listed.length, changed.length], [2, 1]);
});

test('Ctrl+A selects every row, Ctrl+C copies them, Ctrl+V pastes once even when a paste event follows, and focus opens the shortcuts', async t => {
  const copies = [], pastes = [], focus = [];
  const bridge = { fileTreeFocus: (...args) => focus.push(args), copyEntries: async (...args) => { copies.push(args); return { ok: true, value: { count: 2 } }; },
    pasteEntries: async (...args) => { pastes.push(args); return { ok: true, value: { pasted: ['b.txt'], status: 'done' } }; } };
  const { render, answered, dispose } = dialogView(t, listings, {}, bridge);
  render(); await answered();
  const dialog = () => render().find(node => node.type === 'dialog');
  dialog().props.onFocus({ target: { tagName: 'BUTTON' } });
  dialog().props.onFocus({ target: { tagName: 'INPUT' } });
  dialog().props.onKeyDown(key('a'));
  assert.deepEqual(render().filter(node => node.props.entry).map(node => node.props.selected), [true, true]);
  dialog().props.onKeyDown(key('c')); await settled(render);
  assert.deepEqual(copies, [['r', ['src', 'a.txt']]]);
  dialog().props.onKeyDown(key('v'));
  dialog().props.onPaste({ target: { tagName: 'DIV' }, clipboardData: { files: [] }, preventDefault: noop }); await settled(render);
  assert.deepEqual(pastes, [['r', '', { conflict: 'ask' }]]);
  dialog().props.onFocus({ target: { tagName: 'UL' } });
  dispose();
  assert.deepEqual(focus, [['r', true], ['r', false], ['r', true], ['r', false]], 'a text box and closing the dialog give the shortcuts back');
});

test('a batch download conflict sends back only its token and the choice; the shared progress shows with a cancel button', async t => {
  const downloads = [], cancelled = [];
  let push;
  const answers = [{ ok: true, value: { status: 'conflict', token: 'k1', targetName: 'Downloads', conflicts: [{ name: 'src', existingKind: 'directory', incomingKind: 'directory' }] } },
    { ok: true, value: { status: 'done', targetDir: '<home>/Downloads', saved: ['src'], skipped: [], overwritten: [], bytes: 4 } }];
  const bridge = { downloadRemoteEntries: async (...args) => { downloads.push(args); return answers.shift(); },
    onFileProgress: callback => { push = callback; return noop; }, cancelFileOperation: async () => { cancelled.push(true); return { ok: true } } };
  const { render, answered } = dialogView(t, listings, {}, bridge);
  render(); await answered();
  const folder = render().find(node => node.props.entry?.path === 'src');
  elements(folder.type(folder.props)).find(node => node.props.className?.includes('remote-files-download-folder')).props.onClick(click()); await settled(render);
  const bar = render().find(node => node.props.pending);
  elements(bar.type(bar.props)).filter(node => node.type === 'button')[2].props.onClick(); await settled(render);
  assert.deepEqual(downloads, [['r', ['src'], { conflict: 'ask' }], ['r', ['src'], { token: 'k1', conflict: 'skip' }]]);
  assert.equal(text(render().find(node => node.props.role === 'status')), '已保存 1 项到 <home>/Downloads');
  push({ projectId: 'r', text: '正在下载', transferredBytes: 1, totalBytes: 2, doneFiles: 0, totalFiles: 1 });
  const shown = render().find(node => node.props.progress);
  const parts = elements(shown.type(shown.props));
  assert.equal(parts.find(node => node.props.role === 'progressbar').props['aria-valuenow'], 50);
  parts.find(node => node.type === 'button').props.onClick();
  assert.deepEqual(cancelled, [true]);
});

const folderButton = (render, className) => {
  const folder = render().find(node => node.props.entry?.path === 'src');
  return elements(folder.type(folder.props)).find(node => node.props.className?.includes(className));
};

test('a transfer in flight turns away a shortcut, a drop and a row button without unlocking, and a failed one refreshes nothing', async t => {
  let choose;
  const calls = [], changed = [];
  const bridge = { getFilePath: file => file.path,
    pickUploadLocal: (...args) => { calls.push(['pick', ...args]); return new Promise(resolve => { choose = resolve; }); },
    uploadRemoteEntries: async (...args) => { calls.push(['upload', ...args]); throw new Error('disk full'); },
    pasteEntries: async () => { calls.push(['paste']); }, downloadRemoteEntries: async () => { calls.push(['download']); } };
  const { listed, render, answered } = dialogView(t, listings, {}, bridge, { onChanged: () => changed.push(true) });
  render(); await answered();
  const dialog = () => render().find(node => node.type === 'dialog');
  const status = () => text(render().find(node => node.props.role === 'status'));
  render().find(node => node.props.pick).props.pick('files');
  dialog().props.onDrop({ dataTransfer: { types: ['Files'], files: [{}] }, preventDefault: noop });
  assert.equal(status(), '无法读取拖入项目的本地路径。');
  dialog().props.onKeyDown(key('v'));
  dialog().props.onDrop({ dataTransfer: { types: ['Files'], files: [{ path: '<home>/b.txt' }] }, preventDefault: noop });
  const button = folderButton(render, 'remote-files-download-folder');
  assert.equal(button.props.disabled, true);
  button.props.onClick(click());
  await null; await null;
  assert.deepEqual(calls, [['pick', 'r', 'files']]);
  assert.equal(idle(render), false, 'the turned-away transfers leave the lock held');
  assert.equal(status(), '无法读取拖入项目的本地路径。', 'and the notice standing');
  choose({ ok: true, value: { cancelled: false, paths: ['<home>/a.txt'] } }); await settled(render);
  assert.deepEqual(calls.map(call => call[0]), ['pick', 'upload'], 'the picked files upload under the same lock');
  assert.equal(status(), 'disk full');
  assert.deepEqual([listed.length, changed.length], [1, 0]);
});

test('row buttons keep their click from the row, opening a folder drops a conflict left there, and progress names a file once', async t => {
  let push;
  const conflict = { ok: true, value: { status: 'conflict', token: 'k', targetName: 'Downloads', conflicts: [{ name: 'src' }] } };
  const bridge = { downloadRemoteEntries: async () => conflict, onFileProgress: callback => { push = callback; return noop; } };
  const { render, answered } = dialogView(t, { ...listings, src: { path: 'src', total: 0, nextOffset: null, entries: [] } }, {}, bridge);
  render(); await answered();
  const download = click();
  folderButton(render, 'remote-files-download-folder').props.onClick(download); await settled(render);
  assert.ok(render().some(node => node.props.pending));
  const enter = click(), select = click({ ctrlKey: true });
  folderButton(render, 'remote-files-name').props.onClick(select);
  folderButton(render, 'remote-files-name').props.onClick(enter); render();
  assert.deepEqual([download.stopped, enter.stopped, select.stopped], [1, 1, 0], 'a Ctrl click still reaches the row to select');
  assert.equal(render().some(node => node.props.pending), false);
  push({ projectId: 'r', text: '正在下载 b.ts', currentName: 'b.ts' });
  const shown = render().find(node => node.props.progress);
  assert.equal(JSON.stringify(shown.type(shown.props)).split('b.ts').length - 1, 1);
});

test('Shift+arrow runs grow and shrink around the row they started from', () => {
  const order = ['a', 'b', 'c', 'd'];
  const up = selection => state.moveSelection(selection, order, -1, true), down = selection => state.moveSelection(selection, order, 1, true);
  const twice = up(up({ selected: ['c'], anchor: 'c' }));
  assert.deepEqual([twice.selected, twice.anchor], [['a', 'b', 'c'], 'a']);
  assert.deepEqual(down(down(down(twice))).selected, ['c', 'd']);
  assert.equal(state.moveSelection(twice, order, 1).pivot, undefined, 'a plain arrow ends the run');
});
