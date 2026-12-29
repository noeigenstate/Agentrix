// The side panel's words stand 20px from both of its edges, with a scroll bar or without, and its menu button ends on their right line.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss } = require('./helpers/css-rules.cjs');

const pane = readCss('src/features/agents/activity-pane.css'), workspace = readCss('src/features/workspace/workspace.css');
const GUTTER = 20, BAR = parseFloat(readCss('src/shared/styles/styles.css').rule('::-webkit-scrollbar').width);
const px = value => value.split(' ').map(parseFloat);

test('both sides of the panel have the same gap, and a scroll bar stands inside it', () => {
  assert.deepEqual(px(pane.rule('.activity-pane').padding), [8, GUTTER]);
  assert.equal(parseFloat(pane.rule('.activity-pane:has(> [data-scroll="pane"])')['padding-right']) + BAR, GUTTER, 'the whole panel scrolls');
  const list = pane.rule('[data-scroll="list"] > .activity-routing-rows'), [, outRight, , outLeft] = px(list.margin), [, right, , left] = px(list.padding);
  assert.deepEqual([outRight, right + BAR, outLeft + left], [-GUTTER, GUTTER, 0], 'only the list scrolls');
});

test('the menu button’s dots end on the panel’s right text line', () => {
  const anchor = workspace.rule('.focus-mode .project-panel.has-activity .panel-menu-anchor', '@media (min-width: 1001px)');
  const [, past] = /^calc\(([\d.]+)px - var\(--panel-pad\)\)$/.exec(anchor['margin-right']);
  // The 32px button holds a 20px icon whose dots stop 3.4px short of its side.
  assert.equal(parseFloat(past) + 6 + 3.4, GUTTER);
});

test('the panel is wider by what its gaps took, so its rows keep their room', () => {
  const [, least, share, extra, most] = /^clamp\((\d+)px, (\d+)cqi \+ (\d+)px, (\d+)px\)$/.exec(workspace.rule('.project-panel')['--activity-width']).map(Number);
  assert.deepEqual([least, share, extra, most].map((size, at) => at === 1 ? size : size - 2 * GUTTER), [236, 34, -24, 316]);
});
