// The top of the left column: the Researcher's conversation, the folder button, the tabs, the questions under them, and the foot.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { explorerView } = require('./helpers/explorer-view.cjs');

const elements = nodes => require('./helpers/renderer-fixtures.cjs').elements(nodes ?? null);

test('the conversation’s row stands only where there is one, says when it is shown, and the foot stands under every tab', t => {
  const { render } = explorerView(t), talked = [], find = (nodes, name) => nodes.find(node => `${node.props.className}`.includes(name));
  const one = render({}); assert.deepEqual([find(one, 'column-talk'), find(one, 'explorer-foot')], [undefined, undefined]);
  const draw = shown => render({ talk: { shown, open: () => talked.push(shown) }, foot: 'manager' });
  assert.deepEqual([true, false].map(shown => find(draw(shown), 'column-talk').props['aria-current']), [true, undefined]);
  find(draw(false), 'column-talk').props.onClick(); assert.deepEqual(talked, [false]);
  for (const tab of ['资源管理器', 'Git 历史', 'Agent']) {
    draw(true).find(node => node.props['aria-label'] === tab).props.onClick();
    assert.equal(find(draw(true), 'explorer-foot').props.children, 'manager', tab);
  }
});

test('the questions stand under the tabs, over the content of every tab, and are told when Files or Git is the one open', t => {
  const { render } = explorerView(t), draw = () => render({ questions: 'questions' });
  for (const [tab, behind] of [['Agent', false], ['资源管理器', true], ['Git 历史', true]]) {
    draw().find(node => node.props['aria-label'] === tab).props.onClick();
    const nodes = draw(), at = nodes.findIndex(node => node.props.children === 'questions'), place = name => nodes.findIndex(node => node.props.className === name);
    assert.equal(nodes[at].props.value, behind, tab);
    assert.ok(place('explorer-bar') < at && at < place('file-tree') && at < place('explorer-agent'), tab);
  }
});

test('the folder button ends the first line: the conversation’s row, or the tabs with one lead; no project is named there', t => {
  const { render } = explorerView(t);
  const inside = (nodes, name) => elements(nodes.find(node => node.props.className === name)?.props.children).some(node => `${node.props.className}`.includes('explorer-folder'));
  const two = render({ talk: { shown: true, open() {} } }), one = render({});
  assert.deepEqual([inside(two, 'column-top'), inside(two, 'explorer-tabs-line')], [true, false]);
  assert.deepEqual([inside(one, 'column-top'), inside(one, 'explorer-tabs-line')], [false, true]);
  for (const nodes of [two, one]) assert.equal(nodes.some(node => node.type === 'h2' || node.props.children === 'Fixture'), false);
});

test('the column is 344px wide from 1440px of window and 300px below; the tabs are equal parts over one line, the open one marked on it, and cut no word', () => {
  const files = readCss('src/features/files/files.css'), head = readCss('src/features/files/column-head.css');
  assertRule(files, '.focus-sidebar', { width: '344px', flex: 'none' });
  assert.deepEqual(files.rule('.focus-sidebar', '@media (width < 1440px)'), { width: '300px' });
  assertRule(files, '.explorer-tabs', { padding: 'var(--space-1)', flex: '1 1 100%' });
  assertRule(files, '.explorer-tabs button', { flex: '1 1 0', 'white-space': 'nowrap' });
  assertRule(files, '.explorer-tabs button[aria-pressed="true"]', { background: 'transparent', 'font-weight': 'var(--fw-strong)' });
  assertRule(files, '.explorer-tabs button[aria-pressed="true"]::after', { height: '2px', background: 'var(--accent-text)' });
  assert.deepEqual(head.declarations.filter(({ value }) => /#[0-9a-f]{3}|rgb/i.test(value)), [], 'only the theme’s colours');
  assertRule(head, '.explorer-foot', { flex: 'none' });
});
