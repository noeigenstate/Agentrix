// What a piece of a reply being written costs to paint, and what an opened card shows at once.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const STANDS = { dompurify: { __esModule: true, default: () => ({}) }, './useLongMarkdown': {}, './markdown-escape': {}, './i18n': { t: text => text }, './PathText': {},
  './reading-paths': { FILE_POSITION: /^$/ }, './themes.ts': {}, './markdown-diagram.ts': {}, './code-paint.ts': {}, './reply-lead.ts': {} };

// One project's reply: small in the overview, covered by another project, or opened. show() is the commit that changes it, told to who watches.
function project(t, place) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const clock = Date.now, slot = { style: {} }, shell = {}, scroller = {};
  t.mock.method(performance, 'now', () => clock());
  let told = null, drawn = 0;
  stubGlobals(t, { window: {}, requestAnimationFrame: () => 1, cancelAnimationFrame: () => {}, IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    MutationObserver: class { constructor(run) { told = run; } observe() {} disconnect() { told = null; } } });
  const set = next => { place = next; slot.style.display = next === 'covered' ? 'none' : ''; };
  const closest = name => ({ '.reading-scroll': scroller, '.project-slot': slot, '.app-shell': shell, '.focus-mode': place === 'small' ? null : shell,
    '.app-shell:not(.focus-mode) .project-slot': place === 'small' ? slot : null })[name];
  scroller.closest = closest; set(place);
  const view = hookHarness('src/features/reading/Markdown.tsx', { ...STANDS, './card-turns.ts': require('../src/features/reading/card-turns.ts') }, {}, () => { drawn++; });
  stubGlobals(t, {}, () => view.dispose());
  const box = { current: { closest } };
  return { write: (text, growing = true) => view.render('usePaced', text, growing, box).result, pass: ms => t.mock.timers.tick(ms), watched: () => !!told,
    show(next) { const { display } = slot.style; drawn = 0; set(next); told?.([{ target: slot, attributeName: 'style', oldValue: display ? 'display: none;' : '' }]); return drawn; } };
}

test('a card opened without a click draws the words held back for it with the commit that brings them, and then keeps its pace', t => {
  const { write, pass, show } = project(t, 'small');
  write('a'); write('ab'); pass(10);
  assert.equal(show('opened'), 1, 'what waited for its turn, before a frame');
  assert.equal(write('ab'), 'ab');
  assert.equal(write('abc'), 'abc', 'and what the store still held');
  assert.equal(write('abcd'), 'abc'); pass(100); assert.equal(write('abcd'), 'abcd');
});

test('a card whose first words are all it was told of yet draws the next at once when opened', t => {
  const { write, show } = project(t, 'small');
  write('a'); show('opened');
  assert.equal(write('ab'), 'ab');
});

test('a project opened straight from behind another draws what it has at once; behind it, it keeps its pace, and its end leaves nothing watched', t => {
  const { write, pass, show, watched } = project(t, 'covered');
  write('a'); assert.equal(write('ab'), 'a');
  pass(100); assert.equal(write('ab'), 'ab');
  assert.equal(write('abc'), 'ab');
  assert.equal(show('opened'), 1); assert.equal(write('abc'), 'abc');
  assert.equal(write('abc.', false), 'abc.'); assert.equal(watched(), false);
});

test('the colored words of a code block are a piece of their own to paint, without a graphics layer', () => {
  const sheet = readCss('src/features/reading/code-paint.css'), rule = '.reading-code pre > code';
  assertRule(sheet, rule, { isolation: 'isolate' });
  assert.deepEqual(Object.keys(sheet.rule(rule)), ['isolation']);
});
