// The conversation's finer look: a code block's quiet head, columns of numbers, the quote's mark, one rhythm between messages, new paragraphs of a
// reply being written, and the fade above the message box.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const reading = readCss('src/features/reading/reading.css'), frame = readCss('src/features/reading/code-frame.css');
const tokens = readCss('src/shared/styles/themes.css').rule(':root');
function markdown(t, globals = {}) {
  stubGlobals(t, { window: {}, ...globals });
  return rendererLoader({ dompurify: { __esModule: true, default: () => ({}) }, './markdown-escape': {}, './useLongMarkdown': { QUICK: 0 },
    './reading-paths': { FILE_POSITION: /^$/ }, './PathText': {}, './i18n': {}, './markdown-diagram.ts': {}, './code-paint.ts': {},
    './reply-lead.ts': {} })('src/features/reading/Markdown.tsx');
}

test('a code block stands on a ground lighter than a name’s in the words, under one quiet head with a hairline; a drawn diagram takes no head', () => {
  const share = value => Number(/var\(--text-1\) (\d+)%/.exec(value)[1]);
  assert.ok(share(reading.rule('.reading-code').background) < share(reading.rule('.reading-markdown')['--quiet-ground']));
  assertRule(reading, '.reading-code-bar', { color: 'var(--code-comment)' });
  assertRule(reading, '.reading-code-bar button', { color: 'inherit', height: 'var(--h-control)' });
  assertRule(reading, '.reading-code-bar button:hover', { color: 'var(--text-1)' });
  assertRule(frame, '.reading-code:not(.is-diagram:not(.is-source)) > .reading-code-bar', { 'margin-bottom': 'var(--space-2)', 'border-bottom': '1px solid var(--hairline)' });
});

test('a column of numbers ends on one edge with its head, unless the table says how it stands', () => {
  assertRule(reading, '.reading-markdown :is(th, td).is-number:not([align])', { 'text-align': 'right' });
  assertRule(reading, '.reading-markdown td:is([align="right"], .is-number)', { 'white-space': 'nowrap' });
});

test('a quote’s mark is as high as its words and shows on every surface; a callout has none', () => {
  assertRule(reading, '.reading-markdown blockquote', { position: 'relative', 'border-left': '2px solid transparent' });
  assertRule(reading, '.reading-markdown blockquote:not(.reading-alert)::before', { top: '.2lh', bottom: '.2lh', left: '-2px', width: '2px' });
});

test('earlier conversations keep the space the current one has between its messages', () => {
  const room = readCss('src/features/room/room.css');
  assertRule(room, '.room-history', { gap: 'var(--step-space)' });
  assertRule(room, '.room-history.has-history', { 'margin-bottom': 'var(--step-space)' });
});

test('the fade above the message box is as high as the space under the last words, so it covers none of them at the end', () => {
  assert.match(reading.rule('.reading-scroll-area::before').background, /calc\(var\(--reading-foot\) - var\(--space-1\)\) no-repeat,\s+linear-gradient\(var\(--reading-surface\) 0 0\) bottom \/ 100% var\(--space-1\)/);
  assert.match(reading.rule('.reading-scroll').padding, /^14px calc\(var\(--reading-pad-right\) - var\(--reading-rim\)\) var\(--reading-foot\) /);
  assert.deepEqual(['.reading-view', '.focus-mode .reading-view'].map(view => reading.rule(view)['--reading-foot']), ['var(--space-3)', 'var(--space-6)']);
  const onScroll = pattern => reading.declarations.filter(({ selector, property }) => /\.reading-scroll(?:-area::before)?$/.test(selector) && pattern.test(property));
  assert.deepEqual(onScroll(/^padding-bottom$/), [], 'no layout sets another space under the words');
  assert.deepEqual(onScroll(/^(?:mask|filter|backdrop-filter)/), [], 'nothing over the scroller is drawn again as it moves');
});

test('numbers with a sign, a currency or a short unit make a column of numbers; words, versions, dates and dashes alone do not', t => {
  const { isNumbers } = markdown(t);
  for (const cells of [['1,284', '96'], ['18.4', '—', ''], ['11.2%', '+3%', '−4%'], ['120 ms', '7s', '3 个'], ['$12.50', '¥8']]) assert.equal(isNumbers(cells), true, cells.join());
  for (const cells of [['12', '很多'], ['1.7.2'], ['2026-12-01'], ['—', ''], [], ['3 个文件']]) assert.equal(isNumbers(cells), false, cells.join());
});

test('only a paragraph that joins a reply on the page fades in, by opacity alone, and not with motion off', t => {
  // A view 200 high and blocks 100 high, told of as the frame that lays them out reports them, `late` ms after they came.
  let now = 0, late = 0, top = 0;
  const root = { dataset: { motion: 'smooth' } }, played = [];
  const block = (name, index) => ({ animate: (frames, timing) => played.push([name, frames, timing]), getBoundingClientRect: () => ({ top: index * 100 - top, bottom: index * 100 + 100 - top }) });
  const { fadeIn, FADE } = markdown(t, { document: { documentElement: root }, matchMedia: () => ({ matches: true }), performance: { now: () => now },
    ResizeObserver: class { constructor(run) { this.run = run; } observe() { now += late; this.run(); } disconnect() {} } });
  const reply = (...names) => ({ childElementCount: names.length, children: names.map(block), closest: () => ({ getBoundingClientRect: () => ({ top: 0, bottom: 200 }) }) });
  fadeIn(reply('a', 'b'), 0); fadeIn(reply('a', 'b'), 2);
  assert.deepEqual(played, [], 'neither a reply’s first words (its turn enters) nor words that grow');
  fadeIn(reply('a', 'b', 'c', 'd'), 2);
  assert.deepEqual(played, [], 'blocks below the view of a reader who has scrolled up');
  top = 100; late = 500; fadeIn(reply('a', 'b', 'c'), 2); late = 0;
  assert.deepEqual(played, [], 'a card shown again plays nothing that came while it was hidden');
  fadeIn(reply('a', 'b', 'c', 'd'), 2);
  assert.deepEqual(played.splice(0), [['c', [{ opacity: 0 }, { opacity: 1 }], FADE]]);
  for (const motion of ['off', 'system']) { root.dataset.motion = motion; fadeIn(reply('a', 'b'), 1); }
  assert.deepEqual(played, [], 'off, and the system asking for less motion');
  assert.deepEqual([`${FADE.duration}ms`, FADE.easing], [tokens['--motion-enter'], tokens['--ease-out']]);
});

test('a question keeps its words off its edges, and a focus ring at the edge of the conversation is whole', () => {
  assertRule(reading, '.reading-choice', { padding: '12px 16px' });
  assertRule(reading, '.reading-scroll', { 'scroll-padding': 'var(--space-1)' });
  assertRule(readCss('src/features/native-session/native-session.css'), '.native-ask .reading-question-input', { 'margin-top': '4px', 'padding-inline': '0' });
});
