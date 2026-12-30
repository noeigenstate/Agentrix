const { test } = require('node:test');
const assert = require('node:assert/strict');
const { findConflicts, resolveConflict } = require('../src/features/git/editor-git.ts');

const S = '<<<<<<< HEAD', E = '>>>>>>> other', BASE = '||||||| 1a2b3c4', M = '=======';
const file = (...lines) => lines.join('\n') + '\n';
const unsure = text => findConflicts(text).map(conflict => !!conflict.unsure);
const choose = (text, choice) => {
  const [conflict] = findConflicts(text), { from, to, replacement } = resolveConflict(text, conflict, choice);
  assert.equal(conflict.unsure, undefined);
  return text.slice(0, from) + replacement + text.slice(to);
};

test('a side that holds a line like a marker is never cut there: the conflict is marked unsure', () => {
  const cases = {
    'a heading in the current side': [S, 'Results', M, 'mine', M, 'theirs', E],
    'a heading in the incoming side': [S, 'mine', M, 'Results', M, 'theirs', E],
    'a heading in the base': [S, 'mine', BASE, 'Results', M, 'old', M, 'theirs', E],
    'a start line in the current side': [S, 'mine', '<<<<<<< sample', M, 'theirs', E],
    'a start line in the incoming side': [S, 'mine', M, '<<<<<<< sample', 'theirs', E],
    'an end line in the incoming side': [S, 'mine', M, 'theirs', '>>>>>>> quoted', 'more', E],
    'a table row in the current side': [S, 'mine', '||||||| total', 'more', M, 'theirs', E],
    'an empty table row in the current side': [S, 'mine', '|||||||', 'more', M, 'theirs', E],
    'two base lines': [S, 'mine', BASE, 'old', BASE, M, 'theirs', E],
    'samples nested in the current side': [S, '<<<<<<< a', M, '>>>>>>> b', '<<<<<<< a', M, '>>>>>>> b', '<<<<<<< a', M, '>>>>>>> b', M, 'theirs', E],
    'a sample nested in the incoming side': [S, 'mine', M, '<<<<<<< a', 'x', M, 'y', '>>>>>>> b', E],
  };
  for (const [name, lines] of Object.entries(cases)) {
    assert.deepEqual(unsure(file(...lines)), [true], name);
    assert.deepEqual(unsure(lines.join('\r\n')), [true], `${name}, CRLF`);
    const [{ start, end }] = findConflicts(file('top', ...lines, 'bottom'));
    assert.deepEqual([start, end], [1, lines.length], `${name}: all of it is one conflict`);
  }
});

test('where the separator is certain each choice keeps its whole side', () => {
  const heading = file(S, 'Results', M, 'mine', BASE, 'old', M, 'theirs', E);
  assert.equal(choose(heading, 'current'), file('Results', M, 'mine'));
  assert.equal(choose(heading, 'incoming'), file('theirs'));
  // With no separator after it, a line of bars is text of the incoming side; an end line before any separator is text of the current one.
  assert.equal(choose(file(S, 'mine', M, 'a', '||||||| total', 'b', E), 'incoming'), file('a', '||||||| total', 'b'));
  assert.equal(choose(file(S, 'mine', '>>>>>>> quoted', M, 'theirs', E), 'current'), file('mine', '>>>>>>> quoted'));
  // Git's longer markers of a merge inside the base, and a heading after the conflict, change nothing.
  const inner = [S, 'mine', '||||||| merged common ancestors', '<<<<<<<<< Temporary merge branch 1', 'x', '=========', 'y', '>>>>>>>>> Temporary merge branch 2', M, 'theirs', E];
  assert.equal(choose(file(...inner, 'Title', M), 'both'), file('mine', 'theirs', 'Title', M));
  assert.deepEqual(unsure(file(S, 'a', M, 'b', E, 'Title', M, S, 'c', M, 'd', E)), [false, false]);
});

test('a conflict cut off by the end of the file offers nothing, and one that ends there leaves no stray break', () => {
  assert.deepEqual(findConflicts(file(S, 'mine', M, 'theirs')), []);
  assert.deepEqual(unsure(file(S, 'a', M, 'b', E, S, 'mine', M, 'theirs')), [false]);
  assert.deepEqual(unsure(file(S, 'cut', M, S, 'a', M, 'b', E)), [true]);
  assert.equal(choose(['x', S, 'a', M, 'b', E].join('\r\n'), 'incoming'), 'x\r\nb');
});

test('the file view hands the editor only the certain conflicts, counts all and says why one has no buttons', async t => {
  const { hookHarness } = require('./helpers/hook-harness.cjs');
  const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
  const noop = () => {}, never = () => new Promise(noop);
  const content = file(S, 'a', M, 'b', E, S, 'Results', M, 'mine', M, 'theirs', E);
  const read = Promise.resolve({ ok: true, value: { kind: 'text', content, revision: 'r', name: 'a.md', path: 'a.md', size: content.length,
    page: { index: 0, count: 1, byteStart: 0, byteEnd: content.length, bom: 0, encoding: 'utf8' } } });
  const agentrix = { readFile: () => read, keptFile: never, gitStatus: never, editorDirty: noop, closePreview: never };
  let h;
  stubGlobals(t, { window: { agentrix, addEventListener: noop, removeEventListener: noop }, requestAnimationFrame: noop,
    document: { activeElement: null, hasFocus: () => false, addEventListener: noop, removeEventListener: noop } }, () => h?.dispose());
  h = hookHarness('src/features/files/FilePreview.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }),
    './platform': { commandShortcut: key => key }, './editor-commands': {}, 'react-dom': { flushSync: run => run() },
    './CodeEditor': { CodeEditor() {}, findConflicts, resolveConflict },
    './i18n': { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]) } });
  const props = { projectId: 'p', filePath: 'a.md', autoSave: false, onClose: noop, onError: noop, registerGuard: noop, onOpenLink: noop };
  const draw = () => elements(h.render('FilePreview', props).result);
  draw(); await read; await null; await null;
  const ui = draw(), says = ui.filter(node => node.props.role === 'status').map(node => [node.props.children].flat().join(''));
  assert.deepEqual(ui.find(node => node.type?.name === 'CodeEditor').props.conflicts.map(({ start }) => start), [0]);
  assert.ok(says.some(text => text.includes('2 处冲突')), 'the unsure one still counts');
  assert.ok(says.some(text => text.startsWith('第 6 行的冲突') && text.includes('没有一键按钮')));
});
