// What the side panel's list asks of a resize: nothing, its bar has its room from the start.
// And what opening the settings costs: the page is built, the dialog opened and the page's rows laid out each in a frame or task of its own.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

test('the column’s list has its bar’s room from the start, and a wheel at the end of the list goes no further', () => {
  // The text ends 24px from the pane's edge: the app's 6px bar at the edge, then 18px free. What a redraw of the list costs: team-column.test.cjs.
  assertRule(readCss('src/features/agents/team-column.css'), '.team-pane-list', { overflow: 'hidden scroll', 'overscroll-behavior': 'contain',
    margin: '0 -24px 0 calc(-1 * var(--space-2))', padding: '0 18px 0 0', background: 'var(--bg-aside)' });
});

// The settings dialog over a page of rows of 40 elements each, with the frames and timers in the test's hands.
function openSettings(t, props = {}) {
  const frames = [], timers = [], log = [], noop = () => null, take = list => list.splice(0).forEach(run => run?.());
  const row = () => ({ style: { removeProperty(name) { delete this[name]; } }, getElementsByTagName: () => ({ length: 40 }) });
  const children = Array.from({ length: 4 }, row), pane = { querySelector: () => ({ children }), scrollTo() {} }, dialog = {};
  let refs = 0, view;
  stubGlobals(t, { window: { agentrix: {} }, requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: id => { frames[id - 1] = null; },
    setTimeout: run => timers.push(run), clearTimeout: id => { timers[id - 1] = null; } }, () => view?.dispose());
  const parts = ['VoiceSettings', 'ShortcutSettings', 'AgentsSettings', 'AgentRuntimeSettings', 'TerminalFontSettings', 'UserAvatarSetting', 'ProjectImagesSettings', 'AboutSettings'];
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
