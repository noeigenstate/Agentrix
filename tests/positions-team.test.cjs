// Two positions on the owner's screen: the card's badge and the switch 两个岗位 in the team window.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const team = require('./fixtures/team-seats.json');
const seats = require('../src/features/agents/routing-seats.ts');
const { roleKind, roleLocks } = require('../electron/features/routing/role-rules.mjs');

const relative = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/, noop = () => null;
const icons = new Proxy({}, { get: (cache, name) => cache[name] ??= Object.defineProperty(() => null, 'name', { value: String(name) }) });
const settle = async () => { for (let turn = 0; turn < 30; turn++) await null; };
const words = node => Array.isArray(node) ? node.map(words).join('') : ['string', 'number'].includes(typeof node) ? String(node) : words(node?.props?.children ?? []);

// A view drawn whole without a DOM; every part keeps its own state while it shows. shown: the positions asked for.
function view(t, file, name, props, { agentrix = {}, stubs = {} } = {}) {
  const places = new Map(), shown = [], listen = { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };
  let place, cursor, effects, nodes, dirty;
  const slot = make => place[cursor++] ??= make();
  const useEffect = (run, deps) => {
    const held = slot(() => ({}));
    if (deps && held.deps?.every((value, index) => Object.is(value, deps[index]))) return;
    held.deps = deps; effects.push(() => { held.off?.(); held.off = run(); });
  };
  const useState = initial => {
    const held = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
    return [held.value, next => { const value = typeof next === 'function' ? next(held.value) : next; if (!Object.is(value, held.value)) { held.value = value; dirty = true; } }];
  };
  const hooks = { ...React, useEffect, useLayoutEffect: useEffect, useState, useId: () => 'id', useRef: value => slot(() => ({ current: value })),
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(), useMemo: make => make(), useCallback: run => run };
  const visit = (node, where) => {
    if (Array.isArray(node)) return node.forEach((child, index) => visit(child, `${where}/${child?.key ?? index}`));
    if (!node?.props) return;
    nodes.push(node);
    const key = `${where}/${node.type.name ?? String(node.type)}`;
    if (typeof node.type !== 'function') return visit(node.props.children, key);
    if (!places.has(key)) places.set(key, []);
    place = places.get(key); cursor = 0;
    visit(node.type(node.props), key);
  };
  stubGlobals(t, { window: { agentrix, innerWidth: 1280, innerHeight: 900, ...listen },
    document: { activeElement: null, documentElement: { dataset: {}, lang: '' }, elementFromPoint: noop, ...listen } });
  const load = rendererLoader({ react: hooks, 'react-dom': { createPortal: node => node }, '@phosphor-icons/react': icons,
    './active-terminal': { useActiveTerminal: noop, setActiveTerminal: noop, showPosition: (...asked) => shown.push(asked) }, ...stubs }, relative);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const View = load(file)[name];
  const all = () => {
    do { dirty = false; effects = []; nodes = []; visit(React.createElement(View, props), ''); effects.forEach(run => run()); } while (dirty);
    return nodes;
  };
  const find = (key, value) => all().find(node => value === undefined ? node.props[key] !== undefined : node.props[key] === value);
  const press = (key, value) => { find(key, value).props.onClick({ detail: 1, currentTarget: {} }); all(); };
  const text = () => all().map(node => typeof node.type === 'string' && typeof node.props.children === 'string' ? node.props.children : '').join('\n');
  return { all, find, press, shown, text };
}

const pane = (id, patch = {}) => ({ id, sessionId: `s-${id}`, status: 'running', cliActive: true, agent: 'claude', codexActivity: 'complete', prompts: [], needsInput: null,
  mainTurn: { state: 'complete', updatedAt: 5, background: null }, agentUsage: { calls: [] }, ...patch });
const busy = { codexActivity: 'working', mainTurn: { state: 'working', updatedAt: 5, background: null } };
const project = (researcher, manager, patch = {}) => ({ id: 'p1', name: '示例商店', kind: 'local', status: 'codex', cliActive: true, agent: 'claude', codexActivity: 'working', unread: 0,
  lastCompletedAt: null, positions: { researcher: 'r', manager: 'm' }, terminals: [pane('r', researcher), pane('m', manager)], ...patch });

function card(t, item) {
  const opened = [], stubs = { './native-store.ts': { useNativeValue: select => select(new Map()), nativeTells: noop }, './ProjectTerminals': { ProjectTerminals: noop },
    './ActivityPane': { ActivityPane: noop }, './SubagentChip': { SubagentChip: noop }, './voice-input': { useVoice: noop }, './ProjectImageDialog': {} };
  const drawn = view(t, 'src/features/workspace/ProjectPanel.tsx', 'ProjectPanel', { project: item, hidden: false, focused: false, index: 0, onFocus: id => opened.push(id) }, { stubs });
  const badge = drawn.all().find(node => String(node.props.className).startsWith('status-badge') && typeof node.type === 'string');
  return { drawn, opened, badge, said: words(badge), panel: drawn.all().find(node => node.type === 'article').props };
}

test('the badge tells the more pressing position, and an unread answer shows while the manager works on', t => {
  const unread = card(t, project({}, busy, { unread: 1, lastCompletedAt: Date.now() }));
  assert.equal(unread.said, '等待你查看');
  assert.match(unread.panel.className, /has-unread attention-active/);
  assert.match(card(t, project({ waitingFor: { reason: 'memory' } }, busy)).said, /等待系统资源/, 'waiting for memory comes before working');
  assert.equal(card(t, project({}, { mainTurn: { state: 'interrupted' }, codexActivity: 'interrupted' }, { codexActivity: 'interrupted' })).said, '已停止');
  assert.equal(card(t, project({}, busy, { positions: null, unread: 1 })).said, '正在处理', 'one lead is told as before');
});

test('a click on a waiting badge opens the position that waits; a working one is no button', t => {
  const asking = card(t, project(busy, { ...busy, needsInput: '允许运行命令？' }, { unread: 1 }));
  assert.deepEqual([asking.badge.type, asking.badge.props['aria-label']], ['button', '示例商店，工程经理，需要你决定']);
  asking.badge.props.onClick();
  assert.deepEqual([asking.opened, asking.drawn.shown], [['p1'], [['p1', 'manager']]]);
  assert.equal(card(t, project(busy, busy)).badge.type, 'span');
});

const role = item => {
  const kind = roleKind(item.id, ['developer']), on = kind === 'lead';
  return { ...item, source: 'builtin', kind, enabled: on, fresh: false, defaultEnabled: on, locked: roleLocks(kind, 'builtin') };
};
const teamInfo = patch => ({ seats: team.seats, roles: team.roles.map(role), lead: 'orchestrator', authors: ['developer'], leadAgent: 'claude', leads: {}, defaults: team.defaults,
  template: { roles: {} }, config: { roles: {}, conductor: true }, effective: { ...team.defaults, 'research-lead': team.defaults.orchestrator }, current: null, currentRoles: null, catalog: [],
  installed: { claude: true, codex: true }, issues: [], routing: { layer: 'file', state: 'trusted', remote: false, path: '.agentrix/routing.json', digest: 'one', actions: [] }, ...patch });

function dialog(t, { info = teamInfo(), answer = { ok: true }, projectId = 'p1' } = {}) {
  const saves = [], asked = [], ask = action => async id => { asked.push([action, id]); return answer; };
  const saveRouting = async (...args) => {
    saves.push(args);
    info = { ...info, config: args[2], routing: { ...info.routing, digest: 'two' } };
    return { ok: true, digest: 'two' };
  };
  const agentrix = { routingSeats: async () => info, onRouting: () => noop, saveRouting, leadPositions: { split: ask('split'), join: ask('join') } };
  const drawn = view(t, 'src/features/agents/SeatsDialog.tsx', 'SeatsDialog', { info, projectId, onClose: noop, onError: assert.fail },
    { agentrix, stubs: { './useProjectReorder': { useReorder: () => ({}) }, './TeamMemoryTab': { TeamMemoryTab: noop } } });
  return { ...drawn, saves, asked };
}
const split = { roles: { 'research-lead': { enabled: true, model: 'opus', effort: 'high' } }, conductor: true };

test('两个岗位 is a switch of the draft: two tiles, one line on the running conversation, saved with the team', async t => {
  const box = dialog(t);
  box.press('data-positions');
  assert.deepEqual(box.all().filter(node => /is-lead/.test(node.props.className)).map(node => node.props['aria-label']), ['研究员', '工程经理']);
  assert.match(box.text(), /现在的对话会成为工程经理，手上的工作照常继续；研究员开一个新的对话。/);
  assert.equal(box.saves.length, 0);
  box.press('data-save'); await settle();
  assert.deepEqual([box.saves[0][2].roles, box.asked], [{ 'research-lead': { enabled: true } }, [['split', 'p1']]]);
  assert.match(box.text(), /研究员开了新的对话，工程经理的工作没有停/);
});

test('a refusal of main is said in words, and joining says what becomes of the two conversations', async t => {
  const box = dialog(t, { info: teamInfo({ config: split }), answer: { ok: false, reason: '工程经理正在停止。' } });
  box.press('data-positions');
  assert.match(box.text(), /研究员的对话收进「以前的对话」/);
  box.press('data-save'); await settle();
  assert.deepEqual([box.asked, words(box.find('data-kind', 'error'))], [[['join', 'p1']], '没有合回一个总指挥：工程经理正在停止。']);
});

test('the switch is offered only for a local project in conductor mode, never in the template', t => {
  const offered = options => !!dialog(t, options).find('data-positions'), box = dialog(t, { info: teamInfo({ config: split }) });
  assert.equal(offered({ info: teamInfo({ config: { roles: {} } }) }), false);
  assert.equal(offered({ info: teamInfo({ routing: { ...teamInfo().routing, remote: true } }) }), false);
  assert.equal(offered({ projectId: null }), false);
  box.press('data-scope', 'template');
  assert.equal(!!box.find('data-positions'), false);
});

test('the Researcher runs its own model, or the lead’s without Ultracode, and the two go with conductor mode', () => {
  const info = teamInfo(), lead = { model: 'opus', effort: 'high', ultracode: true }, own = { 'research-lead': { enabled: true, model: 'sonnet', effort: 'low' } };
  const seatOf = config => seats.resolveDraftSeats(info.defaults, seats.draftRoles(info, config), config, info.catalog)['research-lead'];
  const follows = seatOf({ conductor: true, roles: { orchestrator: lead, 'research-lead': { enabled: true } } });
  assert.deepEqual([follows.model, follows.ultracode], ['opus', undefined]);
  assert.equal(seatOf({ ...split, roles: own }).model, 'sonnet');
  assert.equal(seats.cleanDraft(info, { ...split, conductor: false }).roles['research-lead'].enabled, false);
  assert.equal(seats.movesLead(info, split, { ...split, roles: own }, 'research-lead'), true);
});

test('the switches take a line of their own once the leads fill the row, and a narrow window wraps the leads too', () => {
  const css = readCss('src/features/agents/seats-dialog.css');
  assertRule(css, '.seats-top.has-switches', { 'flex-wrap': 'wrap' });
  assertRule(css, '.seats-top-switches', { 'flex-wrap': 'wrap', 'max-width': '100%' });
  const narrow = css.blocks.find(({ selector, context }) => selector === '.seats-top-who' && context.length);
  assert.match(narrow.context[0], /width < 960px/);
  assert.deepEqual([narrow.properties['flex-basis'], narrow.properties['flex-wrap']], ['100%', 'wrap']);
});
