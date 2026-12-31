// Several researchers on one question are one quiet group in the conversation: who, on which model, how far, each answer folded until it is asked for.
const { test, before, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');

globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const icons = new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
const at = minute => new Date(2026, 10, 30, 22, minute).getTime();
const team = { names: new Map([['lead', { name: '总指挥', custom: false }], ['reviewer', { name: '审核', custom: false }], ['qa', { name: '测试', custom: false }]]), conductor: true, lead: 'lead' };
// With a bridge each effect runs once as its component draws, so the markup is what the window settles on; unfolded: every researcher's line is open.
let unfolded = false;
const hooks = { ...React, useState: initial => React.useState(unfolded && initial === false ? true : initial),
  useEffect(run) { const ran = React.useRef(false); if (globalThis.window && !ran.current) { ran.current = true; run(); } } };
// What a click on a line does, by the line's title.
const clicks = new Map(), jsx = require('react/jsx-runtime');
const noted = make => (type, props, key) => { if (props.onClick) clicks.set(props.title, props.onClick); return make(type, props, key); };
const load = rendererLoader({ react: hooks, 'react/jsx-runtime': { ...jsx, jsx: noted(jsx.jsx), jsxs: noted(jsx.jsxs) }, '@phosphor-icons/react': icons, './Markdown': { Markdown: ({ text }) => React.createElement('div', { className: 'md' }, text) },
  './useSeatNames.ts': { useSeatNames: () => team.names, useTeam: () => team }, './useNow': { useNow: () => at(10) } }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
const i18n = load('src/shared/i18n.ts'), live = load('src/features/room/room-live.ts'), view = load('src/features/room/RoomLive.tsx');
before(() => i18n.applyLanguage('zh'));
afterEach(() => { delete globalThis.window; unfolded = false; });

const agent = (role, seat, runId, model) => ({ kind: 'agent', role, seatId: seat, seatName: seat, agent: 'claude', model, modelVerified: true, runId });
const entry = (id, minute, speaker, block) => ({ id, roomId: 'pane', segmentId: 's', turnId: null, at: at(minute), speaker, provenance: 'runtime_event', blocks: [block] });
const TOPIC = { id: 'd1', of: 3, question: '缓存放在哪一层？' };
const run = (runId, seat, state, minute, patch = {}) => entry(`s:room:dispatch:${runId}`, minute, agent('lead', 'lead', null, 'claude-opus-5-5'), 
  { kind: 'dispatch', runId, seat, title: '讨论', state, readOnly: true, startedAt: at(minute), endedAt: ['running', 'waiting'].includes(state) ? null : at(minute + 5), speaker: agent('role', seat, runId, 'claude-sonnet-5-6'), discussion: TOPIC, ...patch });
const answer = (runId, seat, minute, summary) => entry(`s:room:handback:${runId}`, minute, agent('role', seat, runId, 'claude-sonnet-5-6'),
  { kind: 'handback', runId, summary, changedFiles: 0, checks: { passed: 0, failed: 0 }, needsDecision: 0 });
const draw = item => renderToStaticMarkup(React.createElement(view.RoomLiveItem, { item, projectId: 'p', terminalId: 't', onError() {} }));
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

test('the runs of one discussion are one item, two of one role apart, and another run of that role stays its own', () => {
  const items = live.liveItems([run('a', 'reviewer', 'running', 1), run('b', 'reviewer', 'done', 2), answer('b', 'reviewer', 7, '放在边缘。'),
    run('c', 'qa', 'running', 3), run('x', 'reviewer', 'running', 4, { discussion: undefined })]);
  assert.deepEqual(items.map(item => [item.key, item.runs?.length]), [['discussion:d1', 3], ['run:x', undefined]]);
  assert.deepEqual([items[0].at, items[1].others, items.map(item => item.current)], [at(1), 0, [false, true]]);
});

test('at work it stands where it began and shows on a small card; once all ended it stands where the last one did', () => {
  const [going] = live.liveItems([run('a', 'reviewer', 'done', 1), run('b', 'qa', 'running', 2)]), [over] = live.liveItems([run('a', 'reviewer', 'done', 1), run('b', 'qa', 'done', 2)]);
  assert.deepEqual([going.at, going.current, over.at, over.current], [at(1), true, at(7), false]);
  assert.match(draw(going), /room-live is-discussion is-current/);
});

test('the Researcher’s conversation keeps the group, and an earlier segment holds it back whole until its last run ends', () => {
  const entries = [run('a', 'reviewer', 'done', 1), answer('a', 'reviewer', 6, '放在边缘。'), run('b', 'qa', 'running', 2)];
  assert.deepEqual(live.ownerItems(live.liveItems(entries)).map(item => [item.key, item.current]), [['discussion:d1', true]]);
  assert.deepEqual(live.settledItems(entries).ids, []);
  assert.deepEqual(live.settledItems([entries[0], entries[1], run('b', 'qa', 'done', 2)]).items.map(item => item.runs.length), [2]);
});

test('the group says the question, and of each its name, model and state in words; every answer is folded', () => {
  const [item] = live.liveItems([run('a', 'reviewer', 'done', 1), answer('a', 'reviewer', 6, '放在边缘。'), run('b', 'qa', 'waiting', 2)]), html = draw(item), said = text(html);
  assert.match(said, /3 个研究员讨论：缓存放在哪一层？/);
  assert.match(said, /审核 Sonnet 5\.6 已完成/); assert.match(said, /测试 Sonnet 5\.6 等你确认/);
  assert.match(said, /另有 1 个还没有开始/);
  assert.match(html, /aria-expanded="false"/); assert.doesNotMatch(said, /放在边缘/);
});

test('one that failed or was stopped says so in words', () => {
  const [item] = live.liveItems([run('a', 'reviewer', 'failed', 1), run('b', 'qa', 'stopped', 2)]), said = text(draw(item));
  assert.match(said, /审核 Sonnet 5\.6 失败/); assert.match(said, /测试 Sonnet 5\.6 已停止/);
  assert.doesNotMatch(said, /还没有开始/, 'nothing is waited for once all known runs ended');
});

test('one that handed back a question says who is to decide, never that it is done, and unfolds to the question', () => {
  const asks = answer('a', 'reviewer', 6, '我打不开源码。');
  asks.blocks[0].needsDecision = 1;
  const question = entry('s:room:question:a:lead', 6, asks.speaker, { kind: 'role-question', runId: 'a', text: '我该怎么读源码？', awaiting: 'lead' });
  const [item] = live.liveItems([run('a', 'reviewer', 'done', 1), asks, question, run('b', 'qa', 'done', 2), answer('b', 'qa', 7, '放在边缘。')]), said = text(draw(item));
  assert.match(said, /审核 Sonnet 5\.6 待总指挥决定/); assert.match(said, /测试 Sonnet 5\.6 已完成/);
  assert.doesNotMatch(said, /我该怎么读源码/, 'folded until it is asked for');
  unfolded = true;
  assert.match(text(draw(item)), /待总指挥决定.*我该怎么读源码？.*我打不开源码。|我打不开源码。.*我该怎么读源码？/);
});

test('one that handed back with a step to approve says so in the member list’s words, by the run’s record', () => {
  const now = value => ({ then: done => { done(value); return now(value); } }), record = { state: 'done', failure: null, report: '有一步要批准。' };
  globalThis.window = { agentrix: { getState: () => now({ ok: true, value: { projects: [] } }), onState: () => () => {},
    runView: (_project, runId) => now({ ...record, runId, ...(runId === 'open' && { openStep: true }) }) } };
  const [item] = live.liveItems([run('open', 'reviewer', 'done', 1), answer('open', 'reviewer', 6, '有一步要批准。'), run('whole', 'qa', 'done', 2), answer('whole', 'qa', 7, '放在边缘。')]);
  const said = text(draw(item));
  assert.match(said, /审核 Sonnet 5\.6 已交回，有一步等确认/); assert.match(said, /测试 Sonnet 5\.6 已完成/);
});

test('a step to approve in the room’s own record is said on the group’s line and in an ordinary report, with its words; an older record has none', () => {
  const asks = answer('a', 'reviewer', 6, '改好了，还没推送。');
  Object.assign(asks.blocks[0], { needsApproval: 2, approvalText: 'git push\n角色不能推送' });
  const group = live.liveItems([run('a', 'reviewer', 'done', 1), asks, run('b', 'qa', 'done', 2), answer('b', 'qa', 7, '放在边缘。')])[0], folded = text(draw(group));
  assert.match(folded, /审核 Sonnet 5\.6 已交回，有一步等确认/); assert.match(folded, /测试 Sonnet 5\.6 已完成/); assert.doesNotMatch(folded, /git push/);
  const alone = text(draw(live.liveItems([run('a', 'reviewer', 'done', 1, { discussion: undefined }), asks])[0]));
  assert.match(alone, /已交回，有一步等确认 另有 1 件 git push 角色不能推送/);
  asks.blocks[0].needsDecision = 1;
  assert.match(text(draw(live.liveItems([run('a', 'reviewer', 'done', 1, { discussion: undefined }), asks])[0])), /1 件事待总指挥决定.*已交回，有一步等确认/);
  unfolded = true;
  assert.match(text(draw(group)), /已交回，有一步等确认 另有 1 件 git push/);
  assert.doesNotMatch(text(draw(live.liveItems([run('c', 'qa', 'done', 1, { discussion: undefined }), answer('c', 'qa', 7, '放在边缘。')])[0])), /等确认/);
});

test('a line asks for its member window, and says when the Researcher sent the run', () => {
  const asked = [], sent = { ...run('a', 'reviewer', 'running', 1), speaker: agent('lead', 'research-lead', null, 'claude-opus-5-5') };
  for (const entry of [sent, run('a', 'reviewer', 'running', 1)]) {
    draw(live.liveItems([entry])[0]);
    globalThis.window = { dispatchEvent: event => asked.push(event.detail) };
    clicks.get('查看进度')({ currentTarget: null });
    delete globalThis.window;
  }
  const request = { projectId: 'p', seat: 'reviewer', runId: 'a', trigger: null };
  assert.deepEqual(asked, [{ ...request, lead: 'researcher' }, request]);
});
