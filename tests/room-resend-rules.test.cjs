// The rules by which a message of the owner's that a member refused can be sent again: main's record alone says who is owed it, there is one way to do it, what
// is sent is worked out from the newest record when the owner clicks, and a conversation left has none. The rooms and the drafts' real stores; what needs the
// message box too is in native-session-ui.test.cjs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');

const member = (seat, name, runs = [], lastRunId = null) => ({ seat, name, model: 'm', agent: 'codex', running: runs.map(runId => ({ runId, title: 'x' })), lastRunId, billing: 'codex' });
const TEAM = [member('lead', '总指挥'), member('review', '审查', ['r-now'], 'r-last'), member('docs', '文档')], [, REVIEW, DOCS] = TEAM;
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]);
const WORDS = { kind: 'text', text: '> **前端**：\n> the plan\n\n请核对' }, OMITTED = { kind: 'images', items: [], omitted: true, count: 2 };
const PICTURE = { kind: 'images', count: 1, items: [{ status: 'ready', src: 'data:image/jpeg;base64,BBBB' }] };
// Main's record of the owner's message: words says each member's word, by its seat or its run ('run:…'); 'again' is a refusal main marked as sent again.
const entryOf = (id, words, more) => {
  const deliveries = Object.entries(words).map(([name, status]) => ({ target: name.startsWith('run:') ? { runId: name.slice(4) } : { seat: name }, runId: null,
    ...(status === 'again' ? { status: 'failed', resentAs: 'm9' } : { status }) }));
  return { id, conversation: 'A', roomId: 't1', segmentId: 's', turnId: null, at: 1, speaker: { kind: 'owner' }, provenance: 'owner_ipc', deliveries,
    targets: deliveries.map(({ target }) => target), blocks: [WORDS], ...more };
};

// A window as it is loaded, its room read from main's entries. press: the owner's click on each 重新发送 drawn; sent: what went out by it and to whom, by the
// record as it is once the team is read, as the view does it; readTeam holds that read until it is called.
async function loaded(t, entries = []) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'window'), page = new EventTarget(), sent = [];
  let push, clicks = [], gate = Promise.resolve(), conversation = 'A';
  const room = { onEntries: listener => { push = listener; return () => {}; }, entries: async () => ({ ok: true, value: { entries, conversation } }),
    members: async () => { await gate; return { ok: true, value: TEAM }; } };
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: Object.assign(page, { agentrix: { room } }) });
  t.after(() => { if (saved) Object.defineProperty(globalThis, 'window', saved); else delete globalThis.window; });
  const hooks = { ...React, useEffect: run => { run(); }, useMemo: make => make(), useRef: current => ({ current }), useSyncExternalStore: (_, now) => now() };
  const runtime = require('react/jsx-runtime');
  const jsx = make => (type, props, ...rest) => { if (props?.onClick && props.children === '重新发送') clicks.push(props.onClick); return make(type, props, ...rest); };
  const load = rendererLoader({ react: hooks, 'react/jsx-runtime': { ...runtime, jsx: jsx(runtime.jsx), jsxs: jsx(runtime.jsxs) },
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill, currentLanguage: () => 'zh' }, './platform': {},
    './Markdown': { Markdown: ({ text }) => text }, './Timeline': { TimelineStep: ({ children }) => React.createElement('section', null, children) }, './native-store.ts': {}, './native-bridge.ts': {},
    './useSeatNames.ts': { useTeam: () => ({ names: new Map(TEAM.map(({ seat, name }) => [seat, { name, custom: true }])), lead: 'lead' }) } }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
  const drafts = load('src/features/native-session/draft-handoff.ts'), { RoomLiveSource } = load('src/features/room/RoomLive.tsx'), { workspaceShown } = load('src/shared/workspace-gone.ts');
  drafts.keepCards('t1', 'rs1', []);
  const send = (id, { text }, _failed, owed) => sent.push([id, text, drafts.standFor('t1', id, owed(TEAM).map(({ seat }) => seat))]);
  const html = () => {
    let drawn = []; clicks = [];
    RoomLiveSource({ projectId: 'p1', terminalId: 't1', onError() {}, onInserts: list => { drawn = list; }, resend: { recorded: drafts.draftsOf('t1').rooms, send } });
    return drawn.map(({ node }) => renderToStaticMarkup(node)).join('\n');
  };
  const settled = async () => { for (let turn = 0; turn < 8; turn++) await Promise.resolve(); };
  html(); await settled();
  return { drafts, html, sent, settled, ways: () => { html(); return clicks.length; }, press: () => { html(); clicks.forEach(click => click()); },
    show: (...ids) => workspaceShown([{ id: 'p1', terminals: ids.map(id => ({ id })) }]),
    unsent: () => drafts.draftsOf('t1').unsent.map(({ text, quote, targets, missing }) => [text, quote?.excerpt ?? null, targets.map(({ name }) => name), missing]),
    holdTeam: () => { const held = Promise.withResolvers(); gate = held.promise; return async () => { held.resolve(); await settled(); }; },
    // What main says, each time with the conversation the terminal is in by then. leave: the window learns of the next one before main says anything in it.
    push: (id, words, more) => push({ projectId: 'p1', terminalId: 't1', conversation, entries: [entryOf(id, words, more)] }),
    renew: (to = 'B', ...held) => { conversation = to; push({ projectId: 'p1', terminalId: 't1', conversation, entries: held, replace: true }); },
    leave: (to = 'B') => { conversation = to; drafts.leaveConversation('t1', 'rs1')(true); } };
}

test('a message whose pictures main kept no preview of is never sent without them: the draft says how many are gone, and so does the line of one with no words', async t => {
  for (const [more, words] of [[{ blocks: [WORDS, OMITTED] }, ['请核对', 'the plan']], [{ blocks: [OMITTED], withLead: true }, ['', null]]]) {
    const view = await loaded(t, [entryOf('m1', { review: 'failed' }, more)]);
    if (more.withLead) assert.match(view.html(), /2 张图片/);
    view.press(); view.press(); await view.settled();
    assert.deepEqual([view.sent, view.unsent(), view.ways()], [[], [[...words, ['审查'], 2]], 0]);
  }
});

test('a member an earlier segment names by its run is known by the team, also where the room holds no dispatch: it is sent the message once and goes off its draft', async t => {
  for (const run of ['run:r-now', 'run:r-last']) {
    const view = await loaded(t, [entryOf('m1', { [run]: 'failed' }, { earlier: true })]);
    assert.equal(view.ways(), 1); view.press(); view.press();
    assert.deepEqual([view.sent, view.ways()], [[['m1', WORDS.text, ['review']]], 0], run);
    const given = await loaded(t, [entryOf('m2', { [run]: 'failed' }, { earlier: true, blocks: [WORDS, PICTURE] })]);
    given.press(); await given.settled(); assert.deepEqual([given.unsent().map(([,, to]) => to), given.ways()], [[['审查']], 0]);
    given.push('m2', { [run]: 'again' }); assert.deepEqual(given.unsent(), [], 'main marks it by the run too');
  }
});

test('one message main names by either of its ids has one way to send it again, on the bubble or the line', async t => {
  for (const more of [{ earlier: true }, { earlier: true, withLead: true }, {}]) {
    const view = await loaded(t, [entryOf('s:room:m1', { review: 'failed' }, more)]);
    view.push('m1', { review: 'failed' }, more.withLead && { withLead: true }); assert.equal(view.ways(), 1);
    view.press(); assert.deepEqual([view.sent.map(([id]) => id), view.ways()], [['m1'], 0]);
  }
});

test('who gets a message is whoever is still owed it once the team is read: one that has it by then is left out, one that refused it meanwhile is not', async t => {
  for (const [before, meanwhile, to] of [[{ review: 'failed', docs: 'failed' }, { review: 'failed', docs: 'delivered' }, ['审查']],
    [{ review: 'failed', docs: 'waiting' }, { review: 'failed', docs: 'failed' }, ['审查', '文档']], [{ review: 'failed', docs: 'delivered' }, { review: 'again', docs: 'delivered' }, null]]) {
    const pictures = { blocks: [WORDS, PICTURE] }, view = await loaded(t, [entryOf('m1', before, pictures)]), read = view.holdTeam();
    view.press(); view.push('m1', meanwhile, pictures); await read();
    assert.deepEqual([view.unsent().map(([,, names]) => names), view.ways()], [to ? [to] : [], 0]);
  }
});

test('a message asked for in a conversation that ends while the team is read, or in a terminal closed by then, comes back nowhere', async t => {
  for (const ends of [view => view.renew(), view => view.leave(), view => { view.show('t1'); view.show(); view.show('t1'); }]) {
    const view = await loaded(t, [entryOf('m1', { review: 'failed' }, { blocks: [WORDS, PICTURE] })]), read = view.holdTeam();
    view.show('t1'); view.press(); ends(view); await read(); assert.deepEqual([view.unsent(), view.sent], [[], []]);
  }
});

test('why a member refused it, told after the owner took the draft back or sent it again, makes no second draft', async t => {
  for (const sentAgain of [false, true]) {
    const { drafts, push, unsent } = await loaded(t), sent = drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: 'old', targets: [REVIEW] }, ['review']);
    push(sent.roomId, { review: 'failed' }); drafts.takeUnsent('t1', sent.draft.id);
    if (sentAgain) { drafts.answerSend(drafts.sendOut('t1', 'rs1', drafts.draftsOf('t1').box, ['review']), 'review', 'taken'); drafts.emptyBox('t1'); }
    drafts.answerSend(sent, 'review', 'refused', 'offline');
    const { box } = drafts.draftsOf('t1');
    assert.deepEqual([unsent(), box.text, box.why], sentAgain ? [[], '', undefined] : [[], 'old', { review: 'offline' }], 'the one that is there says why');
  }
});

test('an older word that nobody can tell undoes no delivery: whoever refuses the message then is the only one it is offered for', async t => {
  const view = await loaded(t), { drafts } = view, first = { review: 'queued', docs: 'unknown' };
  const { roomId } = drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: '请核对', targets: [REVIEW, DOCS] }, ['review', 'docs']);
  view.push(roomId, first); assert.deepEqual(view.unsent().map(([,, to]) => to), [['文档']]);
  view.push(roomId, { review: 'queued', docs: 'delivered' }); view.push(roomId, first); assert.deepEqual(view.unsent(), []);
  view.push(roomId, { review: 'failed', docs: 'unknown' }); view.press();
  assert.deepEqual([view.unsent(), view.sent], [[], [[roomId, WORDS.text, ['review']]]]);
});

test('a member main marks as sent the message again goes off a draft the owner left as it was, among the unsent ones or in the box, and with the last one the draft goes', async t => {
  const view = await loaded(t), { drafts } = view, box = () => drafts.draftsOf('t1').box;
  const write = () => { const sent = drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: 'old', targets: [REVIEW, DOCS] }, ['review', 'docs']);
    for (const seat of ['review', 'docs']) drafts.answerSend(sent, seat, 'refused'); return sent; };
  const first = write();
  view.push(first.roomId, { review: 'again', docs: 'failed' }); assert.deepEqual(view.unsent().map(([,, to]) => to), [['文档']]);
  view.push(first.roomId, { review: 'again', docs: 'again' }); assert.deepEqual(view.unsent(), []);
  const second = write(); drafts.takeUnsent('t1', second.draft.id);
  view.push(second.roomId, { review: 'failed', docs: 'again' }); assert.deepEqual(box().targets, [REVIEW]);
  view.push(second.roomId, { review: 'again', docs: 'again' }); assert.ok(drafts.isBlank(box()));
  const third = write(); drafts.takeUnsent('t1', third.draft.id); drafts.writeBox('t1', { text: 'my own words' });
  view.push(third.roomId, { review: 'again', docs: 'again' }); assert.deepEqual([box().text, box().targets], ['my own words', [REVIEW, DOCS]], 'one they changed is theirs');
});

test('a refusal of the conversation before, told only once another one began, is drawn nowhere and offered nobody; the new one’s own is', async t => {
  for (const more of [{}, { withLead: true }]) for (const ends of [view => view.renew(), view => view.leave()]) {
    const view = await loaded(t, [entryOf('s:room:m1', { review: 'queued' }, more)]);
    ends(view); view.push('m1', { review: 'failed' }, more); view.push('s:room:m1', { review: 'failed' }, more);
    assert.deepEqual([view.html(), view.ways(), view.unsent()], ['', 0, []]);
    view.push('m0', { review: 'failed' }, more); assert.equal(view.ways(), 0, 'one of that segment the window never saw');
    view.push('m2', { review: 'failed' }, { ...more, conversation: 'B' }); assert.equal(view.ways(), 1);
  }
});

test('what is walled off is what was said in another conversation, not what was left once: back in the first one, its message is offered again and follows main’s words', async t => {
  const a = (status, more) => entryOf('m1', { review: status }, more), b = entryOf('m2', { review: 'queued' }, { conversation: 'B' }), view = await loaded(t, [a('failed')]);
  assert.equal(view.ways(), 1); view.renew('B', b, a('failed')); assert.deepEqual([view.ways(), view.unsent()], [0, []], 'in B it is neither offered nor drafted');
  view.push('m1', { review: 'failed' }); assert.deepEqual([view.ways(), view.unsent()], [0, []]);
  view.renew('A', a('failed')); assert.equal(view.ways(), 1, 'current again');
  view.push('m2', { review: 'failed' }, { conversation: 'B' }); assert.equal(view.ways(), 1, 'and now that of B is not');
  view.press(); assert.deepEqual(view.sent, [['m1', WORDS.text, ['review']]]);
  view.renew('B', b); view.renew('A', a('failed')); assert.equal(view.ways(), 1); view.push('m1', { review: 'delivered' }); assert.equal(view.ways(), 0, 'who has it is offered nothing');
});

test('once the window left a conversation by itself it is in none until main names one: nothing said in the one before is offered meanwhile', async t => {
  const view = await loaded(t, [entryOf('m1', { review: 'failed' })]);
  view.leave(null); view.push('m1', { review: 'failed' }); assert.deepEqual([view.ways(), view.unsent()], [0, []], 'main names none yet');
  view.renew('B'); view.push('m1', { review: 'failed' }); assert.equal(view.ways(), 0);
  view.push('m2', { review: 'failed' }, { conversation: 'B' }); assert.equal(view.ways(), 1);
});

test('a draft for a run nobody knew has no 重新发送 beside it once its member is known', async t => {
  const refused = { 'run:late-known': 'failed' }, pictures = { earlier: true, blocks: [WORDS, PICTURE] }, view = await loaded(t, [entryOf('m1', refused, pictures)]), { drafts } = view;
  view.press(); await view.settled(); assert.deepEqual([view.unsent(), view.ways()], [[['请核对', 'the plan', [], 1]], 0]);
  drafts.nameTargets('t1', [TEAM[0], member('review', '审查', [], 'late-known'), DOCS]); view.push('m1', refused, pictures);
  assert.deepEqual([view.unsent(), view.ways()], [[['请核对', 'the plan', ['审查'], 1]], 0]);
  assert.equal(drafts.draftsOf('t1').unsent[0].nobody, undefined);
});

test('a draft made into another message, by its words or its members, leaves the room its way to send the first one again at once', async t => {
  for (const patch of [{ text: 'other words' }, { targets: [REVIEW] }]) {
    const view = await loaded(t), { drafts } = view, sent = drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: '请核对', targets: [REVIEW, DOCS] }, ['review', 'docs']);
    view.push(sent.roomId, { review: 'failed', docs: 'failed' }); assert.deepEqual([view.ways(), view.unsent().length], [0, 1], 'the draft is the way');
    drafts.takeUnsent('t1', sent.draft.id); drafts.writeBox('t1', patch); assert.equal(view.ways(), 1, 'not only once it is sent');
    const { box } = drafts.draftsOf('t1'); assert.equal(drafts.sendOut('t1', 'rs1', box, box.targets.map(drafts.wayOf)).resendOf, undefined); drafts.emptyBox('t1');
    view.press(); assert.deepEqual(view.sent.map(([,, seats]) => seats), [['review', 'docs']]);
  }
});
