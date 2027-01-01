// The top of the left column: the project's name with the list of projects, the others that need the owner, the Researcher's conversation, the tabs and the foot.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { explorerView } = require('./helpers/explorer-view.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {}, line = (id, state = 'idle') => ({ id, name: `Project ${id}`, state });
const words = node => [node.props.children].flat(Infinity).map(part => part?.props ? words(part) : typeof part === 'string' || typeof part === 'number' ? part : '').join('');
function parts(t, document = {}) {
  const view = hookHarness('src/features/files/ProjectExplorer.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => noop }), './file-icons': {}, './entry-noise': {},
    './ExplorerFileActions': { moveInMenu: noop }, './tree-reveal.ts': {}, './GitPanel': {}, './git-status': {}, './useGitStatus': {},
    './i18n': { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]) } });
  stubGlobals(t, { document: { addEventListener: noop, removeEventListener: noop, ...document } }, () => view.dispose());
  return (name, props) => elements(view.render(name, props).result).filter(node => node.props);
}
const byRole = (nodes, role) => nodes.filter(node => node.props.role === role);

test('the list names every project with its state, ticks the open one, and a choice closes it before it goes there', t => {
  const went = [], name = { isConnected: true, focus: () => went.push('focus') }, draw = parts(t, { activeElement: name });
  const props = { id: 'p', name: 'Project p', projects: [line('p', 'working'), line('q', 'decide'), line('r')], setOpen: open => went.push(open), onOpenProject: (...to) => went.push(to) };
  const closed = draw('ProjectSwitcher', { ...props, open: false }), button = closed.find(node => node.type === 'button');
  assert.deepEqual([button.props['aria-haspopup'], button.props['aria-expanded'], words(button), byRole(closed, 'menu').length], ['menu', false, 'Project p', 0]);
  const open = draw('ProjectSwitcher', { ...props, open: true }), items = byRole(open, 'menuitemradio');
  assert.deepEqual(items.map(item => [words(item), item.props['aria-checked']]), [['Project p正在处理', true], ['Project q需要你回答', false], ['Project r', false]]);
  items[1].props.onClick(); assert.deepEqual(went.splice(0), [false, 'focus', ['q', false]]);
  items[0].props.onClick(); assert.deepEqual(went.splice(0), [false, 'focus'], 'the open one only closes the list');
  const press = key => { const event = { key, stopped: 0, preventDefault: noop, stopPropagation() { event.stopped++; } }; byRole(open, 'menu')[0].props.onKeyDown(event); return event.stopped; };
  assert.equal(press('Escape'), 1, 'the key goes no further'); assert.deepEqual(went.splice(0), [false, 'focus']);
  press('Tab'); assert.deepEqual(went.splice(0), [false, 'focus']); press('a'); assert.deepEqual(went, []);
});

test('only other projects that need the owner have a row, three at most, and the rest lead to the list', t => {
  const draw = parts(t), went = [], rows = projects => draw('WaitingProjects', { id: 'p', projects, onMore: () => went.push('list'), onOpenProject: (...to) => went.push(to) })
    .filter(node => node.type === 'button');
  assert.equal(rows([line('p', 'decide'), line('q', 'working'), line('r', 'review'), line('s', 'error')]).length, 0, 'none waits: nothing, no empty box');
  const three = rows([line('q', 'decide'), line('r', 'awaiting'), line('s', 'stuck')]);
  assert.deepEqual(three.map(words), ['Project q需要你回答', 'Project r等你确认', 'Project s卡住了']);
  const five = rows(['a', 'b', 'c', 'd', 'e'].map(id => line(id, 'decide')));
  assert.deepEqual([five.length, words(five[3])], [4, '还有 2 个项目']);
  five[0].props.onClick(); five[3].props.onClick(); assert.deepEqual(went, [['a', true], 'list'], 'a row leads to the conversation');
});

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

test('the column is 344px wide from 1440px of window and 300px below; the tabs are one bar of equal parts that cuts no word', () => {
  const files = readCss('src/features/files/files.css'), head = readCss('src/features/files/column-head.css');
  assertRule(files, '.focus-sidebar', { width: '344px', flex: 'none' });
  assert.deepEqual(files.rule('.focus-sidebar', '@media (width < 1440px)'), { width: '300px' });
  assertRule(files, '.explorer-tabs', { background: 'var(--soft)', padding: 'var(--space-1)', flex: '1 1 100%' });
  assertRule(files, '.explorer-tabs button', { flex: '1 1 0', 'white-space': 'nowrap' });
  assertRule(files, '.explorer-tabs button[aria-pressed="true"]', { background: 'var(--bg-selected)', 'font-weight': 'var(--fw-strong)' });
  assert.deepEqual(head.declarations.filter(({ value }) => /#[0-9a-f]{3}|rgb/i.test(value)), [], 'only the theme’s colours');
  assertRule(head, '.explorer-foot', { flex: 'none' });
});
