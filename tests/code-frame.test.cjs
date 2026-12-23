const { test } = require('node:test');
const assert = require('node:assert/strict');
const { codeTitle, diffOf, foldCode, headRows } = require('../src/features/reading/code-frame.ts');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const words = { rows: count => `${count} rows`, more: count => `${count} more`, less: 'less' };
const HUNK = '@@ -1,2 +1,2 @@\n same\n-old\n+new\n+more\n';

test('a diff is told by its one file, by its new name, and its counted lines; heads are no counted lines, and several files give no name', () => {
  for (const [source, told] of [
    [`--- a/src/one.ts\n+++ b/src/one.ts\n${HUNK}`, { file: 'src/one.ts', added: 2, removed: 1 }],
    [`diff --git a/old.ts b/new.ts\n--- a/old.ts\t2026-12-01\n+++ b/new.ts\t2026-12-02\n${HUNK}`, { file: 'new.ts', added: 2, removed: 1 }],
    [`--- /dev/null\n+++ b/made.ts\n@@ -0,0 +1 @@\n+a\n`, { file: 'made.ts', added: 1, removed: 0 }],
    [`--- a/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n`, { file: 'gone.ts', added: 0, removed: 1 }],
    ['*** Begin Patch\n*** Update File: src/two words.ts\n@@\n-a\n+b\n', { file: 'src/two words.ts', added: 1, removed: 1 }],
    [`--- a/one.ts\n+++ b/one.ts\n${HUNK}--- a/two.ts\n+++ b/two.ts\n${HUNK}`, { file: '', added: 4, removed: 2 }],
    [HUNK, { file: '', added: 2, removed: 1 }],
  ]) assert.deepEqual(diffOf(source, 'diff'), told, source);
  assert.equal(diffOf('+a\n-b', 'ts'), null);
});

test('a block’s bar tells its language and lines, one line without a count, and a diff’s file with its counts, a zero apart', t => {
  stubGlobals(t, { document: { createElement: () => ({ dataset: {}, parts: [], append(...parts) { this.parts.push(...parts); } }) } });
  const title = (source, language) => codeTitle(source, language, words).parts.map(({ className, textContent }) => [className, textContent]);
  assert.deepEqual(title('let a;\nlet b;\n', 'ts'), [['is-language', 'TypeScript'], ['is-rows', '2 rows']]);
  assert.deepEqual(title('npm test\n', 'sh'), [['is-language', 'Shell']]);
  assert.deepEqual(title('a\n\n', ''), [['is-rows', '2 rows']], 'no language named: the count alone');
  assert.deepEqual(title('@@ -1 +1 @@\n+a\n', 'diff'), [['is-language', 'Diff'], ['is-added', '+1'], ['is-none', '−0']]);
  const [file] = codeTitle(`--- a/src/a.ts\n+++ b/src/a.ts\n${HUNK}`, 'diff', words).parts;
  assert.deepEqual([file.className, file.textContent, file.title, file.dataset.readingPath], ['is-file', 'src/a.ts', 'src/a.ts', 'src/a.ts'], 'cut short, it is whole on hover');
});

test('the lines that open a diff to name its file are not shown once the bar names it; those of several files, a patch’s own and later ones are', () => {
  const frame = named => ({ querySelector: selector => selector === ':scope > .reading-code-bar .is-file' && named ? {} : null });
  const rows = (source, named = !!diffOf(source, 'diff').file) => headRows(frame(named), source);
  assert.equal(rows(`--- a/a.ts\n+++ b/a.ts\n${HUNK}`), 2);
  assert.equal(rows(`diff --git a/a.ts b/a.ts\nindex 1a2b..3c4d 100644\n--- a/a.ts\n+++ b/a.ts\n${HUNK}`), 4);
  assert.equal(rows(`diff --git a/a.ts b/a.ts\nnew file mode 100644\nindex 0000..3c4d\n--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1 @@\n+a\n`), 5);
  assert.equal(rows(`--- a/a.ts\n+++ b/a.ts\n${HUNK}--- a/b.ts\n+++ b/b.ts\n${HUNK}`), 0, 'two files: every head is shown');
  assert.equal(rows('*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b\n'), 0);
  assert.equal(rows(`${HUNK}--- a/a.ts\n+++ b/a.ts\n${HUNK}`), 0, 'only what opens the block');
  assert.equal(rows('--- a/a.ts', true), 1, 'still being written');
  assert.equal(rows('-- a comment\n', false), 0);
});

test('a folded diff counts its lines without the head, and its button says how many more there are', t => {
  const made = () => ({ attributes: {}, setAttribute(name, value) { this.attributes[name] = value; } });
  stubGlobals(t, { document: { createElement: made } });
  const long = (source, named) => {
    const classes = new Set(), pre = { textContent: source, classList: { contains: () => false } };
    const frame = { more: null, append(more) { this.more = more; }, parentElement: null,
      querySelector: selector => selector === ':scope > pre' ? pre : /is-file/.test(selector) ? named || null : frame.more,
      classList: { contains: name => classes.has(name), add: name => classes.add(name), toggle: (name, on) => on ? classes.add(name) : classes.delete(name) } };
    foldCode({ querySelectorAll: () => [frame] }, new Set(), false, words);
    return frame.more?.textContent;
  };
  const diff = rows => `--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n${'+a\n'.repeat(rows - 1)}`;
  assert.deepEqual([long(diff(12), {}), long(diff(13), {}), long(diff(12))], [undefined, '5 more', '6 more']);
});

test('a folded block shows eight whole lines and still scrolls sideways; its button is a line as high as a control with a focus ring inside the block', () => {
  const css = readCss('src/features/reading/code-frame.css');
  assertRule(css, '.reading-code.is-folded > pre > code', { 'max-height': '8lh', 'overflow-y': 'clip' });
  assert.equal(css.rule('.reading-code.is-folded > pre'), undefined, 'the scroller itself is not cut');
  assertRule(css, '.reading-code.has-head > pre > code', { display: 'block', 'margin-top': 'calc(var(--code-head) * -1lh)' }, 'the head stands over the edge');
  assertRule(css, '.reading-code.has-head.is-folded > pre > code', { 'max-height': 'calc((8 + var(--code-head)) * 1lh)' }, 'the eight are counted after it');
  assertRule(css, '.reading-code > [data-code-more]', { height: 'var(--h-control)', width: '100%' });
  assertRule(css, '.reading-code > [data-code-more]:focus-visible', { outline: '2px solid var(--focus-ring)', 'outline-offset': '-2px' });
  assert.deepEqual(css.blocks.filter(({ selector }) => selector.includes(':has(')), []);
});
