// The first tab of a project whose lead is two positions, and what of the members its Researcher's conversation shows.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]), none = () => null, REAL = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/;
const words = { t: fill, currentLanguage: () => 'zh', subscribeLanguage: () => () => {} }, icons = new Proxy({}, { get: () => none });
const part = (runId, state, more) => ({ runId, seat: 'developer', title: `part ${runId}`, state, startedAt: 1000, endedAt: state === 'working' ? null : 61_000, ...more });
const task = (no, state, more) => ({ no, title: `task ${no}`, state, at: 1000, since: 2000, last: null, parts: [], asks: null, letter: null, files: [], ...more });
const parts = [part('a', 'done'), part('b', 'failed'), part('c', 'working')], report = { status: 'progress', text: 'Two of three', at: 3000 };
const pane = (id, more) => ({ id, sessionId: null, cliActive: true, agent: 'claude', codexActivity: 'complete', prompts: [], agentUsage: { calls: [] }, nativeRuntimeSessionId: `s-${id}`, ...more });
const directory = rendererLoader({ './i18n': words }, REAL)('src/features/agents/team-directory.ts');
const busy = { mainTurn: { state: 'working', updatedAt: 5 }, codexActivity: 'working' };

// The panel as it is drawn, with the props of its buttons. session: the state of the manager's own session.
function panel(t, tasks, manager = busy, session = 'running') {
  const buttons = [], rows = [], opened = [], sent = [], shown = [], interrupts = [], went = [], runtime = require('react/jsx-runtime');
  const noted = make => (type, props, key) => { if (type === 'button') buttons.push(props); if (props.task) rows.push({ type, props }); return make(type, props, key); };
  stubGlobals(t, { window: Object.assign(new EventTarget(), { dispatchEvent: event => sent.push(event.detail),
    agentrix: { getState: async () => ({ ok: true, value: { ownerQuestions: [{ id: 'q', messageId: 'native:s-r:m1' }] } }), stopManager: async (...ids) => { interrupts.push(ids); return { ok: true }; } } }) });
  const model = { identity: { runtimeSessionId: 's-m' }, turn: { running: session === 'running' }, session: { state: session }, round: { id: 'one' } };
  const load = rendererLoader({ 'react/jsx-runtime': { ...runtime, jsx: noted(runtime.jsx), jsxs: noted(runtime.jsxs) }, '@phosphor-icons/react': icons, './i18n': words,
    './AgentBrandIcon': { brandIconOf: () => none },
    './MainModel': { useMainTurn: terminal => ({ cli: {}, working: terminal.mainTurn?.state === 'working' ? { at: Date.now() - 65_000 } : null }), useLeadSwitch: none },
    './native-store.ts': { useNativeEntry: () => ({ model }) }, './message-jump.ts': { revealMessage: async (...asked) => went.push(asked), offerTasks: none },
    './active-terminal': { showPosition: (...asked) => shown.push(asked) },
    './StuckDialog': { useStuckDialog: () => ({ open: (...asked) => opened.push(asked), dialog: null }) },
    './team-directory.ts': { ...directory, leadPresence: none, useDirectorySeats: none },
    './useSeatNames.ts': { useSeatNames: () => new Map([['developer', { name: '开发', custom: false }]]) } }, REAL);
  const { ManagerWorkPanel } = load('src/features/manager-work/ManagerWork.tsx');
  const project = { id: 'p', kind: 'local', unread: 0, positions: { researcher: 'r', manager: 'm' }, terminals: [pane('r'), pane('m', manager)], work: { tasks } };
  const html = renderToStaticMarkup(React.createElement(ManagerWorkPanel, { project, language: 'zh', onShowRoom: async () => true }));
  return { html, said: html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '), buttons, rows, opened, sent, shown, interrupts, went,
    button: name => buttons.find(props => String(props.className).includes(name)) };
}

test('the tasks stand by where they are, count only what was handed back, and a part opens its member on that run', t => {
  const { said, html, button, sent } = panel(t, [task(1, 'done'), task(2, 'failed'), task(3, 'working', { parts, last: report }),
    task(4, 'question', { asks: 'q' }), task(5, 'waiting'), task(null, 'working', { title: '' })]);
  assert.match(said, /需要你 \(1\) task 4 .*等你回答.*进行中 \(2\) task 3 .*1 \/ 3 部分已交回.*原来的工作 已暂停.*等待开始 \(1\) task 5 .*已结束 \(2\) 1 个没有完成 $/);
  assert.doesNotMatch(html, /task 1|task 2/, 'finished ones are folded beside open ones');
  assert.match(html, /<button[^>]*class="work-caret"[^>]*aria-expanded="false"/); assert.doesNotMatch(html, /Two of three|团队与模型/);
  const at = {}; button('work-part').onClick({ currentTarget: at });
  assert.deepEqual(sent, [{ projectId: 'p', seat: 'developer', runId: 'a', trigger: at }]);
});

test('a click on a task leads to its question and its letter in the Researcher’s conversation, its arrow alone unfolds it; one with neither is plain text', async t => {
  const view = panel(t, [task(1, 'question', { asks: 'q', letter: 'l1', last: report }), task(2, 'working', { letter: 'l2' }), task(3, 'working')]);
  const ways = view.buttons.filter(({ className }) => className === 'work-go');
  for (const { onClick } of ways) { onClick(); for (let turn = 0; turn < 9; turn++) await null; }
  assert.deepEqual(view.went, [['r', ['m1', 'notice:letter:l1']], ['r', ['notice:letter:l2']]]);
  assert.deepEqual(view.shown, [['p', 'researcher'], ['p', 'researcher']]);
  assert.equal(view.buttons.filter(({ className }) => className === 'work-caret').length, 1, 'the arrow is a button of its own');
});

test('a stuck part and one that waits for the owner say so, and a stuck one marks its task and opens the stuck dialog on its run', t => {
  const stuck = runId => ({ since: 1000, reason: 'silent', runId });
  const run = (id, more) => ({ id: `dispatch:${id}`, seat: 'developer', title: id, state: 'running', startedAt: 1000, endedAt: null, ...more });
  const draw = (step, held = { stuck: stuck('two') }) => panel(t, [task(1, 'working', { parts: [part('one', 'working'), part('two', 'working'), part('asks', 'waiting')] }),
    task(2, 'working', { parts: [part('fine', 'working')] }),
    task(3, 'question', { asks: 'q', parts: [part('fine', 'working')] })],
  { ...busy, agentUsage: { calls: [{ agent: 'claude', model: 'm', items: [run('one', { stuck: stuck('one') }), run('two', held), run('asks', { awaiting: true }), run('fine', { step })] }] } });
  const { said, html, buttons, rows, opened, sent } = draw(1), [first, asked, other] = rows, at = {};
  assert.deepEqual(rows.map(({ props }) => props.mark), ['stuck', 'asks', 'working']);
  assert.match(said, /task 1 卡住了 任务 1 0 \/ 3 部分已交回 开发 卡住了 part one 开发 卡住了 part two 开发 等你确认 part asks task 3 .*等你回答.*进行中 \(1\) task 2 [\d:]+ 进行中/, 'and no clock runs for them');
  assert.match(html, /work-mark is-stuck/); assert.match(html, /work-mark is-awaiting/);
  for (const name of ['two', 'asks', 'fine']) buttons.find(({ title }) => title?.endsWith(`part ${name}`)).onClick({ currentTarget: at });
  assert.deepEqual(opened.map(([member, trigger, runId]) => [member.active.length, trigger === at, runId]), [[4, true, 'two']]);
  assert.deepEqual(sent.map(({ runId }) => runId), ['asks', 'fine']);
  // The rows drawn next, as React compares them: the ref of what a click does is the same one there.
  const same = (row, next) => row.type.compare(row.props, { ...next.props, showTask: row.props.showTask, openPart: row.props.openPart, names: row.props.names });
  assert.deepEqual([first, asked, other].map((row, index) => same(row, draw(2).rows[index])), [true, true, true], 'a step draws no row anew');
  assert.deepEqual([first, asked, other].map((row, index) => same(row, draw(1, {}).rows[index])), [false, true, true]);
  // The dialog itself stays with the run it was opened for.
  const view = hookHarness('src/features/agents/StuckDialog.tsx', { '@phosphor-icons/react': icons, './i18n': words, './AgentCalls': {}, './useRunView.ts': {}, './team-directory.ts': directory,
    './useNow.ts': { wakeAt: none } });
  const [[member]] = opened, shows = members => view.render('useStuckDialog', 'p', members).result;
  shows([member]).open(member, null, 'two');
  assert.equal(shows([member]).dialog.props.stuck.stuck.runId, 'two');
  assert.equal(shows([{ ...member, active: member.active.filter(row => row.item.title !== 'two') }]).dialog, undefined, 'and gives its place to no other');
});

test('with nothing else there the finished ones are unfolded, the newest first; with no task at all a line says how one comes', t => {
  assert.match(panel(t, [task(1, 'done'), task(2, 'failed')]).said, /已结束 \(2\).*task 2.*task 1/);
  assert.match(panel(t, []).said, /还没有任务。把想改的告诉研究员/);
});

test('the manager’s card shows its conversation and has its stop only while its session works', async t => {
  const working = panel(t, [task(3, 'working')]);
  assert.match(working.said, /工程经理 正在处理 · 1:05 · 任务 3/);
  working.button('icon-button').onClick(); working.button('team-member-main').onClick();
  for (let turn = 0; turn < 5; turn++) await null;
  assert.deepEqual([working.interrupts, working.shown], [[['p']], [['p', 'manager']]]);
  const idle = panel(t, [task(3, 'working', { parts: [part('a', 'done'), part('b', 'stopped')] })], { mainTurn: { state: 'interrupted' }, codexActivity: 'interrupted' }, 'idle');
  assert.equal(idle.button('icon-button'), undefined);
  assert.match(idle.said, /工程经理 已停止 已暂停 \(1\) task 3 已暂停 任务 3/, 'nobody is on it, and no clock runs');
});

test('Stop stands while a member works or waits to start, and once they are stopped the card and the members read 已停止, the task 已暂停', t => {
  const rests = { mainTurn: { state: 'complete', updatedAt: 5000 } }, draw = (...states) => panel(t, [task(3, 'working', { parts: states.map((state, index) => part(`${index}`, state)) })], rests, 'idle');
  for (const state of ['working', 'waiting']) assert.equal(draw('done', state).button('icon-button')['aria-label'], '停止工程经理');
  const { said, button } = draw('done', 'stopped');
  assert.equal(button('icon-button'), undefined);
  assert.match(said, /工程经理 已停止 .*task 3 .*已暂停 任务 3 1 \/ 2 部分已交回 .*开发 已停止/);
  assert.match(panel(t, [task(3, 'working', { parts: [part('a', 'stopped')] })], { mainTurn: { state: 'complete', updatedAt: 70_000 } }, 'idle').said, /工程经理 本轮已完成/, 'it has worked since');
});

test('the card names the task the manager is on, the others under way are paused, and a group all paused says so', t => {
  const cut = task(1, 'working', { parts: [part('a', 'done'), part('b', 'stopped')] });
  const { said, rows } = panel(t, [cut, task(2, 'working'), task(5, 'working', { parts: [part('c', 'working')] }), task(6, 'working')]);
  assert.match(said, /正在处理 · 1:05 · 任务 5 .*进行中 \(4\)/);
  assert.deepEqual(rows.map(({ props }) => props.mark), ['paused', 'paused', 'working', 'paused']);
  assert.equal(panel(t, [cut]).rows[0].props.mark, 'working', 'taken up again');
  const rests = { mainTurn: { state: 'interrupted' }, codexActivity: 'interrupted' };
  assert.match(panel(t, [cut, task(2, 'working')], rests, 'idle').said, /工程经理 已停止 已暂停 \(2\) task 1/);
});

test('a manager that failed says main’s sentence, and never a bare code', t => {
  const said = error => panel(t, [], { error }, 'idle').said;
  assert.match(said('sdk_startup_failed'), /工程经理 需要检查/); assert.match(said('没有启动成功。'), /工程经理 没有启动成功。/);
});

test('the Researcher’s conversation has of the members only what the owner must see', () => {
  const { liveItems, ownerItems } = require('../src/features/room/room-live.ts'), lead = { kind: 'agent', role: 'lead' }, member = { kind: 'agent', role: 'worker', seatId: 'explorer', runId: 'x' };
  const entry = (id, at, block, more) => ({ id, segmentId: 's', at, speaker: member, blocks: [block], ...more });
  const run = (runId, state, at, seat = runId) => entry(`run:${runId}`, at, { kind: 'dispatch', runId, seat, title: runId, state, readOnly: true, startedAt: at, endedAt: null }, { speaker: lead });
  const back = (runId, at, more) => entry(`back:${runId}`, at, { kind: 'handback', runId, summary: 'found', needsDecision: 0, checks: [], changedFiles: 0 }, more);
  const text = (id, at, more) => entry(id, at, { kind: 'text', text: id }, more);
  const items = liveItems([run('works', 'running', 1), run('ended', 'done', 2), back('ended', 3), run('broke', 'failed', 4), run('asks', 'done', 5), back('asks', 6, { mentionsOwner: true }),
    run('waits', 'waiting', 7, 'explorer'), run('newer', 'running', 8, 'explorer'), text('talk', 9), text('calls', 10, { mentionsOwner: true }), text('mine', 11, { speaker: { kind: 'owner' } })]);
  assert.deepEqual(ownerItems(items).map(({ key, current }) => [key, !!current]),
    [['run:broke', false], ['run:asks', false], ['run:waits', true], ['calls', false], ['mine', false]]);
});
