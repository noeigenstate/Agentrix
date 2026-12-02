const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { identifiers } = require('./helpers/source-structure.cjs');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

const { hookHarness } = require('./helpers/hook-harness.cjs');

// The called models' rows and what they open: a called model's row asks for its member's window (the Agent sidebar answers for its own
// project), a background task's row its read-only view in the grid; the narrow window's header chip that lists the same rows; and a waiting
// worker's own terminal (WorkerTerminal, mounted by the member window). Source files are transpiled the way the other UI tests do it; the
// heavy neighbours are stood in.
const src = path.join(__dirname, '..', 'src');

const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
before(() => { Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: { dataset: {}, lang: '' } } }); });
after(() => { if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument); else delete globalThis.document; });

function makeLoader(overrides = {}) {
  const cache = new Map();
  const resolve = (from, name) => [name, `${name}.ts`, `${name}.tsx`].map(candidate => path.resolve(path.dirname(from), candidate)).find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
  function load(filename) {
    if (cache.has(filename)) return cache.get(filename).exports;
    const mod = new Module(filename, module);
    mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
    cache.set(filename, mod);
    const original = mod.require.bind(mod);
    mod.require = name => {
      if (Object.hasOwn(overrides, name)) return overrides[name];
      if (name.endsWith('.css')) return {};
      if (name.endsWith('.json')) return original(name);
      if (name === '@phosphor-icons/react') return new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
      return name.startsWith('.') ? load(resolve(filename, name)) : original(name);
    };
    mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, filename);
    return mod.exports;
  }
  return relative => load(path.join(src, relative));
}

// The background task view is stood in by an element that says which view it is.
const backgroundStub = { BackgroundPane: props => React.createElement('div', { className: 'background-stub', 'data-call': props.callId, 'data-close': typeof props.onClose }) };
const screenStub = { readScreen: () => null, subscribeScreen: () => () => {} }, sendStub = { sendToAgent() { throw new Error('rendering must not send input'); } };
// One loader for the store, the activity pane and the grid, so they share one store, as they do in the window.
const load = makeLoader({
  '../agents/BackgroundPane': backgroundStub, '../terminal/terminal-screen': screenStub, '../home/send-to-agent': sendStub,
  './LeadStart': { LeadStart: () => null }, './lead-sync': { LeadSync: () => null }, './TerminalPane': { TerminalPane: ({ id }) => React.createElement('div', { 'data-pane': id }) },
  '../reading/ReadingView': { ReadingView: () => null }, '../reading/reading-mode': { readingShown: () => false, syncReading() {}, useRawTerminals: () => [] },
  '../workspace/useProjectReorder': { TERMINAL_SPLITS: {}, useReorder: () => ({}) },
  // Native sessions have their own tests (native-session-ui.test.cjs); here no terminal runs one, and the usage card is not under test.
  '../native-session/NativeSessionView': { NativeSessionView: () => null }, '../native-session/NativePathNote': { NativePathNote: () => null },
  '../native-session/native-store.ts': { useNativeEntries: () => new Map(), useNativeValue: select => select(new Map()), useNativeEntry: () => undefined, nativeShown: () => false, ensureNativeSession() {} }, './ApiUsage': { ApiUsage: () => null },
});
const zh = run => { load('shared/i18n.ts').applyLanguage('zh'); return run(); };
const splits = () => load('features/agents/subagent-splits.ts');
const settle = () => new Promise(resolve => setImmediate(resolve));
const count = (html, pattern) => (html.match(pattern) ?? []).length;
const elements = node => Array.isArray(node) ? node.flatMap(elements) : React.isValidElement(node) ? [node, ...elements(node.props.children)] : [];
const hookApi = { ...React, useState: start => [typeof start === 'function' ? start() : start, () => {}], useRef: current => ({ current }), useEffect() {} };

// ---- the called models' rows (the left bar's Agent tab) ---------------------------------------------------------------------------------------------------
const call = items => ({ agent: 'Codex', provider: 'OpenAI', model: 'gpt-6.1-sol', effort: 'max', fast: true, preparing: 0, running: 1, reviewing: 0, tasks: [], rate: null, items });
const item = (id, patch = {}) => ({ id, state: 'running', role: '执行', title: `Task ${id}`, startedAt: 1, endedAt: null, viewable: true, ...patch });
const paneRows = (items, terminalId) => renderToStaticMarkup(React.createElement(load('features/agents/AgentCalls.tsx').CallsCard, { calls: [call(items)], terminalId }));
// What the rows ask for, heard on the store the card was loaded with.
const heard = store => { const requests = []; const stop = store.onOpenCall(request => requests.push(request)); return { requests, stop }; };

test('every called model’s row is one button that opens its member’s window; the icons and states are unchanged', () => zh(() => {
  const html = paneRows([item('agent:a'), item('dispatch:b', { state: 'done', viewable: false }), item('dispatch:c', { failure: { reason: 'killed', exitCode: null } })], 't-rows');
  assert.equal(count(html, /<button type="button" class="activity-call-open activity-call-body" aria-haspopup="dialog"/g), 3,
    'a row without a readable record opens its window too: the window says why it has no steps');
  assert.match(html, new RegExp('<li class="activity-call-item is-running" title="Task agent:a\n看它在做什么"><button type="button" class="activity-call-open activity-call-body" '
    + 'aria-haspopup="dialog" aria-label="执行 Task agent:a，运行中"><span class="activity-row-icon">'));
  assert.match(html, /aria-label="执行 Task dispatch:c，已停止"/, 'a failed call can be opened too, and says why in its state');
  assert.doesNotMatch(html, /aria-pressed|没有可打开的工作会话|旁边的分屏/, 'no split to press or close');
  assert.doesNotMatch(html, /data-icon="(Play|Split|Columns|ArrowSquare)/, 'no new icon');
  assert.equal(count(html, /<small class="activity-call-sub">执行 · 运行中<\/small>/g), 1, 'the second line: the role and the state');
  // A click is driven through the card itself. Called as a plain function: state is its first value and effects (the card's wake for 最近完成) do not run.
  const clicker = makeLoader({ '../terminal/terminal-screen': screenStub, '../home/send-to-agent': sendStub, react: { ...React,
    useSyncExternalStore: (subscribe, snapshot) => snapshot(), useState: initial => [initial, () => {}], useEffect: () => {} } });
  clicker('shared/i18n.ts').applyLanguage('zh');
  const { CallsCard } = clicker('features/agents/AgentCalls.tsx'), store = clicker('features/agents/subagent-splits.ts'), ear = heard(store);
  const rows = props => elements(CallsCard({ calls: [call([item('agent:a'), item('dispatch:b', { viewable: false })])], terminalId: 't-click', ...props }))
    .filter(node => node.props.className === 'activity-call-open activity-call-body');
  const button = { id: 'row' }, chip = { id: 'chip' };
  rows()[1].props.onClick({ currentTarget: button });
  assert.deepEqual(ear.requests.map(({ row, info, trigger }) => [row.terminalId, row.item.id, info, trigger]), [['t-click', 'dispatch:b', null, button]],
    'the row, no team, and the button for focus to come back to');
  rows({ opener: { current: chip } })[0].props.onClick({ currentTarget: button });
  assert.equal(ear.requests.at(-1).trigger, chip, 'a list that closes on the click hands back its own opener');
  assert.deepEqual(store.getSplits(), [], 'no split opens');
  ear.stop();
}));

test('a grouped Agent tab card opens its member’s window by the team it was drawn with', () => {
  const terminalId = 't-team-open', callId = 'dispatch:team-open', seats = require('./fixtures/team-seats.json');
  const loader = makeLoader({ react: {
    ...hookApi, useState: () => [{ [terminalId]: seats }],
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
  } });
  loader('shared/i18n.ts').applyLanguage('zh');
  const { CallsCard } = loader('features/agents/AgentCalls.tsx'), store = loader('features/agents/subagent-splits.ts'), ear = heard(store);
  const calls = [call([
    item(callId, { seat: 'developer', awaiting: 'owner', brief: true, log: true }),
    item('dispatch:unavailable', { seat: 'developer', viewable: false }),
  ])];
  // The card wraps the team groups in their own scope and follows them with the standing 团队与模型 foot.
  const [scope, foot] = CallsCard({ calls, terminalId, terminals: [{ id: terminalId, agentUsage: { calls } }] }).props.children;
  assert.equal(typeof foot.props.children, 'function', 'the foot comes after the team groups');
  const team = scope.props.children('p-team-open');
  // The role's task list is the Orchestrator's TaskList; its task lines are the shared taskRow.
  const [list] = elements(team.type(team.props)).filter(node => node.props.foldKey);
  const rows = elements(list.props.rows).filter(node => node.type === 'li' && /^is-/.test(node.props.className));
  assert.equal(rows.length, 2);
  const buttons = rows.map(row => elements(row.props.children).find(node => node.type === 'button'));
  assert.deepEqual(buttons.map(button => button?.props.className), ['activity-call-open activity-task-open', 'activity-call-open activity-task-open'], 'every task line opens its window');
  assert.match(rows[1].props.title, /^Task dispatch:unavailable\n运行中 · [^\n]+\n推断\nGPT-6\.1-Sol · max · 快速\n看它在做什么$/);
  const html = renderToStaticMarkup(rows[0]);
  assert.match(html, /^<li class="is-awaiting"[^>]*><button[^>]*><span class="activity-row-icon"><svg data-icon="DotsThreeCircle"><\/svg><\/span>/);
  assert.match(html, /<p><span class="activity-call-role">等待你确认<\/span>Task dispatch:team-open<\/p>/, 'the state word leads the one-line subject');
  buttons[0].props.onClick();
  assert.deepEqual(ear.requests.map(({ row, info, trigger }) => [row.item.id, info, trigger]), [[callId, seats, null]], 'the selected terminal’s team names the member');
  assert.deepEqual(store.getSplits(), [], 'no split opens');
  ear.stop();
});

test('the Agent sidebar answers a row’s request for its own project’s terminals only, with the member and the run', () => {
  const store = load('features/agents/subagent-splits.ts'), windows = load('features/agents/member-window.ts'), directory = load('features/agents/team-directory.ts');
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener() {}, removeEventListener() {} } });
  const none = () => null;
  const harness = hookHarness('src/features/agents/AgentSidebar.tsx', {
    './subagent-splits.ts': store, './member-window.ts': windows, './team-directory.ts': directory, './i18n': load('shared/i18n.ts'),
    './AgentCalls': { CallsCard: none }, './MainModel': { MainModelGroup: none },
    './team-mode.ts': { followTeamMode: () => () => {}, subscribeTeamMode: () => () => {}, teamMode: () => false },
    './active-terminal': { useActiveTerminal: () => null }, './terminal-visibility.ts': { terminalInUse: terminals => terminals[0] },
  });
  try {
    const project = { id: 'p-side', terminals: [{ id: 't-side' }] }, props = { project, children: agent => agent.panel };
    const shown = () => elements(harness.render('AgentSidebar', props).result).find(node => node.props.request)?.props.request;
    assert.equal(shown(), undefined, 'closed at first');
    const row = (terminalId, patch) => ({ terminalId, number: 1, item: item('dispatch:r1', patch), call: call([]) });
    store.openCall({ row: row('t-other'), info: null, trigger: null });
    assert.equal(shown(), undefined, 'another project’s row is not this sidebar’s');
    const trigger = { id: 'row' };
    store.openCall({ row: row('t-side'), info: null, trigger });
    assert.deepEqual((({ projectId, seat, runId }) => [projectId, seat, runId])(shown()), ['p-side', 'model:GPT-6.1-Sol', 'r1'], 'a helper without a seat is named by its model');
    assert.equal(shown().trigger, trigger);
    const seats = { roles: [{ id: 'developer', name: 'Developer', enabled: true }], lead: 'lead' };
    store.openCall({ row: row('t-side', { seat: 'developer', seatSource: 'declared' }), info: seats, trigger: null });
    assert.equal(shown().seat, 'developer', 'a team member by its seat, as the directory names it');
  } finally { harness.dispose(); if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow); else delete globalThis.window; }
});

// ---- the terminal grid ----------------------------------------------------------------------------------------------------------
const terminal = id => ({ id, title: id, sessionId: `s-${id}`, status: 'running', cliActive: true, agent: 'claude', readingHistory: false });
test('a call row is a plain block row with one full-width button: the row has no grid of its own, so the button never lands in the 16px icon column', () => {
  const css = readCss('src/features/agents/activity-pane.css');
  assertRule(css, '.activity-call-rows li.activity-call-item', { display: 'block', height: 'auto' }, 'the row is a plain block, so the button fills it');
  assertRule(css, '.activity-call-rows li.activity-call-item > .activity-call-body', {
    display: 'grid', 'grid-template-columns': '16px minmax(0, 1fr)',
  }, 'the button carries the icon column and the two lines inside');
});

const gridMarkup = (terminals, focused) => renderToStaticMarkup(React.createElement(load('features/terminal/ProjectTerminals.tsx').ProjectTerminals, {
  project: { id: 'p1', name: 'Project', kind: 'local', terminals }, focused, fontSize: 14, activeId: terminals[0].id, setActiveId() {}, onExpand() {}, onAction: async () => undefined, onError() {}, onOpenLink() {} }));

test('a background task view takes a cell of the expanded grid after the terminals, is no terminal split, and never appears on a small card', () => zh(() => {
  const s = splits(), one = [terminal('t-grid')], first = s.backgroundCallId('a'), second = s.backgroundCallId('b');
  const bare = gridMarkup(one, true);
  assert.equal(count(bare, /subagent-slot/g), 0); assert.doesNotMatch(bare, /has-splits/, 'one conversation and no views is not a split grid');
  s.toggleSplit('t-grid', first);
  const single = gridMarkup(one, true);
  assert.match(single, /terminal-grid has-splits/); assert.match(single, /style="--terminal-columns:2;--terminal-rows:1"/);
  assert.match(single, /<div class="subagent-slot"><div class="background-stub" data-call="background:a" data-close="function"><\/div><\/div>/);
  assert.equal(count(single, /data-terminal-slot/g), 1, 'a view is no terminal slot, so the grip’s reordering never sees it');
  s.toggleSplit('t-grid', second);
  assert.deepEqual([...gridMarkup(one, true).matchAll(/data-call="([^"]+)"/g)].map(match => match[1]), ['background:b'], 'a second view replaces the first, never stacks beside it');
  assert.equal(count(gridMarkup(one, false), /subagent-/g), 0, 'a small card shows no views');
  const two = gridMarkup([terminal('t-grid'), terminal('t-grid-2')], true);
  assert.match(two, /class="subagent-slot" style="grid-column:span 2"/, 'the last split fills both columns of a short row');
  s.toggleSplit('t-grid', second);
  assert.equal(count(gridMarkup(one, true), /subagent-slot/g), 0, 'the same row again closes it');
  s.toggleSplit('t-gone', first); s.pruneSplits(new Set(['t-grid']));
  assert.deepEqual(s.getSplits(), [], 'a terminal the workspace no longer has keeps no view');
}));

test('the grid mounts no view for a called model: those open their member’s window', () => {
  const source = fs.readFileSync(path.join(src, 'features/terminal/ProjectTerminals.tsx'), 'utf8');
  assert.doesNotMatch(source, /SubagentPane|SubagentInput/);
  for (const name of ['SubagentPane.tsx', 'SubagentInput.tsx', 'subagent-input.css']) assert.equal(fs.existsSync(path.join(src, 'features/agents', name)), false, `${name} is gone`);
});

// ---- the narrow window's way in -------------------------------------------------------------------------------------------------
// CSS hides the activity pane below 1000px; the header of the expanded project then carries a chip that opens the called models' own rows (the left bar's Agent tab list) in a popover, for a window whose bar is collapsed.
const chipTerminal = (id, items) => ({ id, agentUsage: { provider: 'Anthropic', limits: [], calls: [call(items)] } });
const chipMarkup = (terminal, open) => {
  const chipLoader = makeLoader({ '../terminal/terminal-screen': screenStub, '../home/send-to-agent': sendStub,
    react: { ...React, useState: () => [open, () => {}], useRef: current => ({ current }), useEffect() {}, useSyncExternalStore: (subscribe, snapshot) => snapshot() } });
  chipLoader('shared/i18n.ts').applyLanguage('zh');
  return renderToStaticMarkup(React.createElement(chipLoader('features/agents/SubagentChip.tsx').SubagentChip, { terminal }));
};

test("the narrow window's header chip: counts the called models, shows the running ones, lists the Agent tab's own rows, and exists for any called model or background task", () => zh(() => {
  const items = [item('agent:a'), item('agent:b', { state: 'done' }), item('dispatch:c', { viewable: false, state: 'preparing' })];
  const closed = chipMarkup(chipTerminal('t-chip', items), false);
  assert.match(closed, /^<div class="subagent-chip-anchor"><button type="button" class="button small subagent-chip" aria-expanded="false" aria-haspopup="dialog">子 agent 3<span class="subagent-chip-run" title="1 个运行中"><i aria-hidden="true"><\/i>1<\/span><\/button><\/div>$/);
  assert.equal(chipMarkup(chipTerminal('t-chip', [item('agent:b', { state: 'done' })]), false).includes('subagent-chip-run'), false, 'nothing running, no running count');
  assert.match(chipMarkup(chipTerminal('t-chip', [item('dispatch:c', { viewable: false })]), false), /子 agent 1/, 'a row without a readable record still opens its member’s window');
  assert.equal(chipMarkup({ id: 't-chip', agentUsage: null }, false), '', 'no calls, no chip');
  // Open: the same card the Agent tab shows, row for row (the same buttons, so the same click).
  const open = chipMarkup(chipTerminal('t-chip', items), true), pane = paneRows(items, 't-chip');
  assert.match(open, /<div class="subagent-menu" role="dialog" aria-label="子 agent">/);
  assert.match(open, /aria-expanded="true"/);
  const rows = html => html.match(/<li class="activity-call-item is-[^"]*"[^>]*>.*?<\/li>/gs);
  assert.equal(rows(open).length, 3, 'the three calls');
  assert.deepEqual(rows(open), rows(pane), 'the same rows as the Agent tab');
  assert.equal(count(open, /<button type="button" class="activity-call-open activity-call-body"/g), 3);
}));

// Hooks kept by call order for one component, effects run after each render with their cleanups: enough to see a view wake itself.
function slotHooks() {
  const slots = [], effects = [];
  let cursor = 0;
  const hooks = { ...React,
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value; }];
    },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(callback, deps) {
      const index = cursor++, previous = slots[index];
      if (previous && deps.every((value, i) => Object.is(value, previous.deps[i]))) return;
      effects.push(() => { previous?.cleanup?.(); slots[index] = { deps, cleanup: callback() }; });
    },
    useSyncExternalStore: (subscribe, snapshot) => snapshot() };
  const render = draw => { cursor = 0; const tree = elements(draw()); while (effects.length) effects.shift()(); return tree; };
  return { hooks, render, unmount: () => { for (const slot of slots) slot?.cleanup?.(); } };
}

// The window has no clock that redraws views: at rest a finished call leaves 最近完成 thirty minutes after it ended, by the view's own timer.
test('at rest the calls card and the header chip wake themselves when a finished call leaves 最近完成, with no ticking clock', t => zh(() => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 2_000_000_000_000 });
  const { setTimeout: timeout, setInterval: interval } = globalThis, armed = [];
  let ticking = 0;
  globalThis.setTimeout = (run, delay, ...rest) => { armed.push(delay); return timeout(run, delay, ...rest); };
  globalThis.setInterval = (...args) => { ticking++; return interval(...args); };
  const card = slotHooks(), chip = slotHooks();
  try {
    const cardLoader = makeLoader({ '../terminal/terminal-screen': screenStub, '../home/send-to-agent': sendStub, react: card.hooks });
    const chipLoader = makeLoader({ '../terminal/terminal-screen': screenStub, '../home/send-to-agent': sendStub, react: chip.hooks });
    cardLoader('shared/i18n.ts').applyLanguage('zh'); chipLoader('shared/i18n.ts').applyLanguage('zh');
    const { CallsCard } = cardLoader('features/agents/AgentCalls.tsx'), { SubagentChip } = chipLoader('features/agents/SubagentChip.tsx');
    const ended = Date.now() - 60_000, terminal = chipTerminal('t-rest', [item('agent:rest', { state: 'done', startedAt: ended - 1000, endedAt: ended })]);
    const fold = () => card.render(() => CallsCard({ calls: [], terminalId: 't-rest', terminals: [terminal] }))
      .find(node => node.props.className === 'activity-finished-head')?.props.children.at(-1);
    const chipped = () => chip.render(() => SubagentChip({ terminal, terminals: [terminal] }))
      .find(node => node.props.className === 'button small subagent-chip')?.props.children[0];
    assert.equal(fold(), '最近完成 1 个');
    assert.equal(chipped(), '子 agent 1');
    const leaves = 30 * 60_000 - 60_000 + 1;
    assert.deepEqual(armed, [leaves, leaves], 'each asks to be woken once, when the call leaves the list');
    t.mock.timers.tick(leaves);
    assert.deepEqual([fold(), chipped()], [undefined, undefined], 'the fold and the chip are gone without a new snapshot');
    assert.equal(ticking, 0, 'nothing ticks every second at rest');
  } finally { globalThis.setTimeout = timeout; globalThis.setInterval = interval; card.unmount(); chip.unmount(); }
}));

test('the chip opens on a click and closes on Escape (focus back on it, the key goes no further), on a press outside, on Tab out of it and on choosing a row', () => zh(() => {
  const slots = [], effects = [], listeners = [], focused = [];
  let cursor = 0;
  const hooks = { ...React,
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = initial; return [slots[index], value => { slots[index] = value; }]; },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(callback, deps) {
      const index = cursor++, previous = slots[index];
      if (previous && deps.every((value, i) => Object.is(value, previous.deps[i]))) return;
      effects.push(() => { previous?.cleanup?.(); slots[index] = { deps, cleanup: callback() }; });
    },
    useSyncExternalStore: (subscribe, snapshot) => snapshot() };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: { dataset: {}, lang: '' },
    addEventListener: (name, listener, capture) => listeners.push({ name, listener, capture }),
    removeEventListener: (name, listener) => listeners.splice(0, listeners.length, ...listeners.filter(entry => entry.name !== name || entry.listener !== listener)) } });
  try {
    const chipLoader = makeLoader({ '../terminal/terminal-screen': screenStub, '../home/send-to-agent': sendStub, react: hooks });
    chipLoader('shared/i18n.ts').applyLanguage('zh');
    const { SubagentChip } = chipLoader('features/agents/SubagentChip.tsx'), { CallsCard } = chipLoader('features/agents/AgentCalls.tsx');
    const terminal = chipTerminal('t-esc', [item('agent:a')]), popup = {}, elsewhere = {};
    // Slot 0 is the open state, 1 the anchor ref, 2 the chip ref: a mounted tree would fill the refs; here the anchor knows `popup` and the chip counts focus.
    const render = () => {
      cursor = 0;
      const tree = elements(SubagentChip({ terminal }));
      slots[1] = { current: { contains: node => node === popup } }; slots[2] = { current: { focus: () => focused.push('chip') } };
      while (effects.length) effects.shift()();
      return tree;
    };
    const chip = () => render().find(node => node.type === 'button' && node.props.className === 'button small subagent-chip');
    const anchor = () => render().find(node => node.props.className === 'subagent-chip-anchor');
    const dialog = () => render().find(node => node.props.role === 'dialog');
    const listener = name => listeners.filter(entry => entry.name === name).at(-1);

    render();
    assert.equal(dialog(), undefined, 'closed at first');
    chip().props.onClick();
    assert.ok(dialog(), 'a click opens it'); assert.equal(chip().props['aria-expanded'], true);
    assert.equal(dialog().props['aria-label'], '子 agent');
    const card = elements(dialog()).find(node => node.type === CallsCard);
    assert.equal(card.props.terminalId, 't-esc', 'the Agent tab\'s card for this terminal');
    // The chip's own ref (slot 2; the stand-in renders swap it after each draw, so the one the card got still focuses the chip).
    card.props.opener.current.focus();
    assert.deepEqual(focused.splice(0), ['chip'], 'a window a row opens gives focus back to the chip, as the popover is gone by then');

    // Escape closes it, puts focus back on the chip and is swallowed in the capture phase, before the terminal sees it.
    const swallowed = [];
    assert.equal(listener('keydown').capture, true);
    listener('keydown').listener({ key: 'a', stopPropagation: () => swallowed.push('a') });
    assert.ok(dialog(), 'another key leaves it open'); assert.deepEqual(swallowed, []);
    listener('keydown').listener({ key: 'Escape', stopPropagation: () => swallowed.push('Escape') });
    assert.equal(dialog(), undefined); assert.deepEqual([swallowed, focused], [['Escape'], ['chip']]);
    assert.equal(listeners.length, 0, 'its listeners are let go of once it is closed');

    // A press outside closes it; one inside does not.
    chip().props.onClick(); render();
    listener('pointerdown').listener({ target: popup }); assert.ok(dialog(), 'a press inside stays');
    listener('pointerdown').listener({ target: elsewhere }); assert.equal(dialog(), undefined, 'a press outside closes');

    // Tab out of the popover closes it; moving within it does not.
    chip().props.onClick();
    anchor().props.onBlur({ relatedTarget: popup }); assert.ok(dialog());
    anchor().props.onBlur({ relatedTarget: elsewhere }); assert.equal(dialog(), undefined);

    // Choosing a row closes it and hands focus back (the row has already asked for its member’s window); the popover's own space is no choice.
    chip().props.onClick(); focused.length = 0;
    dialog().props.onClick({ target: { closest: () => null } }); assert.ok(dialog());
    dialog().props.onClick({ target: { closest: selector => selector === '.activity-call-open' ? {} : null } });
    assert.equal(dialog(), undefined); assert.deepEqual(focused, ['chip']);
  } finally { if (previous) Object.defineProperty(globalThis, 'document', previous); else delete globalThis.document; }
}));

test("the chip's popover is the Agent tab's card on the menu colour, and the chip itself opens no view, writes nothing and expands nothing", () => {
  const css = readCss('src/features/agents/subagent-chip.css');
  assertRule(css, '.subagent-menu', {
    '--flow-ink': 'var(--text-1)', '--flow-muted': 'var(--text-2)', '--flow-faint': 'var(--text-3)', background: 'var(--bg-menu)',
  }, "the pane's ink levels and the menu fill");
  assert.equal(css.rule('.subagent-menu')['box-shadow'], undefined, 'no new shadow');
  assert.deepEqual(identifiers('src/features/agents/SubagentChip.tsx',
    ['openSplit', 'toggleSplit', 'closeSplit', 'openCall', 'openMemberWindow', 'agentrix', 'writeTerminal', 'onFocus', 'onExpand']), []);
});


// ---- a worker waiting for the owner: its own terminal, mounted by the member window ----------------------------------------------
// The terminal itself, with xterm and the bridge stood in and effects run at once.
function workerTerminal({ attach, epoch = 'e-3', selection = '' } = {}) {
  const written = [], handlers = {}, cleanups = [], log = [];
  class FakeTerminal {
    constructor(options) { this.options = options; this.cols = 80; this.rows = 24; }
    open() {} write(data) { written.push(data); } hasSelection() { return Boolean(selection); } getSelection() { return selection; }
    onData(callback) { handlers.data = callback; return { dispose() {} }; }
    onResize(callback) { handlers.resize = callback; return { dispose() {} }; }
    attachCustomKeyEventHandler(callback) { handlers.key = callback; }
    resize(cols, rows) { this.cols = cols; this.rows = rows; handlers.resize?.({ cols, rows }); }
    reset() { log.push('reset'); }
    dispose() { log.push('dispose'); }
  }
  const calls = [], copies = [], unavailable = [], errors = [];
  let push;
  const bridge = {
    attachWorkerTerminal: (...args) => { calls.push(['attach', ...args]); return attach ?? Promise.resolve({ ok: true, value: { epoch, seq: 5, data: 'old', cols: 100, rows: 30, awaiting: 'owner', exited: false } }); },
    onWorkerTerminalData: callback => { push = callback; return () => calls.push(['off']); },
    workerTerminalKeys: (...args) => calls.push(['keys', ...args]), resizeWorkerTerminal: (...args) => calls.push(['resize', ...args]),
    detachWorkerTerminal: (...args) => calls.push(['detach', ...args]), copy: text => { copies.push(text); return Promise.resolve({ ok: true }); },
  };
  const host = { clientWidth: 400, clientHeight: 300 };
  const react = { ...React, useRef: current => ({ current: current === null ? host : current }), useEffect: effect => { cleanups.push(effect()); } };
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window'), savedObserver = globalThis.ResizeObserver;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { agentrix: bridge } });
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  const loader = makeLoader({ react, '@xterm/xterm': { Terminal: FakeTerminal }, '@xterm/xterm/css/xterm.css': {}, '../terminal/terminal-fit': { fitTerminal() {} },
    '../terminal/terminal-font': { terminalFontFamily: () => 'mono' }, '../terminal/terminal-theme': { terminalOptions: {}, terminalTheme: () => ({}) }, '../../shared/platform': { isMac: false, isWindows: false } });
  loader('shared/i18n.ts').applyLanguage('zh');
  const tree = loader('features/agents/WorkerTerminal.tsx').WorkerTerminal({ terminalId: 't1', callId: 'dispatch:a', name: 'Opus', onError: message => errors.push(message), onUnavailable: () => unavailable.push(true) });
  const restore = () => { if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow); else delete globalThis.window; globalThis.ResizeObserver = savedObserver; };
  return { bridge, calls, written, handlers, host, log, copies, unavailable, errors, tree, push: packet => push(packet), cleanup: () => cleanups.forEach(clean => clean?.()), restore };
}

test('the worker terminal reads the scrollback then the stream in order, sends keys and sizes only for its own live epoch, and cleans up', async () => zh(async () => {
  const view = workerTerminal();
  try {
    const packet = (seq, data, over = {}) => ({ terminalId: 't1', callId: 'dispatch:a', epoch: 'e-3', seq, data, ...over });
    view.push(packet(4, 'stale')); view.push(packet(6, 'new')); view.push({ ...packet(1, 'other worker'), callId: 'dispatch:b' });
    await settle();
    assert.deepEqual(view.calls[0], ['attach', 't1', 'dispatch:a']);
    assert.deepEqual(view.written, ['old', 'new'], 'the scrollback first, then what came after it; an older or another worker’s packet is dropped');
    view.push(packet(6, 'again')); view.push(packet(7, '!'));
    assert.deepEqual(view.written, ['old', 'new', '!'], 'a repeated sequence number is not written twice');
    assert.equal(view.calls.some(call => call[0] === 'resize'), false, 'sizing the screen to the worker’s own size tells nobody');
    view.handlers.data('1');
    view.handlers.resize({ cols: 90, rows: 20 });
    view.host.clientWidth = 0; view.handlers.resize({ cols: 91, rows: 20 }); view.host.clientWidth = 400;
    assert.deepEqual(view.calls.filter(call => call[0] === 'keys' || call[0] === 'resize'), [['keys', 't1', 'dispatch:a', 'e-3', '1'], ['resize', 't1', 'dispatch:a', 'e-3', 90, 20]], 'keys and the size carry the epoch; a hidden view sends no size');
    for (let seq = 8; seq < 40; seq++) view.push(packet(seq, '.'));
    assert.deepEqual([view.log, view.calls.filter(call => call[0] === 'attach').length], [[], 1], 'a stream for the attached epoch never remounts or reads the snapshot again');
    view.push({ terminalId: 't1', callId: 'dispatch:a', epoch: 'e-3', exited: true, exitCode: 0 });
    view.handlers.data('2'); view.handlers.resize({ cols: 80, rows: 24 });
    assert.equal(view.calls.filter(call => call[0] === 'keys' || call[0] === 'resize').length, 2, 'an exited worker takes no more keys or sizes');
    view.cleanup();
    assert.deepEqual([view.log.at(-1), view.calls.at(-1)], ['dispose', ['detach', 't1', 'dispatch:a']], 'the screen is disposed and the worker detached');
    assert.deepEqual(view.log, ['dispose']);
    for (const name of ['onKeyDown', 'onPointerDown', 'onClick']) { const heard = []; view.tree.props[name]({ stopPropagation: () => heard.push(name) }); assert.deepEqual(heard, [name], `${name} goes no further`); }
  } finally { view.restore(); }
}));

test('a worker terminal retries a snapshot that still names the preceding epoch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const view = workerTerminal();
  try {
    await settle();
    const attach = view.bridge.attachWorkerTerminal;
    let requests = 0;
    view.bridge.attachWorkerTerminal = () => ++requests === 1 ? attach() : Promise.resolve({
      ok: true, value: { epoch: 'new', seq: 1, data: 'snapshot', cols: 80, rows: 24, exited: false },
    });
    view.push({ terminalId: 't1', callId: 'dispatch:a', epoch: 'new', seq: 2, data: 'live' });
    await settle();
    view.handlers.data('old-key');
    assert.equal(view.calls.some(call => call[0] === 'keys'), false);
    t.mock.timers.runAll(); await settle();
    assert.deepEqual(view.written, ['old', 'snapshot', 'live']);
    view.handlers.data('new-key');
    assert.deepEqual(view.calls.at(-1), ['keys', 't1', 'dispatch:a', 'new', 'new-key']);
  } finally { view.cleanup(); view.restore(); }
});

test('the worker terminal copies only a selection, never reads the clipboard, and says so when there is no terminal', async () => zh(async () => {
  const key = (view, init) => view.handlers.key({ type: 'keydown', preventDefault() {}, isComposing: false, ...init });
  const plain = workerTerminal();
  try {
    await settle();
    assert.equal(key(plain, { ctrlKey: true, code: 'KeyC' }), true, 'Ctrl+C without a selection reaches the CLI');
    assert.equal(key(plain, { ctrlKey: true, code: 'KeyV' }), false, 'paste is xterm’s own event, not a key it sends');
    assert.deepEqual(plain.copies, []);
  } finally { plain.restore(); }
  const selected = workerTerminal({ selection: 'answer' });
  try {
    await settle();
    assert.equal(key(selected, { ctrlKey: true, code: 'KeyC' }), false); assert.equal(key(selected, { ctrlKey: true, shiftKey: true, code: 'KeyC' }), false);
    assert.deepEqual(selected.copies, ['answer', 'answer'], 'an explicit copy of the selection, through the bridge');
  } finally { selected.restore(); }
  const none = workerTerminal({ attach: Promise.resolve({ ok: true, value: null }) });
  try { await settle(); assert.deepEqual([none.unavailable, none.written], [[true], []], 'no terminal for this worker: the view says so'); } finally { none.restore(); }
  const failed = workerTerminal({ attach: Promise.resolve({ ok: false, error: 'no worker' }) });
  try { await settle(); assert.deepEqual([failed.errors, failed.unavailable, failed.written], [['no worker'], [true], []], 'a refusal is reported'); } finally { failed.restore(); }
  // The same worker's PTY started over: a new epoch reads the snapshot once, resets the screen and keys carry the new epoch; a repeat of an epoch already tried, or the same epoch again, changes nothing.
  const moved = workerTerminal();
  try {
    await settle();
    const next = { ok: true, value: { epoch: 'e-4', seq: 1, data: 'fresh', cols: 80, rows: 24, awaiting: 'owner', exited: false } };
    moved.bridge.attachWorkerTerminal = () => Promise.resolve(next);
    for (let seq = 1; seq < 5; seq++) moved.push({ terminalId: 't1', callId: 'dispatch:a', epoch: 'e-4', seq, data: 's' + seq });
    await settle();
    moved.handlers.data('y');
    assert.deepEqual([moved.log, moved.written.slice(-4), moved.calls.at(-1)], [['reset'], ['fresh', 's2', 's3', 's4'], ['keys', 't1', 'dispatch:a', 'e-4', 'y']], 'one re-read, the screen reset once, the stream continues after the snapshot');
  } finally { moved.restore(); }
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { agentrix: {} } });
  try {
    const old = [];
    const react = { ...React, useRef: current => ({ current: current === null ? {} : current }), useState: start => [start, () => {}], useEffect: effect => effect() };
    makeLoader({ react, '@xterm/xterm': { Terminal: class {} }, '@xterm/xterm/css/xterm.css': {} })('features/agents/WorkerTerminal.tsx').WorkerTerminal({ terminalId: 't', callId: 'c', name: 'n', onError() {}, onUnavailable: () => old.push(true) });
    assert.deepEqual(old, [true], 'an older preload without the worker terminal bridge is the same as none');
  } finally { if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow); else delete globalThis.window; }
}));
