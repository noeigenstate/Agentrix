// Ctrl+F: words further down a long file are found and led to, and the key works where the file was opened from.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readProjectFile } = require('../electron/project-files.cjs');
const { findInFile } = require('../electron/features/files/file-search.cjs');

const noop = () => {};
function folder(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-search-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { project: { path: root }, write: (name, bytes) => fs.writeFileSync(path.join(root, name), bytes) };
}

test('words outside the part shown are found below it, then from the top, and the part opened begins at their line', async t => {
  const { project, write } = folder(t), filler = '中文😀 filler\n'.repeat(90_000);
  for (const [name, encoding] of [['utf8.log', 'utf8'], ['utf16.log', 'utf16le']]) {
    write(name, Buffer.from(`\ufeffTOP one\n${filler}看 Needle 这里\n${filler}`, encoding));
    const first = await readProjectFile(project, name), look = (page, query, matchCase = false) => findInFile(project, name, { query, matchCase, byteStart: page.byteStart, byteEnd: page.byteEnd });
    const { byteStart } = await look(first.page, 'needle'), there = await readProjectFile(project, name, { byteStart });
    assert.equal(there.content.startsWith('看 Needle 这里\n'), true, name);
    assert.deepEqual(await look(there.page, 'needle'), { byteStart: null }, 'nowhere but in the part shown');
    assert.deepEqual(await look(first.page, 'needle', true), { byteStart: null });
    assert.deepEqual(await look(there.page, 'top one'), { byteStart: first.page.byteStart });
  }
});

test('words cut by the end of the part shown, or by the end of a piece read, are found', async t => {
  const { project, write } = folder(t), page = 256 * 1024, piece = 1024 * 1024;
  for (const at of [page - 3, page + piece - 20, page + piece - 3]) {
    write('a.txt', `${'x'.repeat(at)}NEEDLE${'y'.repeat(piece)}`);
    const { byteStart } = await findInFile(project, 'a.txt', { query: 'NEEDLE', byteStart: 0, byteEnd: page });
    assert.equal(byteStart <= at && at - byteStart <= 2000, true, 'in a line without end, a little before the words at most');
  }
});

test('a file too long to be read through is said to be so, unread', async t => {
  const { project, write } = folder(t); write('a.txt', ''); fs.truncateSync(path.join(project.path, 'a.txt'), 64 * 1024 * 1024 + 1);
  assert.deepEqual(await findInFile(project, 'a.txt', { query: 'x', byteStart: 0, byteEnd: 10 }), { tooLarge: true, byteStart: null });
});

function editor(t, props) {
  const page = new Map(), body = { closest: () => null }, ours = { contains: place => place.ours };
  const node = { value: props.text, selectionStart: 0, selectionEnd: 0, scrollTop: 0, scrollLeft: 0, clientHeight: 100, clientWidth: 800, hidden: false,
    closest(selector) { return selector === '.file-preview' ? ours : this.hidden ? {} : null; }, addEventListener: noop, removeEventListener: noop, focus: noop,
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; } };
  stubGlobals(t, { requestAnimationFrame: noop, cancelAnimationFrame: noop, getComputedStyle: () => ({ lineHeight: '24px' }), ResizeObserver: class { observe() {} disconnect() {} },
    document: { body, activeElement: null, querySelector: () => null, addEventListener: (name, run) => page.set(name, run), removeEventListener: noop } }, () => h.dispose());
  const h = hookHarness('src/features/files/CodeEditor.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => noop }), './i18n': { t: text => text }, 'react-dom': { flushSync: run => run() },
    './editor-find': require('../src/features/files/editor-find.ts'), './find-lines.ts': { ...require('../src/features/files/find-lines.ts'), widthsTo: () => [0] },
    './editor-git': { lineMarks: () => new Map() } });
  const draw = () => elements(h.render('CodeEditor', { editor: { current: node }, diff: null, conflicts: [], onResolve: noop, ...props }).result);
  const bar = () => { const row = draw().find(item => item.props.className === 'editor-find'); return row && elements(row); };
  draw();
  return { node, body, bar, press: (target, more) => { let taken = false; page.get('keydown')({ key: 'f', ctrlKey: true, target, preventDefault() { taken = true; }, ...more }); return taken; } };
}

test('Ctrl+F opens the search from the tree or from nowhere, and stays with a terminal, a message box and every other place', t => {
  const view = editor(t, { text: 'one' }), inside = selector => ({ closest: asked => asked.split(', ').includes(selector) ? {} : null });
  // A place that takes text: xterm's own box, the message box, a dialog's field. A button elsewhere in the window is no business of the file's either.
  for (const other of [inside('textarea'), inside('input'), inside('[contenteditable="true"]'), inside('.workbench')]) assert.equal(view.press(other), false);
  assert.equal(view.press(inside('.explorer-content'), { defaultPrevented: true }), false);
  view.node.hidden = true; assert.equal(view.press(view.body), false); view.node.hidden = false;
  assert.equal(view.bar(), undefined);
  assert.equal(view.press(inside('.explorer-content')), true); assert.ok(view.bar());
});

test('a search in a part of a file says it is one, and goes on in the others', async t => {
  const asked = [], view = editor(t, { text: 'one', part: { find: async words => { asked.push(words); return '其他段里没有'; }, words: null } });
  view.press(view.body); view.bar()[1].props.onChange({ target: { value: 'NEEDLE' } });
  assert.equal(view.bar().find(item => item.props['aria-live']).props.children, '这一段里没有');
  view.bar()[1].props.onKeyDown({ key: 'Enter', preventDefault: noop }); for (let turn = 0; turn < 20; turn++) await null;
  assert.deepEqual(asked, [{ query: 'NEEDLE', matchCase: false }]);
  assert.equal(view.bar().find(item => item.props.role === 'status').props.children, '其他段里没有');
});

test('the part a search led to opens with its words found and selected', t => {
  const view = editor(t, { text: '看 needle', part: { find: noop, words: { query: 'NEEDLE', matchCase: false } } });
  assert.equal(view.bar()[1].props.value, 'NEEDLE'); assert.deepEqual([view.node.selectionStart, view.node.selectionEnd], [2, 8]);
});
