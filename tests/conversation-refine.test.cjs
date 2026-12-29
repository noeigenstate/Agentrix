// The conversation's edges, headings, small buttons and drawn frames: one right edge, headings no smaller than the words, and a click area of 32px.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const [reading, flow, lead, quote, marks, frame, cards] = ['reading', 'reading-flow', 'reply-lead', 'reading-quote', 'reading-marks', 'code-frame', 'file-cards']
  .map(name => readCss(`src/features/reading/${name}.css`));
const [report, live] = ['room-report', 'room-live'].map(name => readCss(`src/features/room/${name}.css`)), tokens = readCss('src/shared/styles/themes.css').rule(':root');
const SCOPE = '@scope (.reading-assistant) to (.file-cards)', HEADINGS = '.reading-markdown :is(h1, h2, h3, h4, h5, h6)';
const scaled = size => `calc(var(${size}) * var(--reading-text))`;

test('replies, what they wrote, reports and quotes end on the column’s right edge; a role’s line and question start where its words do', () => {
  for (const [sheet, selector] of [[flow, '.reading-assistant'], [flow, '.reading-produced'], [report, '.room-report']]) assertRule(sheet, selector, { padding: '0 0 0 var(--turn-pad)' });
  assertRule(lead, '.reading-assistant > .reply-quote', { 'max-width': '100%', margin: '0' });
  assertRule(quote, '.reading-quote', { 'box-sizing': 'border-box', 'max-width': 'calc(100% - var(--reading-edge-left) - var(--reading-edge-right))' });
  const edge = 'max(0px, var(--reading-inset) - var(--step-lead))';
  assertRule(live, '.reading-step-body > .room-question', { 'margin-left': edge });
  assert.equal(live.rule('.reading-step-body > .room-run-line')['margin-left'], `calc(${edge} - ${live.rule('.room-run-line').padding.split(' ')[1]})`, 'its hover ground reaches out, its dot stands on the edge');
});

test('members stand on a row of their own over the words, but beside them in a low card', () => {
  assertRule(reading, '.reading-composer', { display: 'grid', 'grid-template': 'minmax(0, auto) minmax(32px, 1fr) / minmax(0, 1fr)', 'min-height': 'var(--h-input)' });
  for (const part of ['textarea', '.icon-button']) assertRule(reading, `.reading-composer > ${part}`, { 'grid-row': '2' });
  assertRule(reading, '.reading-composer > .reading-mention-targets', { 'grid-area': '1 / 1', 'overflow-y': 'auto' });
  assert.equal(reading.rule('.reading-composer', '@container project-slot (max-height: 300px)').display, 'flex');
});

test('a heading is as large as the words around it, in a reply and in a report; only a title that opens them is larger, and a later one has a divider', () => {
  const later = '.reading-markdown > h1:not(:first-child, hr + h1)', opening = '.reading-markdown > h1:first-child';
  assert.deepEqual([reading.rule(HEADINGS, SCOPE), report.rule(`.room-report-points ${HEADINGS}`)].map(rule => rule['font-size']), ['inherit', 'inherit']);
  assert.deepEqual([reading.rule(opening, SCOPE), report.rule(`.room-report-points:first-child > ${opening}`)].map(rule => rule['font-size']), [scaled('--fs-verdict'), scaled('--fs-verdict')]);
  for (const rule of [reading.rule(later, SCOPE), report.rule(`.room-report-points ${later}`)])
    assert.deepEqual(rule, { 'margin-top': 'var(--space-4)', 'padding-top': 'var(--space-4)', 'border-top': '1px solid var(--divider)' });
  assertRule(reading, '.reading-markdown :is(h2, h3, h4) + table', { 'margin-top': '0' });
  assertRule(frame, '.reading-code > [data-code-more]', { 'border-top': '1px solid var(--hairline)' });
});

test('a branch of the tool tree meets its step’s first line, and a failed step has no ground or inset of its own', () => {
  assertRule(flow, '.reading-tools-tree li::before', { top: 'var(--line-middle)' });
  assertRule(flow, '.reading-tools-tree li:last-child::after', { bottom: 'auto', height: 'calc(var(--line-middle) + 2px)' });
  assert.equal(flow.rule('.reading-tools-tree li.is-failed'), undefined);
});

test('a question’s line is straight and its other buttons stand a step over the card; file tags do so over the conversation', () => {
  const card = reading.rule('.reading-choice');
  assert.equal(card['box-shadow'], 'var(--raised)');
  assert.match(card.background, /^linear-gradient\(var\(--choice-accent\) 0 0\) 0 50% \/ 2px .* local, var\(--bg-input\) local$/);
  assertRule(reading, '.reading-choice .button:not(.primary, :disabled)', { background: 'var(--bg-hover)' });
  assertRule(cards, '.file-cards.is-compact .file-card.is-link .file-card-name', { background: 'var(--bg-input)' });
  assertRule(marks, '.reading-code.is-diagram:not(.is-source)', { border: '1px solid var(--hairline)' });
});

test('every small button takes a click within 32px; a wide table, formula or diagram fades over 32px', () => {
  for (const button of ['.reading-view .text-button', '.conversation-feed .text-button', '.reading-mention-target > button', '.reading-user-image-remove', '.reading-generated-toggle', '.room-who', '.room-wake-open',
    '.reading-code.is-diagram .reading-code-bar > button']) assertRule(reading, `${button}::after`, { position: 'absolute', width: 'max(100%, var(--h-control))', height: 'max(100%, var(--h-control))' });
  assertRule(live, '.room-who', { overflow: 'clip' });
  assert.match(reading.rule('.reading-markdown .reading-math-display')['container-type'], /scroll-state/);
  for (const wide of ['.reading-markdown table', '.reading-markdown .reading-math-display', '.reading-diagram'])
    assert.equal(reading.rule(`${wide}::after`, '@container scroll-state((scrollable: right) and (not (scrollable: left)))').width, '32px');
});

test('the send button reads at 4.5:1, ready or off', () => {
  const light = hex => hex.slice(1).match(/../g).map(part => parseInt(part, 16) / 255).map(part => part <= .04045 ? part / 12.92 : ((part + .055) / 1.055) ** 2.4)
    .reduce((sum, part, at) => sum + part * [.2126, .7152, .0722][at], 0);
  const value = name => tokens[/^var\((.+)\)$/.exec(name)?.[1]] ?? name;
  for (const selector of ['.reading-composer .reading-send', '.reading-composer .reading-send:disabled']) {
    const { color, background } = reading.rule(selector), [low, high] = [color, background].map(name => light(value(name))).sort((a, b) => a - b);
    assert.ok((high + .05) / (low + .05) >= 4.5, `${selector}: ${((high + .05) / (low + .05)).toFixed(2)}`);
  }
});
