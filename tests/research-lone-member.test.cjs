// A member the Researcher started alone is one quiet line in its conversation, from its start to after its end; a handback that leaves steps to approve says so.
const { test, before, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { handback } = require('../electron/app/room-runs.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');

globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const icons = new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
const at = minute => new Date(2026, 11, 31, 10, minute).getTime();
const team = { names: new Map([['explorer', { name: '调查', custom: false }], ['research-lead', { name: '研究员', custom: false }]]), conductor: true, lead: 'research-lead', split: true };
const clicks = new Map(), jsx = require('react/jsx-runtime');
const noted = make => (type, props, key) => { if (props.onClick) clicks.set(props.title, props.onClick); return make(type, props, key); };
const load = rendererLoader({ 'react/jsx-runtime': { ...jsx, jsx: noted(jsx.jsx), jsxs: noted(jsx.jsxs) }, '@phosphor-icons/react': icons, './Markdown': { Markdown: ({ text }) => React.createElement('div', null, text) },
  './useSeatNames.ts': { useSeatNames: () => team.names, useTeam: () => team }, './useNow': { useNow: () => at(10) } }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
const i18n = load('src/shared/i18n.ts'), live = load('src/features/room/room-live.ts'), view = load('src/features/room/RoomLive.tsx'), panes = load('src/shared/position-panes.ts');
before(() => { i18n.applyLanguage('zh'); panes.notePanes({ id: 'p', positions: { researcher: 'r', manager: 'm' }, terminals: [{ id: 'r' }, { id: 'm' }] }); });
afterEach(() => { delete globalThis.window; });

const agent = (role, seatId, runId, model) => ({ kind: 'agent', role, seatId, seatName: seatId, agent: 'claude', model, modelVerified: true, runId });
const entry = (id, minute, speaker, block, more) => ({ id: `s:room:${id}`, roomId: 'r', segmentId: 's', turnId: null, at: at(minute), speaker, provenance: 'runtime_event', blocks: [block], ...more });
const run = (runId, state, minute, { lead = 'research-lead', seat = 'explorer', ...patch } = {}) => entry(`dispatch:${runId}`, minute, agent('lead', lead, null, 'claude-opus-5-6'),
  { kind: 'dispatch', runId, seat, title: '看日志', state, readOnly: true, startedAt: at(minute), endedAt: ['running', 'waiting'].includes(state) ? null : at(minute + 5),
    speaker: agent('role', seat, runId, 'claude-sonnet-5-6'), ...patch });
const back = (runId, minute, patch, more) => entry(`handback:${runId}`, minute, agent('role', 'explorer', runId, 'claude-sonnet-5-6'),
  { kind: 'handback', runId, summary: '日志里没有错误。', changedFiles: 0, checks: { passed: 0, failed: 0 }, needsDecision: 0, ...patch }, more);
const shown = entries => live.ownerItems(live.liveItems(entries));
const draw = (item, terminalId = 'r') => renderToStaticMarkup(React.createElement(view.RoomLiveItem, { item, projectId: 'p', terminalId, onError() {} }));
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

test('a member the Researcher started has one line of name, model and state while it runs, and keeps it at its end without its report', () => {
  const [going, ...rest] = shown([run('a', 'running', 1)]), html = draw(going);
  assert.deepEqual([rest.length, going.key, going.current], [0, 'run:a', true]);
  assert.equal(text(html), '调查 Sonnet 5.6 正在处理 9:00'); assert.match(html, /room-discuss/);
  const [over] = shown([run('a', 'done', 1), back('a', 6)]), ended = draw(over);
  assert.equal(text(ended), '调查 Sonnet 5.6 已完成'); assert.equal(over.current, false);
  assert.doesNotMatch(ended, /aria-expanded|room-report/);
  assert.equal(text(draw(shown([run('a', 'stopped', 1)])[0])), '调查 Sonnet 5.6 已停止');
});

test('the line opens the member window on its run, at work and ended', () => {
  const asked = [];
  for (const [title, entries] of [['查看进度', [run('a', 'running', 1)]], ['查看过程', [run('a', 'done', 1), back('a', 6)]]]) {
    draw(shown(entries)[0]);
    globalThis.window = { dispatchEvent: event => asked.push(event.detail) };
    clicks.get(title)({ currentTarget: null });
    delete globalThis.window;
  }
  assert.deepEqual(asked, Array(2).fill({ projectId: 'p', seat: 'explorer', runId: 'a', lead: 'researcher', trigger: null }));
});

test('two members of one role at work have a line each', () => {
  assert.deepEqual(shown([run('a', 'running', 1), run('b', 'running', 2)]).map(item => [item.key, item.current]), [['run:a', false], ['run:b', true]]);
});

test('the manager’s members stay out, and what calls or answers the owner is still said in full', () => {
  assert.deepEqual(shown([run('a', 'running', 1, { lead: 'orchestrator' }), run('b', 'done', 1, { lead: 'orchestrator' }), back('b', 6)]), []);
  const calls = shown([run('a', 'done', 1), back('a', 6, { summary: '@主人 日志要留吗？' }, { mentionsOwner: true })]);
  assert.match(draw(calls[0]), /room-report/);
  const own = live.liveItems([run('a', 'done', 1), back('a', 6)])[0];
  assert.match(draw(own, 'm'), /room-report/, 'the same run in the manager’s conversation is a report');
});

test('main sends the number of steps to approve and the words of the first one; a record with none sends neither', () => {
  const steps = [{ action: 'git push', reason: '角色不能推送' }, { action: '删除旧表', reason: '迁移需要' }];
  const facts = json => { const { needsDecision, needsApproval, approvalText } = handback({ run: { answer_text: '做完了。', needs_approval_json: json } }, null); return [needsDecision, needsApproval, approvalText]; };
  assert.deepEqual(facts(JSON.stringify(steps)), [0, 2, 'git push\n角色不能推送']);
  assert.equal(facts(JSON.stringify([{ action: 'x'.repeat(900), reason: 'y' }]))[2].length, 600);
  for (const json of [undefined, '[]', 'null', '{broken', '"text"']) assert.deepEqual(facts(json), [0, undefined, undefined], String(json));
});

test('a lone member that left a step to approve says so on its line, by the room’s own record', () => {
  assert.equal(text(draw(shown([run('a', 'done', 1), back('a', 6, { needsApproval: 1, approvalText: 'git push' })])[0])), '调查 Sonnet 5.6 已交回，有一步等确认');
});
