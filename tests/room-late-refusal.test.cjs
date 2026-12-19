// A message in the inbox of a role at work can still be refused (its run ended with it unread), and so can one it had. No draft comes of that by itself: the
// room says who refused it, once, with 重新发送, in the window that sent it and in one loaded since; a message with pictures waits as a draft once that is clicked.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');

const PREVIEW = 'data:image/jpeg;base64,BBBB', WHY = '角色结束前未收到消息。';
const member = (seat, name, lastRunId = null) => ({ seat, name, model: 'm', agent: 'codex', running: [], lastRunId, billing: 'codex' });
const TEAM = [member('lead', '总指挥'), member('review', '审查', 'run-r'), member('docs', '文档'), member('test', '测试')];
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]);
const word = (status, more) => ({ status, ...(status === 'failed' && { reason: WHY }), ...more });
// Main's record of the owner's message: words says each member's word, by its seat or by its run ('run:…').
const entryOf = (id, words, more) => {
  const deliveries = Object.entries(words).map(([name, said]) => ({ target: name.startsWith('run:') ? { runId: name.slice(4) } : { seat: name },
    runId: null, ...(typeof said === 'string' ? word(said) : said) }));
  return { id, roomId: 't1', segmentId: 's', conversation: 'A', turnId: null, at: 1, speaker: { kind: 'owner' }, provenance: 'owner_ipc', targets: deliveries.map(({ target }) => target), deliveries,
    blocks: [{ kind: 'text', text: '> **前端**：\n> the plan\n\n请核对' }, { kind: 'images', count: 2, items: [PREVIEW, PREVIEW].map(src => ({ status: 'ready', src })) }], ...more };
};

// A window as it is loaded: every store of it new, the room and the drafts sharing them. main outlives it: the entries it answers with, and its team.
function openWindow(t, main) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'window'), page = new EventTarget();
  let push, clicks = [], conversation = 'A';
  const room = { onEntries: listener => { push = listener; return () => {}; }, members: async () => { main.teamReads++; return main.team(); },
    entries: () => main.read ?? Promise.resolve({ ok: true, value: { entries: main.entries, conversation } }) };
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: Object.assign(page, { agentrix: { room } }) });
  t.after(() => { if (saved) Object.defineProperty(globalThis, 'window', saved); else delete globalThis.window; });
  const hooks = { ...React, useEffect: run => { run(); }, useMemo: make => make(), useRef: current => ({ current }), useSyncExternalStore: (_, read) => read() };
  const runtime = require('react/jsx-runtime');
  const jsx = make => (type, props, ...rest) => { if (props?.onClick && props.children === '重新发送') clicks.push(props.onClick); return make(type, props, ...rest); };
  const load = rendererLoader({ react: hooks, 'react/jsx-runtime': { ...runtime, jsx: jsx(runtime.jsx), jsxs: jsx(runtime.jsxs) }, '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill, currentLanguage: () => 'zh' }, './platform': {},
    './Markdown': { Markdown: ({ text }) => text }, './Timeline': { TimelineStep: ({ children }) => React.createElement('section', null, children) }, './native-store.ts': {}, './native-bridge.ts': {},
    './useSeatNames.ts': { useTeam: () => ({ names: new Map(TEAM.map(({ seat, name }) => [seat, { name, custom: true }])), lead: 'lead' }) } }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
  const drafts = load('src/features/native-session/draft-handoff.ts'), { RoomLiveSource } = load('src/features/room/RoomLive.tsx');
  const { workspaceShown } = load('src/shared/workspace-gone.ts');
  drafts.keepCards('t1', 'rs1', []);
  // What the conversation draws of the room; the first time, it asks main for the entries it holds.
  const html = () => {
    let drawn = []; clicks = [];
    RoomLiveSource({ projectId: 'p1', terminalId: 't1', onError() {}, onInserts: list => { drawn = list; }, resend: { recorded: drafts.draftsOf('t1').rooms, send() {} } });
    return drawn.map(({ node }) => renderToStaticMarkup(node)).join('\n');
  };
  html();
  return { drafts, html, press: () => { html(); clicks.forEach(click => click()); }, show: (...ids) => workspaceShown([{ id: 'p1', terminals: ids.map(id => ({ id })) }]),
    // The unsent drafts as the owner reads them: the words, quote, pictures, members by name, and why.
    unsent: () => drafts.draftsOf('t1').unsent.map(({ text, quote, images, missing, targets, why }) => ({ text,
      quote: quote && `${quote.who}: ${quote.excerpt}`, images: images.length, missing, to: targets.map(({ name }) => name), why })),
    push: (entry, terminalId = 't1') => { main.entries = [...main.entries.filter(({ id }) => id !== entry.id), entry]; push({ projectId: 'p1', terminalId, conversation, entries: [entry] }); },
    clear: () => { conversation = 'B'; push({ projectId: 'p1', terminalId: 't1', conversation, entries: [], replace: true }); },
    // Whom the room says never got a message, once for each way it offers to send one again: by name, or by its mark where it is the only one.
    offered: () => html().split('\n').filter(item => /重新发送/.test(item)).map(item => TEAM.map(({ name }) => name)
      .filter(name => item.includes(/ 未送达/.test(item) ? `${name} 未送达` : `@${name}`))),
    // Resolves once the room told the drafts of a message given back, after they heard it.
    returned: () => new Promise(resolve => page.addEventListener('agentrix:room-returned', ({ detail }) => resolve(detail), { once: true })) };
}
const mainWith = (...entries) => ({ entries, teamReads: 0, team: () => ({ ok: true, value: TEAM }) });
// A window loaded again since the message was sent: main's entries are read before anything is pushed.
async function reloaded(t, main) { const view = openWindow(t, main); await main.read; await Promise.resolve(); await Promise.resolve(); view.html(); return view; }

test('a message this window sent that a role refuses late is on no draft: the room offers it once, to that role alone, also after the lead switched', t => {
  const { drafts, push, unsent, offered } = openWindow(t, mainWith()), draft = { ...drafts.blankDraft(), text: '请核对', targets: [TEAM[1], TEAM[2]] };
  const sent = drafts.sendOut('t1', 'rs1', draft, ['review', 'docs']), id = sent.roomId, refused = entryOf(id, { review: 'failed', docs: 'delivered' });
  push(entryOf(id, { review: 'queued', docs: 'queued' }));
  for (const seat of ['review', 'docs']) drafts.answerSend(sent, seat, 'queued');
  drafts.keepCards('t1', 'rs2', []);
  assert.deepEqual([unsent(), offered()], [[], []], 'in the inbox: owed to nobody');
  push(refused); assert.deepEqual([unsent(), offered()], [[], [['审查']]]);
  push(refused); push(entryOf(id, { review: 'queued', docs: 'queued' })); push(refused);
  assert.deepEqual([unsent(), offered()], [[], [['审查']]], 'told again, or an older word that comes late');
  push(entryOf(id, { review: 'failed', docs: 'failed' })); assert.deepEqual([unsent(), offered()], [[], [['审查']]], 'who has it has it: a refusal that comes after is an older word');
});

test('delivered or taken back, a message is offered no more; one sent again while nobody could tell is in hand, whatever the first one comes to', t => {
  const { drafts, push, unsent, offered } = openWindow(t, mainWith()), send = (draft, session = 'rs1') => drafts.sendOut('t1', session, draft, ['review']);
  const write = () => ({ ...drafts.blankDraft(), text: 'old', targets: [TEAM[1]] });
  for (const status of ['delivered', 'withdrawn']) {
    const { roomId } = send(write());
    push(entryOf(roomId, { review: 'queued' })); push(entryOf(roomId, { review: status })); push(entryOf(roomId, { review: 'queued' }));
    assert.deepEqual([unsent(), offered()], [[], []], status);
  }
  const doubted = send(write());
  drafts.answerSend(doubted, 'review', 'unknown'); assert.equal(unsent().length, 1);
  drafts.takeUnsent('t1', doubted.draft.id); send(drafts.draftsOf('t1').box); drafts.emptyBox('t1');
  push(entryOf(doubted.roomId, { review: 'queued' })); push(entryOf(doubted.roomId, { review: 'failed' }));
  assert.deepEqual([unsent(), offered()], [[], []]);
  const left = send(write()); push(entryOf(left.roomId, { review: 'queued' }));
  drafts.leaveConversation('t1', 'rs1')(true);
  assert.equal(left.ways.get('review'), 'taken', 'main tells no more of it'); assert.ok(!drafts.draftsOf('t1').unsent.some(({ id }) => id === left.draft.id), 'and nobody is in doubt');
});

test('in a window loaded again since, a late refusal joins those before it on the one way to send it again, makes no draft and reads no team', async t => {
  for (const more of [{}, { withLead: true }]) {
    const main = mainWith(entryOf('m1', { review: 'queued', docs: 'delivered', test: 'failed' }, more)), { push, unsent, offered } = await reloaded(t, main);
    assert.deepEqual(offered(), [['测试']]);
    push(entryOf('m1', { review: 'failed', docs: 'delivered', test: 'failed' }, more)); push(entryOf('m1', { review: 'failed', docs: 'delivered', test: 'failed' }, more));
    assert.deepEqual([unsent(), offered(), main.teamReads], [[], [['审查', '测试']], 0]);
  }
});

test('a message with pictures waits as one draft only once the owner sends it again: the words, the quote and why, for who refused it, and that the pictures are gone', async t => {
  const main = mainWith(entryOf('m1', { review: 'queued', docs: 'queued', test: 'delivered' })), { push, unsent, offered, press, returned, drafts } = await reloaded(t, main), told = returned();
  push(entryOf('m1', { review: 'failed', docs: 'queued', test: 'delivered' })); push(entryOf('m1', { review: 'failed', docs: 'failed', test: 'delivered' }));
  assert.deepEqual([unsent(), main.teamReads], [[], 0]);
  press(); await told;
  assert.deepEqual([unsent(), offered()], [[{ text: '请核对', quote: '前端: the plan', images: 0, missing: 2, to: ['审查', '文档'], why: { review: WHY, docs: WHY } }], []]);
  drafts.takeUnsent('t1', drafts.draftsOf('t1').unsent[0].id);
  assert.deepEqual(drafts.draftsOf('t1').box.targets, [TEAM[1], TEAM[2]], 'ready to be sent again as the team has the members now');
  drafts.writeBox('t1', { text: '', quote: null, targets: [] }); assert.deepEqual([unsent(), offered()], [[], [['审查', '文档']]], 'cleared: the room offers it again');
});

test('a push that overtakes the answer to the read of main’s entries still tells a late refusal, once', async t => {
  const main = mainWith(), read = Promise.withResolvers(); main.read = read.promise;
  const { push, unsent, offered } = openWindow(t, main);
  push(entryOf('m1', { review: 'failed' }));
  read.resolve({ ok: true, value: [entryOf('m1', { review: 'queued' })] }); await read.promise; await Promise.resolve(); await Promise.resolve();
  push(entryOf('m1', { review: 'failed' }));
  assert.deepEqual([unsent(), offered(), main.teamReads], [[], [['审查']], 0]);
});

test('no refusal main tells of a message this window did not send makes a draft, whatever came before it, nor does another speaker’s or one of a cleared room', async t => {
  const main = mainWith(), words = { waiting: { status: 'waiting' }, behind: { status: 'queued', blockedBy: { seat: 'docs', name: '文档' } }, unknown: 'unknown', delivered: 'delivered' };
  main.entries = Object.entries(words).map(([id, said]) => entryOf(id, { review: said }));
  const { push, clear, unsent, drafts } = await reloaded(t, main);
  for (const id of [...Object.keys(words), 'new']) push(entryOf(id, { review: 'failed' }));
  push({ ...entryOf('role', { review: 'queued' }), speaker: { kind: 'agent', role: 'role' } }); push({ ...entryOf('role', { review: 'failed' }), speaker: { kind: 'agent', role: 'role' } });
  push(entryOf('bare', { review: 'queued' }, { deliveries: undefined })); push(entryOf('bare', { review: 'failed' }));
  push(entryOf('gone', { review: 'queued' })); clear(); push(entryOf('gone', { review: 'failed' }));
  assert.deepEqual([unsent(), main.teamReads, [...drafts.draftsOf('t1').rooms]], [[], 0, []]);
});

test('a member main names by its run is found by that run; one the team does not list goes by its seat, and for one nobody knows the draft is there without anybody to go to', async t => {
  const dispatch = { id: 'd', at: 1, speaker: { kind: 'agent', role: 'lead' }, blocks: [{ kind: 'dispatch', runId: 'run-d', seat: 'docs', title: 'x', state: 'done', startedAt: 1, endedAt: 2 }] };
  // The draft of a message refused by this one and the one of another that is sent again after it, so the first answer is in by then.
  const given = async (main, name) => {
    const { push, press, unsent, returned } = await reloaded(t, main), told = returned();
    push(entryOf('m1', { [name]: 'failed' })); press(); push(entryOf('m1', { [name]: 'failed', test: 'failed' })); await Promise.resolve(); press(); await told; await Promise.resolve();
    const other = member => ['测试', 'test'].includes(member);
    return unsent().filter(({ to }) => !to.length || !to.every(other)).map(({ text, to }) => [text, to.filter(member => !other(member))]);
  };
  for (const [name, to] of Object.entries({ 'run:run-r': ['审查'], 'run:run-d': ['文档'], 'run:gone': [], gone: ['gone'] })) {
    assert.deepEqual(await given(mainWith(dispatch), name), [['请核对', to]], name);
  }
  for (const team of [() => ({ ok: false, error: 'x' }), () => { throw new Error('x'); }]) {
    assert.deepEqual(await given({ ...mainWith(), team }, 'review'), [['请核对', ['review']]], 'the words are not lost with the team');
  }
});

test('a terminal closed while the team is read gets nothing back, also when its id shows again', async t => {
  const main = mainWith(entryOf('m1', { review: 'failed' })), team = Promise.withResolvers(); main.team = () => team.promise;
  const { press, push, unsent, returned, show } = await reloaded(t, main);
  show('t1', 't2'); press(); show('t2'); show('t1', 't2');
  // The next one given back comes after the first is done.
  const told = returned(); push(entryOf('m2', { review: 'failed' })); press(); team.resolve({ ok: true, value: TEAM });
  assert.equal((await told).messageId, 'm2'); assert.equal(unsent().length, 1);
});
