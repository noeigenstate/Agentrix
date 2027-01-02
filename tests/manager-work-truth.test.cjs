// What the column says of a task is true: nobody at work is never drawn as at work, and a click leads to what it names and back.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { heldOf } = require('../src/features/manager-work/needs.ts');
const { groupsOf, needsYou, placesOf, rowsOf, underWord, withHeld } = require('../src/features/manager-work/work-list.ts');
const jumps = require('../src/shared/message-jump.ts');

const part = (runId, state, endedAt = null) => ({ runId, seat: 'dev', title: '', state, startedAt: 1, endedAt });
const task = (no, state, more) => ({ no, title: `${no}`, state, at: 1, since: 2, last: null, parts: [], asks: null, letter: null, files: [], ...more });
const works = { cliActive: true, mainTurn: { state: 'working', updatedAt: 5 } }, rests = { cliActive: true, mainTurn: { state: 'complete', updatedAt: 5 } };
const marks = (tasks, terminal, state = 'idle', held = new Map()) => rowsOf({ tasks }, held, state, terminal).map(({ mark }) => mark);

test('only a manager that works itself or a member at work makes a task 正在处理; an idle, stopped, failed or reopened one leaves it paused', () => {
  const tasks = [task(1, 'working'), task(2, 'working')];
  assert.deepEqual(marks(tasks, works, 'working'), ['paused', 'working'], 'the one it is on');
  for (const [terminal, state] of [[rests, 'done'], [{ cliActive: true, mainTurn: { state: 'interrupted' } }, 'stopped'], [{ cliActive: false, error: 'x' }, 'error'], [{ cliActive: false }, 'idle'], [undefined, 'idle']])
    assert.deepEqual(marks(tasks, terminal, state), ['paused', 'paused'], state);
  assert.deepEqual(marks([task(1, 'working', { parts: [part('a', 'working')] }), task(2, 'working')], rests, 'working'), ['working', 'paused'], 'a member’s work is not the manager’s');
});

test('the first that fits: stuck, awaiting, the owner’s question, at work, settled by the leads, not begun', () => {
  const on = { parts: [part('a', 'working')] }, held = mark => new Map([['a', mark]]);
  assert.deepEqual(marks([task(1, 'question', { asks: 'q', ...on })], rests, 'stuck', held('stuck')), ['stuck']);
  assert.deepEqual(marks([task(1, 'working', { asks: 'q', ...on })], rests, 'decide', held('awaiting')), ['awaiting']);
  assert.deepEqual(marks([task(1, 'working', { asks: 'q', ...on }), task(2, 'question', on), task(3, 'question'), task(4, 'objection'), task(5, 'waiting'), task(6, 'done', { asks: 'q' })], rests),
    ['asks', 'working', 'settling', 'settling', 'waiting', 'asks'], 'a finished task may still ask');
  assert.deepEqual(marks([task(1, 'working', { parts: [part('a', 'waiting')] })], rests), ['waiting'], 'its member has not begun');
});

test('a task whose member is held until the computer has room stands with those at work and says so, without needing the owner', () => {
  const row = (runId, more) => ({ runId, item: { id: `dispatch:${runId}`, waitingFor: { kind: 'resources', reason: 'memory', freePercent: 8 }, ...more } });
  const held = heldOf([row('a'), row('b', { awaiting: true }), row('c', { waitingFor: null })]), on = (...ids) => ({ parts: ids.map(id => part(id, 'waiting')) });
  const tasks = [task(1, 'working', on('a')), task(2, 'working', on('b')), task(3, 'working', on('c')), task(4, 'paused', on('a')), task(5, 'working', { parts: [part('a', 'waiting'), part('d', 'working')] })];
  const rows = rowsOf({ tasks }, held, 'working', rests), { needs, under, waiting } = groupsOf(rows);
  assert.deepEqual([needs, under, waiting].map(group => group.map(({ task: { no }, why }) => [no, why])), [[[2, null]], [[1, '等待系统资源'], [4, null], [5, null]], [[3, null]]]);
  assert.deepEqual([underWord(under.slice(0, 2)), underWord(under), underWord(under.slice(1, 2))], ['等待系统资源', '正在处理', '已暂停']);
  assert.equal(needsYou(tasks.map(each => withHeld(each, held))), 1);
});

test('under a stopped manager a task the leads were settling is paused, with the owner\'s own question still first', () => {
  const tasks = [task(1, 'question'), task(2, 'objection', { asks: 'q' })], stopped = { cliActive: true, mainTurn: { state: 'interrupted', updatedAt: 5 } };
  assert.deepEqual([marks(tasks, stopped, 'stopped'), marks(tasks, rests, 'done')], [['paused', 'asks'], ['settling', 'asks']]);
});

test('a question no Researcher hears needs the owner: under one that is stopped, or by main’s word after a restart; one that works again settles it', () => {
  const unheard = { status: 'question', text: 'Blue?', at: 1, unheard: true }, tasks = [task(1, 'question', { last: unheard }), task(2, 'objection'), task(3, 'working')];
  const of = researcher => [rowsOf({ tasks }, new Map(), 'idle', rests, researcher).map(({ mark }) => mark), needsYou(tasks.map(each => withHeld(each, new Map(), researcher)))];
  assert.deepEqual([of('stopped'), of('idle'), of('working')], [[['asks', 'asks', 'paused'], 2], [['asks', 'settling', 'paused'], 1], [['settling', 'settling', 'paused'], 0]]);
});

test('a task that waits for a manager that did not start says so with the reason, never with a bare code', () => {
  const rows = (terminal, tasks = [task(1, 'waiting'), task(2, 'working')]) => rowsOf({ tasks }, new Map(), 'error', terminal), said = terminal => rows(terminal).map(({ mark, why }) => [mark, why]);
  assert.deepEqual(said({ cliActive: false, error: '还没有登录。' }), [['unstarted', '还没有登录。'], ['paused', null]]);
  assert.deepEqual([{ cliActive: false, error: 'sdk_startup_failed' }, { cliActive: false, error: null }, { ...rests, error: 'x' }].map(terminal => said(terminal)[0]),
    [['unstarted', null], ['waiting', null], ['waiting', null]]);
  assert.deepEqual(groupsOf(rows({ cliActive: false, error: 'x' })).waiting.map(row => row.task.no), [1]);
});

test('the row has the text of a question nobody hears, and the reason beside 未启动', t => {
  stubGlobals(t, { window: {} });
  const load = rendererLoader({ '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './TaskResult': { useCut: () => false }, './needs.ts': {},
    './i18n': { t: text => text, currentLanguage: () => 'zh', subscribeLanguage: () => () => {} } }, /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/);
  const { TaskRow } = load('src/features/manager-work/TaskRows.tsx'), given = { acts: { current: {} }, names: new Map(), language: 'zh', projectId: 'p' };
  const held = new Map(), said = (...of) => rowsOf({ tasks: [of[0]] }, held, 'idle', ...of.slice(1))
    .map(row => renderToStaticMarkup(React.createElement(TaskRow, { ...row, ...given })).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '))[0];
  assert.match(said(task(1, 'question', { last: { status: 'question', text: '**Blue** or red?\nMore', at: 1 } }), rests, 'stopped'), /^ 1 Blue or red\? $/);
  assert.match(said(task(1, 'waiting'), { cliActive: false, error: '还没有登录。' }), /^ 1 未启动 还没有登录。 $/);
  held.set('a', 'resources');
  assert.match(said(task(1, 'working', { parts: [part('a', 'waiting')] }), rests), /^ 1 等待系统资源 /);
});

test('what needs the owner stands first and is all that is counted', () => {
  const tasks = [task(1, 'done'), task(2, 'working'), task(3, 'question'), task(4, 'waiting'), task(5, 'question', { asks: 'q' }), task(6, 'working', { parts: [part('a', 'working')] }), task(7, 'failed')];
  const held = new Map([['a', 'stuck']]), groups = groupsOf(rowsOf({ tasks }, held, 'idle', rests));
  assert.deepEqual(Object.values(groups).map(rows => rows.map(row => row.task.no)), [[5, 6], [2, 3], [4], [7, 1]]);
  assert.deepEqual([needsYou(tasks), needsYou(tasks.map(each => withHeld(each, held))), needsYou([])], [1, 2, 0]);
});

test('of the finished tasks the one that ended last stands first, and one that still asks stands with what needs the owner', () => {
  const tasks = [task(1, 'done', { since: 9 }), task(2, 'failed', { since: 4 }), task(3, 'done', { since: 7 }), task(4, 'done', { since: 8, asks: 'q' })];
  const { needs, ended } = groupsOf(rowsOf({ tasks }, new Map(), 'idle', rests));
  assert.deepEqual([needs, ended].map(rows => rows.map(row => row.task.no)), [[4], [1, 3, 2]]);
});

test('a click leads to the question, by the id its message is drawn under, and then to the letter', () => {
  const at = (messageId, runId) => placesOf({ letter: 'x' }, { messageId, speaker: { kind: 'agent', role: 'r', runId } });
  assert.deepEqual([at('native:s:item:1'), at('role:handback:run1', 'run1'), at('role:message:m', 'run1'), placesOf({ letter: 'x' }), placesOf({ letter: null })],
    [['item:1', 'notice:letter:x'], ['run:run1', 'run:run1', 'notice:letter:x'], ['talk:m', 'run:run1', 'notice:letter:x'], ['notice:letter:x'], []]);
});

// A pane with messages drawn by id; earlier: what its 显示更早的对话 draws with each press.
function pane(t, drawn, earlier = []) {
  const went = [], asked = [], doc = Object.assign(new EventTarget(), { documentElement: { dataset: { motion: 'off' } } });
  const message = id => ({ closest: () => null, getClientRects: () => [1], dispatchEvent() {}, scrollIntoView: () => went.push(id), classList: { add: name => went.push(name), remove() {} } });
  const button = { disabled: false, click() { const ask = jumps.soughtMessage(); asked.push(ask.id); drawn.push(...earlier.shift()); ask.answer = Promise.resolve(true); } };
  const node = { getClientRects: () => [1], querySelector: selector => selector.includes('reading-earlier') ? earlier.length ? button : null
    : drawn.filter(id => selector.includes(`reading-entry="${id}"`)).map(message)[0] ?? null };
  stubGlobals(t, { document: Object.assign(doc, { querySelector: selector => selector === '[data-terminal-id="r"]' ? node : null }), CSS: { escape: text => text }, requestAnimationFrame: run => queueMicrotask(run) });
  return { went, asked, doc };
}

test('from the column the conversation goes to the first message there is, bringing earlier parts in; one that is nowhere, or a reader who moves, moves nothing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const there = pane(t, ['letter']);
  assert.equal(await jumps.revealMessage('r', ['question', 'letter']), true); assert.deepEqual(there.went, ['is-flash', 'letter']);
  const far = pane(t, ['new'], [['older'], ['letter']]);
  assert.equal(await jumps.revealMessage('r', ['letter']), true); assert.deepEqual([far.asked, far.went], [['letter', 'letter'], ['is-flash', 'letter']]);
  const gone = pane(t, ['new'], [['older']]);
  assert.equal(await jumps.revealMessage('r', ['letter']), false); assert.deepEqual(gone.went, []);
  const moved = pane(t, ['letter']), way = jumps.revealMessage('r', ['letter']);
  moved.doc.dispatchEvent(new Event('wheel')); assert.equal(await way, false); assert.deepEqual(moved.went, []);
});

test('a letter’s line leads back to its task while a column lists it, and is the plain line otherwise', t => {
  stubGlobals(t, { document: { documentElement: { dataset: {}, lang: '' }, getElementById: () => null } });
  const buttons = [], runtime = require('react/jsx-runtime'), shown = [], noted = make => (type, props, key) => { if (type === 'button') buttons.push(props); return make(type, props, key); };
  const load = rendererLoader({ 'react/jsx-runtime': { ...runtime, jsx: noted(runtime.jsx), jsxs: noted(runtime.jsxs) }, '@phosphor-icons/react': new Proxy({}, { get: () => () => null }),
    './message-jump.ts': jumps, './i18n': { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]), currentLanguage: () => 'zh', subscribeLanguage: () => () => {} },
    './Markdown': { Markdown: () => null }, './useSeatNames.ts': { useSeatNames: () => new Map(), useTeam: () => ({ names: new Map(), conductor: true, lead: null }) } }, /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/);
  const { ConversationFeed, ConversationDecorations } = load('src/features/reading/ConversationFeed.tsx');
  const letter = { no: 9, from: 'manager', to: 'researcher', kind: 'report', title: '', text: 'Done', task: 3, status: 'done', at: 1 };
  const draw = () => { buttons.length = 0; renderToStaticMarkup(React.createElement(ConversationDecorations.Provider, { value: {} }, React.createElement(ConversationFeed, { agent: 'claude', projectId: 'p', live: false,
    onError() {}, entries: [{ id: 'notice:letter:x', at: 1, role: 'assistant', text: 'Done', notice: true, letter }] }))); return buttons.filter(({ className }) => className === 'icon-button'); };
  assert.equal(draw().length, 0);
  const offs = [jumps.offerTasks('other', [3], () => {}), jumps.offerTasks('p', [2], () => {})]; assert.equal(draw().length, 0, 'another project’s, or a task that is not listed');
  const off = jumps.offerTasks('p', [3], no => shown.push(no)), [back] = draw();
  back.onClick(); assert.deepEqual([shown, back['aria-label']], [[3], '看这个任务 3']);
  off(); offs.forEach(stop => stop()); assert.equal(draw().length, 0);
});
