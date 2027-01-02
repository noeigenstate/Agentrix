// The right column says what is so: nobody is lost from it, a lead is told by its own work, and who waits for the owner stands there with what it asks.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const relative = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/, icons = new Proxy({}, { get: (_, name) => () => React.createElement('svg', { 'data-icon': name }) });
const t = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);
const source = () => rendererLoader({ '@phosphor-icons/react': icons, './i18n': { t, currentLanguage: () => 'zh', subscribeLanguage: () => () => {} } }, relative);
const load = source(), { leadOf, leadPeople, memberPeople, requestWords, teamWork } = load('src/features/agents/team-work.ts'), { directoryMembers } = load('src/features/agents/team-directory.ts');

const role = (id, name, more) => ({ id, name, kind: 'member', source: 'custom', enabled: true, ...more });
const info = { lead: 'orchestrator', conductor: true, roles: [role('orchestrator', '总指挥', { kind: 'lead', source: 'builtin' }), role('developer', '开发'), role('qa', '测试')] };
const pane = (id, more) => ({ id, title: `终端 ${id}`, cliActive: true, agent: 'claude', prompts: [], codexActivity: 'complete', needsInput: null, error: null, ...more });
const item = (seat, more) => ({ id: `dispatch:${seat}`, seat, state: 'running', title: `任务 ${seat}`, startedAt: 1000, endedAt: null, ...more });
const ended = (seat, more) => item(seat, { state: 'done', endedAt: 5000, ...more });
const calls = (...items) => ({ calls: [{ agent: 'Claude Code', model: 'claude-opus-5-6', items }] });
const row = one => ({ item: one, call: calls().calls[0], terminalId: 'a', number: 1 });
const stuck = { since: 1, reason: 'silent', runId: 'r' }, room = { kind: 'resources', reason: 'memory', freePercent: 5 }, panes = { researcher: 'r', manager: 'm' };
const members = (active, finished = [], unread = true) =>
  teamWork(memberPeople(directoryMembers({ roles: info.roles.slice(1), active: active.map(row), finished: finished.map(row), t, unread: () => unread }), { split: false, t }));
const leads = (terminals, more = {}) => teamWork(leadPeople({ info, terminal: terminals[0], terminals, panes: null, t, ...more }));
const names = people => people.map(({ name }) => name);

test('a member off the team that failed stays until it is read, also while main still lists its run', () => {
  const failure = { reason: 'error', exitCode: 1 };
  assert.deepEqual(names(members([item('x-own', { seatName: '外援', endedAt: 5000, failure })]).pressing), ['外援']);
  assert.deepEqual(names(members([], [ended('x-own', { seatName: '外援', failure })]).pressing), ['外援']);
});

test('a handback with a step to approve waits for the owner, as on the left; read, it stands by', () => {
  const open = [ended('qa', { openStep: true })], [waits] = members([], open).pressing;
  assert.deepEqual([waits.name, waits.state, waits.word, waits.task, waits.handed], ['测试', 'waiting', '待批准', '已交回，有一步等确认 · 任务 qa', null]);
  assert.deepEqual([members([], open, false).pressing, names(members([], open, false).standby)], [[], ['开发', '测试']]);
});

test('a task that ended while its project or the window was closed is unread, and one that was read stays read', t => {
  const kept = new Map(), localStorage = { getItem: key => kept.get(key) ?? null, setItem: (key, text) => { kept.set(key, text); } };
  stubGlobals(t, { window: { localStorage } });
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const page = () => source()('src/features/agents/team-directory.ts'), end = (seat, endedAt) => row(ended(seat, { endedAt })), first = page();
  t.mock.timers.tick(50_000);
  first.watchedSince('p');
  assert.deepEqual([1_020_000, 990_000].map(at => first.isUnread('p', 'qa', end('qa', at))), [true, false], 'the project was closed until now; the other is from before the page');
  first.markSeen('p', { seat: 'qa', finished: end('qa', 1_020_000) });
  t.mock.timers.tick(50_000);
  const again = page();
  again.watchedSince('p');
  assert.deepEqual([again.isUnread('p', 'qa', end('qa', 1_020_000)), again.isUnread('p', 'developer', end('developer', 1_070_000))], [false, true], 'another window');
});

test('a lead is told by its own work: a stopped or held manager is not at work, and what presses a member is not the manager’s', () => {
  const manager = (more, ...items) => leads([pane('r'), pane('m', { ...more, agentUsage: calls(...items) })], { panes });
  const of = work => Object.entries(work).flatMap(([part, people]) => people.filter(({ lead }) => lead === 'manager').map(({ word }) => [part, word]))[0];
  assert.deepEqual(of(manager({}, item('qa'))), ['working', '正在工作'], 'it waits for a member at work');
  assert.deepEqual(of(manager({ codexActivity: 'interrupted' }, item('qa'))), ['standby', '已停止']);
  assert.deepEqual(of(manager({ waitingFor: room }, item('qa'))), ['pressing', '等待系统资源']);
  for (const more of [{ stuck }, { awaiting: 'owner' }, { waitingFor: room }]) assert.deepEqual(of(manager({}, item('qa', more))), ['standby', '待命'], JSON.stringify(more));
  const task = { no: 1, state: 'working', parts: [{ runId: 'a', state: 'stopped', startedAt: 1, endedAt: 9 }], asks: null };
  assert.deepEqual(of(leads([pane('r'), pane('m', { mainTurn: { state: 'complete', updatedAt: 5 } })], { panes, work: { tasks: [task] } })), ['standby', '已停止'], 'its members were stopped');
});

test('every lead conversation that waits for the owner stands there with what it asks, never the owner’s own terminal', () => {
  const asks = { awaitingDecision: { id: 'm', at: 1, excerpt: '这次一起做 **PDF** 导出吗？' } }, shell = pane('3', { ownerShell: true, needsInput: '密码' });
  const work = leads([pane('1', { codexActivity: 'working' }), pane('2', asks), shell, pane('4')]);
  assert.deepEqual([work.working, work.pressing].map(part => part.map(({ name, terminal, place, word }) => [name, terminal, place, word])),
    [[['总指挥', '1', null, '正在工作']], [['总指挥', '2', '终端 2', '待回答']]]);
  assert.equal(work.pressing[0].task, '这次一起做 PDF 导出吗？');
  assert.deepEqual(leads([pane('r'), pane('m'), pane('5', { needsInput: '允许运行 npm test 吗？' })], { panes }).pressing.map(({ terminal, word, task }) => [terminal, word, task]),
    [['5', '待批准', '允许运行 npm test 吗？']], 'beside the two positions too');
  const question = { requests: [{ title: '它有问题要问你', preview: '', questions: [{ question: '用哪个库？' }] }] }, command = { requests: [{ title: '它要运行命令', preview: 'npm test\ncd ..', questions: [] }] };
  const open = [pane('1', { needsInput: '' }), pane('2', { needsInput: '' })], asked = requestWords(open, new Map([['1', { model: question }], ['2', { model: command }]]), t);
  assert.deepEqual(leads(open, { asked, asking: '1' }).pressing.map(({ word, task }) => [word, task]), [['待回答', '用哪个库？'], ['待批准', '它要运行命令 · npm test']]);
  const split = [pane('1'), pane('2'), shell];
  assert.deepEqual([leadOf(shell, split, '2').id, leadOf(shell, split, null).id, leadOf(split[1], split, '1').id], ['2', '1', '2'], 'its own terminal in use, the lead stays');
  const ids = [...work.working, ...work.pressing].map(({ id }) => id);
  assert.equal(new Set(ids).size, ids.length);
});

test('a member with one task running and one failed is at work, and says the other failed', () => {
  const failure = { reason: 'error', exitCode: 1 }, work = members([item('qa', { id: 'dispatch:1' }), item('qa', { id: 'dispatch:2', title: '坏的', endedAt: 5000, failure })]);
  const [busy] = work.working;
  assert.deepEqual([work.pressing, busy.task, busy.since, busy.run, busy.failed, busy.busy], [[], '任务 qa', 1000, '1', '失败', true]);
  const asks = members([item('qa', { id: 'dispatch:1' }), item('qa', { id: 'dispatch:2', awaiting: 'owner' })]).pressing[0];
  assert.deepEqual([asks.state, asks.busy], ['waiting', true], 'who waits stands apart, and is busy all the same');
});

const html = work => renderToStaticMarkup(React.createElement(load('src/features/agents/TeamWork.tsx').TeamWorkList, { work, onShow() {}, language: 'zh' }));
test('a row at work has avatar, name, hammer, its run’s phase and the time, and its task under them; main’s word changes the phase alone', t => {
  let tell, heard = 0;
  stubGlobals(t, { window: { agentrix: { onRunSteps: run => { heard++; tell = run; return () => {}; } } } });
  const fresh = source(), { subscribePhases } = fresh('src/features/agents/team-directory.ts'), { PHASE_WORDS } = fresh('src/features/agents/member-window.ts');
  const draw = () => renderToStaticMarkup(React.createElement(fresh('src/features/agents/TeamWork.tsx').TeamWorkList, { work: members([item('qa')]), onShow() {}, language: 'zh' }));
  subscribePhases(() => {})(); subscribePhases(() => {});
  assert.equal(heard, 1, 'one listener for the page');
  assert.doesNotMatch(draw(), /team-person-phase/, 'nothing is guessed');
  for (const phase of ['edit', 'check']) {
    tell({ runId: 'qa', revision: 1, current: phase });
    assert.match(draw(), new RegExp(`team-person-avatar.*agent-brand-claude.*<b>测试</b>.*activity-routing-hammer.*team-person-phase[^>]*>${PHASE_WORDS[phase]}<.*<time.*team-person-task">任务 qa<`));
  }
  tell({ runId: 'qa', revision: 2, current: null });
  assert.doesNotMatch(draw(), /team-person-phase/);
});

test('who waits has the same two lines with the amber mark in the time’s place, and no button of its own; who stands by has one line', () => {
  const asks = html(leads([pane('1', { awaitingDecision: { id: 'm', at: 1, excerpt: '做吗？' } })]));
  assert.match(asks, /team-person-avatar.*<b>总指挥<\/b>.*team-person-state is-waiting[^>]*>待回答<.*team-person-task">做吗？</);
  assert.equal(asks.match(/<button/g).length, 1); assert.doesNotMatch(asks, /<time|Hammer/);
  assert.doesNotMatch(html(members([])), /team-person-avatar|team-person-task/);
});

test('a row keeps its height whatever its phase, state or words, and 工作中 stands in a band', () => {
  const css = readCss('src/features/agents/team-work.css');
  assertRule(css, '.team-person-line', { height: 'var(--lh-body)' });
  assertRule(css, '.team-person-task', { height: 'var(--lh-ui)', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' });
  assert.ok(css.rule('.team-work-part[data-part="working"] > .team-fold').background);
  assertRule(css, '.team-person-state.is-waiting', { color: 'var(--warning)' });
});
