// The bars of an open file: what shortens first in a narrow view, and what its state says while nothing is saved.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

test('in a narrow view the words about the state shorten before the file’s name and path, and no button is pushed out', () => {
  const files = readCss('src/features/files/files.css'), shortens = { overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' };
  assertRule(files, '.preview-readonly', { ...shortens, flex: '1 1 0', 'min-width': '96px' });
  assertRule(files, '.file-preview-toolbar > span', { ...shortens, 'min-width': '64px' });
  assertRule(files, '.file-preview-toolbar > div', { display: 'contents' });
  assertRule(files, '.file-preview-toolbar > div > *', { flex: 'none' });
  assertRule(readCss('src/features/git/git.css'), '.git-diff-view .git-diff-summary', { ...shortens, flex: '1 1 0', 'min-width': '0' });
  assertRule(files, '.text-pagination > span', { ...shortens, 'min-width': '0' });
  assert.equal(files.rule('.text-pagination')['flex-wrap'], undefined, 'the page controls stay on one line');
});

const MODE = '编辑模式 · 自动保存', UNSAVED = '编辑模式 · 未保存，{key} 保存';
test('with auto save on, the header calls text unsaved that another program’s change or a failed save keeps from the disk', async t => {
  const text = (content, revision) => ({ ok: true, value: { kind: 'text', content, revision, name: 'a.txt', path: 'a.txt', size: 1, modifiedAt: 1,
    page: { index: 0, count: 1, byteStart: 0, byteEnd: 1, pageBytes: 9, bom: 0, encoding: 'utf8' } } });
  const noop = () => {}, timers = [], answers = [{ ok: false, error: '文件已被其他程序修改' }, text('mine too', 'r2')];
  stubGlobals(t, { document: { activeElement: null, hasFocus: () => false, addEventListener: noop, removeEventListener: noop },
    setTimeout: (run, ms) => { if (ms === 1000) timers.push(run); return 0; }, clearTimeout: noop,
    window: Object.assign(new EventTarget(), { agentrix: { readFile: async () => text('disk', 'r1'), saveFile: async () => answers.shift(), editorDirty: noop, closePreview: async () => {},
      gitStatus: async () => ({ ok: false }) } }) }, () => view.dispose());
  const view = hookHarness('src/features/files/FilePreview.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './platform': { commandShortcut: key => key },
    './CodeEditor': { CodeEditor() {}, findConflicts: () => [] }, './editor-commands': {}, './i18n': { t: text => text }, './file-follow.ts': { followFile: () => noop, checkInFront: noop } });
  const draw = () => elements(view.render('FilePreview', { projectId: 'p', filePath: 'a.txt', autoSave: true, onClose: noop, onError: noop, onOpenLink: noop, registerGuard: noop }).result);
  const settle = async () => { for (let turn = 0; turn < 20; turn++) { await null; draw(); } };
  const state = () => draw().find(({ props }) => props.className?.startsWith('preview-readonly')).props.children;
  const type = async value => { draw().find(({ type }) => type === 'textarea').props.onChange({ target: { value } }); await settle(); };
  draw(); await settle(); assert.equal(state(), MODE);
  await type('mine'); assert.equal(state(), MODE, 'it saves in a second');
  timers.at(-1)(); await settle(); assert.equal(state(), UNSAVED);
  await type('mine too'); timers.at(-1)(); await settle(); assert.equal(state(), MODE, 'saved');
});
