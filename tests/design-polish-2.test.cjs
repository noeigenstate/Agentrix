// From a design review: buttons that work, those that are off and plain words are told apart, a card is moved from its menu, clearing the API key asks first,
// and the result window of /status, /usage and /context is read and scrolled by keyboard.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => null;
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);
const icons = new Proxy({}, { get: () => noop });
const seats = readCss('src/features/agents/seats-dialog.css'), settings = readCss('src/features/settings/settings.css'), panel = readCss('src/features/native-session/native-panel.css');

test('in the team dialog’s head a button that works, plain status words and a disabled button each have an ink of their own', () => {
  assertRule(seats, '.seats-head', { '--btn-ink': 'var(--text-1)' });
  assertRule(seats, '.seats-btn', { color: 'var(--btn-ink, var(--text-2))' });
  assertRule(seats, '.seats-effective.is-saved', { color: 'var(--text-2)' });
  for (const kind of ['', '.is-filled', '.is-primary']) assertRule(seats, `.seats-btn${kind}:disabled`, { color: 'var(--text-3)' });
  assertRule(seats, '.seats-btn:is([aria-pressed="true"], [aria-expanded="true"]):disabled', { color: 'var(--text-2)' }, 'on the chosen fill the third ink does not read');
});

test('the chosen settings category has the 2px bar at its left, inside its own box in either layout', () => {
  assertRule(settings, '.settings-nav button', { position: 'relative' });
  assertRule(settings, '.settings-nav button[aria-current="page"]::before', { position: 'absolute', left: '0', width: '2px', background: 'var(--select-bar)' });
});

test('failure as words takes --danger-text, what scrolls over the page keeps its scroll, and changing numbers keep their width', () => {
  for (const sheet of [seats, settings, panel]) assert.deepEqual(sheet.declarations.filter(({ selector, property, value }) =>
    property === 'color' && value === 'var(--danger)' && !/svg$/.test(selector)), []);
  for (const [sheet, names] of [[seats, ['.seats-strip', '.seats-review-control', '.seats-review-scroll']], [settings, ['.settings-dialog', '.settings-pane', '.beta-agreement-text']],
    [panel, ['.native-panel', '.native-panel-body']]]) for (const name of names) assertRule(sheet, name, { 'overscroll-behavior': 'contain' });
  for (const [sheet, name] of [[seats, '.seats-tab-count'], [settings, '.update-module p'], [settings, '.voice-model-status']]) assertRule(sheet, name, { 'font-variant-numeric': 'tabular-nums' });
});

// The grid's slots as the page has them, the card of `id` in one; `hidden`: those a search hides.
function gridOf(ids, id, hidden = []) {
  const grid = { querySelectorAll: () => slots }, slots = ids.map(name => ({ dataset: { projectSlot: name }, style: { display: hidden.includes(name) ? 'none' : '' }, parentElement: grid }));
  return { closest: name => name === '[data-project-slot]' ? slots[ids.indexOf(id)] : null, querySelectorAll: () => [] };
}

function menuOf(t, node, props = {}) {
  const sent = [];
  stubGlobals(t, { window: { agentrix: { reorderProjects: ids => { sent.push(ids); return Promise.resolve({ ok: true }); } } }, document: { addEventListener: noop, removeEventListener: noop } });
  const view = hookHarness('src/features/workspace/ProjectPanel.tsx', { '@phosphor-icons/react': icons, './i18n': { t: fill }, './native-store.ts': { useNativeValue: select => select(new Map()) },
    './ProjectTerminals': { ProjectTerminals: noop }, './active-terminal': { useActiveTerminal: noop }, './ActivityPane': {}, './SubagentChip': { SubagentChip: noop }, './voice-input': { useVoice: () => ({}) },
    './time': {}, './shortcuts': { shortcut: noop }, './ProjectImageDialog': {}, './IconButton': { IconButton: noop }, './card-tab.ts': { skipUnseenInCard: () => noop } });
  stubGlobals(t, {}, () => view.dispose());
  const project = { id: 'b', name: 'B', path: '/b', kind: 'local', status: 'shell', terminals: [{ id: 't', status: 'shell' }], lastCompletedAt: null };
  const render = () => view.render('ProjectPanel', { project, index: 1, hidden: false, focused: false, activityOpen: true, onFocus: () => assert.fail('moving opens no project'), onAction: promise => promise, ...props }).result;
  const tree = render(); tree.props.ref.current = node;
  elements(tree).find(item => item.props.label === 'B 的更多操作').props.onClick();
  const row = text => elements(render()).find(item => item.props.role === 'menuitem' && [item.props.children].flat().includes(text));
  return { sent, row, menuKeys: view.load('src/features/workspace/ProjectPanel.tsx').menuKeys };
}

test('前移 and 后移 save the order with the card one place on; each is off at its end', t => {
  const middle = menuOf(t, gridOf(['a', 'b', 'c'], 'b'));
  middle.row('前移').props.onClick();
  assert.deepEqual(middle.sent, [['b', 'a', 'c']]); assert.equal(middle.row('前移'), undefined, 'the menu closes');
  const first = menuOf(t, gridOf(['b', 'a'], 'b')), last = menuOf(t, gridOf(['a', 'b'], 'b'));
  assert.deepEqual([first, last].map(({ row }) => [row('前移').props.disabled, row('后移').props.disabled]), [[true, false], [false, true]]);
  last.row('后移').props.onClick(); assert.deepEqual(last.sent, []);
});

test('among cards a search left, a card moves past the next one that shows; an expanded project has no such rows', t => {
  const found = menuOf(t, gridOf(['a', 'x', 'b', 'y'], 'b', ['x', 'y']));
  assert.equal(found.row('后移').props.disabled, true);
  found.row('前移').props.onClick(); assert.deepEqual(found.sent, [['b', 'a', 'x', 'y']]);
  assert.equal(menuOf(t, gridOf(['a', 'b'], 'b'), { focused: true, onFocus: noop }).row('前移'), undefined);
});

test('the arrow keys pass over a row that is off', t => {
  const { menuKeys } = menuOf(t, gridOf(['b'], 'b')), went = [], items = ['up', 'off', 'down'].map(name => ({ disabled: name === 'off', focus: () => went.push(name) }));
  menuKeys({ key: 'ArrowDown', target: items[0], currentTarget: { querySelectorAll: () => items }, preventDefault() {}, stopPropagation() {} }, noop);
  assert.deepEqual(went, ['down']);
});

test('a card moved by its menu keeps the focus: the click has the grid move its cards in place', t => {
  const moved = [], grid = { moveBefore: (node, before) => moved.push([node, before]) }, card = { parentNode: grid };
  const view = hookHarness('src/features/workspace/useProjectReorder.ts', { './motion': { motionReduced: () => true, observeMotion: () => noop }, './held-turns.ts': {}, 'react-dom': {} });
  stubGlobals(t, {}, () => view.dispose());
  view.render('useProjectReorder', true, '', ['a'], async () => {}).result.onClickCapture({ detail: 0, currentTarget: grid });
  grid.insertBefore(card, null); assert.deepEqual(moved, [[card, null]]);
});

async function keyPage(t) {
  const calls = [], focus = [], ok = value => ({ ok: true, value }), state = { saved: true };
  stubGlobals(t, { window: { agentrix: { nativeSession: { usage: async () => ok({}), getSettings: async () => ok({ codexAutoReset: false }), keyStatus: async () => ok({ saved: state.saved }),
    keyClear: async () => { calls.push('clear'); state.saved = false; return ok({ saved: false }); } } } } });
  const view = hookHarness('src/features/settings/AgentRuntimeSettings.tsx', { '@phosphor-icons/react': icons, './i18n': { t: fill }, './native-words': {}, './Select': { Select: noop },
    './native-store.ts': { usageChanged: noop, useUsageRevision: () => 0 } });
  stubGlobals(t, {}, () => view.dispose());
  const nodes = () => elements(view.render('AgentRuntimeSettings', {}).result), settle = async () => { for (let turn = 0; turn < 12; turn++) await null; };
  const button = word => { const found = nodes().find(node => node.type === 'button' && node.props.children === word); if (found?.props.ref) found.props.ref.current = { focus: () => focus.push(word) }; return found; };
  const group = () => nodes().find(node => node.props.className === 'runtime-key-ask');
  nodes(); await settle();
  return { calls, focus, button, group, settle };
}

test('清除 asks in place: only 确认清除 deletes the key; 取消, Escape and leaving keep it', async t => {
  const { calls, button, group, settle } = await keyPage(t), key = { key: 'Escape', stopped: 0, preventDefault() { this.stopped++; }, stopPropagation() { this.stopped++; } };
  const inside = {}, box = { contains: node => node === inside };
  button('清除').props.onClick(); assert.equal(button('清除'), undefined);
  group().props.onBlur({ currentTarget: box, relatedTarget: inside }); assert.ok(group(), 'from one answer to the other is not leaving');
  button('取消').props.onClick(); assert.equal(group(), undefined);
  button('清除').props.onClick(); group().props.onKeyDown(key); assert.deepEqual([group(), key.stopped], [undefined, 2], 'Escape closes the question, not the settings');
  button('清除').props.onClick(); group().props.onBlur({ currentTarget: box, relatedTarget: null }); assert.equal(group(), undefined);
  assert.deepEqual(calls, []);
  button('清除').props.onClick(); button('确认清除').props.onClick(); await settle();
  assert.deepEqual([calls, group(), button('清除')], [['clear'], undefined, undefined]);
});

test('the result window’s text is a named stop of Tab, and its copy key reads ⌘ on macOS and Ctrl elsewhere', t => {
  const root = { dataset: {} }, listeners = [];
  stubGlobals(t, { document: { documentElement: root, activeElement: null }, window: { addEventListener: (_type, run) => listeners.push(run), removeEventListener: noop },
    ResizeObserver: class { observe() {} disconnect() {} } });
  const view = hookHarness('src/features/native-session/NativePanel.tsx', { '@phosphor-icons/react': icons, './i18n': { t: fill }, './feed-parts': { AgentMark: noop },
    './native-panel.ts': { panelTitle: noop, readTime: noop }, './panel-keys.ts': { showPanel: () => noop } });
  stubGlobals(t, {}, () => view.dispose());
  const state = { agent: 'codex', command: 'status', state: 'ready', panel: { title: 'Codex 状态', command: '/status', groups: [], readAt: 0 } };
  const nodes = () => elements(view.render('NativePanel', { state, onClose: noop, onRefresh: noop }).result), keys = () => nodes().filter(node => node.type === 'kbd').map(node => node.props.children);
  const body = nodes().find(node => node.props.className === 'native-panel-body').props;
  assert.deepEqual([body.role, body['aria-label'], body.tabIndex], ['region', 'Codex 状态', 0]);
  assert.deepEqual(keys(), ['Esc', 'Ctrl', 'C']); root.dataset.platform = 'darwin'; assert.deepEqual(keys(), ['Esc', '⌘', 'C']);
  const stops = ['button', 'text'].map(name => ({ name, focus() { document.activeElement = this; } })); let asked;
  nodes().find(node => node.type === 'dialog').props.ref.current = { contains: () => true, querySelectorAll: name => { asked = name; return stops; } };
  document.activeElement = stops[0]; listeners[0]({ key: 'Tab', target: stops[0], preventDefault() {} });
  assert.equal(document.activeElement, stops[1]); assert.match(asked, /\[tabindex="0"\]/);
});
