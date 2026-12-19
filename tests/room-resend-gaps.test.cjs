// Whoever refused a message of the owner's outright can be sent it again from one place, also once the window that sent it is gone: the line the room says for a
// message it draws no bubble of (the lead got it as well, or the history above draws it), or the bubble. The room keeps previews of its pictures only, so one
// with pictures goes back among the unsent drafts, which say so, and is never sent with them.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');

const WHY = '角色结束前未收到消息。', PREVIEW = 'data:image/jpeg;base64,BBBB';
const member = (seat, name) => ({ seat, name, model: 'm', agent: 'codex', running: [], lastRunId: null, billing: 'codex' });
const TEAM = [member('lead', '总指挥'), member('review', '审查'), member('docs', '文档')];
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]);
const PICTURES = { kind: 'images', count: 1, items: [{ status: 'ready', src: PREVIEW }] };
// Main's record of the owner's message: words says each member's word, by its seat.
const entryOf = (id, words, { pictures = false, ...more } = {}) => {
  const deliveries = Object.entries(words).map(([seat, status]) => ({ target: { seat }, runId: null, status, ...(status === 'failed' && { reason: WHY }) }));
  return { id: `s:room:${id}`, roomId: 't1', segmentId: 's', conversation: 'A', turnId: null, at: 1, speaker: { kind: 'owner' }, provenance: 'owner_ipc', deliveries,
    targets: deliveries.map(({ target }) => target), blocks: [{ kind: 'text', text: '> **前端**：\n> the plan\n\n请核对' }, ...pictures ? [PICTURES] : []], ...more };
};

// A window loaded since the message was sent: every store of it new, its room read from main's entries. press: the owner's click on each 重新发送 drawn, with
// what went out by it (sent); members answers the read of the team.
async function reloaded(t, entries, { members = async () => ({ ok: true, value: TEAM }) } = {}) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'window'), page = new EventTarget(), sent = [];
  let push, clicks = [], conversation = 'A';
  const room = { onEntries: listener => { push = listener; return () => {}; }, members, entries: async () => ({ ok: true, value: { entries, conversation } }) };
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: Object.assign(page, { agentrix: { room } }) });
  t.after(() => { if (saved) Object.defineProperty(globalThis, 'window', saved); else delete globalThis.window; });
  const hooks = { ...React, useEffect: run => { run(); }, useMemo: make => make(), useRef: current => ({ current }), useSyncExternalStore: (_, read) => read() };
  const jsx = make => (type, props, ...rest) => { if (props?.onClick && props.children === '重新发送') clicks.push(props.onClick); return make(type, props, ...rest); };
  const runtime = require('react/jsx-runtime');
  const load = rendererLoader({ react: hooks, 'react/jsx-runtime': { ...runtime, jsx: jsx(runtime.jsx), jsxs: jsx(runtime.jsxs) },
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill, currentLanguage: () => 'zh' }, './platform': {},
    './Markdown': { Markdown: ({ text }) => text }, './Timeline': { TimelineStep: ({ children }) => React.createElement('section', null, children) }, './native-store.ts': {}, './native-bridge.ts': {},
    './useSeatNames.ts': { useTeam: () => ({ names: new Map(TEAM.map(({ seat, name }) => [seat, { name, custom: true }])), lead: 'lead' }) } }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
  const drafts = load('src/features/native-session/draft-handoff.ts'), { RoomLiveSource } = load('src/features/room/RoomLive.tsx');
  const { showInHistory } = load('src/features/room/room-shown.ts');
  drafts.keepCards('t1', 'rs1', []);
  const send = (id, { text, images }, failed) => { sent.push([id, text, images.length, failed.map(({ seat }) => seat)]); drafts.standFor('t1', id, failed.map(({ seat }) => seat)); };
  const html = () => {
    let drawn = []; clicks = [];
    RoomLiveSource({ projectId: 'p1', terminalId: 't1', onError() {}, onInserts: list => { drawn = list; }, resend: { recorded: drafts.draftsOf('t1').rooms, send } });
    return drawn.map(({ node }) => renderToStaticMarkup(node)).join('\n');
  };
  html(); await room.entries(); await Promise.resolve(); await Promise.resolve();
  const unsent = () => drafts.draftsOf('t1').unsent.map(({ text, quote, images, missing, targets, why }) => ({ text, quote: quote && `${quote.who}: ${quote.excerpt}`,
    images: images.length, missing, to: targets.map(({ name }) => name), why }));
  return { drafts, html, sent, unsent, press: () => { html(); clicks.forEach(click => click()); return clicks.length; }, above: (...ids) => showInHistory('p1', 't1', ids),
    ways: () => (html().match(/重新发送/g) ?? []).length + unsent().length,
    push: entry => push({ projectId: 'p1', terminalId: 't1', conversation, entries: [entry] }),
    clear: () => { conversation = 'B'; push({ projectId: 'p1', terminalId: 't1', conversation, entries: [], replace: true }); },
    returned: () => new Promise(resolve => page.addEventListener('agentrix:room-returned', ({ detail }) => resolve(detail), { once: true })) };
}
const LEAD_TOO = { withLead: true };

test('a message the lead got as well that a member had refused before the window was loaded can be sent again, once and to that member alone', async t => {
  const view = await reloaded(t, [entryOf('m1', { review: 'failed', docs: 'delivered' }, LEAD_TOO)]);
  assert.equal(view.ways(), 1);
  assert.match(view.html(), /@审查.*未送达：角色结束前未收到消息。/); assert.doesNotMatch(view.html(), /文档/, 'who has it is none of it');
  assert.equal(view.press(), 1);
  assert.deepEqual(view.sent, [['m1', '> **前端**：\n> the plan\n\n请核对', 0, ['review']]]);
  assert.equal(view.ways(), 0, 'its new send record stands for the member from then on');
});

test('a word that turns into a refusal after the window was loaded brings the one way to send it again; nobody else’s word does', async t => {
  const view = await reloaded(t, [entryOf('m1', { review: 'unknown', docs: 'waiting' }, LEAD_TOO)]);
  assert.equal(view.ways(), 0, 'nobody can tell, or it may still arrive');
  view.push(entryOf('m1', { review: 'failed', docs: 'waiting' }, LEAD_TOO)); assert.equal(view.ways(), 1);
  view.push(entryOf('m1', { review: 'failed', docs: 'failed' }, LEAD_TOO)); assert.equal(view.ways(), 1, 'one for the message');
  view.press(); assert.deepEqual(view.sent.map(([,,, seats]) => seats), [['review', 'docs']]);
  view.push(entryOf('m2', { review: 'failed' }, LEAD_TOO)); view.clear(); view.push(entryOf('m2', { review: 'failed' }, LEAD_TOO));
  assert.equal(view.ways(), 0, 'the conversation it was said in is over');
});

test('a message to members alone has the way on its bubble, or on a line of its own where the history above draws the message', async t => {
  const view = await reloaded(t, [entryOf('m1', { review: 'failed' })]);
  assert.equal(view.ways(), 1);
  view.above('m1'); assert.equal(view.ways(), 1); assert.match(view.html(), /请核对/, 'the line says which message it is of');
  view.press(); assert.deepEqual([view.sent.length, view.ways()], [1, 0]);
});

test('重新发送 of a message with pictures sends none of the room’s previews: its words and quote wait among the unsent drafts, which say the pictures are gone', async t => {
  for (const more of [{}, LEAD_TOO]) {
    const view = await reloaded(t, [entryOf('m1', { review: 'failed', docs: 'unknown' }, { ...more, pictures: true })]), told = view.returned();
    assert.equal(view.press(), 1); assert.deepEqual(view.sent, []); view.press(); await told; await Promise.resolve();
    const back = [{ text: '请核对', quote: '前端: the plan', images: 0, missing: 1, to: ['审查'], why: { review: WHY } }];
    assert.deepEqual([view.sent, view.unsent(), view.ways()], [[], back, 1], 'once however often it is clicked, and the draft is the one way');
    view.push(entryOf('m1', { review: 'failed', docs: 'failed' }, { ...more, pictures: true }));
    assert.deepEqual(view.unsent(), back, 'a member that refuses later');
    assert.equal(view.ways(), 2, 'has a way of its own');
  }
});

test('a team that cannot be read keeps the words of a message with pictures', async t => {
  const view = await reloaded(t, [entryOf('m1', { review: 'failed' }, { pictures: true })], { members: async () => { throw new Error('x'); } }), told = view.returned();
  view.press(); assert.deepEqual(view.sent, []); await told;
  assert.deepEqual(view.unsent().map(({ text, to }) => [text, to]), [['请核对', ['review']]]);
});
