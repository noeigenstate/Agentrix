// The file actions of the left column beside the questions that wait there: a row of their own under the cards, over the tree; without cards as they were.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss } = require('./helpers/css-rules.cjs');
const { explorerView } = require('./helpers/explorer-view.cjs');

const css = readCss('src/features/files/files.css'), CARDS = '.explorer-bar:has(> .column-questions)';

test('the questions stand in the bar between the tabs and the file actions, so that the keyboard meets them in the order they are seen', t => {
  const { render } = explorerView(t), draw = () => render({ questions: 'questions' });
  draw().find(node => node.props['aria-label'] === '资源管理器').props.onClick();
  const [tabs, cards, tools] = draw().find(node => node.props.className === 'explorer-bar').props.children;
  assert.deepEqual([tabs.props.className, cards.props.children, tools.props.className], ['explorer-tabs-line', 'questions', 'explorer-tools']);
});

test('over cards the file actions take a row at the right and are always shown; the bar draws no box, so the cards keep their share of the column', () => {
  assert.deepEqual(css.rule(CARDS), { display: 'contents' });
  assert.equal(css.rule(`${CARDS} > .explorer-tabs-line`).flex, 'none');
  const tools = css.rule(`${CARDS} > .explorer-tools`);
  assert.partialDeepStrictEqual(tools, { '--stay': '0ms', opacity: '1', 'pointer-events': 'auto' });
  assert.doesNotMatch(tools.margin, /-1/, 'nothing is drawn over the tree or a card');
  assert.match(tools.margin, / auto$/, 'at the right');
});
