const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {}, icons = new Proxy({}, { get: () => noop });
const settle = async () => { for (let turn = 0; turn < 24; turn++) await null; };

test('Ctrl+F on another place with the same words goes on from there, not from the match shown before', t => {
  const listeners = new Map(); let text = 'foo foo foo foo';
  const node = { value: text, selectionStart: 0, selectionEnd: 0, scrollTop: 0, scrollLeft: 0, clientHeight: 100, clientWidth: 800,
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
    addEventListener: (name, run) => listeners.set(name, run), removeEventListener: name => listeners.delete(name) };
  stubGlobals(t, { requestAnimationFrame: noop, cancelAnimationFrame: noop, getComputedStyle: () => ({ lineHeight: '24px' }),
    document: { addEventListener: noop, removeEventListener: noop }, ResizeObserver: class { observe() {} disconnect() {} } }, () => h.dispose());
  const h = hookHarness('src/features/files/CodeEditor.tsx', { '@phosphor-icons/react': icons, './i18n': { t: value => value },
    './editor-find': require('../src/features/files/editor-find.ts'), './find-lines.ts': { ...require('../src/features/files/find-lines.ts'), widthsTo: () => [0] },
    './editor-git': { lineMarks: () => new Map() } });
  const editor = { current: node }, draw = () => elements(h.render('CodeEditor', { editor, text, diff: null, conflicts: [], onResolve: noop }).result);
  const press = key => { draw(); listeners.get('keydown')({ key, ctrlKey: key === 'f', preventDefault: noop }); };
  const shown = () => draw().find(item => item.props.className === 'editor-find-count').props.children;
  node.setSelectionRange(0, 3); press('f');
  assert.equal(shown(), '1/4');
  node.setSelectionRange(8, 11); press('f');
  assert.equal(shown(), '3/4');
  press('F3');
  assert.deepEqual([shown(), node.selectionStart], ['4/4', 12]);
  node.setSelectionRange(5, 5); press('f'); press('F3');
  assert.deepEqual([shown(), node.selectionStart], ['3/4', 8], 'from a bare caret the next one is the first after it');
  text = node.value = 'foo foo foo foo\nmore'; draw(); press('F3');
  assert.deepEqual([shown(), node.selectionStart], ['4/4', 12], 'a text changed by another program leaves the match shown where it is');
});

test('a hunk kept or reverted reads the Git status at once, also where a slow status makes the polls rest', async t => {
  const reads = []; let now = 1000;
  t.mock.method(Date, 'now', () => now);
  stubGlobals(t, { window: { addEventListener: noop, removeEventListener: noop, agentrix: { fileTreeFocus: noop, gitStatus: () => new Promise(resolve => reads.push(resolve)) } } }, () => h.dispose());
  const h = hookHarness('src/features/files/ProjectExplorer.tsx', { '@phosphor-icons/react': icons, './file-icons': {}, './entry-noise': {}, './tree-reveal.ts': { useTreeReveal: noop },
    './ExplorerFileActions': { useExplorerFileActions: () => ({}) }, './explorer-poll.ts': { foregroundPoll: () => ({ restart: noop, dispose: noop }) }, './GitPanel': {},
    './git-status': { gitDecorations: () => new Map() }, './i18n': { t: value => value },
    // The real reader, on the explorer's own hooks.
    './useGitStatus': { useGitStatus: (...args) => h.load('src/features/git/useGitStatus.ts').useGitStatus(...args) } });
  const draw = changeRevision => elements(h.render('ProjectExplorer', { project: { id: 'p', name: 'P', path: '/p', kind: 'local' }, expandedPaths: [], changeRevision }).result);
  const count = () => draw(1).find(node => node.props['aria-label'] === 'Git 历史').props.children[1]?.props?.children;
  const status = total => ({ ok: true, value: { repository: true, total, files: [] } });
  draw(0); now += 2000; reads[0](status(2)); await settle();
  now += 10; draw(1);
  assert.equal(reads.length, 2);
  reads[1](status(1)); await settle();
  assert.equal(count(), 1);
});

test('an upload’s conflict that comes after the owner went on to another folder names the folder it is about', async t => {
  let conflict;
  stubGlobals(t, { window: { agentrix: { listDirectory: async () => ({ ok: true, value: { path: '', total: 0, nextOffset: null, entries: [] } }),
    pasteEntries: () => new Promise(resolve => { conflict = resolve; }) } } }, () => h.dispose());
  const h = hookHarness('src/features/files/RemoteFilesDialog.tsx', { '@phosphor-icons/react': icons, './file-icons': {}, './i18n': { t: value => value },
    './platform': { commandShortcut: noop }, './remote-files-state': rendererLoader()('src/features/files/remote-files-state.ts') });
  const draw = () => elements(h.render('RemoteFilesDialog', { project: { id: 'r', path: '/srv', kind: 'ssh' }, onClose: noop }).result);
  const place = () => { const bar = draw().find(node => node.type.name === 'ConflictBar'); return elements(bar.type(bar.props)).find(node => node.type === 'span').props.children[0]; };
  const go = path => draw().find(node => node.type.name === 'Crumbs').props.open(path);
  const paste = () => draw().find(node => node.type.name === 'Toolbar').props.paste();
  const found = { ok: true, value: { status: 'conflict', conflicts: ['a.txt'] } };
  go('one'); paste(); conflict(found); await settle();
  assert.equal(place(), '', 'about the folder shown');
  paste(); go('two'); conflict(found); await settle();
  assert.equal(place(), 'one：');
});
