const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

// 停止 for one member's task: in its window's head and in its card's menu, asked once in place, with what became of it in words.
const icons = new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
const role = (id, name) => ({ id, name, source: 'custom', kind: 'member', enabled: true, duty: '', detail: '', outputs: '' });
const info = { conductor: true, lead: 'lead', currentRoles: null, catalog: [], effective: {}, current: {}, routing: { state: 'trusted' }, roles: [role('lead', '总指挥'), role('backend', '后端')] };
const team = { names: new Map([['lead', { name: '总指挥', custom: false }], ['backend', { name: '后端', custom: false }]]), conductor: true, lead: 'lead' };

// State and refs are kept by each component's place in the tree; an effect runs after the draw when its dependencies changed. A ref's node
// answers querySelector for one attribute or one class with what is drawn under it, and notes what took the focus.
function screen(t, stopAgent) {
  const places = new Map(), focused = [], events = [], listen = { addEventListener() {}, removeEventListener() {} };
  let slots = null, cursor = 0, effects = [], tree = [], make = null, seen = new Set();
  const slot = init => { const at = cursor++; return slots[at] ??= init(); };
  const effect = (run, deps) => { const held = slot(() => ({})); if (!deps || !held.deps || deps.some((dep, at) => !Object.is(dep, held.deps[at]))) { held.deps = deps; effects.push(run); } };
  const hooks = { ...React, useEffect: effect, useLayoutEffect: effect, useMemo: run => run(), useCallback: run => run, useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useRef: current => slot(() => ({ current })),
    useState(initial) { const held = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
      return [held.value, next => { held.value = typeof next === 'function' ? next(held.value) : next; }]; } };
  const walk = (node, at) => {
    if (Array.isArray(node)) return node.flatMap((child, index) => walk(child, `${at}/${child?.key ?? index}`));
    if (!React.isValidElement(node)) return node == null || typeof node === 'boolean' ? [] : [String(node)];
    if (typeof node.type === 'function') {
      const key = `${at}:${node.type.name}:${node.key}`, outer = [slots, cursor];
      seen.add(key);
      if (!places.has(key)) places.set(key, []);
      slots = places.get(key); cursor = 0;
      const drawn = node.type(node.props);
      [slots, cursor] = outer;
      return walk(drawn, key);
    }
    const host = { type: node.type, props: node.props, children: walk(node.props.children, `${at}/${String(node.type)}`) };
    if (typeof node.type !== 'string') return host.children;
    if (node.props.ref) node.props.ref.current = { offsetWidth: 182, offsetHeight: 120, contains: () => true, querySelectorAll: () => [],
      querySelector: ask => { const hit = all(host.children).find(item => ask.startsWith('[') ? Object.hasOwn(item.props, ask.slice(1, -1)) : item.props.className === ask.slice(1));
        return hit ? { focus: () => focused.push(text(hit) || hit.props['aria-label']) } : null; } };
    return [host];
  };
  const all = (nodes = tree) => nodes.flatMap(node => typeof node === 'string' ? [] : [node, ...all(node.children)]);
  const text = node => typeof node === 'string' ? node : node.children.map(text).join('');
  const relative = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/;
  const seats = rendererLoader({ react: hooks }, relative)('src/features/agents/team-directory.ts');
  const load = rendererLoader({ react: hooks, '@phosphor-icons/react': icons, './Markdown': { Markdown: ({ text: words }) => words },
    './team-directory.ts': { ...seats, useDirectorySeats: () => info },
    './useRunView.ts': { useRunView: () => ({ loaded: true, view: null }) }, './useSeatNames.ts': { useTeam: () => team, useSeatNames: () => team.names } }, relative);
  const body = {};
  stubGlobals(t, { window: { agentrix: { stopAgent }, innerWidth: 1000, innerHeight: 800, dispatchEvent: event => { events.push(event.detail); return true; }, ...listen },
    document: { body, activeElement: null, documentElement: { dataset: {}, lang: '' }, getElementById: () => null, ...listen } });
  load('src/shared/i18n.ts').applyLanguage('zh');
  const draw = () => { for (let round = 0; round < 3; round++) {
    effects = []; seen = new Set(); tree = walk(make(), 'root');
    for (const key of places.keys()) if (!seen.has(key)) places.delete(key);
    effects.forEach(run => run());
  } };
  const button = name => all().find(node => node.type === 'button' && [node.props['aria-label'], text(node)].includes(name));
  return { load, draw, all, text, button, focused, events,
    show(next) { make = next; draw(); },
    async press(node, event = {}) { node.props.onClick({ currentTarget: {}, ...event }); for (let turn = 0; turn < 10; turn++) await Promise.resolve(); draw(); },
    note: name => all().filter(node => String(node.props.className).split(' ').includes(name)).map(text) };
}
const item = (id, patch = {}) => ({ id: `dispatch:${id}`, state: 'running', role: '执行', title: `任务 ${id}`, startedAt: Date.now() - 60_000, endedAt: null, viewable: true, hidden: false,
  seat: 'backend', seatName: '后端', seatSource: 'declared', expected: null, ...patch });
const project = items => ({ id: 'p', name: 'p', terminals: [{ id: 't1', title: '终端 1', agent: 'claude', cliActive: false, prompts: [], agentUsage: { calls: [{ agent: 'Claude Code',
  provider: 'Anthropic', model: 'claude-sonnet-5-5', effort: 'high', fast: false, preparing: 0, running: 0, reviewing: 0, tasks: [], items }] } }] });
function memberWindow(t, items, stopAgent, request = {}) {
  const ui = screen(t, stopAgent), state = { items, closed: 0 }, { MemberWindow } = ui.load('src/features/agents/MemberWindow.tsx');
  ui.show(() => React.createElement(MemberWindow, { project: project(state.items), lead: undefined,
    request: { projectId: 'p', seat: 'backend', ...request }, onClose() { state.closed++; }, onMention() {} }));
  return Object.assign(ui, { state });
}
function cardMenu(t, items, stopAgent) {
  const ui = screen(t, stopAgent), { TeamDirectory } = ui.load('src/features/agents/TeamDirectory.tsx');
  ui.show(() => React.createElement(TeamDirectory, { project: project(items), lead: undefined, previewOpen: false }));
  ui.open = () => {
    const card = ui.all().find(node => node.type === 'li' && ui.text(node).includes('后端'));
    card.props.onContextMenu({ preventDefault() {}, clientX: 5, clientY: 5,
      currentTarget: { getBoundingClientRect: () => ({}), querySelector: () => ({ focus: () => ui.focused.push('card') }) } }); ui.draw();
  };
  ui.open();
  return ui;
}
const receipt = (status, reason) => ({ ok: true, value: { status, ...(reason && { reason }) } });

test('the window’s head asks once in place, stops on 停止 alone, and says the stop is under way', async t => {
  const calls = [], answer = Promise.withResolvers();
  const ui = memberWindow(t, [item('a')], (...args) => { calls.push(args); return answer.promise; });
  await ui.press(ui.button('停止：任务 a'));
  assert.ok(ui.all().some(node => node.props.role === 'group' && node.props['aria-label'] === '停止这个任务？'));
  assert.deepEqual([calls, ui.focused.at(-1)], [[], '取消'], 'nothing is sent yet, and Enter pressed again does not stop it');
  let kept = 0;
  ui.all().find(node => node.props.className === 'member-window-stop').props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() { kept++; } }); ui.draw();
  assert.deepEqual([kept, ui.state.closed, !!ui.button('取消'), ui.focused.at(-1)], [1, 0, false, '停止：任务 a'], 'Esc takes back the question, not the window');
  await ui.press(ui.button('停止：任务 a')); await ui.press(ui.button('停止'));
  assert.deepEqual(calls, [['t1', 'dispatch:a']]);
  assert.deepEqual([ui.button('停止：任务 a').props['aria-disabled'], ui.note('member-window-stop-note')], [true, ['正在停止']]);
  await ui.press(ui.button('停止：任务 a'));
  assert.ok(!ui.button('取消'), 'a second press while it is out asks nothing');
});

test('what became of the stop is said in words, by one helper for every place that stops a run', async t => {
  const said = [
    [receipt('queued'), '停止请求已排队，它收到后就会停下。'], [receipt('delivered'), '已停止'], [receipt('consumed'), '已停止'],
    [{ ok: false, error: '角色已结束。' }, '角色已结束。'], [receipt('rejected', 'worker_ended_before_read'), '角色已结束。'],
    [receipt('unknown'), '未能确认角色已经停止，请稍后重试。'], [receipt('rejected', 'stop_failed'), '未能确认角色已经停止，请稍后重试。'],
    [receipt('rejected', '通道忙'), '没能停止它：通道忙'], [{ ok: false, error: '角色还没准备好，请稍后再试。' }, '没能停止它：角色还没准备好，请稍后再试。'],
  ];
  for (const [answer, words] of said) {
    const ui = memberWindow(t, [item('a')], async () => answer);
    await ui.press(ui.button('停止：任务 a')); await ui.press(ui.button('停止'));
    assert.deepEqual(ui.note('member-window-stop-note'), [words]);
    assert.ok(!ui.button('停止：任务 a').props['aria-disabled'], 'it can be asked again while the run is listed as live');
  }
  const ui = memberWindow(t, [item('a')], () => Promise.reject(new Error('断开')));
  await ui.press(ui.button('停止：任务 a')); await ui.press(ui.button('停止'));
  assert.deepEqual(ui.note('member-window-stop-note'), ['没能停止它：断开']);
  const { settleStuck } = ui.load('src/features/agents/StuckDialog.tsx'), settle = answer => {
    window.agentrix.stopAgent = async () => answer;
    return settleStuck({ projectId: 'p', row: { terminalId: 't1', item: item('a') }, runId: 'a', resume: false });
  };
  assert.deepEqual([await settle(receipt('queued')), await settle(receipt('rejected')), await settle(receipt('rejected', '通道忙')), await settle({ ok: false, error: '断开' })],
    [null, '未能确认角色已经停止，请稍后重试。', '通道忙', '断开'], 'the stuck dialog keeps its answers');
});

test('a task held or starting can be stopped; a finished one and a helper without its own run have no button', async t => {
  for (const patch of [{ state: 'starting' }, { state: 'starting', waitingFor: { kind: 'resources', reason: 'memory', freePercent: 8 } }]) {
    const calls = [], ui = memberWindow(t, [item('a', patch)], async (...args) => { calls.push(args); return receipt('queued'); });
    await ui.press(ui.button('停止：任务 a')); await ui.press(ui.button('停止'));
    assert.deepEqual(calls, [['t1', 'dispatch:a']]);
  }
  const done = memberWindow(t, [item('a', { state: 'done', endedAt: Date.now() })], null, { runId: 'a' });
  assert.ok(done.note('member-window-title')[0].includes('任务 a') && !done.button('停止：任务 a'));
  assert.ok(!memberWindow(t, [item('a', { id: 'agent:a' })], null).button('停止：任务 a'));
  // It ends by itself while the question stands: the question goes, and the focus it held returns to the head, where Esc works.
  const ui = memberWindow(t, [item('a')], null);
  await ui.press(ui.button('停止：任务 a'));
  ui.state.items = [item('a', { state: 'done', endedAt: Date.now() })]; document.activeElement = document.body; ui.draw();
  assert.ok(!ui.button('取消') && !ui.button('停止：任务 a'));
  assert.match(ui.focused.at(-1), /^后端/);
});

test('a card’s menu stops its one task after asking in the menu, returns the focus to the card and says there what became of it', async t => {
  const calls = [], ui = cardMenu(t, [item('a')], async (...args) => { calls.push(args); return receipt('queued'); });
  await ui.press(ui.button('停止'));
  assert.deepEqual([calls, ui.focused.at(-1), ui.note('team-menu-ask')], [[], '取消', ['停止这个任务？']]);
  await ui.press(ui.button('取消'));
  assert.deepEqual([calls, ui.focused.at(-1), ui.button('停止')], [[], 'card', undefined]);
  ui.open(); await ui.press(ui.button('停止')); await ui.press(ui.button('停止：任务 a'));
  assert.deepEqual([calls, ui.focused.at(-1), ui.events], [[['t1', 'dispatch:a']], 'card', []], 'no window opens and nothing asks for a project');
  assert.deepEqual(ui.note('team-member-notice'), ['停止请求已排队，它收到后就会停下。']);
});

test('with several tasks the menu’s 停止 opens the window on the live ones; with none there is no 停止', async t => {
  const failed = item('f', { failure: { reason: 'error', exitCode: 1 }, endedAt: Date.now() });
  const ui = cardMenu(t, [item('a'), item('b'), failed], null);
  await ui.press(ui.button('停止'));
  assert.equal(ui.events.length, 1);
  assert.deepEqual([ui.events[0].seat, 'last' in ui.events[0], ui.button('取消')], ['backend', false, undefined]);
  assert.equal(cardMenu(t, [], null).button('停止'), undefined);
});
