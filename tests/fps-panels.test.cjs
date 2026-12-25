// What the side panel costs while the window is resized: the routing list is measured as it stands, not undone and laid out again at every step.
// And what opening the settings costs: the page is built, the dialog opened and the page's rows laid out each in a frame or task of its own.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const LOOSE = 240, TIGHT = 150, ABOVE = 300; // the list's height at full spacing and tightened, and what lies above it

// The card over a pane that counts the layouts it is made to do: a read after a write.
async function mount(t, size) {
  const count = { layouts: 0, writes: 0 }, attributes = new Set(), frames = [], reports = [];
  let dirty = false;
  const read = give => { if (dirty) { count.layouts++; dirty = false; } return give(); };
  const content = () => ABOVE + (attributes.has('data-compact') ? TIGHT : LOOSE);
  const write = change => { count.writes++; dirty = true; change(); };
  const card = { get offsetTop() { return read(() => ABOVE); } };
  const pane = { children: [], get clientHeight() { return read(() => size.height); }, get clientWidth() { return read(() => size.width); },
    get scrollHeight() { return read(() => Math.max(size.height, content())); } };
  const rows = { closest: name => name === '.activity-pane' ? pane : card, removeAttribute: name => write(() => attributes.delete(name)),
    toggleAttribute: (name, on) => { write(() => on ? attributes.add(name) : attributes.delete(name)); return on; } };
  const info = { roles: [{ id: 'lead', name: 'lead' }], effective: {}, catalog: [], conductor: true, lead: 'lead' };
  class Sizes { constructor(run) { reports.push(run); } observe() {} disconnect() {} }
  class Changes { observe() {} disconnect() {} }
  let view;
  stubGlobals(t, { window: { agentrix: { routingSeats: async () => info } }, ResizeObserver: Sizes, MutationObserver: Changes,
    requestAnimationFrame: run => frames.push(run), cancelAnimationFrame() {} }, () => view?.dispose());
  view = hookHarness('src/features/agents/RoutingKeyCard.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: text => text },
    './routing-command.ts': { modelLabel: () => 'M', routingRoleName: name => name }, './routing-seats': { displayedSeat: () => ({ model: 'm', effort: 'high' }) },
  }, { useRef: initial => ({ current: initial === null ? rows : initial }) });
  view.render('RoutingKeyCard', { terminalId: 't', sessionId: 's' });
  await Promise.resolve(); await Promise.resolve();
  view.render('RoutingKeyCard', { terminalId: 't', sessionId: 's' });
  // The browser has laid the pane out at its new size before it reports it.
  const step = change => {
    Object.assign(size, change); Object.assign(count, { layouts: 0, writes: 0 }); dirty = false;
    reports.at(-1)(); frames.splice(0).forEach(run => run());
    return { ...count };
  };
  return { step, tight: () => attributes.has('data-compact') };
}

test('a tightened routing list stays as it is while the window gets shorter or taller without room for it', async t => {
  const { step, tight } = await mount(t, { width: 340, height: 500 });
  step({});
  assert.ok(tight(), 'a list that does not fit is tightened');
  for (const height of [490, 460, 455, 500, 539]) assert.deepEqual(step({ height }), { layouts: 0, writes: 0 }, `${height}px`);
  assert.ok(tight());
});

test('it is loosened as soon as it fits again, and stays loose', async t => {
  const { step, tight } = await mount(t, { width: 340, height: 500 });
  step({});
  assert.equal(step({ height: ABOVE + LOOSE }).layouts, 1);
  assert.equal(tight(), false);
  assert.deepEqual(step({ height: 700 }), { layouts: 0, writes: 0 });
});

test('at another width, where names may wrap otherwise, it is measured again', async t => {
  const { step, tight } = await mount(t, { width: 340, height: 500 });
  step({});
  assert.ok(step({ width: 300 }).layouts > 0);
  assert.ok(tight());
  assert.deepEqual(step({ height: 480 }), { layouts: 0, writes: 0 });
});

// The settings dialog over a page of rows of 40 elements each, with the frames and timers in the test's hands.
function openSettings(t, props = {}) {
  const frames = [], timers = [], log = [], noop = () => null, take = list => list.splice(0).forEach(run => run?.());
  const row = () => ({ style: { removeProperty(name) { delete this[name]; } }, getElementsByTagName: () => ({ length: 40 }) });
  const children = Array.from({ length: 4 }, row), pane = { querySelector: () => ({ children }), scrollTo() {} }, dialog = {};
  let refs = 0, view;
  stubGlobals(t, { window: { agentrix: {} }, requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: id => { frames[id - 1] = null; },
    setTimeout: run => timers.push(run), clearTimeout: id => { timers[id - 1] = null; } }, () => view?.dispose());
  const parts = ['VoiceSettings', 'ShortcutSettings', 'AgentsSettings', 'AgentRuntimeSettings', 'TerminalFontSettings', 'UserAvatarSetting', 'ThemeSetting', 'ProjectImagesSettings', 'AboutSettings'];
  const { spread } = require('../src/shared/held-turns.ts'), held = [];
  view = hookHarness('src/features/settings/SettingsDialog.tsx', { ...Object.fromEntries(parts.map(name => [`./${name}`, { [name]: noop }])),
    '@phosphor-icons/react': new Proxy({}, { get: () => noop }), './i18n': { t: text => text }, './cli-names': { cliNames: () => '' }, './Select': { Select: noop },
    './platform': { isMac: false, commandShortcut: () => '' }, './held-turns.ts': { spread, showModalHeld: at => { log.push(at === dialog); return () => log.push('closed'); } } },
  { useRef: initial => { const at = refs++; return held[at] ??= { current: at === 0 ? dialog : at === 1 ? pane : initial }; } });
  const settings = { shortcuts: {}, uiZoom: null, terminalFontWeight: 400 };
  view.render('SettingsDialog', { settings, initialSection: 'appearance', localShell: null, agents: null, updates: null, ...props });
  return { view, log, tick: () => take(frames), later: () => take(timers), shown: () => children.map(({ style }) => style.display !== 'none') };
}

test('opening the settings builds the page, opens the dialog and lays the rows out one after the other', t => {
  const { log, tick, later, shown } = openSettings(t);
  assert.deepEqual([log, shown()], [[], [true, false, false, false]], 'the click only builds the page, with its first row');
  tick(); tick(); assert.deepEqual(shown(), [true, false, false, false], 'no row comes in before the dialog is open');
  later(); assert.deepEqual(log, [true], 'the dialog opens in a task of its own');
  tick(); assert.deepEqual(shown(), [true, false, false, false], 'the frame that shows it has work of its own');
  tick(); tick(); tick(); assert.deepEqual(shown(), [true, true, true, true]);
});

test('settings opened for one of its controls open at once and whole, and settings closed before they opened never do', t => {
  const { log, shown } = openSettings(t, { focusOnOpen: true });
  assert.deepEqual([log, shown()], [[true], [true, true, true, true]]);
  const early = openSettings(t); early.view.dispose(); early.later();
  assert.deepEqual(early.log, []);
});
