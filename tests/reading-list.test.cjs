const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

// markLists of Markdown.tsx on lists given as their start and how many items they have.
function marked(t, lists) {
  stubGlobals(t, { window: {} });
  const { markLists } = rendererLoader({ dompurify: { __esModule: true, default: () => ({}) },
    './markdown-escape': {}, './useLongMarkdown': { QUICK: 0 }, './reading-paths': { FILE_POSITION: /^$/ }, './PathText': {},
    './i18n': {}, './themes.ts': {}, './markdown-diagram.ts': {}, './code-paint.ts': {}, './reply-lead.ts': {} })('src/features/reading/Markdown.tsx');
  const nodes = lists.map(([start, count]) => ({ className: '', digits: undefined, childElementCount: count, getAttribute: () => start,
    classList: { add(name) { nodes.find(one => one.classList === this).className = name; } },
    style: { setProperty(name, value) { nodes.find(one => one.style === this).digits = [name, value]; } } }));
  markLists({ querySelectorAll: () => nodes });
  return nodes.map(({ className, digits }) => [className, digits]);
}

test('an ordered list whose last number has three digits or more makes room for them; a shorter one keeps its place', t => {
  const wide = digits => ['is-wide', ['--digits', String(digits)]], plain = ['', undefined];
  assert.deepEqual(marked(t, [[null, 99], [null, 100], ['100', 1], ['98', 2], ['99', 2], ['2024', 1], ['0', 100]]), [plain, wide(3), wide(3), plain, wide(3), wide(4), plain]);
  assertRule(readCss('src/features/reading/reading.css'), '.reading-markdown ol.is-wide', { 'padding-left': 'calc(var(--digits) * 1ch + .7em)' });
});
