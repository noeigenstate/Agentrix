// A message of the owner's sent again names the one it sends again (resendOf), as long as it still is that message, and main marks who was sent it again
// (resentAs): nobody marked is offered it a second time, in a window loaded since either. One of an earlier segment (earlier) is a line alone.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');

const PICTURE = 'data:image/png;base64,AAAA', OTHER = 'data:image/png;base64,CCCC';
const member = (seat, name) => ({ seat, name, model: 'm', agent: 'codex', running: [], lastRunId: null, billing: 'codex' });
const TEAM = [member('lead', '总指挥'), member('review', '审查'), member('docs', '文档')], [, REVIEW, DOCS] = TEAM, LEAD = { ...TEAM[0], lead: true };
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]);
// Main's record of the owner's message: words says each member's word, by its seat or its run ('run:…'); 'again' is a refusal main marked as sent again.
const entryOf = (id, words, { pictures = false, ...more } = {}) => {
  const deliveries = Object.entries(words).map(([name, status]) => ({ target: name.startsWith('run:') ? { runId: name.slice(4) } : { seat: name }, runId: null,
    ...(status === 'again' ? { status: 'failed', resentAs: 'm9' } : { status }) }));
  return { id, roomId: 't1', segmentId: 's', turnId: null, at: 1, speaker: { kind: 'owner' }, provenance: 'owner_ipc', deliveries, targets: deliveries.map(({ target }) => target),
    blocks: [{ kind: 'text', text: '请核对' }, ...pictures ? [{ kind: 'images', count: 1, items: [{ status: 'ready', src: PICTURE }] }] : []], ...more };
};

// A window as it is loaded, its room read from main's entries. draw: what the conversation takes of the room; press: the owner's click on each 重新发送 in it,
// with the members each would send to.
async function loaded(t, entries = [], { members = async () => ({ ok: true, value: TEAM }) } = {}) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'window'), page = new EventTarget(), read = Promise.withResolvers();
  let push, clicks = [], offered = [];
  const room = { onEntries: listener => { push = listener; return () => {}; }, members, entries: () => read.promise };
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: Object.assign(page, { agentrix: { room } }) });
  t.after(() => { if (saved) Object.defineProperty(globalThis, 'window', saved); else delete globalThis.window; });
  const hooks = { ...React, useEffect: run => { run(); }, useMemo: make => make(), useRef: current => ({ current }), useSyncExternalStore: (_, now) => now() };
  const runtime = require('react/jsx-runtime');
  const jsx = make => (type, props, ...rest) => { if (props?.onClick && props.children === '重新发送') clicks.push(props.onClick); return make(type, props, ...rest); };
  const load = rendererLoader({ react: hooks, 'react/jsx-runtime': { ...runtime, jsx: jsx(runtime.jsx), jsxs: jsx(runtime.jsxs) },
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill, currentLanguage: () => 'zh' }, './platform': {},
    './Markdown': { Markdown: ({ text }) => text }, './Timeline': { TimelineStep: ({ children }) => React.createElement('section', null, children) }, './native-store.ts': {}, './native-bridge.ts': {},
    './useSeatNames.ts': { useTeam: () => ({ names: new Map(TEAM.map(({ seat, name }) => [seat, { name, custom: true }])), lead: 'lead' }) } }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
  const drafts = load('src/features/native-session/draft-handoff.ts'), { RoomLiveSource } = load('src/features/room/RoomLive.tsx');
  drafts.keepCards('t1', 'rs1', []);
  const draw = () => {
    let drawn = []; clicks = [];
    RoomLiveSource({ projectId: 'p1', terminalId: 't1', onError() {}, onInserts: list => { drawn = list; }, resend: { recorded: drafts.draftsOf('t1').rooms, send: (_id, _message, failed) => offered.push(failed.map(({ seat }) => seat)) } });
    return drawn.map(({ key, keep, node }) => ({ key, keep, html: renderToStaticMarkup(node) }));
  };
  const answer = async value => { read.resolve({ ok: true, value }); for (let turn = 0; turn < 3; turn++) await Promise.resolve(); };
  draw(); if (entries) await answer(entries);
  const press = () => { offered = []; draw(); clicks.forEach(click => click()); return offered; };
  return { drafts, draw, answer, press, unsent: () => drafts.draftsOf('t1').unsent,
    push: (...came) => push({ projectId: 'p1', terminalId: 't1', entries: came }),
    returned: () => new Promise(resolve => page.addEventListener('agentrix:room-returned', ({ detail }) => resolve(detail), { once: true })) };
}

test('a member main marked as sent the message again is offered it no more after the window is loaded, on the bubble or the line, by seat or by run; the others are', async t => {
  const dispatch = { id: 'd', at: 1, speaker: { kind: 'agent', role: 'lead' }, blocks: [{ kind: 'dispatch', runId: 'r1', seat: 'review', title: 'x', state: 'done', startedAt: 1, endedAt: 2 }] };
  for (const more of [{}, { withLead: true }, { earlier: true }]) {
    for (const name of ['review', 'run:r1']) assert.deepEqual((await loaded(t, [dispatch, entryOf('m1', { [name]: 'again' }, more)])).press(), [], name);
    const view = await loaded(t, [entryOf('m1', { review: 'failed', docs: 'failed' }, more)]);
    assert.deepEqual(view.press(), [['review', 'docs']]);
    view.push(entryOf('m1', { review: 'again', docs: 'failed' })); view.push(entryOf('m1', { review: 'again', docs: 'failed' }));
    assert.deepEqual(view.press(), [['docs']], 'told twice');
    view.push(entryOf('m1', { review: 'again', docs: 'again' })); assert.deepEqual(view.press(), []);
  }
});

test('the mark that comes before the refusal it is of stays: an older word without it, pushed or read, brings neither the button nor a draft', async t => {
  const view = await loaded(t, null);
  view.push(entryOf('m1', { review: 'again' })); view.push(entryOf('m1', { review: 'failed' })); assert.deepEqual(view.press(), []);
  await view.answer([entryOf('m1', { review: 'queued' })]); view.push(entryOf('m1', { review: 'failed' }));
  assert.deepEqual([view.press(), view.unsent()], [[], []]);
});

test('a late refusal main marked as sent again is no unsent draft: in the window that sent it, also when the lead got it too, in one loaded since, and while the team is read', async t => {
  for (const ways of [['review'], ['', 'review']]) {
    const { drafts, push, unsent } = await loaded(t), sent = drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: '请核对', targets: ways.length > 1 ? [LEAD, REVIEW] : [REVIEW] }, ways);
    push(entryOf(sent.roomId, { review: 'queued' })); push(entryOf(sent.roomId, { review: 'again' })); push(entryOf(sent.roomId, { review: 'failed' }));
    assert.deepEqual(unsent(), [], 'nor does the older word that comes after it');
  }
  const team = Promise.withResolvers(), view = await loaded(t, [entryOf('m1', { review: 'queued' }), entryOf('m2', { review: 'queued', docs: 'queued' }, { pictures: true })], { members: () => team.promise });
  view.push(entryOf('m1', { review: 'again' })); view.push(entryOf('m2', { review: 'failed', docs: 'failed' }, { pictures: true }));
  const told = view.returned(); view.press(); view.push(entryOf('m2', { review: 'again', docs: 'failed' }, { pictures: true }));
  assert.deepEqual(view.unsent(), [], 'late, and not sent again by the owner yet'); team.resolve({ ok: true, value: TEAM });
  assert.deepEqual([(await told).messageId, view.unsent().map(({ targets }) => targets)], ['m2', [[DOCS]]], 'm1 was never given back');
});

test('a message of an earlier segment is one line with its quote, who never got it and 重新发送, and no bubble, also once main tells of it without saying so', async t => {
  const view = await loaded(t, [entryOf('m1', { review: 'failed', docs: 'delivered' }, { earlier: true })]);
  const line = () => view.draw().map(({ key, keep, html }) => [key, keep, /@审查.*未送达.*重新发送/.test(html), /文档/.test(html)]);
  assert.deepEqual(line(), [['refused:m1', true, true, false]], 'kept in view, never left to the pages above');
  view.push(entryOf('m1', { review: 'failed', docs: 'delivered' })); assert.deepEqual(line(), [['refused:m1', true, true, false]]);
  view.push(entryOf('m1', { review: 'again', docs: 'delivered' })); assert.deepEqual(view.draw(), [], 'sent again: nothing is left to say');
});

test('a main without the new fields changes nothing: the bubble keeps 重新发送, and only this window’s own record takes it away', async t => {
  const view = await loaded(t, [entryOf('m1', { review: 'failed' })]);
  assert.deepEqual(view.draw().map(({ key, keep }) => [key, keep]), [['m1', false]]); assert.deepEqual(view.press(), [['review']]);
  view.drafts.standFor('t1', 'm1', ['review']); assert.deepEqual(view.press(), []);
});

test('a draft sent again names its message only as it was, or with a picture more: other words, members or another quote make it one of its own', async t => {
  const { drafts } = await loaded(t), { draftsOf, writeBox } = drafts, quote = { who: '前端', excerpt: 'the plan' };
  const CASES = { 'as it was': [{}, true], 'to one of the two': [{ targets: [DOCS] }, false], 'to another one too': [{ targets: [REVIEW, DOCS, LEAD] }, false],
    'with a picture more': [{ images: [PICTURE, OTHER] }, true], 'spaces around it': [{ text: ' 请核对\n' }, false],
    'to others alone': [{ targets: [member('test', '测试')] }, false], 'to the lead': [{ targets: [] }, false], 'other words': [{ text: '请核对，还有这个' }, false],
    'another quote': [{ quote: null }, false], 'another picture': [{ images: [OTHER] }, false] };
  for (const [name, [patch, named]] of Object.entries(CASES)) {
    const first = drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: '请核对', images: [PICTURE], quote, targets: [REVIEW, DOCS] }, ['review', 'docs']);
    assert.equal(first.resendOf, undefined, 'a message of its own');
    for (const seat of ['review', 'docs']) drafts.answerSend(first, seat, 'refused');
    drafts.takeUnsent('t1', first.draft.id); writeBox('t1', patch);
    const { box } = draftsOf('t1'), ways = box.targets.length ? box.targets.map(drafts.wayOf) : [''];
    assert.equal(drafts.sendOut('t1', 'rs1', box, ways).resendOf, named ? first.roomId : undefined, name);
    drafts.emptyBox('t1');
  }
});

test('refused once more, a draft names the message main has: the newest one, or the one before when the newest never reached main', async t => {
  for (const has of [true, false]) {
    const { drafts, push, unsent } = await loaded(t, [entryOf('m1', { review: 'failed' })]);
    const again = drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: '请核对', targets: [REVIEW] }, ['review'], 'm1');
    assert.equal(again.resendOf, 'm1', '重新发送 in the room');
    drafts.answerSend(again, 'review', 'refused'); if (has) push(entryOf(again.roomId, { review: 'failed' }));
    drafts.takeUnsent('t1', unsent()[0].id); const third = drafts.sendOut('t1', 'rs1', drafts.draftsOf('t1').box, ['review']);
    assert.equal(third.resendOf, has ? again.roomId : 'm1');
  }
});

test('a message given back without its pictures is still the one sent again once the owner attached them', async t => {
  for (const more of [{}, { earlier: true }]) {
    const view = await loaded(t, [entryOf('m1', { review: 'failed' }, { ...more, pictures: true })]), told = view.returned(), { drafts } = view;
    view.press(); await told; assert.doesNotMatch(view.draw().map(({ html }) => html).join(), /重新发送/, 'the draft is the one way');
    drafts.takeUnsent('t1', view.unsent()[0].id); drafts.writeBox('t1', { images: [OTHER] });
    assert.equal(drafts.sendOut('t1', 'rs1', drafts.draftsOf('t1').box, ['review']).resendOf, 'm1');
  }
});
