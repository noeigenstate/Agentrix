// The path in the title bar: all projects, the open one with the list that leads to the others, and the way back from the overview.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { appView } = require('./helpers/app-view.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {}, settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const line = (id, state = 'idle', word = '', asks) => ({ id, name: `Project ${id}`, state, word, asks });
const text = node => [node.props.children].flat(Infinity).map(part => part?.props ? text(part) : typeof part === 'string' || typeof part === 'number' ? part : '').join('');
const LINES = [line('p', 'working', '正在处理'), line('q', 'decide', '待回答', 'question'), line('r')];

// The path with its parts drawn: the name and its list are components of their own.
function path(t, props) {
  const went = [], listeners = {}, rows = LINES.map(({ id }) => ({ id, focus() { document.activeElement = this; } }));
  const button = { name: 'button', isConnected: true, getBoundingClientRect: () => ({ left: 200 }), closest: () => ({ getBoundingClientRect: () => ({ bottom: 40 }) }), contains: () => false,
    focus() { document.activeElement = this; } };
  const menu = { contains: node => rows.includes(node), querySelector: () => rows[0], querySelectorAll: () => rows };
  const on = (type, run) => { listeners[type] = run; }, jsx = require('react/jsx-runtime');
  const held = make => (type, given, key) => { if (given.role === 'menu') given.ref.current = menu;
    if (given.className === 'project-path-name') given.ref.current = button; return make(type, given, key); };
  const view = hookHarness('src/features/titlebar/ProjectPath.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => noop }), 'react-dom': { createPortal: node => node },
    './shortcuts': { shortcut: () => 'Ctrl+G' }, './i18n': { t: (words, values = {}) => words.replace(/\{(\w+)\}/g, (_, key) => values[key]) },
    'react/jsx-runtime': { ...jsx, jsx: held(jsx.jsx), jsxs: held(jsx.jsxs) } });
  const off = type => { delete listeners[type]; };
  stubGlobals(t, { document: { body: {}, activeElement: null, addEventListener: on, removeEventListener: off }, addEventListener: on, removeEventListener: noop }, () => view.dispose());
  const all = { projects: LINES, openId: 'p', backTo: null, onAll: () => went.push('all'), onOpen: id => went.push(id), ...props };
  const nav = () => elements(view.render('ProjectPath', all).result);
  const name = open => elements(view.render('ProjectName', { open, projects: LINES, onOpen: all.onOpen }).result).flatMap(node => node.type.name === 'Row' ? elements(node.type(node.props)) : [node]);
  return { went, listeners, rows, button, nav, name };
}

test('with a project open all projects lead to the overview; in the overview only the project open last is offered, if it is still there', t => {
  const named = nodes => nodes.filter(node => node.type === 'button').map(node => [node.props['data-nav'], text(node), node.props['aria-current']]);
  const open = path(t);
  assert.deepEqual(named(open.nav()), [['all', '全部项目3', undefined]]);
  open.nav().find(node => node.props['data-nav'] === 'all').props.onClick(); assert.deepEqual(open.went, ['all']);
  const back = path(t, { openId: null, backTo: 'q' });
  assert.deepEqual(named(back.nav()), [['all', '全部项目3', 'page'], ['back', '回到 Project q', undefined]]);
  back.nav().find(node => node.props['data-nav'] === 'back').props.onClick(); assert.deepEqual(back.went, ['q']);
  for (const backTo of [null, 'gone']) assert.equal(named(path(t, { openId: null, backTo }).nav()).length, 1, `${backTo}`);
});

test('the name opens the list of every project in its order with its state; the open one is ticked, and a choice closes the list before it goes', t => {
  const { went, name, rows, button } = path(t), draw = () => name(LINES[0]), items = () => draw().filter(node => node.props.role === 'menuitemradio');
  const trigger = () => draw().find(node => node.props.className === 'project-path-name').props;
  assert.deepEqual([trigger()['aria-haspopup'], trigger()['aria-expanded'], items().length], ['menu', false, 0]);
  trigger().onClick();
  assert.deepEqual(items().map(item => [text(item), item.props['aria-checked']]), [['Project p当前', true], ['Project q待回答', false], ['Project r', false]]);
  const list = draw().find(node => node.props.role === 'menu').props;
  assert.deepEqual([list['aria-label'], list.style, trigger()['aria-expanded'], document.activeElement], ['切换项目', { '--at': '200px', top: 44 }, true, rows[0]]);
  items()[1].props.onClick(); assert.deepEqual([went.splice(0), items().length, document.activeElement], [['q'], 0, button]);
  trigger().onClick(); items()[0].props.onClick(); assert.deepEqual([went, items().length], [[], 0], 'the open one only closes the list');
});

test('the list goes by the arrows, Home and End; Esc and Tab close it back to the name, and a press outside, a resize or another project closes it too', t => {
  const { name, rows, button, listeners } = path(t), draw = (open = LINES[0]) => name(open), list = open => draw(open).find(node => node.props.role === 'menu')?.props;
  const show = () => { draw().find(node => node.props.className === 'project-path-name').props.onClick(); return list(); };
  const press = key => { const event = { key, taken: 0, stopped: 0, currentTarget: { querySelectorAll: () => rows }, preventDefault() { event.taken++; }, stopPropagation() { event.stopped++; } };
    list().onKeyDown(event); return event; };
  show();
  for (const [key, at] of [['ArrowDown', 1], ['End', 2], ['ArrowDown', 0], ['ArrowUp', 2], ['Home', 0]]) { press(key); assert.equal(document.activeElement, rows[at], key); }
  assert.equal(press('a').taken, 0);
  assert.equal(press('Escape').stopped, 1, 'the key goes no further'); assert.deepEqual([list(), document.activeElement], [undefined, button]);
  show(); assert.equal(press('Tab').taken, 0, 'Tab goes on from the name'); assert.equal(list(), undefined);
  show(); listeners.pointerdown({ target: rows[1] }); assert.ok(list()); listeners.pointerdown({ target: {} }); assert.equal(list(), undefined);
  show(); listeners.resize(); assert.equal(list(), undefined);
  show(); list().onBlur({ relatedTarget: button }); assert.ok(list()); list().onBlur({ relatedTarget: {} }); assert.equal(list(), undefined);
  show(); list(LINES[1]); assert.equal(list(LINES[1]), undefined, 'a shortcut went to another project');
});

test('a line says a wait in the shared words, and nothing of a project at rest', () => {
  const { projectLine } = require('../src/features/titlebar/project-line.ts'), pane = more => ({ id: 't', cliActive: true, codexActivity: 'working', ...more });
  const said = (terminal, asking = '') => {
    const { state, asks, word } = projectLine({ id: 'p', name: 'P', unread: 0, error: null, terminals: [pane(terminal)] }, asking); return [state, asks, word]; };
  assert.deepEqual(said({ needsInput: '' }, 't'), ['decide', 'question', '待回答']);
  assert.deepEqual(said({ needsInput: '' }), ['decide', 'permission', '待批准']);
  assert.deepEqual(said({ cliActive: false }), ['idle', undefined, '']);
});

// The window with projects p and q, p open. sessions: what the window holds of them.
async function shell(t, sessions = new Map(), terminals = []) {
  const ProjectPath = () => null, named = id => ({ id, name: id, terminals }), push = {}, focus = { id: 'p' };
  const state = ids => ({ projects: ids.map(named), settings: {} });
  const app = appView(t, { project: named('p'), 'react-dom': { flushSync: run => run() }, './ProjectPath': { ProjectPath },
    './native-store.ts': { useNativeValue: select => select(sessions) }, bridge: { onState: fn => { push.state = fn; fn(state(['p', 'q'])); return noop; } },
    './useProjectFocusMotion': { useProjectFocusMotion: () => ({ focusedId: focus.id, focus: id => { focus.id = id; } }) } });
  await settle();
  const find = wanted => {
    const nodes = app.render(); nodes.find(node => node.props.className === 'workspace-layout').props.ref.current = { ownerDocument: { querySelector: () => null } }; return nodes.find(wanted)?.props; };
  const given = () => find(node => node.type === ProjectPath), file = () => find(node => node.props?.registerGuard);
  const step = async run => { run(); await settle(); return [focus.id, file()?.filePath]; };
  return { given, file, step, has: ids => push.state(state(ids)), open: path => find(node => node.type === app.AgentSidebar).children({}).props.onSelectFile(path) };
}

test('the path goes to a project as it was left and asks about unsaved text first, and its lines stay the same while they read the same', async t => {
  const { given, file, step, has, open } = await shell(t), { projects } = given();
  assert.deepEqual(projects.map(({ id, word }) => [id, word]), [['p', ''], ['q', '']]);
  has(['p', 'q']); assert.equal(given().projects, projects);
  await step(() => open('a.txt'));
  assert.deepEqual(await step(() => given().onOpen('q')), ['q', undefined]);
  assert.deepEqual(await step(() => given().onOpen('p')), ['p', 'a.txt']);
  file().registerGuard(async () => false);
  assert.deepEqual(await step(() => given().onOpen('q')), ['p', 'a.txt'], 'the owner keeps the text');
  assert.deepEqual(await step(() => given().onAll()), ['p', 'a.txt']);
});

test('a question a session asks reads as one in the list, a request to allow something as that', async t => {
  const held = [{ id: 't', cliActive: true, codexActivity: 'working', needsInput: '' }], words = async kind =>
    (await shell(t, new Map([['t', { model: { requests: [{ kind }] } }]]), held)).given().projects.map(({ word }) => word);
  assert.deepEqual([await words('question'), await words('command')], [['待回答', '待回答'], ['待批准', '待批准']]);
});

test('the overview leads back to the project open last', async t => {
  const { given, step } = await shell(t);
  assert.equal(given().backTo, null);
  await step(() => given().onOpen('q')); await step(() => given().onAll());
  assert.deepEqual([given().openId, given().backTo], [null, 'q']);
  assert.deepEqual(await step(() => given().onOpen(given().backTo)), ['q', undefined]);
});

test('a long name is cut, the list hangs fixed over the page inside the window, and on macOS the path starts right of the window buttons', () => {
  const css = readCss('src/features/titlebar/project-path.css'), styles = readCss('src/shared/styles/styles.css');
  assertRule(css, ':is(.project-path-name, [data-nav="back"]) > span', { overflow: 'hidden', 'text-overflow': 'ellipsis' });
  assertRule(css, '.dropdown.project-path-menu', { position: 'fixed', 'z-index': '500', 'overflow-y': 'auto' });
  assert.deepEqual(css.declarations.filter(({ value }) => /#[0-9a-f]{3}|rgb/i.test(value)), [], 'only the theme’s colours');
  assertRule(styles, ':root[data-platform="darwin"] .home-nav', { 'margin-left': '84px' });
});

test('a name is told once: its tooltip comes with the pointer, and only where the name is cut', t => {
  const { nav, name } = path(t, { openId: null, backTo: 'q' });
  name(LINES[0]).find(node => node.props.className === 'project-path-name').props.onClick();
  const buttons = [...name(LINES[0]), ...nav().filter(node => node.props['data-nav'] === 'back')].filter(node => node.type === 'button');
  assert.equal(buttons.length, 5);
  for (const button of buttons) {
    assert.equal(button.props.title, undefined);
    const words = elements(button.props.children).find(node => node.type === 'span'), tip = scrollWidth => {
      const currentTarget = { scrollWidth, clientWidth: 100, textContent: 'Name', title: 'old' }; words.props.onPointerEnter({ currentTarget }); return currentTarget.title; };
    assert.deepEqual([tip(100), tip(101)], ['', 'Name']);
  }
});
