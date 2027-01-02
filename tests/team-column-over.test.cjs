// The right column over the conversation, by keyboard: nothing under it is reached while it covers it, and the focus stays with the owner.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { appView } = require('./helpers/app-view.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { assertRule, readCss } = require('./helpers/css-rules.cjs');
const columns = require('../src/features/agents/team-column.ts');

const none = () => null, fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]), icons = new Proxy({}, { get: () => none });
// An element inside what the selectors name.
const inside = (...names) => ({ closest: selector => selector.split(', ').some(one => names.includes(one)) ? {} : null, matches: () => false });
const IN_PANEL = inside('.project-panel');

function panel(t) {
  const listeners = {}, log = [], page = { layers: [], activeElement: null };
  stubGlobals(t, { window: { agentrix: {} }, document: { addEventListener: (type, run) => { listeners[type] = run; }, removeEventListener: type => { delete listeners[type]; },
    querySelectorAll: () => page.layers, get activeElement() { return page.activeElement; } } });
  const view = hookHarness('src/features/workspace/ProjectPanel.tsx', { '@phosphor-icons/react': icons, './i18n': { t: fill }, './shortcuts': { shortcut: none },
    './native-store.ts': { useNativeValue: select => select(new Map()), nativeTells: () => false, nativeShown: () => false }, './routing-store.ts': {},
    './ProjectTerminals': { ProjectTerminals: none }, './active-terminal': { useActiveTerminal: none }, './ActivityPane': { ActivityPane: none }, './SubagentChip': { SubagentChip: none },
    './voice-input': { useVoice: () => false }, './time': { relativeTime: () => '', relativeTimeChange: none }, './ProjectImageDialog': {} });
  stubGlobals(t, {}, () => { view.dispose(); columns.placeColumn(null); });
  const over = value => { columns.placeColumn({ projectId: 'p', over: value, close: () => log.push('close'), onError: none }); view.render('ColumnDismiss', { projectId: 'p' }); };
  const send = (type, target, event) => { log.length = 0; listeners[type]?.({ target, button: 0, preventDefault: none, stopPropagation: none, ...event }); return [...log]; };
  return { view, page, over, send, listeners };
}

test('the focus going by keyboard to the conversation under the column closes it; the column, its menus, the title bar and the left column do not', t => {
  const { over, send, listeners } = panel(t);
  over(false); assert.equal(listeners.focusin, undefined);
  over(true);
  assert.deepEqual(send('focusin', IN_PANEL), ['close']);
  for (const own of ['.activity-pane', '.panel-menu-anchor']) assert.deepEqual(send('focusin', inside('.project-panel', own)), [], own);
  for (const other of ['.titlebar', '.focus-sidebar', 'dialog']) assert.deepEqual(send('focusin', inside(other)), [], other);
});

test('the focus a press of the mouse moves closes nothing by itself: its click does, or closes the menu above first', t => {
  const { page, over, send } = panel(t);
  over(true);
  page.layers = [{ checkVisibility: () => true }]; send('pointerdown', IN_PANEL);
  assert.deepEqual([send('focusin', IN_PANEL), send('click', IN_PANEL)], [[], []]);
  page.layers = []; send('pointerdown', IN_PANEL);
  assert.deepEqual([send('focusin', IN_PANEL), send('click', IN_PANEL)], [[], ['close']]);
  send('pointerdown', IN_PANEL, { button: 2 }); send('keydown', IN_PANEL, { key: 'Tab' });
  assert.deepEqual(send('focusin', IN_PANEL), ['close'], 'a key after a press without a click counts again');
});

test('a click outside takes the focus off what it pressed, so that the column’s button gets it; a field keeps it', t => {
  const { page, over, send } = panel(t), lost = [];
  const pressed = (name, field) => ({ ...IN_PANEL, closest: none, matches: () => field, blur: () => lost.push(name), focus: none });
  over(true);
  for (const [name, field] of [['button', false], ['field', true]]) { page.activeElement = pressed(name, field); send('pointerdown', IN_PANEL); send('click', IN_PANEL); }
  assert.deepEqual(lost, ['button']);
});

test('closed, the column gives the focus to its button only from inside it or from nowhere; anywhere else it stays', async t => {
  let place = null;
  const body = {}, button = { focus() { document.activeElement = button; } };
  stubGlobals(t, { matchMedia: () => ({ matches: true }) });
  const app = appView(t, { project: { id: 'p', name: 'P', terminals: [{ id: 't' }] }, dom: { body, activeElement: body, querySelector: selector => selector === '.titlebar .activity-toggle' ? button : null },
    './team-column.ts': { ...columns, placeColumn: next => { place = next; } } });
  for (let round = 0; round < 20; round++) await Promise.resolve();
  const closedFrom = target => {
    app.render().find(({ type }) => type.name === 'TeamColumnButton').props.toggle(); app.render(); assert.equal(place.over, true);
    document.activeElement = target; place.close(); app.render(); assert.equal(place.over, false);
    return document.activeElement === button;
  };
  assert.deepEqual([inside('.activity-pane'), body, IN_PANEL, inside('.focus-sidebar')].map(closedFrom), [true, true, false, false]);
});

test('opened by the keyboard the column takes the focus, as the conversation stands before it in the order of Tab; by the mouse, or beside the conversation, it does not', t => {
  const view = hookHarness('src/features/agents/ActivityPane.tsx', { './i18n': { t: fill }, './TeamColumn': { TeamColumn: none }, './SeatsHost': {} });
  let keyboard = true, focused = 0;
  const toggle = { matches: selector => selector === '.activity-toggle:focus-visible' && keyboard };
  stubGlobals(t, { document: { activeElement: toggle } }, () => { view.dispose(); columns.placeColumn(null); });
  const opened = over => {
    const draw = value => { columns.placeColumn({ projectId: 'p', over: value, close: none, onError: none }); return view.render('ActivityPane', { projectId: 'p', terminal: { id: 't' } }).result; };
    draw(false).props.ref.current = { querySelector: selector => selector === 'button' ? { focus: () => { focused++; } } : null };
    focused = 0; draw(over); return focused;
  };
  assert.deepEqual([opened(true), opened(false)], [1, 0]);
  keyboard = false; assert.equal(opened(true), 0);
});

test('the project’s menu button says that it opens a menu, and whether it is open', t => {
  const { view } = panel(t), terminal = { id: 't', sessionId: null, status: 'codex', prompts: [], agentUsage: { calls: [] } };
  const project = { id: 'p', name: 'P', path: '/p', kind: 'local', unread: 0, status: 'codex', lastCompletedAt: null, error: null, terminals: [terminal] };
  const menu = () => elements(view.render('ProjectPanel', { project, index: 0, hidden: false, focused: true, activityOpen: false, onFocus: none }).result).find(node => node.props.label === 'P 的更多操作');
  const said = () => { const { type, props } = menu(), button = type(props).props; return [button['aria-label'], button['aria-haspopup'], button['aria-expanded']]; };
  assert.deepEqual(said(), ['P 的更多操作', 'menu', false]);
  menu().props.onClick(); assert.deepEqual(said(), ['P 的更多操作', 'menu', true]);
});

test('beside the column the settings end above the message box’s own top, however tall it is, and without one above the column’s end', () => {
  const css = readCss('src/features/agents/team-column.css'), beside = css.rule('.team-settings', '@container project-slot (width > 751px)');
  assert.deepEqual([beside.position, beside.bottom, beside['align-self'], beside['max-height']],
    ['fixed', 'calc(anchor(--chat-input top, calc(anchor(--team-pane bottom) + 72px)) + var(--space-6))', 'end', 'stretch']);
  assertRule(css, '.activity-pane', { 'anchor-name': '--team-pane' });
  assertRule(readCss('src/shared/styles/styles.css'), '.reading-composer', { 'anchor-name': '--chat-input' });
});
