// The left column in the "team progress" look: tabs without a box on one hairline, a thin blue line under the chosen one, and the calm line of an empty Agent tab.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { explorerView } = require('./helpers/explorer-view.cjs');

const files = readCss('src/features/files/files.css'), team = readCss('src/features/agents/team-directory.css');
const OPEN = '.explorer-tabs button[aria-pressed="true"]';

test('the tabs have no box: one hairline runs under them and the folder button, and a thin blue line on it marks the open one', () => {
  const { background, 'border-radius': radius } = files.rule('.explorer-tabs');
  assert.deepEqual([background, radius], [undefined, undefined]);
  assertRule(files, '.explorer-tabs-line', { position: 'relative' });
  assertRule(files, '.explorer-tabs-line::after', { position: 'absolute', right: '0', bottom: 'var(--space-2)', left: '0', height: '1px', background: 'var(--hairline)' });
  assertRule(files, OPEN, { background: 'transparent', 'font-weight': 'var(--fw-strong)' });
  assertRule(files, `${OPEN}::after`, { position: 'absolute', right: '0', bottom: 'calc(-1 * var(--space-1))', left: '0', height: '2px', background: 'var(--accent-text)' });
});

test('the tabs keep their height and their parts, neither line takes a click, and no word moves as it turns strong', t => {
  assertRule(files, '.explorer-tabs', { margin: '2px 0 var(--space-2)', padding: 'var(--space-1)', flex: '1 1 100%' });
  assertRule(files, '.explorer-tabs button', { flex: '1 1 0', height: 'var(--h-control)' });
  for (const line of ['.explorer-tabs-line::after', `${OPEN}::after`]) assertRule(files, line, { 'pointer-events': 'none' });
  // Each word has the room of its strong form from the start, and stands at its left.
  assertRule(files, '.explorer-tab-word', { 'text-align': 'left' });
  assertRule(files, '.explorer-tab-word::after', { content: 'attr(data-word)', height: '0', visibility: 'hidden', 'font-weight': 'var(--fw-strong)' });
  const words = explorerView(t).render({}).filter(node => node.props.className === 'explorer-tab-word');
  assert.deepEqual(words.map(({ props }) => [props['data-word'], props.children]), [['Agent', 'Agent'], ['文件', '文件'], ['Git', 'Git']]);
});

test('the empty Agent tab’s line stands in the middle of the upper third and goes while a question stands over the tab', () => {
  assertRule(team, '.team-directory-empty', { display: 'grid', height: '100%', 'grid-template-rows': '1fr auto auto auto 3fr', 'justify-items': 'center', 'text-align': 'center' });
  assert.deepEqual(team.rule('.explorer-bar:has(> .column-questions) ~ .explorer-agent .team-directory-empty'), { display: 'none' });
});
