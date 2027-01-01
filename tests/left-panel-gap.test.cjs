// The left panel's words, round marks and right ends stand 24px from both of its edges in the title and all three tabs, with a scroll bar or without;
// a row's fill reaches 8px past them, and the bar keeps its place.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const files = readCss('src/features/files/files.css'), git = readCss('src/features/git/git.css'), team = readCss('src/features/agents/team-directory.css');
const head = readCss('src/features/files/column-head.css');
const styles = readCss('src/shared/styles/styles.css'), tokens = readCss('src/shared/styles/themes.css').rule(':root');
const GAP = 24, FILL = 8, BAR = parseFloat(styles.rule('::-webkit-scrollbar').width);
// The four sides of a margin or padding in px: "4px 10px", "calc(-1 * var(--space-2))", "calc(var(--space-1) * 2.5)".
const sides = value => {
  const parts = value.match(/calc\([^()]*\([^()]*\)[^()]*\)|\S+/g).map(part => {
    const token = /var\((--[\w-]+)\)/.exec(part)?.[1], times = /^calc\((-1) \*|\* ([\d.]+)\)$/.exec(part);
    return Number(times?.[1] ?? times?.[2] ?? 1) * parseFloat(token ? tokens[token] : part);
  });
  const [top, right = top, bottom = top, left = right] = parts;
  return { top, right, bottom, left };
};
// A box's two distances from the panel's edges inside a box that stands `at` from them.
const inside = (at, ...values) => values.map(sides).reduce((all, side) => ({ left: all.left + side.left, right: all.right + side.right }), at);
const both = size => ({ left: size, right: size });
const content = inside(both(0), files.rule('.explorer-content').padding);
const scrolled = box => ({ left: box.left, right: box.right + BAR });

test('the title, the rows under it and the Files tab stand on the 24px line, and the tabs’ bar and a file’s row reach 8px past it', () => {
  const title = files.rule('.explorer-title'), name = `0 0 0 ${head.rule('.column-switch')['margin-left']}`;
  assert.equal(inside(content, title.margin, title.padding, name, head.rule('.column-name').padding).left, GAP);
  for (const row of ['.column-waits', '.column-talk']) assert.deepEqual(inside(content, head.rule(row).margin, head.rule('.column-row').padding), both(GAP), row);
  assert.equal(inside(content, title.margin).right + (parseFloat(tokens['--h-control']) - 16) / 2, GAP, 'the folder icon');
  assert.deepEqual(inside(content, files.rule('.explorer-bar').margin, files.rule('.explorer-tabs').margin), both(GAP - FILL));
  assert.deepEqual(inside(content, files.rule('.explorer-content > .tree-error')['margin-inline'].replace(/^/, '0 ')), both(GAP));
  const tree = files.rule('.file-tree'), rows = scrolled(inside(content, tree.margin, tree.padding));
  assert.deepEqual([tree.overflow, rows], ['auto scroll', both(GAP - FILL)]);
  assert.equal(inside(rows, files.rule('.tree-row').padding).right, GAP);
  const status = files.rule('.explorer-file-status');
  assert.deepEqual(inside(content, status.margin), both(0), 'its line crosses the whole panel');
  assert.deepEqual(inside(content, status.margin, status.padding), both(GAP));
});

test('the Git tab stands on the same line, and the lines over its headings stay 8px from the panel’s edges', () => {
  const panel = git.rule('.git-panel'), rows = scrolled(inside(content, panel.margin, panel.padding)), heading = git.rule('.git-working h3');
  assert.deepEqual([panel.overflow, rows], ['auto scroll', both(GAP - FILL)]);
  for (const row of ['.git-toolbar', '.git-branch', '.git-empty', '.git-change-group summary']) assert.deepEqual(inside(rows, git.rule(row).padding), both(GAP), row);
  assert.deepEqual([inside(rows, heading.margin), inside(rows, heading.margin, heading.padding)], [both(FILL), both(GAP)]);
  // A commit's dot is drawn 6px into its graph (GitPanel.tsx); an open commit's lines go on under it.
  assert.equal(inside(rows, git.rule('.git-commit-row').padding).left + 6, GAP);
  assert.equal(sides(git.rule('.git-commit-expanded')['padding-left']).left, sides(git.rule('.git-commit-row').padding).left);
});

test('the Agent tab stands on the same line, with a team and without, and its foot’s line crosses as before', () => {
  const agent = inside(content, files.rule('.explorer-agent').padding);
  assert.deepEqual(agent, both(GAP));
  const box = inside(agent, team.rule('.team-directory').margin), list = team.rule('.team-directory-members'), foot = team.rule('.team-directory-foot');
  const cards = scrolled(inside(box, list.padding));
  assert.deepEqual([list['overflow-y'], box, cards], ['scroll', both(FILL), both(GAP - FILL)], 'the bar keeps its place, 8px in');
  assert.deepEqual(inside(cards, team.rule('.team-member-main').padding), both(GAP));
  assert.deepEqual(inside(box, foot.margin), both(0));
  assert.deepEqual(inside(box, foot.margin, foot.padding, team.rule('.team-config').padding), both(GAP));
  const alone = team.rule('.agent-team-foot');
  assert.equal(inside(agent, alone.margin.replace('auto', '0')).left, FILL);
  assert.deepEqual(inside(agent, alone.margin.replace('auto', '0'), alone.padding, team.rule('.team-config').padding), both(GAP));
  const models = team.rule('.explorer-agent :is(.activity-main > .activity-call-rows, .activity-call-groups)');
  assert.equal(agent.right + sides(models['margin-right']).right + BAR + sides(models['padding-right']).right, GAP);
});

test('the panel has room for its gaps, at both window widths', () => {
  assertRule(files, '.focus-sidebar', { width: '344px', flex: 'none' });
  assert.deepEqual(files.rule('.focus-sidebar', '@media (width < 1440px)'), { width: '300px' });
});
