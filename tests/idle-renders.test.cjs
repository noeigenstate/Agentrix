const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { keepUnchanged } = require('../src/shared/keep-unchanged.ts');

const noop = () => null;
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);
const time = rendererLoader({ './i18n': { t: fill, currentLanguage: () => 'zh' } })('src/shared/time.ts');
const { relativeTime, relativeTimeChange } = time;
const terminal = (id, patch = {}) => ({ id, sessionId: `s-${id}`, status: 'shell', cliActive: true, agent: 'claude', prompts: [], ...patch });
const project = (id, patch = {}) => ({ id, name: id, kind: 'local', status: 'codex', lastCompletedAt: 1000, terminals: [terminal(`${id}-1`)], ...patch });
const workspace = projects => ({ projects, settings: { language: 'zh', shortcuts: { search: 'Ctrl+K' } } });
// What main sends: the same data as new objects every time.
const sent = state => structuredClone(state);

// The card on stand-ins for everything around it; `redraw` counts the renders its own state asks for.
function cardHarness(t, redraw) {
  stubGlobals(t, { window: { agentrix: {} } });
  const view = hookHarness('src/features/workspace/ProjectPanel.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => noop }),
    './native-store.ts': { useNativeEntries: () => new Map(), useNativeValue: select => select(new Map()), useNativeEntry: () => undefined }, './ProjectTerminals': { ProjectTerminals: noop },
    './terminal-visibility.ts': require('../src/features/terminal/terminal-visibility.ts'),
    './active-terminal': { useActiveTerminal: noop }, './ActivityPane': { ActivityPane: noop }, './SubagentChip': { SubagentChip: noop },
    './voice-input': { useVoice: () => ({}) },
    './i18n': { t: fill }, './time': time, './shortcuts': { shortcut: noop }, './ProjectImageDialog': {}, './IconButton': { IconButton: noop },
  }, {}, redraw);
  t.after(() => view.dispose());
  return view;
}

test('a broadcast where one project changed gives only that card new props; an unchanged broadcast changes nothing', () => {
  let state = keepUnchanged(null, sent(workspace([project('a'), project('b'), project('c')])));
  const before = state;
  state = keepUnchanged(state, sent(before));
  assert.equal(state, before, 'an identical broadcast keeps the whole state: the window does not render');
  const changed = sent(before);
  changed.projects[1].terminals[0].prompts = [{ id: 'q', text: 'go' }];
  state = keepUnchanged(before, changed);
  const redrawn = state.projects.filter((item, index) => item !== before.projects[index]).map(item => item.id);
  assert.deepEqual(redrawn, ['b'], 'of three cards only the changed one gets a new project object');
  assert.equal(state.settings, before.settings);
  assert.deepEqual(state, changed, 'the kept state holds exactly what main sent');
});

test('keeping unchanged objects matches projects and terminals by id, and treats removed fields and non-plain values as changes', () => {
  const before = keepUnchanged(null, sent(workspace([project('a'), project('b')])));
  const reordered = keepUnchanged(before, sent({ ...before, projects: [before.projects[1], before.projects[0]] }));
  assert.deepEqual(reordered.projects.map(item => item === before.projects.find(old => old.id === item.id)), [true, true], 'a reorder keeps each card’s project');
  const withoutError = sent(before); delete withoutError.projects[0].lastCompletedAt;
  assert.notEqual(keepUnchanged(before, withoutError).projects[0], before.projects[0], 'a field main dropped is a change');
  const first = { at: new Date(1) }, second = { at: new Date(2) };
  assert.equal(keepUnchanged(first, second).at, second.at, 'a value that is not plain data is never taken for the old one');
  assert.equal(keepUnchanged([1, 2], [1, 2, 3]).length, 3);
});

test('the window draws cards through a memo, so a card whose props are all the same is skipped', t => {
  const view = cardHarness(t);
  const { ProjectCard, ProjectPanel } = view.load('src/features/workspace/ProjectPanel.tsx');
  assert.equal(ProjectCard.$$typeof, Symbol.for('react.memo'));
  assert.equal(ProjectCard.type, ProjectPanel);
  assert.equal(ProjectCard.compare ?? null, null, 'the default comparison: every prop by identity, kept objects included');
});

test('the completion time changes its words exactly when relativeTime’s words change, and stops once it is a date', () => {
  const at = 1_000_000;
  for (const age of [0, 3_000, 9_999, 10_000, 12_345, 59_999, 61_000, 3_599_000, 3_600_000, 7_500_000, 86_399_000]) {
    const now = at + age, wait = relativeTimeChange(at, now);
    assert.ok(wait > 0, `age ${age}`);
    assert.equal(relativeTime(at, now + wait - 1) === relativeTime(at, now) || age >= 10_000 && age < 60_000, true, `no change before ${age} + ${wait}`);
    assert.notEqual(relativeTime(at, now + wait), relativeTime(at, now), `a change at ${age} + ${wait}`);
  }
  assert.equal(relativeTimeChange(at, at + 30_000), 5_000, 'the seconds go in fives, as the window’s clock did');
  assert.equal(relativeTimeChange(at, at + 2 * 3_600_000 + 5 * 60_000), 55 * 60_000);
  assert.equal(relativeTimeChange(at, at + 2 * 86_400_000), null);
});

test('a shown card’s completion time redraws only itself, when its words change; a hidden card holds no timer', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100_000 });
  let redraws = 0;
  const view = cardHarness(t, () => redraws++);
  const words = live => view.render('CompletedAgo', { at: 97_000, live }).result.props.children;
  assert.equal(words(true), '刚刚完成');
  t.mock.timers.tick(6_999);
  assert.equal(redraws, 0, 'nothing redraws while the words stay the same');
  t.mock.timers.tick(1);
  assert.equal([redraws, words(true)].join(' '), '1 10 秒前完成');
  t.mock.timers.tick(5_000);
  assert.equal([redraws, words(true)].join(' '), '2 15 秒前完成');
  words(false);
  t.mock.timers.tick(3_600_000);
  assert.equal(redraws, 2, 'hidden, it holds no timer');
  assert.equal(words(true), '1 小时前完成', 'shown again, it catches up at once');
});

test('the card’s small header is drawn with its own completion clock, paused while the card is hidden', t => {
  const view = cardHarness(t);
  const { CompletedAgo } = view.load('src/features/workspace/ProjectPanel.tsx');
  const clock = hidden => elements(view.render('ProjectPanel', { project: project('a', { codexActivity: 'complete' }), hidden, focused: false, index: 0 }).result)
    .find(node => node.type === CompletedAgo);
  assert.deepEqual([clock(false).props.at, clock(false).props.live, clock(true).props.live], [1000, true, false]);
  assert.equal(elements(view.render('ProjectPanel', { project: project('a', { cliActive: true, codexActivity: 'working' }), hidden: false, focused: false, index: 0 }).result)
    .some(node => node.type === CompletedAgo), false, 'a working project shows no completion time and holds no clock');
});

test('the fresh-completion mark ends at nine seconds on its own, without another render from the window', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 50_000 });
  let redraws = 0;
  const view = cardHarness(t, () => redraws++);
  const props = { project: project('a', { unread: true, codexActivity: 'complete', lastCompletedAt: 48_000 }), hidden: false, focused: false, index: 0 };
  const lit = () => view.render('ProjectPanel', props).result.props.className.includes('attention-active');
  assert.equal(lit(), true);
  t.mock.timers.tick(6_999);
  assert.equal(redraws, 0);
  t.mock.timers.tick(1);
  assert.equal([redraws, lit()].join(' '), '1 false', 'one redraw at nine seconds turns it off');
});

test('the shared clock ticks only while live: an idle view holds no interval and comes back on time', t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 10_000 });
  let ticks = 0;
  const view = hookHarness('src/shared/useNow.ts', {}, {}, () => ticks++);
  t.after(() => view.dispose());
  assert.equal(view.render('useNow', Date.now, false).result, 10_000);
  t.mock.timers.tick(60_000);
  assert.equal(ticks, 0, 'not live: a minute passes with no tick');
  assert.equal(view.render('useNow', Date.now, true).result, 70_000, 'live again: the held time catches up at once');
  for (let second = 0; second < 3; second++) t.mock.timers.tick(1_000);
  assert.equal([ticks, view.render('useNow', Date.now, true).result].join(' '), '4 73000', 'one tick a second');
});

test('an idle Orchestrator holds no clock; a prompt or a background command starts it', () => {
  const live = [];
  const load = rendererLoader({
    './i18n': { currentLanguage: () => 'zh', t: text => text }, '@phosphor-icons/react': new Proxy({}, { get: () => noop }),
    './AgentCalls': { CALL_STATES: { running: { icon: null } }, ModelHead: noop, TaskList: ({ children }) => children, taskRow: noop },
    './Metric': { resetTime: () => '' }, './action-text': { actionText: () => '' }, './native-store.ts': { useNativeEntries: () => new Map(), useNativeValue: select => select(new Map()), useNativeEntry: () => undefined },
    './model-name': require('../src/shared/model-name.ts'), './useNow': { useNow: (initial, on) => { live.push(on); return 0; }, useWakeAt: () => {} },
  });
  const { MainModel } = load('src/features/agents/MainModel.tsx');
  const turn = patch => ({ terminal: terminal('t'), cli: {}, activity: 'ready', prompts: [], working: null, background: null, summary: '', ended: null, ...patch });
  for (const patch of [{}, { prompts: [{ id: 'q', state: 'queued', text: 'go', at: 0 }] }, { activity: 'working', background: { text: 'npm test', at: 0 } }]) {
    renderToStaticMarkup(React.createElement(MainModel, { turn: turn(patch) }));
  }
  assert.deepEqual(live, [false, true, true]);
});

test('expanding another project rests a hidden card’s conversation and clock; showing it again resumes them at once', t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100_000 });
  stubGlobals(t, { ResizeObserver: class { observe() {} disconnect() {} } });
  // The card hands `paused` to its splits, and the splits to each native session view, whose handoff stays bound.
  const card = cardHarness(t);
  const splits = paused => elements(card.render('ProjectPanel', { project: project('a'), hidden: paused, paused, focused: false, index: 0 }).result)
    .find(node => typeof node.props?.setActiveId === 'function').props.paused;
  assert.deepEqual([splits(true), splits(false)], [true, false]);
  const NativeSessionView = () => null;
  const grid = hookHarness('src/features/terminal/ProjectTerminals.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => noop }), './LeadStart': { LeadStart: noop }, './TerminalPane': { TerminalPane: noop },
    './NativeSessionView': { NativeSessionView }, './NativePathNote': { NativePathNote: noop }, './i18n': { t: fill }, './draft-handoff.ts': { useHandoff: () => ({}) },
    './native-store.ts': { useNativeValue: select => select(new Map()), nativeShown: () => true, ensureNativeSession() {} },
    './useProjectReorder': { TERMINAL_SPLITS: {}, useReorder: () => ({}) },
  });
  t.after(() => grid.dispose());
  const view = paused => {
    const tree = elements(grid.render('ProjectTerminals', { project: project('a', { kind: 'ssh', terminals: [terminal('n', { sessionId: null })] }), paused, focused: false,
      fontSize: 13, activeId: null, setActiveId: noop, onExpand: noop, onAction: noop, onError: noop, onOpenLink: noop }).result);
    const body = tree.find(node => typeof node.props.children === 'function').props.children({});
    return elements(body).find(node => node.type === NativeSessionView).props.paused;
  };
  assert.deepEqual([view(true), view(false)], [true, false]);
  // The working line's seconds hold no timer while paused and catch up in the render that shows the card again.
  let redraws = 0;
  const line = hookHarness('src/features/reading/ResultCard.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => noop }), './i18n': { t: fill }, './role-steps.ts': {}, './file-popup': {}, './Timeline': { stepTime: noop },
    './result-round': {}, './PathText': {}, './markdown-escape': {}, './pending-prompts.ts': {}, './owner-mention.ts': {},
  }, {}, () => redraws++);
  t.after(() => line.dispose());
  const seconds = paused => elements(line.render('WorkingLine', { agent: 'claude', sessionId: 's', label: 'go', waiting: false, startedAt: 100_000, paused }).result)
    .find(node => node.type === 'small').props.children;
  assert.equal(seconds(false), '（0 秒 · Esc 中断）');
  t.mock.timers.tick(2_000);
  seconds(true);
  const before = redraws;
  t.mock.timers.tick(60_000);
  assert.equal(redraws, before, 'paused: a minute passes with no tick');
  assert.equal(seconds(false), '（62 秒 · Esc 中断）', 'shown again: the seconds are current in the same render');
});
