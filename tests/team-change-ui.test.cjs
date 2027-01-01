const { test, before, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

// A change the lead made to the team (edit_team), as main's `team-change` entry says it: one line of the conversation, updated under one entry id.
globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const icons = new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
const names = new Map([['lead', { name: '总指挥', custom: false }], ['security', { name: '安全', custom: false }]]);
const team = { names, conductor: true, lead: 'lead' };
const stands = { '@phosphor-icons/react': icons, './Markdown': { Markdown: ({ text }) => React.createElement('div', null, text) },
  './useSeatNames.ts': { useSeatNames: () => names, useTeam: () => team } };
const relative = /^\.{1,2}\/(?!.*\.(?:json|css)$)/;
const load = rendererLoader(stands, relative);
const i18n = load('src/shared/i18n.ts'), live = load('src/features/room/room-live.ts');
const { RoomLiveItem } = load('src/features/room/RoomLive.tsx');
const { ConversationDecorations, ConversationFeed } = load('src/features/reading/ConversationFeed.tsx');
before(() => i18n.applyLanguage('zh'));
afterEach(() => { delete globalThis.window; });

const lead = { kind: 'agent', role: 'lead', seatId: 'lead', seatName: '总指挥', agent: 'claude', model: 'claude-opus-5-6', modelVerified: true, runId: null };
const change = patch => ({ kind: 'team-change', changeId: 'c1', action: 'create', seat: 'custom-1', name: '登录安全', model: 'claude-opus-5-6', access: 'read', state: 'done', ...patch });
const entry = (patch, at = 3) => ({ id: 's:room:team:c1', roomId: 't', segmentId: 's', turnId: null, at, speaker: lead, provenance: 'runtime_event', blocks: [change(patch)] });
const draw = patch => renderToStaticMarkup(React.createElement(RoomLiveItem, { item: live.liveItems([entry(patch)])[0], projectId: 'p', terminalId: 't', onError() {} }));
const words = html => html.match(/role="status"[^>]*>(.*?)<\/span>/)[1];
const buttons = html => [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map(match => match[1]);

test('a change that was made is one line of who did what to which role, its model and access, with 撤销 only while it can be undone', () => {
  const html = draw({ undoable: true });
  assert.equal(words(html), '总指挥 新建了角色 登录安全 · Opus 5.6 · 只读');
  assert.deepEqual(buttons(html), ['撤销']);
  assert.deepEqual(buttons(draw({})), []);
  assert.equal(words(draw({ action: 'change', access: 'scoped' })), '总指挥 修改了角色 登录安全 · Opus 5.6 · 可改指定范围');
  assert.deepEqual(['enable', 'disable', 'remove'].map(action => words(draw({ action })).split(' · ')[0]),
    ['总指挥 启用了角色 登录安全', '总指挥 停用了角色 登录安全', '总指挥 移除了角色 登录安全']);
  assert.equal(words(draw({ action: 'remove' })), '总指挥 移除了角色 登录安全', 'a role that is gone has no model or access to tell');
  assert.deepEqual(['split_lead', 'join_leads'].map(action => words(draw({ action }))), ['总指挥 分成了研究员和工程经理', '已合回一个总指挥'], 'a join names nobody');
  assert.equal(words(draw({ action: 'discussion' })), '总指挥 改了讨论的设置', 'a setting has no model and no access');
});

test('a change waiting for the owner says who asks for which role with which access, and offers 允许 and 不允许', () => {
  const html = draw({ state: 'asking', access: 'all' });
  assert.equal(words(html), '总指挥 想新建角色 登录安全 · Opus 5.6 · 可改全部');
  assert.deepEqual(buttons(html), ['允许', '不允许']);
  const [, id] = html.match(/role="group" aria-labelledby="([^"]+)"/);
  assert.ok(html.includes(`id="${id}"`), 'the buttons are read with the line they answer');
});

test('an undone, declined or failed change says so with its reason and has no buttons', () => {
  const settled = (state, extra) => { const html = draw({ state, undoable: true, ...extra }); assert.deepEqual(buttons(html), [], state); return words(html); };
  assert.equal(settled('undone'), '总指挥 新建了角色 登录安全 · 已撤销这次改动');
  assert.equal(settled('declined'), '总指挥 想新建角色 登录安全 · 你没有允许');
  assert.equal(settled('failed', { reason: '团队设置刚被改过。' }), '总指挥 想新建角色 登录安全 · 没有成功 · 团队设置刚被改过。');
});

test('a shipped role goes by its name in the window’s language, and a role of the project keeps its own', () => {
  i18n.applyLanguage('en');
  try {
    assert.match(words(draw({ seat: 'security', name: '安全' })), /Security/);
    assert.match(words(draw({ name: '安全' })), /安全/);
  } finally { i18n.applyLanguage('zh'); }
});

test('one change is one item under its entry id: an answer updates it, and a late read never brings the question back', () => {
  const packet = (patch, pushed) => [{ projectId: 'p', terminalId: 't', entries: [entry(patch)] }, pushed];
  const pushed = live.mergePacket(live.mergePacket(new Map(), ...packet({ state: 'asking' })), ...packet({ undoable: true }));
  const read = live.mergePacket(pushed, ...packet({ state: 'asking' }, new Set(['s:room:team:c1'])));
  const items = live.liveItems(read.get(live.paneKey('p', 't')).values());
  assert.deepEqual(items.map(item => [item.kind, item.key, item.change.state]), [['team', 's:room:team:c1', 'done']]);
  const settled = live.settledItems([entry({ state: 'asking' })]);
  assert.deepEqual([settled.items.length, settled.ids], [1, ['s:room:team:c1']], 'an earlier conversation’s change stays in its history');
});

test('a waiting change stays at the end of the conversation, shows on a small card and is where the badge goes; answered, it stands by its time', () => {
  const pushed = [];
  globalThis.window = { agentrix: { room: { onEntries: listener => { pushed.push(listener); return () => {}; } } } };
  const hooks = { ...React, useEffect: run => run(), useMemo: make => make(), useRef: current => ({ current }), useSyncExternalStore: (_subscribe, snapshot) => snapshot() };
  const { useRoomInserts } = rendererLoader({ ...stands, react: hooks }, relative)('src/features/room/RoomLive.tsx');
  const said = [{ id: 'u', at: 1, role: 'user', text: '主人的话', sender: { kind: 'owner' } }, { id: 'a', at: 2, role: 'assistant', text: '先说的' },
    { id: 'u2', at: 5, role: 'user', text: '后来的话', sender: { kind: 'owner' } }, { id: 'b', at: 6, role: 'assistant', text: '后说的' }];
  const order = patch => {
    useRoomInserts('p', 't', () => {});
    pushed[0]({ projectId: 'p', terminalId: 't', entries: [entry(patch)] });
    const inserts = useRoomInserts('p', 't', () => {}).map(insert => ({ ...insert, node: 'TEAM' }));
    const html = renderToStaticMarkup(React.createElement(ConversationDecorations.Provider, { value: { start: 0 } },
      React.createElement(ConversationFeed, { entries: said, agent: 'claude', projectId: 'p', live: false, onError() {}, inserts })));
    return [...html.matchAll(/先说的|后说的|TEAM/g)].map(match => match[0]);
  };
  assert.deepEqual(order({ state: 'asking' }), ['先说的', '后说的', 'TEAM']);
  assert.deepEqual(order({}), ['先说的', 'TEAM', '后说的']);
  const { decisionAnchors } = load('src/shared/owner-mention.ts');
  assert.deepEqual(decisionAnchors({ id: 'terminal:team-change:c1', at: 1, excerpt: '' }), ['[data-reading-entry="c1"]']);
  assert.match(draw({ state: 'asking' }), /^<div class="room-live is-team is-asking" data-room-entry="s:room:team:c1" data-reading-entry="c1"/);
  const css = readCss('src/features/room/team-change.css');
  assertRule(css, '.project-panel:not(.is-focused) .room-live.is-team.is-asking', { display: 'flex' });
  assertRule(css, '.room-wake.room-team.is-asking', { 'box-shadow': 'inset 3px 0 0 var(--warning)', 'row-gap': 'var(--space-2)' });
  // room-live.css follows in the page: a rule of one class would lose to its .room-wake and .room-wake-mark.
  assertRule(css, '.room-wake.room-team', { 'padding-right': 'var(--space-3)' });
  assertRule(css, '.room-wake-mark.room-team-asks', { color: 'var(--warning)' });
  assertRule(css, '.room-team-error', { width: '0', 'min-width': '100%', 'margin-right': 'calc(-1 * var(--space-2))' });
});

// Drives the component's own hooks: what a click sends, and what the line shows until main has answered.
function driven(answer) {
  const calls = [], focused = [], body = {};
  globalThis.window = { agentrix: { answerTeamChange: (...args) => { calls.push(args); return answer(); } } };
  Object.assign(document, { body, activeElement: body });
  const run = hookHarness('src/features/room/TeamChange.tsx', { '@phosphor-icons/react': icons, './i18n': { t: text => text }, './routing-command.ts': { routingModelName: text => text } });
  const all = node => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(all) : [node, ...all(node.props?.children)];
  const render = patch => {
    const nodes = all(run.render('TeamChange', { change: change(patch), name: '登录安全', lead: '总指挥', projectId: 'p', terminalId: 't' }).result);
    const found = nodes.filter(node => node.type === 'button');
    return { disabled: found.map(node => !!node.props.disabled), error: nodes.find(node => node.props?.role === 'alert')?.props.children ?? null,
      click: index => found[index].props.onClick({ currentTarget: { isConnected: true, focus: () => focused.push(index) } }) };
  };
  return { calls, focused, render };
}

test('a click sends the owner’s answer once and holds both buttons; a refusal shows its sentence, frees them and gives the focus back', async () => {
  let done;
  const { calls, focused, render } = driven(() => new Promise(resolve => { done = resolve; })), asking = { state: 'asking' };
  const sent = render(asking).click(1);
  assert.deepEqual(calls, [['p', 't', 'c1', 'decline']]);
  assert.deepEqual(render(asking).disabled, [true, true]);
  done({ ok: false, error: '这个角色正在干活，现在不能改。' });
  await sent;
  const refused = render(asking);
  assert.deepEqual([refused.disabled, refused.error, focused], [[false, false], '这个角色正在干活，现在不能改。', [1]]);
  const again = refused.click(0);
  done({ ok: true });
  await again;
  assert.deepEqual([render(asking).disabled, render(asking).error, calls.at(-1)[3]], [[true, true], null, 'allow'], 'accepted: held until main’s update of the line');
  assert.deepEqual(render({ undoable: true }).disabled, [false], 'the change made can be undone');
});

test('an answer that never reached main says so and can be given again', async () => {
  const { calls, render } = driven(() => Promise.reject(new Error('gone')));
  await render({ undoable: true }).click(0);
  const after = render({ undoable: true });
  assert.deepEqual([calls[0][3], after.disabled, after.error], ['undo', [false], '没能送出你的回答，请重试。']);
});
