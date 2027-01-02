// The roundtable as it is drawn: each researcher's seat with its state in the room's words, the answer beside it, and how it ends.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { assertRule, readCss } = require('./helpers/css-rules.cjs');
const store = require('../src/features/roundtable/roundtable-store.ts');

const icons = new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) }), began = Date.now() + 3600_000, at = minute => began + minute * 60_000;
const names = [['lead', '总指挥'], ...Array.from({ length: 12 }, (_, i) => [`m${i}`, `研究${i + 1}`])];
const team = { names: new Map(names.map(([id, name]) => [id, { name, custom: false }])), conductor: true, lead: 'lead' };
// Each effect runs once as its part draws, so the markup is what the window settles on; what is left runs as it goes.
let clicks = new Map(), leaving = [], model, asked = [], focused = [], waits = null, doing = {}, captured;
const hooks = { ...React, useSyncExternalStore: (_follow, read) => read() };
for (const name of ['useEffect', 'useLayoutEffect']) hooks[name] = run => { const ran = React.useRef(false); if (!ran.current) { ran.current = true; const off = run();
  if (off) leaving.push(off); } };
const jsx = require('react/jsx-runtime'), noted = make => (type, props, key) => {
  if (type === 'button' && props.onClick) clicks.set(props['data-run'] ?? [props.children].flat().filter(part => typeof part === 'string').join(''), props.onClick); return make(type, props,
    key); };
const load = rendererLoader({ react: hooks, 'react-dom': { createPortal: node => node }, 'react/jsx-runtime': { ...jsx, jsx: noted(jsx.jsx), jsxs: noted(jsx.jsxs) },
  '@phosphor-icons/react': icons,
  './Markdown': { Markdown: ({ text }) => React.createElement('div', { className: 'md' }, text) }, './useSeatNames.ts': { useSeatNames: () => team.names, useTeam: () => team },
    './useNow': { useNow: () => at(10) },
  './run-waits': { useRunWait: id => waits?.[id] ?? null, useRunWaits: () => ({}), useRunDoing: id => doing[id] ?? null, useRunsDoing: () => doing },
  './native-store.ts': { useNativeValue: read => read(new Map([['t', { model }]])) },
  './message-jump.ts': { MESSAGE_JUMP: 'jump', revealMessage: (...args) => asked.push(args) } }, /^\.{1,2}\/(?!.*\.(?:json|css)$)(?!.*roundtable-store)/);
const live = load('src/features/room/room-live.ts'), host = load('src/features/roundtable/RoundtableHost.tsx'), { Roundtable } = load('src/features/roundtable/Roundtable.tsx');
let project, turn = 0;
beforeEach(() => {
  project = `v${++turn}`; clicks = new Map(); leaving = []; asked = []; focused = []; waits = null; doing = {};
  model = { order: [], items: {}, turn: { running: false, status: 'completed' }, round: null };
  const area = { addEventListener() {}, removeEventListener() {} };
  globalThis.document = { documentElement: { dataset: {}, lang: '' }, getElementById: () => null, activeElement: null,
    querySelector: query => query.includes('textarea') ? { focus: () => focused.push('box') } : area };
  globalThis.CSS = { escape: text => text }; globalThis.requestAnimationFrame = run => run();
  globalThis.window = { addEventListener() {}, removeEventListener() {}, dispatchEvent: event => asked.push(event.detail), agentrix: {} };
  load('src/shared/i18n.ts').applyLanguage('zh');
  store.placeScreen({ projectId: project, covered: false, shows: () => true, admit: () => true });
});
afterEach(() => { for (const name of ['window', 'document', 'CSS', 'requestAnimationFrame']) delete globalThis[name]; });

const agent = (role, seat, runId) => ({ kind: 'agent', role, seatId: seat, seatName: seat, agent: 'claude', model: 'claude-sonnet-5-6', modelVerified: true, runId });
const entry = (id, minute, speaker, block) => ({ id, roomId: 't', segmentId: 's', turnId: null, at: at(minute), speaker, provenance: 'runtime_event', blocks: [block] });
const run = (n, state, of, minute = n / 10) => entry(`s:room:dispatch:r${n}`, minute, agent('lead', 'lead', null), { kind: 'dispatch', runId: `r${n}`, seat: `m${n}`, title: '讨论', state,
  readOnly: true, startedAt: at(minute),
  endedAt: ['running', 'waiting'].includes(state) ? null : at(minute + 5), speaker: agent('role', `m${n}`, `r${n}`), discussion: { id: project, of, question: '这次要一起做导出吗？' } });
const answer = (n, minute, summary) => entry(`s:room:handback:r${n}`, minute, agent('role', `m${n}`, `r${n}`), { kind: 'handback', runId: `r${n}`, summary, changedFiles: 0,
  checks: { passed: 0, failed: 0 }, needsDecision: 0 });
const discussion = entries => live.liveItems(entries)[0], text = html => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const all = (of, state = 'done') => discussion(Array.from({ length: of }, (_, n) => [run(n, state, of), ...state === 'done' ? [answer(n, 6 + n, `第 ${n + 1} 份`)] : []]).flat());
// What the room gives the table of its researchers, taken where it hands it over.
function parts() {
  if (captured) return captured;
  const { RoomLiveSource } = load('src/features/room/RoomLive.tsx'),
    find = node => node?.props?.parts ?? [node?.props?.children].flat().map(child => child && typeof child === 'object' ? find(child) : null).find(Boolean);
  const Probe = () => { captured = find(RoomLiveSource({ projectId: 'p', terminalId: 't', onError() {}, onInserts() {} })); return null; };
  renderToStaticMarkup(React.createElement(Probe));
  return captured;
}
const draw = item => { const table = store.tableOf(project); return table ? renderToStaticMarkup(React.createElement(Roundtable, { table, item, projectId: project, terminalId: 't',
  parts: parts(), onError() {} })) : ''; };
const seats = html => html.match(/<li.*?<\/li>/g) ?? [];

test('the host seats a discussion as it begins, and draws the table where the conversation’s words are; nothing takes the focus', async () => {
  const item = all(3, 'running'), put = items => renderToStaticMarkup(React.createElement(host.RoundtableHost, { projectId: project, terminalId: 't', items, parts: parts(), onError() {} }));
  // Its code comes with the first table that opens.
  let html = ''; for (let turn = 0; turn < 9 && !html; turn++) { html = put([item]); await null; }
  assert.match(html, /class="roundtable"/); assert.equal(seats(html).length, 3); assert.deepEqual(focused, []);
  clicks.get('收起圆桌')({}); assert.equal(put([item]), '', 'folded, and not opened by its next news');
});

test('every seat says its name, model and state in the room’s words, with the hammer and time only while at work', () => {
  const item = discussion([run(0, 'done', 7), answer(0, 5, '先分批写入。'), run(1, 'running', 7), run(2, 'failed', 7), run(3, 'stopped', 7), run(4, 'waiting', 7), run(5, 'running', 7)]);
  waits = { r5: { kind: 'memory', freeRatio: .08 } };
  store.openTable(project, 't', item);
  const list = seats(draw(item)), words = list.map(text);
  assert.equal(list.length, 7);
  assert.match(words[0], /^研究1 Sonnet 5\.6 已完成$/); assert.match(words[1], /^研究2 Sonnet 5\.6 正在处理 9:54$/);
  assert.match(words[2], /失败/); assert.match(words[3], /已停止/); assert.match(words[4], /待批准/); assert.match(words[5], /等待系统资源/); assert.equal(words[6], '未开始');
  assert.deepEqual(list.map(seat => seat.includes('activity-routing-hammer')), [false, true, false, false, false, false, false]);
  assert.deepEqual(list.map(seat => /<button[^>]*disabled/.test(seat)), [false, false, false, false, false, false, true], 'a place nobody has taken opens nothing');
});

test('a researcher who waits for the owner has the amber of what waits for the owner, and a stuck one reads 卡住了, both with no clock', () => {
  const item = discussion([run(0, 'running', 3), run(1, 'running', 3), run(2, 'running', 3)]);
  doing = { r0: 'waiting', r1: 'stuck', r2: 'running' };
  store.openTable(project, 't', item);
  const list = seats(draw(item)), css = readCss('src/features/roundtable/roundtable.css');
  assert.match(text(list[0]), /待批准$/); assert.match(list[0], /roundtable-seat is-waiting/); assert.match(text(list[1]), /卡住了$/); assert.match(list[1], /roundtable-seat is-stuck/);
  assert.deepEqual(list.map(seat => /<time>|activity-routing-hammer/.test(seat)), [false, false, true]);
  assertRule(css, '.is-waiting .roundtable-state', { color: 'var(--warning)' }); assertRule(css, ':is(.is-failed, .is-stuck) .roundtable-state', { color: 'var(--danger-text)' });
});

test('two, nine and twelve are buttons in order around the question, with the newest answer’s first words under it', () => {
  for (const of of [2, 9, 12]) {
    const item = all(of); store.openTable(project, 't', item);
    const html = draw(item);
    assert.deepEqual(seats(html).map(seat => /<b>(.*?)<\/b>/.exec(seat)[1]), names.slice(1, of + 1).map(([, name]) => name));
    assert.match(text(html), new RegExp(`${of} 人.*这次要一起做导出吗？ 研究${of} 第 ${of} 份`));
    assert.match(text(html), new RegExp(`${of} / ${of} 人已回答`));
  }
});

test('a click on an answer opens it beside the table, and again closes it; one at work opens its member window', () => {
  const item = discussion([run(0, 'done', 2), answer(0, 5, '先分批写入。\n\n理由在这里。'), run(1, 'running', 2)]);
  store.openTable(project, 't', item);
  assert.doesNotMatch(draw(item), /理由在这里/);
  clicks.get('r0')({}); const html = draw(item);
  assert.match(html, /class="roundtable-answer".*理由在这里/s); assert.match(seats(html)[0], /aria-expanded="true"/);
  clicks.get('r0')({}); assert.doesNotMatch(draw(item), /理由在这里/);
  clicks.get('r1')({ currentTarget: null }); assert.deepEqual(asked, [{ projectId: project, seat: 'm1', runId: 'r1', trigger: null }]);
});

const said = (id, minute, turnId = 'turn') => { model = { ...model, order: [...model.order, id], items: { ...model.items, [id]: { id, kind: 'agent-message', turnId, at: at(minute),
  content: { text: '总结' }, deltas: { text: '' } } } }; };
test('once all have answered the lead is writing, and with its whole reply there the table folds to show it', () => {
  const item = all(2); store.openTable(project, 't', item); said('before', 3);
  assert.match(text(draw(item)), /2 \/ 2 人已回答 · 总指挥正在写总结/);
  said('reply', 20); model = { ...model, turn: { running: true, status: null }, round: { id: 'turn' } };
  draw(item); assert.ok(store.tableOf(project), 'it still writes');
  model = { ...model, turn: { running: false, status: 'completed' }, round: null };
  draw(item); assert.equal(store.tableOf(project), null); assert.deepEqual(asked, [['t', ['reply']]], 'and leads to it');
});

test('a lead whose round failed with no reply leaves no table that says it writes', () => {
  const item = all(2); store.openTable(project, 't', item);
  model = { ...model, order: ['wake'], items: { wake: { id: 'wake', kind: 'user-message', at: at(20), content: {}, deltas: { text: '' } } }, turn: { running: false, status: 'failed' } };
  draw(item); assert.equal(store.tableOf(project), null);
});

test('while an answer is read the reply waits behind a button; a table opened after the reply stays', () => {
  const item = all(2); store.openTable(project, 't', item); store.readAnswer(project, 'r0'); said('reply', 20);
  assert.doesNotMatch(text(draw(item)), /正在写总结/); assert.ok(store.tableOf(project));
  clicks.get('看总结')({}); assert.equal(store.tableOf(project), null); assert.deepEqual(asked, [['t', ['reply']]]);
  const ended = all(2); ended.runs.forEach(one => { one.dispatch.endedAt = Date.now() - 9000; }); model = { ...model, order: ['old'], items: { old: { ...model.items.reply, id: 'old',
    at: Date.now() - 5000 } } };
  store.openTable(project, 't', ended); assert.match(draw(ended), /看总结/); assert.ok(store.tableOf(project));
});

test('the focus inside a folded table goes to the message box; focus elsewhere stays', () => {
  const item = all(2), leave = inside => { leaving = []; focused = []; store.openTable(project, 't', item); store.readAnswer(project, 'r0'); draw(item); store.foldTable(project);
    document.activeElement = inside ? { closest: () => ({}) } : { closest: () => null }; leaving.forEach(off => off()); return focused; };
  assert.deepEqual(leave(true), ['box']); assert.deepEqual(leave(false), []);
});

test('the discussion’s line opens the table again in the project on screen, and has no such button on a small card', () => {
  const { RoomLiveItem } = load('src/features/room/RoomLive.tsx'), item = all(2), line = () => renderToStaticMarkup(React.createElement(RoomLiveItem, { item, projectId: project,
    terminalId: 't', onError() {} }));
  assert.match(line(), /打开圆桌/); clicks.get('打开圆桌')({}); assert.equal(store.tableOf(project)?.item, item);
  store.placeScreen(null); assert.doesNotMatch(line(), /打开圆桌/);
});

test('positions come from the sheet alone, a narrow room has a plain list, and the words under the table are out of reach', () => {
  const sheet = readCss('src/features/roundtable/roundtable.css'), turned = sheet.declarations.filter(({ value }) => value.includes('var(--seat-angle)'));
  assert.deepEqual(turned.map(({ property }) => property).sort(), ['left', 'top']);
  assert.ok(turned.every(({ context }) => context.includes('@container roundtable (width >= 900px)')));
  const covered = sheet.declarations.filter(({ property, value }) => property === 'visibility' && value === 'hidden').flatMap(({ selectors }) => selectors);
  assert.ok(covered.some(selector => selector.includes('[data-roundtable]') && selector.includes('.reading-scroll')));
  assert.deepEqual([sheet.atRules.filter(rule => rule.startsWith('@keyframes')), sheet.declarations.filter(({ property }) => property.startsWith('animation'))], [[], []],
    'the one thing that moves is the hammer every running member has');
});
