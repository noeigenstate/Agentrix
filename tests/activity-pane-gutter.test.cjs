// The side panel's words stand 24px from both of its edges, with a scroll bar or without, and its menu button ends on their right line.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss } = require('./helpers/css-rules.cjs');

const pane = readCss('src/features/agents/activity-pane.css'), work = readCss('src/features/agents/team-work.css'), column = readCss('src/features/agents/team-column.css');
const workspace = readCss('src/features/workspace/workspace.css');
const GUTTER = 24, BAR = parseFloat(readCss('src/shared/styles/styles.css').rule('::-webkit-scrollbar').width);
const SPACE = { 2: 8, 4: 16 }, px = value => value.replace(/calc\(-1 \* (var\([^)]*\))\)/g, '-$1').replace(/var\(--space-(\d)\)/g, (_, step) => SPACE[step]).split(' ').map(parseFloat);

test('both sides of the panel have the same gap, and a scroll bar stands inside it', () => {
  assert.deepEqual(px(pane.rule('.activity-pane').padding), [8, GUTTER]);
  const list = column.rule('.team-pane-list'), [, outRight, , outLeft] = px(list.margin), [, right] = px(list.padding);
  assert.equal(list.overflow, 'hidden scroll', 'the bar has its place before it is needed');
  assert.deepEqual([outRight, right + BAR, outLeft + px(work.rule('.team-work-part')['margin-left'])[0]], [-GUTTER, GUTTER, 0], 'only the list scrolls');
  // A row's hover fill goes past its words at both sides alike, in the list and in the last line.
  const rows = ':is(.team-fold, .team-person, .team-foot)', [, out] = px(work.rule(rows).margin), [, within] = px(work.rule(rows).padding);
  assert.equal(out + within, 0);
});

test('the settings beside it keep the same gaps', () => {
  const [, side] = px(column.rule('.team-settings').padding), [, , , out] = px(column.rule('.team-pane-list').margin);
  assert.deepEqual([side, out + px(column.rule('.team-settings > .team-pane-list')['padding-left'])[0]], [GUTTER, 0]);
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
