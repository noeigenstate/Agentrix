// Bugs an owner met in the file tree, the remote files, the Markdown preview and the terminal's menu.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {}, icons = new Proxy({}, { get: () => noop }), words = { t: text => text };
const file = path => ({ name: path.split('/').at(-1), path, kind: 'file' });
const event = extra => ({ preventDefault: noop, stopPropagation: noop, ...extra });

const dialogParts = { './platform': { commandShortcut: key => key }, './held-turns.ts': { showModalHeld: noop } };

// The tree's file actions over rows whose paths the test sets; copied: what each copy asked main for.
function fileActions(t, agentrix = {}) {
  const copied = [], page = { rows: [] };
  const row = path => ({ dataset: { nodePath: path, nodeKind: 'file' }, getAttribute: () => path, focus: noop, closest: () => null });
  stubGlobals(t, { document: { activeElement: null, addEventListener: noop, removeEventListener: noop }, window: { getSelection: () => null, agentrix: {
    onFileProgress: () => noop, getFileProgress: async () => ({ ok: true, value: null }), fileTreeFocus: noop,
    copyEntries: async (_id, paths) => { copied.push(paths); return { ok: true, value: { count: paths.length } }; }, ...agentrix } } }, () => view.dispose());
  const view = hookHarness('src/features/files/ExplorerFileActions.tsx', { '@phosphor-icons/react': icons, 'react-dom': { createPortal: node => node }, './i18n': words,
    ...dialogParts });
  const files = () => view.render('useExplorerFileActions', { id: 'p', name: 'P', kind: 'local' }, noop, noop, noop, noop).result;
  files().tree.current = { querySelectorAll: () => page.rows.map(row), contains: () => true, focus: noop };
  const menu = path => { files().contextMenu(file(path), event({ clientX: 0, clientY: 0 })); return elements(files().overlays).filter(node => node.props.role === 'menuitem'); };
  const label = node => [node.props.children].flat().find(child => typeof child === 'string');
  return { copied, page, files, view, item: (path, name) => menu(path).find(node => label(node) === name) };
}

test('files picked with Ctrl after a click beside the rows are copied and deleted alone, not with the whole project', async t => {
  const { copied, page, files, item } = fileActions(t);
  page.rows = ['a.txt', 'b.txt'];
  files().onBackgroundClick({ target: { closest: selector => selector === 'button' ? null : { dataset: { directoryPath: '' } } } });
  for (const path of page.rows) files().choose(file(path), { ctrlKey: true });
  assert.equal(item('b.txt', '删除').props.disabled, false);
  await item('b.txt', '复制').props.onClick();
  assert.deepEqual(copied, [['a.txt', 'b.txt']]);
});

test('a picked file whose folder was closed since is left alone by what is done to the files in sight', async t => {
  const { copied, page, files, item } = fileActions(t);
  page.rows = ['src/hidden.ts', 'a.txt', 'b.txt'];
  files().choose(file('src/hidden.ts'), {});
  page.rows = ['a.txt', 'b.txt'];
  for (const path of page.rows) files().choose(file(path), { ctrlKey: true });
  await item('a.txt', '复制').props.onClick();
  assert.deepEqual(copied, [['a.txt', 'b.txt']]);
});

test('a name dialog or the remote files that the browser closes itself, at a second Escape, can be opened again', async t => {
  const { files } = fileActions(t);
  const dialog = () => { const edit = elements(files().overlays).find(node => node.props.edit); return edit && elements(edit.type(edit.props)).find(node => node.type === 'dialog'); };
  files().openCreate('file');
  dialog().props.onClose?.();
  assert.equal(!!dialog(), false);
  let closed = 0;
  remoteFiles(t, [], { onClose: () => { closed++; } }).render().find(node => node.type === 'dialog').props.onClose?.();
  assert.equal(closed, 1);
});

for (const ok of [true, false]) test(`a name dialog closed before its answer came leaves the next one open when the first ${ok ? 'is saved' : 'fails'}`, async t => {
  let answer;
  const { files } = fileActions(t, { createEntry: () => new Promise(resolve => { answer = resolve; }) });
  const edit = () => elements(files().overlays).find(node => node.props.edit);
  files().openCreate('file');
  const first = hookHarness('src/features/files/ExplorerFileActions.tsx', { '@phosphor-icons/react': icons, 'react-dom': {}, './i18n': words, ...dialogParts });
  const nodes = elements(first.render('EditDialog', edit().props).result);
  const sent = nodes.find(node => node.type === 'form').props.onSubmit(event());
  nodes.find(node => node.type === 'dialog').props.onClose();
  first.dispose();
  files().openCreate('directory');
  answer(ok ? { ok, value: { path: 'one.txt' } } : { ok, error: 'The disk is full' });
  await sent;
  assert.equal(edit()?.props.edit.kind, 'directory');
  assert.equal(files().status?.props.children, ok ? undefined : 'The disk is full');
});

function remoteFiles(t, entries, props) {
  let read;
  const view = hookHarness('src/features/files/RemoteFilesDialog.tsx', { '@phosphor-icons/react': icons, './file-icons': {}, './i18n': words, './platform': { commandShortcut: noop },
    './held-turns.ts': { showModalHeld: noop }, './remote-files-state': rendererLoader()('src/features/files/remote-files-state.ts') });
  stubGlobals(t, { window: { agentrix: { fileTreeFocus: noop,
    listDirectory: () => read = Promise.resolve({ ok: true, value: { entries, nextOffset: null, total: entries.length } }) } } }, () => view.dispose());
  const render = () => elements(view.render('RemoteFilesDialog', { project: { id: 'r', path: '/srv', kind: 'ssh' }, onClose: noop, ...props }).result);
  return { render, listed: async () => { render(); await read; await null; } };
}

test('the arrow keys bring the row they go to into view in a long remote folder', async t => {
  const { render, listed } = remoteFiles(t, ['a', 'b', 'c'].map(file)), shown = [];
  await listed();
  const list = { children: ['a', 'b', 'c'].map(path => ({ scrollIntoView: options => shown.push([path, options.block]) })) };
  const press = key => render().find(node => node.props.role === 'listbox').props.onKeyDown(event({ key, target: list, currentTarget: list }));
  press('ArrowDown'); press('ArrowDown'); press('ArrowUp');
  assert.deepEqual(shown, [['a', 'nearest'], ['b', 'nearest'], ['a', 'nearest']]);
});

test('the tree’s refresh button and a change in the remote files read the Git status at once too', async t => {
  let asked = 0;
  stubGlobals(t, { window: { addEventListener: noop, removeEventListener: noop, agentrix: { fileTreeFocus: noop } } }, () => view.dispose());
  const view = hookHarness('src/features/files/ProjectExplorer.tsx', { '@phosphor-icons/react': icons, './file-icons': {}, './entry-noise': {}, './i18n': words,
    './ExplorerFileActions': { useExplorerFileActions: () => ({}) }, './tree-reveal.ts': { useTreeReveal: noop }, './GitPanel': {},
    './explorer-poll.ts': { foregroundPoll: () => ({ restart: noop, dispose: noop }) }, './git-status': { gitDecorations: () => new Map() },
    './useGitStatus': { useGitStatus: () => ({ refresh: () => { asked++; } }) } });
  const project = { id: 'r', name: 'R', path: '/srv', kind: 'ssh', ssh: { host: 'h' } };
  const find = test => elements(view.render('ProjectExplorer', { project, expandedPaths: [] }).result).find(test);
  find(node => node.props['aria-label'] === '资源管理器').props.onClick();
  find(node => node.props['aria-label'] === '刷新项目目录').props.onClick();
  assert.equal(asked, 1);
  await find(node => node.props.className === 'icon-button explorer-folder').props.onClick();
  find(node => node.props.onChanged).props.onChanged();
  assert.equal(asked, 2);
});

test('a contents link finds a heading with a sign between its words, as GitHub names it', t => {
  const heading = textContent => ({ textContent, dataset: {} }), headings = ['Install & Run', '安装 / 运行', 'Plain  words'].map(heading);
  const select = selector => selector.startsWith('h1') || selector === '[data-md-anchor]' ? headings : [];
  stubGlobals(t, { window: {}, document: { createElement: () => ({ content: { querySelectorAll: () => [] }, append: noop, querySelectorAll: select, innerHTML: '' }) } });
  const load = rendererLoader({ react: { useMemo: make => make(), useRef: () => ({ current: null }) }, dompurify: () => ({ sanitize: fragment => fragment }),
    marked: { Marked: class { parse() { return ''; } } }, './i18n': words, './markdown-emphasis': { markdownEmphasis: {} } });
  load('src/features/files/MarkdownPreview.tsx').MarkdownPreview({ content: '', baseUrl: 'project-preview://grant/readme.md', onOpenLink: noop });
  assert.deepEqual(headings.map(node => node.dataset.mdAnchor), ['install--run', '安装--运行', 'plain-words']);
});

test('copying all of a terminal’s text adds no space where a wide character wrapped, and keeps the spaces typed there', async t => {
  const { Terminal } = require('@xterm/xterm'), copied = [], disposable = { dispose: noop };
  const terminal = new Terminal({ cols: 5, rows: 6, allowProposedApi: true });
  await new Promise(resolve => terminal.write('中文终端复制 a b c d\r\nx', resolve));
  class Observer { observe() {} disconnect() {} }
  let open;
  class Shown { options = {}; buffer = terminal.buffer; cols = terminal.cols;
    element = { addEventListener: (_name, run) => { open = run; }, removeEventListener: noop };
    open() {} attachCustomKeyEventHandler() {} focus() {} dispose() {} getSelection() { return ''; }
    onData() { return disposable; } onSelectionChange() { return disposable; } registerLinkProvider() { return disposable; } }
  const host = { dataset: {}, closest: () => null }, jsx = require('react/jsx-runtime');
  const view = hookHarness('src/features/terminal/TerminalPane.tsx', { '@xterm/xterm': { Terminal: Shown },
    'react/jsx-runtime': { ...jsx, jsx: (type, props) => { if (props.className === 'terminal-host') props.ref.current = host; return jsx.jsx(type, props); } },
    'react-dom': { createPortal: node => node }, './terminal-widths.ts': { setTerminalWidths: noop },
    './terminal-fit': { fitTerminal: noop }, './terminal-links': { createTerminalLinkProvider: noop },
    './terminal-styling': { styleTerminal: () => disposable },
    './terminal-theme': { terminalOptions: {}, terminalTheme: noop }, './terminal-font': { terminalFontFamily: noop }, './i18n': words, './platform': { commandShortcut: noop },
    './terminal-renderer': { gpuRenderer: () => ({ set: noop, dispose: noop }), setTerminalWeight: noop, terminalRenderer: noop, useTerminalRenderer: noop } });
  const page = { documentElement: { dataset: {} }, body: {}, addEventListener: noop, removeEventListener: noop };
  stubGlobals(t, { document: page, MutationObserver: Observer, ResizeObserver: Observer, requestAnimationFrame: noop, cancelAnimationFrame: noop,
    window: { agentrix: { onTerminalData: () => noop, onTerminalPaste: () => noop, terminalFocus: noop, attachTerminal: () => new Promise(noop),
      copy: async text => { copied.push(text); return { ok: true }; } } } }, () => view.dispose());
  const draw = () => elements(view.render('TerminalPane', { id: 't', sessionId: 's', fontSize: 14, focused: false, onError: assert.fail, onOpenLink: noop }).result);
  draw(); open(event({ clientX: 0, clientY: 0 }));
  draw().find(node => node.props.children === '复制全部终端文字').props.onClick();
  assert.deepEqual(copied, ['中文终端复制 a b c d\nx']);
});
