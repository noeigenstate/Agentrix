const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { progressOf } = require('../electron/features/run-steps/run-steps.mjs');

// A member at rest whose card says it handed a task back: the card and its menu open that task with its report, and 停止 is a filled square.
const relative = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/, IDLE = '现在没有在做的任务模型 Sonnet 5.5', OVER = '这个成员最近一次的任务 · 已结束 · 现在没有在做的任务';
const icons = new Proxy({}, { get: (_, icon) => ({ weight }) => React.createElement('svg', { 'data-icon': icon, 'data-weight': weight }) });
const role = (id, name) => ({ id, name, source: 'custom', kind: 'member', enabled: true, duty: '', detail: '', outputs: '' });
const info = { conductor: true, lead: 'lead', currentRoles: null, catalog: [], effective: {}, routing: { state: 'trusted' }, roles: [role('lead', '总指挥'), role('backend', '后端')],
  current: { backend: { model: 'claude-sonnet-5-5', effort: 'high' } } };
const item = (id, patch = {}) => ({ id: `dispatch:${id}`, state: 'running', role: '执行', title: `任务 ${id}`, startedAt: Date.now() - 60_000, endedAt: null, viewable: true, hidden: false,
  seat: 'backend', seatSource: 'declared', expected: null, ...patch });
// Ended a minute ahead: a reply is unread only when it ended after the directory first saw the project.
const ended = (id, patch = {}) => item(id, { state: 'done', hidden: true, endedAt: Date.now() + 60_000, ...patch });
const view = (runId, patch = {}) => ({ runId, seat: 'backend', title: `任务 ${runId}`, agent: 'claude', model: 'claude-sonnet-5-5', state: 'done', failure: null, startedAt: 1, endedAt: 2,
  steps: [], progress: progressOf([], { live: false, failed: false, result: null }), report: '两处都改好了。', result: null, missing: null, revision: 1, omitted: 0, ...patch });

// The directory and the window it opens, drawn together: state and refs are kept by each component's place in the tree, effects run after a draw.
let projects = 0;
function screen(t, items, runs = {}) {
  const id = `last-${++projects}`, places = new Map(), state = { items, request: null }, listen = { addEventListener() {}, removeEventListener() {} };
  let slots = null, cursor = 0, effects = [], tree = [];
  const slot = init => { const at = cursor++; return slots[at] ??= init(); };
  const effect = (run, deps) => { const held = slot(() => ({})); if (!deps || !held.deps || deps.some((dep, at) => !Object.is(dep, held.deps[at]))) { held.deps = deps; effects.push(run); } };
  const hooks = { ...React, useEffect: effect, useLayoutEffect: effect, useMemo: run => run(), useCallback: run => run, useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useRef: current => slot(() => ({ current })),
    useState(initial) { const held = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
      return [held.value, next => { held.value = typeof next === 'function' ? next(held.value) : next; }]; } };
  const walk = (node, at) => {
    if (Array.isArray(node)) return node.flatMap((child, index) => walk(child, `${at}/${child?.key ?? index}`));
    if (!React.isValidElement(node)) return node == null || typeof node === 'boolean' ? [] : [String(node)];
    if (typeof node.type !== 'function') return [{ type: node.type, props: node.props, children: walk(node.props.children, `${at}/${String(node.type)}`) }];
    const key = `${at}:${node.type.name}:${node.key}`, outer = [slots, cursor];
    if (!places.has(key)) places.set(key, []);
    slots = places.get(key); cursor = 0;
    const drawn = node.type(node.props);
    [slots, cursor] = outer;
    return walk(drawn, key);
  };
  const all = (nodes = tree) => nodes.flatMap(node => typeof node === 'string' ? [] : [node, ...all(node.children)]);
  const text = node => typeof node === 'string' ? node : node.children.map(text).join('');
  const seats = rendererLoader({ react: hooks }, relative)('src/features/agents/team-directory.ts');
  const useRunView = (_project, runId) => runId ? { loaded: true, view: runs[runId] ?? null } : { loaded: false, view: null };
  const load = rendererLoader({ react: hooks, '@phosphor-icons/react': icons, './Markdown': { Markdown: ({ text: words }) => words }, './useRunView.ts': { useRunView },
    './team-directory.ts': { ...seats, useDirectorySeats: () => info },
    './useSeatNames.ts': { useTeam: () => ({ names: new Map(), conductor: true, lead: 'lead' }), useSeatNames: () => new Map() } }, relative);
  stubGlobals(t, { ...listen, window: { agentrix: {}, innerWidth: 1000, innerHeight: 800, dispatchEvent: event => { state.request = event.detail; return true; }, ...listen },
    document: { body: {}, activeElement: null, documentElement: { dataset: {}, lang: '' }, ...listen } });
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { TeamDirectory } = load('src/features/agents/TeamDirectory.tsx'), { MemberWindow } = load('src/features/agents/MemberWindow.tsx');
  const draw = () => { for (let round = 0; round < 3; round++) {
    const calls = [{ agent: 'Claude Code', provider: 'Anthropic', model: 'claude-sonnet-5-5', effort: 'high', fast: false, tasks: [], items: state.items }];
    const project = { id, name: 'p', terminals: [{ id: 't1', title: '终端 1', agent: 'claude', cliActive: false, prompts: [], agentUsage: { calls } }] };
    effects = [];
    tree = walk([React.createElement(TeamDirectory, { key: 'tab', project, previewOpen: false, onShowRoom: async () => true }),
      state.request && React.createElement(MemberWindow, { key: 'window', project, request: state.request, onClose() {}, onMention() {} })], 'root');
    effects.forEach(run => run());
  } };
  const word = name => all().filter(node => String(node.props.className).split(' ').includes(name)).map(text);
  const card = () => all().filter(node => node.type === 'li' && String(node.props.className).startsWith('team-member '))[1];
  draw();
  return { draw, word, card, state, title: () => all().filter(node => node.type === 'h2').map(text),
    openCard() { all(card().children).find(node => node.type === 'button').props.onClick({ currentTarget: {} }); draw(); },
    openMenu() { card().props.onContextMenu({ preventDefault() {}, currentTarget: { getBoundingClientRect: () => ({ left: 0, bottom: 0 }), querySelector: () => null } }); draw(); },
    press(name) { all().find(node => node.type === 'button' && text(node) === name).props.onClick({}); draw(); },
    stops: () => all().filter(node => node.props['data-icon'] === 'Stop').map(node => node.props['data-weight']) };
}

test('a card that says 已交回 opens that task with its report and says it is over; read once, the card and its menu open it again', t => {
  const ui = screen(t, [ended('a')], { a: view('a') });
  assert.deepEqual(ui.word('team-member-preview').at(-1), '已交回：任务 a');
  ui.openCard();
  assert.deepEqual([ui.title(), ui.word('member-window-sub'), ui.word('member-window-idle')], [['任务 a'], [OVER], []]);
  assert.match(ui.word('member-window-report')[0], /^最终汇报两处都改好了。/);
  assert.deepEqual([ui.word('member-window-status'), ui.word('member-window-stop')], [['待命'], []], 'nothing runs, nothing to stop');
  assert.equal(ui.word('team-member-preview').at(-1), '待命 · Sonnet 5.5');
  for (const again of [() => ui.openCard(), () => { ui.openMenu(); ui.press('看它在做什么'); }]) {
    ui.state.request = null; again();
    assert.deepEqual(ui.title(), ['任务 a']);
  }
});

test('a member that never had a task, and one whose report is no longer kept, read the one sentence', t => {
  for (const [items, runs] of [[[], {}], [[ended('a')], {}], [[ended('a')], { a: view('a', { report: null, missing: 'not-kept' }) }]]) {
    const ui = screen(t, items, runs);
    ui.openCard();
    assert.deepEqual([ui.word('member-window-idle'), ui.title(), ui.word('member-window-quiet')], [[IDLE], [], []]);
  }
});

test('a task that starts while the report is open takes the window and keeps it once it ends; a failure stays', t => {
  const runs = { a: view('a'), b: view('b', { state: 'running', report: null, endedAt: null }) }, ui = screen(t, [ended('a')], runs);
  ui.openCard(); ui.state.items = [ended('a'), item('b')]; ui.draw();
  assert.deepEqual([ui.title(), ui.word('member-window-sub')], [['任务 b'], []]);
  ui.state.items = [ended('a')]; runs.b = view('b', { report: 'b 也好了。' }); ui.draw();
  assert.deepEqual(ui.title(), ['任务 b']); assert.match(ui.word('member-window-report')[0], /b 也好了。/);

  const failure = { reason: 'error', exitCode: 2 }, failed = screen(t, [ended('f', { failure })], { f: view('f', { state: 'failed', failure, report: null }) });
  failed.openCard(); failed.state.items = [ended('f', { failure }), item('b')]; failed.draw();
  assert.deepEqual([failed.title(), failed.word('member-window-sub')], [['任务 f'], ['这个成员最近一次的任务']], 'and nothing claims that nothing runs');
});

test('a stopped task’s card opens that task with what happened, also when no step was kept, before and after the lead has read it', t => {
  const failure = { reason: 'killed', exitCode: 1, stoppedBy: 'owner' };
  for (const patch of [{ state: 'reviewing', hidden: false }, {}]) {
    const ui = screen(t, [ended('a', { failure, ...patch })], { a: view('a', { state: 'stopped', failure, report: null }) });
    ui.openCard();
    assert.deepEqual([ui.title(), ui.word('member-window-sub'), ui.word('member-window-reason'), ui.word('member-window-stop')], [['任务 a'], [OVER], ['已停止'], []]);
    assert.equal(ui.word('team-member-preview').at(-1), '待命 · Sonnet 5.5', 'seen once');
  }
});

test('停止 is a filled square in the window, in the card’s menu and in the menu’s question', t => {
  const ui = screen(t, [item('a')], { a: view('a', { state: 'running', report: null, endedAt: null }) });
  ui.openCard(); assert.deepEqual(ui.stops(), ['fill']);
  ui.state.request = null; ui.openMenu(); assert.deepEqual(ui.stops(), ['fill']);
  ui.press('停止'); assert.deepEqual(ui.stops(), ['fill']);
});
