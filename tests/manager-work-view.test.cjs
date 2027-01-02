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
const task = (no, state, more) => ({ no, title: `task ${no}`, state, at: 1000, since: 2000, last: null, parts: [], asks: null, letter: null, files: [], fileCount: more?.files?.length ?? 0, ...more });
const parts = [part('a', 'done'), part('b', 'failed'), part('c', 'working')], report = { status: 'progress', text: 'Two of three', at: 3000 };
const pane = (id, more) => ({ id, sessionId: null, cliActive: true, agent: 'claude', codexActivity: 'complete', prompts: [], agentUsage: { calls: [] }, nativeRuntimeSessionId: `s-${id}`, ...more });
const directory = rendererLoader({ './i18n': words }, REAL)('src/features/agents/team-directory.ts');
const busy = { mainTurn: { state: 'working', updatedAt: 5 }, codexActivity: 'working' };

// The panel as it is drawn and the foot under it, with the props of their buttons. session: the state of the manager's own session; looked: the ended tasks looked at, by their time.
function panel(t, tasks, manager = busy, session = 'running', looked = {}, more = {}) {
  const buttons = [], rows = [], opened = [], sent = [], shown = [], interrupts = [], went = [], files = [], runtime = require('react/jsx-runtime');
  const noted = make => (type, props, key) => { if (type === 'button') buttons.push(props); if (type.compare) rows.push({ type, props }); return make(type, props, key); };
  stubGlobals(t, { window: Object.assign(new EventTarget(), { localStorage: { getItem: () => JSON.stringify(looked) }, dispatchEvent: event => sent.push(event.detail),
    agentrix: { getState: async () => ({ ok: true, value: { ownerQuestions: [{ id: 'q', messageId: 'native:s-r:m1' }] } }), stopManager: async (...ids) => { interrupts.push(ids); return { ok: true }; } } }) });
  const model = { identity: { runtimeSessionId: 's-m' }, turn: { running: session === 'running' }, session: { state: session }, round: { id: 'one' } };
  const load = rendererLoader({ 'react/jsx-runtime': { ...runtime, jsx: noted(runtime.jsx), jsxs: noted(runtime.jsxs) }, '@phosphor-icons/react': icons, './i18n': words,
    './AgentBrandIcon': { brandIconOf: () => none },
    './MainModel': { useMainTurn: terminal => ({ cli: {}, working: terminal.mainTurn?.state === 'working' ? { at: Date.now() - 65_000 } : null }), useLeadSwitch: none },
    './native-store.ts': { useNativeEntry: () => ({ model }), useNativeValue: () => 0 }, './message-jump.ts': { revealMessage: async (...asked) => went.push(asked), offerTasks: none },
    './active-terminal': { showPosition: (...asked) => shown.push(asked) }, './column-ways.ts': { showChange: (...asked) => files.push(asked), showGit: (...asked) => files.push(asked) },
    './StuckDialog': { useStuckDialog: () => ({ open: (...asked) => opened.push(asked), dialog: null }) },
    './team-directory.ts': { ...directory, leadPresence: none, useDirectorySeats: none },
    './useSeatNames.ts': { useSeatNames: () => new Map([['developer', { name: '开发', custom: false }]]) } }, REAL);
  const { ManagerWorkPanel, ManagerFoot } = load('src/features/manager-work/ManagerWork.tsx');
  const project = { id: 'p', kind: 'local', unread: 0, positions: { researcher: 'r', manager: 'm' }, terminals: [pane('r'), pane('m', manager)], work: { tasks }, ...more };
  const draw = (type, props) => renderToStaticMarkup(React.createElement(type, props)), text = html => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '), given = { project, language: 'zh', onShowRoom: async () => true };
  const html = draw(ManagerWorkPanel, given), foot = text(draw(ManagerFoot, given));
  return { html, said: text(html), foot, buttons, rows, opened, sent, shown, interrupts, went, files, text, draw,
    button: name => buttons.find(props => String(props.className).includes(name)) };
}

test('the tasks stand by where they are, count only what was handed back, and a part opens its member on that run', t => {
  // The clock in the group line is read while it is drawn: a busy computer must not move it on.
  const now = Date.now(); t.mock.method(Date, 'now', () => now);
  const looked = { 1: 2000 }, stuck = { ...busy, agentUsage: { calls: [{ agent: 'claude', model: 'm', items: [{ id: 'dispatch:c', seat: 'developer', title: 'c', state: 'running', startedAt: 1, endedAt: null, awaiting: true }] }] } };
  const tasks = [task(1, 'done'), task(2, 'failed', { last: { ...report, text: '**No account** yet.\nMore' } }), task(3, 'working', { parts, last: report, since: now - 65_000 }), task(4, 'question', { asks: 'q' }),
    ...[5, 6, 7, 8].map(no => task(no, 'waiting')), task(9, 'done', { files: ['a.ts'] }), task(null, 'working', { title: '' })];
  const { said, html, buttons } = panel(t, tasks, busy, 'running', looked);
  assert.match(said, /^ 需要你 task 4 待决定 正在处理 1:05 task 3 1 \/ 3 部分已交回 3 原来的工作 已暂停 接下来 task 5 task 6 task 7 还有 1 条 新结果 2 task 9 有新结果 改动 task 2 没有完成 No account yet\. 更早 1 $/);
  assert.equal(html.match(/class="work-bars".*?<\/span>/)[0].match(/<i/g).length, 3); assert.equal(html.match(/is-back/g).length, 1);
  assert.match(buttons.find(({ className }) => className === 'work-caret')['aria-label'], /^成员 3 · task 3$/);
  assert.doesNotMatch(html, /Two of three|class="work-part"/, 'the report and the members are folded');
  const open = panel(t, tasks, stuck), at = {}, member = open.button('work-part');
  member.onClick({ currentTarget: at });
  assert.deepEqual(open.sent, [{ projectId: 'p', seat: 'developer', runId: 'a', trigger: at }]);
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
  assert.match(said, /task 1 卡住了 0 \/ 3 部分已交回 3 开发 卡住了 开发 卡住了 开发 待批准 task 3 待决定 .*正在处理 [\d:]+ task 2 0 \/ 1/, 'its members stand unfolded, and no clock runs for them');
  assert.match(html, /work-mark is-stuck/); assert.match(html, /work-mark is-awaiting/);
  for (const name of ['two', 'asks', 'one']) buttons.find(({ title }) => title?.endsWith(`part ${name}`)).onClick({ currentTarget: at });
  assert.deepEqual(opened.map(([member, trigger, runId]) => [member.active.length, trigger === at, runId]), [[4, true, 'two'], [4, true, 'one']]);
  assert.deepEqual(sent.map(({ runId }) => runId), ['asks']);
  // The rows drawn next, as React compares them: the ref of what a click does is the same one there.
  const same = (row, next) => row.type.compare(row.props, { ...next.props, acts: row.props.acts, names: row.props.names });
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

test('the finished ones looked at stay folded, and with no task at all a line says how one comes', t => {
  assert.match(panel(t, [task(1, 'done'), task(2, 'failed')], busy, 'running', { 1: 2000, 2: 2000 }).said, /^ 更早 2 $/);
  assert.match(panel(t, []).said, /^ 还没有任务。把想改的告诉研究员/);
  assert.match(panel(t, [task(1, 'done', { last: report })]).said, /新结果 1 task 1 Two of three 有新结果 $/, 'a lone new result says what came of it');
});

test('work that waits to go on stands over the tasks, with its button, and with no task too', t => {
  const draw = tasks => panel(t, tasks, busy, 'running', {}, { heldWork: { at: 1, reason: 'quit' } }).said;
  assert.match(draw([task(1, 'question', { asks: 'q' })]), /^ 上次退出时停在这里 接着做 需要你 task 1/);
  assert.match(draw([]), /^ 上次退出时停在这里 接着做 还没有任务/);
});

test('an opened result has its words, six changed files and the rest behind a button, the way to Git, and its members folded', t => {
  const { rows, buttons, files, draw, text } = panel(t, [task(1, 'done', { letter: 'l', last: report, parts, files: ['x/a.ts', ...'bcdefgh'].map(name => name), fileCount: 450 })]), [{ type, props }] = rows;
  buttons.length = 0;
  const html = draw(type, { ...props, opened: true }), named = name => buttons.filter(({ className }) => className === name);
  assert.match(text(html), /^ 已完成 .*task 1 Two of three 改动 在 Git 中打开 a\.ts x b c d e f 还有 2 个文件 成员 3 450 个文件有更改 $/);
  assert.equal(named('work-go')[0]['aria-expanded'], true); assert.ok(html.includes(`id="${named('work-go')[0]['aria-controls']}"`));
  named('result-file')[0].onClick(); named('text-button').find(({ children }) => [children].flat().includes('在 Git 中打开')).onClick();
  assert.deepEqual(files, [['p', 'x/a.ts'], ['p']]);
  const alone = more => text(draw(type, { ...props, opened: true, task: { ...props.task, last: null, files: ['a'], fileCount: 1, parts: [], ...more } }));
  assert.match(alone(), /在 Git 中打开 a 1 个文件有更改 $/, 'the total needs no members');
  assert.match(alone({ filesPartial: true }), / a 1 个文件有更改 · 这份清单可能不全 $/);
  assert.match(alone({ filesPartial: true, files: [], fileCount: 0 }), /task 1 0 个文件有更改 · 这份清单可能不全 $/);
  assert.match(text(draw(type, { ...props, opened: true, task: { ...props.task, last: null, files: [], fileCount: 0, parts: [] } })), /^ 已完成 [^改成]*task 1 $/, 'what is not known is not there');
});

test('the manager’s foot shows its conversation and has its stop only while its session works', async t => {
  const working = panel(t, [task(3, 'working')]);
  assert.match(working.foot, /^ 工程经理 正在处理 1:05 停止 $/);
  working.button('work-stop').onClick(); working.button('work-manager-main').onClick();
  for (let turn = 0; turn < 5; turn++) await null;
  assert.deepEqual([working.interrupts, working.shown], [[['p']], [['p', 'manager']]]);
  const idle = panel(t, [task(3, 'working', { parts: [part('a', 'done'), part('b', 'stopped')] })], { mainTurn: { state: 'interrupted' }, codexActivity: 'interrupted' }, 'idle');
  assert.equal(idle.button('work-stop'), undefined); assert.match(idle.foot, /^ 工程经理 已停止 $/);
  assert.match(idle.said, /^ 已暂停 task 3 已暂停 1 \/ 2/, 'nobody is on it, and no clock runs');
});

test('Stop stands while a member works or waits to start, and once they are stopped the card and the members read 已停止, the task 已暂停', t => {
  const rests = { mainTurn: { state: 'complete', updatedAt: 5000 } }, draw = (...states) => panel(t, [task(3, 'working', { parts: states.map((state, index) => part(`${index}`, state)) })], rests, 'idle');
  for (const state of ['working', 'waiting']) assert.equal(draw('done', state).button('work-stop')['aria-label'], '停止工程经理');
  const { said, foot, button } = draw('done', 'stopped');
  assert.equal(button('work-stop'), undefined);
  assert.match(foot, /工程经理 已停止/); assert.match(said, /task 3 已暂停 .*1 \/ 2 部分已交回/);
  assert.match(panel(t, [task(3, 'working', { parts: [part('a', 'stopped')] })], { mainTurn: { state: 'complete', updatedAt: 70_000 } }, 'idle').foot, /工程经理 本轮已完成/, 'it has worked since');
});

test('only the task the manager is on is under way, the others are paused, and a group all paused or settled says so', t => {
  const cut = task(1, 'working', { parts: [part('a', 'done'), part('b', 'stopped')] });
  const { said, rows } = panel(t, [cut, task(2, 'working'), task(5, 'working', { parts: [part('c', 'working')] }), task(6, 'working')]);
  assert.match(said, /^ 正在处理 [\d:]+ task 1 已暂停/);
  assert.deepEqual(rows.map(({ props }) => props.mark), ['paused', 'paused', 'working', 'paused']);
  assert.equal(panel(t, [cut]).rows[0].props.mark, 'working', 'taken up again');
  const rests = { mainTurn: { state: 'interrupted' }, codexActivity: 'interrupted' };
  assert.match(panel(t, [cut, task(2, 'working')], rests, 'idle').said, /^ 已暂停 task 1/);
  const settles = manager => panel(t, [cut, task(2, 'question')], manager, 'idle').said;
  assert.match(settles({ mainTurn: { state: 'complete', updatedAt: 70_000 } }), /^ 正在商量 task 1 已暂停 .*task 2 正在商量 /);
  assert.match(settles(rests), /^ 已暂停 task 1 已暂停 .*task 2 已暂停 /, 'under a stopped manager nobody settles anything');
});

test('a manager that failed says main’s sentence, and never a bare code', t => {
  const foot = error => panel(t, [], { error }, 'idle').foot;
  assert.match(foot('sdk_startup_failed'), /^ 工程经理 需要检查 $/); assert.match(foot('没有启动成功。'), /^ 没有启动成功。 工程经理 需要检查 $/);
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
