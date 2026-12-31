// A message to the lead and a member goes out under one id, so the quote at the head of the member's answer finds the lead's bubble after a reload or a restart too.
// Main's part runs over its real record on disk; the page's over the real drafts, view and quote, with the feed's own nodes stood in.
require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { createRoomHost } = require('../electron/app/room-host.cjs');
const { createRoomSend } = require('../electron/app/room-send.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { inputReceiptId } = require('../electron/features/terminal-events/memory-input.cjs');
const { createEventStream } = require('../electron/shared/native-events.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const roomTypes = require('../src/shared/room-types.ts');
const { pressFor } = require('../src/shared/message-jump.ts');
const { fromSnapshot } = require('../src/features/native-session/native-model.ts');

const { QuotedMessages } = roomTypes;

// ── Main ──
function temporary(t, close = async () => {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'quote-id-')));
  t.after(async () => { await close(); await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return root;
}
// The app over one profile, with a member at work; opened again it is the app after a restart.
function mainApp(t) {
  let app;
  const root = temporary(t, () => app?.close()), cwd = path.join(root, 'repo'), runId = randomUUID(), delivered = [];
  fs.mkdirSync(cwd); initMemoryTestGit(cwd);
  const project = { id: 'project', kind: 'local', path: cwd };
  return { runId, delivered, async open() {
    await app?.close();
    const memory = createMainMemory({ userData: path.join(root, 'profile') });
    const calls = new Map([[runId, { key: runId, dispatch: true, seat: 'dev', sourceAgent: 'claude', cwd, startedAt: 1 }]]);
    const session = { terminalId: 'pane', agent: 'claude', calls: { calls } };
    const host = createRoomHost({ memory, report: assert.fail, send() {}, readReceipt: async () => null,
      intervene: async (...args) => { delivered.push(args[3]); return { status: 'delivered' }; },
      history: { pendingDirectory: path.join(root, 'pending'),
        context: () => ({ project, cwd, terminalId: 'pane', segmentId: 's', segmentIds: ['s'], session, lead: { kind: 'agent', role: 'lead' } }) },
      routing: () => ({ seatsInfo: () => ({ lead: 'lead', conductor: true, effective: { dev: { model: 'sonnet' } },
        roles: [{ id: 'lead', enabled: true }, { id: 'dev', name: '开发', enabled: true }] }) }) });
    let closed;
    return app = { send: more => host.send('project', 'pane', { text: '看一下', targets: [{ seat: 'dev' }], withLead: true, ...more }),
      // The lead's own message as its program's channel records it.
      lead: id => memory.openProjectMemory(project, 'write', { entries: [{ id: inputReceiptId('claude-native', 'thread', id), kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send',
        provider_session_id: 'thread', occurred_at: 5, body: '@总指挥 @开发 看一下' }] }),
      answer: replyTo => host.message(project, session, { kind: 'owner-reply', id: randomUUID(), replyTo, at: Date.now(), from: { seat: 'dev', runId }, to: { kind: 'owner' }, text: '收到' }),
      entries: async () => (await host.entries('project', 'pane')).entries,
      close: () => closed ??= (async () => { await host.dispose(); await memory.flush(); })() };
  } };
}

test('main takes one id for the room’s record and the lead’s message: the answer quotes it after a restart, and neither goes twice', async t => {
  const main = mainApp(t), id = randomUUID(), again = randomUUID();
  let app = await main.open();
  await app.lead(id);
  const { messageId, deliveries } = await app.send({ messageId: id });
  assert.deepEqual([messageId, deliveries.map(({ status }) => status), main.delivered], [id, ['delivered'], [id]]);
  assert.equal(await app.answer(id), true);
  app = await main.open();
  const entries = await app.entries();
  assert.deepEqual(entries.filter(({ speaker }) => speaker.kind === 'owner').map(({ id: own, withLead }) => [own, withLead]), [[id, true]], 'the lead’s record is no second message of the room');
  assert.deepEqual(entries.flatMap(({ replyTo }) => replyTo?.entryId ?? []), [id]);
  await assert.rejects(app.send({ messageId: id }), /留言编号重复/);
  // What everybody has is not sent again; main names the message they have it by.
  await app.lead(again);
  assert.equal((await app.send({ messageId: again, resendOf: id })).messageId, id);
  assert.deepEqual(main.delivered, [id]);
});

test('a message held for an offline member keeps the shared id over a restart, goes once and is taken back by it', async t => {
  const pendingDirectory = temporary(t), dev = { id: 'dev', name: '开发', agent: 'claude', presence: { state: 'offline', reason: 'not_logged_in' } }, launched = [], told = [];
  const room = { project: { id: 'p' }, terminalId: 't', segmentId: 's', runs: [], roles: [{ id: 'lead', agent: 'claude' }, dev], leadSeat: 'lead', conductor: true };
  const open = () => createRoomSend({ scope: () => room, record: async () => true, pendingDirectory, scheduleTimer: () => ({}),
    completeTargets: (_room, entry, [{ status }]) => told.push([entry.id, status]),
    launch: async (_room, _role, { messageId }) => { launched.push(messageId); return { runId: randomUUID() }; } });
  const [first, second] = [randomUUID(), randomUUID()], send = messageId => open().send('p', 't', { messageId, text: '看一下', targets: [{ seat: 'dev' }], withLead: true });
  for (const id of [first, second]) assert.equal((await send(id)).deliveries[0].status, 'waiting');
  const next = open();
  await next.withdraw('p', 't', second, { seat: 'dev' });
  dev.presence = { state: 'online' };
  await next.refreshRoom('p', 't'); await next.refreshRoom('p', 't');
  assert.equal(launched.length, 1);
  assert.deepEqual(told.slice(-2), [[second, 'withdrawn'], [first, 'started']]);
});

// ── The page ──
const none = () => null, REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/, words = { t: text => text, currentLanguage: () => 'zh' };
const icons = { '@phosphor-icons/react': new Proxy({}, { get: () => none }) };
const nodesOf = node => Array.isArray(node) ? node.flatMap(nodesOf) : React.isValidElement(node) ? [node, ...nodesOf(node.props.children)] : [];
const member = (seat, name) => ({ seat, name, model: 'm', agent: 'claude', running: [], lastRunId: null, billing: 'subscription' });
const LEAD_MARK = { ...member('lead', '总指挥'), lead: true }, DEV = member('dev', '开发');
const window = () => Object.assign(new EventTarget(), { agentrix: { nativeSession: { historyPage() {} } } });

// The drafts of a page just loaded.
function loadDrafts(t, storage = new Map()) {
  const sessionStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) };
  stubGlobals(t, { window: Object.assign(window(), { sessionStorage }) });
  return rendererLoader({ './native-store.ts': {}, './native-bridge.ts': { nativeBridge: () => undefined } }, REAL)('src/features/native-session/draft-handoff.ts');
}
const sendBoth = (drafts, move) => drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: '看一下', targets: [LEAD_MARK, DEV] }, [drafts.LEAD, 'dev'], undefined, move);

test('a send has one id for the lead and the members, a new one each time it is sent again, and the same one after a reload', t => {
  const storage = new Map(), drafts = loadDrafts(t, storage), first = sendBoth(drafts, { agent: 'codex' });
  assert.equal(first.messageId, first.roomId);
  const next = loadDrafts(t, storage); next.standFor('t1', 'any', []);
  const [held] = next.heldSends('t1');
  assert.deepEqual([held.messageId, held.roomId], [first.messageId, first.messageId], 'still held after the reload');
  drafts.takeHeld(first);
  const back = drafts.draftsOf('t1').box, second = drafts.sendOut('t1', 'rs1', back, back.from.ways);
  assert.deepEqual([back.text, second.messageId === second.roomId, second.messageId === first.messageId], ['看一下', true, false]);
});

test('a message the room gives back for a member takes nothing from the lead’s card of the same id', t => {
  const drafts = loadDrafts(t);
  drafts.bringBack({ terminalId: 't1', messageId: 'm1', text: '看一下', quote: null, missing: 0, refused: [{ person: 'dev', member: DEV }] });
  assert.equal(drafts.isRecorded('t1', 'm1'), false);
});

const quoteView = () => rendererLoader({ ...icons, './i18n': words, './useSeatNames.ts': { useTeam: () => ({ names: new Map(), lead: null }) }, './Timeline': { stepTime: () => '' },
  './file-popup': {}, './room-types.ts': roomTypes }, REAL)('src/features/reading/ReplyQuote.tsx').ReplyQuote;

// A page over what main kept of the lead's conversation. said: the owner's messages, [the program's id, ours or null]; pages: the earlier ones, the newest first.
function page(t, said, { pages = [], inserts = [] } = {}) {
  let history = pages.length > 0, shown = said, view;
  const reached = [];
  const parts = { turnOpen: () => false, latestResult: none, splitQuote: text => ({ quote: null, rest: text }), ownWords: text => text, withQuote: (_quote, text) => text, blocks: entries => entries.map(entry => ({ kind: 'message', entry })),
    commandList: none, composerAria: () => ({}), isCommandDraft: () => false, useCommandPalette: () => ({ open: false, keys: () => false, dismiss() {} }),
    useComposerHistory: () => ({ keys: () => false, forget() {}, recalled: () => false }), useMentions: () => ({ keys: () => false, trackCaret() {}, focused() {}, readTeam: async () => [] }),
    useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, toBottom() {}, holdPosition() {} }), useVisibleTail: () => ({ earlier: 0, hasEarlier: history, reach: async index => { reached.push(index); return true; } }) };
  const feed = { ConversationDecorations: { Provider() {} }, ConversationFeed() {}, latestModel: none, useLeadSpeaker: () => ({ name: '总指挥', members: [], lead: '总指挥' }) };
  const lit = [], nodeOf = id => ({ id, dispatchEvent() {}, scrollIntoView: () => lit.push(id), classList: { add() {}, remove() {} } });
  stubGlobals(t, { window: window(), CSS: { escape: text => text }, performance, requestAnimationFrame: queueMicrotask, matchMedia: () => ({ matches: false }),
    document: { activeElement: null, documentElement: { dataset: {}, lang: '' }, addEventListener() {}, removeEventListener() {} } }, () => view.dispose());
  view = hookHarness('src/features/native-session/NativeSessionView.tsx', { ...icons, './i18n': words, './feed-parts': parts, './ConversationFeed': feed, './action-text': { actionText: none },
    './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (_box, hints) => hints[0] }, './VoiceButton': {}, './VoiceUndoBar': {}, './NativeRequestCard': {},
    './voice-input': { dictateInto: () => none, useVoice: () => ({}), voiceBoxChanged() {} }, './TaskLine': { TaskLine: none }, './NewConversationAsk': {}, './NativePanel': {}, './NativeToast': {},
    './NativeCutOff': {}, './native-billing-link.ts': {}, './useNativeCommands.ts': { useNativeCommands: () => [] }, './SwitchNotice': { asksChoice: () => false, asksMode: () => false },
    './useComposerActions.ts': { useComposerActions: () => ({ renewing: false, menu: null, panel: null, told: null, forget() {}, close() {} }) },
    ...Object.fromEntries(['native-entries.ts', 'native-notices.ts', 'native-composer.ts', 'native-pictures.ts', 'native-words'].map(name =>
      [`./${name}`, rendererLoader({ ...icons, './i18n': words, './feed-parts': parts }, REAL)(`src/features/native-session/${name.replace(/(\.ts)?$/, '.ts')}`)])) });
  const nodes = () => {
    const stream = createEventStream({ agent: 'codex', transport: 'codex-app-server', projectId: 'p1', terminalId: 't1', runtimeSessionId: 'rs1' }, () => {});
    for (const [itemId, id] of shown) stream.publish('item.upsert', { kind: 'user-message', status: 'completed',
      content: { text: '看一下', ...(id && { clientMessageId: id }) } }, { itemId });
    stream.publish('session.state', { state: 'idle', reason: null });
    return nodesOf(view.render('NativeSession', { terminalId: 't1', projectId: 'p1', entry: { model: fromSnapshot(stream.snapshot({})) }, autoFocus: false,
      handoff: { locked: false, incoming: null, offer() {}, take: none }, onError() {}, onOpenLink() {} }).result);
  };
  const live = nodes().find(({ props }) => props.onInserts).props;
  if (inserts.length) live.onInserts(inserts);
  const ReplyQuote = quoteView(), asksFor = id => [{ id, text: '看一下', at: 1, inserted: false }];
  const scroller = () => nodes().find(({ props }) => props.className === 'reading-scroll').props;
  // A press of the button is a click inside the view, which hears it as any other.
  const earlier = { click() { scroller().onClickCapture({ target: { closest: none } }); const next = pages.shift(); if (next) { shown = [...next, ...shown]; history = pages.length > 0; nodes(); } } };
  const feedNode = { isConnected: true, closest: none, querySelectorAll: () => shown, querySelector: selector => {
    if (selector.includes('reading-earlier')) return history ? earlier : null;
    const [, id] = /^\[data-reading-entry="(.*)"\]$/.exec(selector);
    return shown.some(([item]) => item === id) || inserts.some(({ key }) => key === id) ? nodeOf(id) : null;
  } };
  return {
    // The block the view goes on to when a quote presses its 显示更早的对话 for the message.
    reach(id) {
      const { before } = nodes().find(({ props }) => props.value?.frame).props.value.frame, button = nodesOf(before).find(({ props }) => props.className?.includes('reading-earlier'));
      pressFor({ click: button.props.onClick }, id, new AbortController().signal);
      return reached.splice(0);
    },
    quote: id => renderToStaticMarkup(React.createElement(QuotedMessages.Provider, { value: nodes().find(({ type }) => type === QuotedMessages.Provider).props.value },
      React.createElement(ReplyQuote, { asks: asksFor(id), projectId: 'p1' }))),
    // A click on the quote's words: the view hears it first, then the quote. What it led to, once it is over.
    async click(id) {
      const ask = { dataset: { ask: id } }, target = { closest: selector => selector === '[data-ask]' ? ask : null };
      scroller().onClickCapture({ target });
      const { onClick } = hookHarness('src/features/reading/ReplyQuote.tsx', { ...icons, './i18n': words, './useSeatNames.ts': { useTeam: () => null },
        './Timeline': {}, './file-popup': {}, './message-quote': {},
        './pasted-pictures': {}, './result-round': {}, './user-speaker.ts': { leadName: none, memberNames: () => [], userSpeaker: () => ({ kind: 'owner' }) } }, { useLayoutEffect() {} })
        .render('ReplyQuote', { asks: asksFor(id), projectId: 'p1' }).result.props;
      onClick({ target, currentTarget: { closest: () => feedNode } });
      for (let turn = 0; turn < 40; turn++) await null;
      return lit.splice(0);
    },
  };
}
const isButton = html => /<button type="button" class="reply-quote-text"/.test(html);
const isPlain = html => /<span class="reply-quote-text"><span>/.test(html) && !html.includes('<button') && html.includes('看一下');

test('after a reload the quote leads to the lead’s bubble, by our id whatever id the program gave it, and never to another message of the same words', async t => {
  // The room keeps the one, the lead's program the other.
  const { roomId, messageId } = sendBoth(loadDrafts(t)), other = randomUUID();
  for (const [name, item] of [['Claude', messageId], ['Codex', 'item-7']]) {
    const view = page(t, [['item-1', other], [item, messageId]]);
    for (const id of [roomId, `s:room:${roomId}`]) { assert.ok(isButton(view.quote(id)), name); assert.deepEqual(await view.click(id), [item], name); }
  }
});

test('a message in a page not loaded yet is matched again as each page comes', async t => {
  const id = randomUUID(), view = page(t, [['item-9', randomUUID()]], { pages: [[['item-5', randomUUID()]], [['item-2', id]]] });
  assert.ok(isButton(view.quote(id)), 'while an earlier page is left it may be there');
  assert.deepEqual(await view.click(`s:room:${id}`), ['item-2']);
});

test('a quote whose message is not there is plain text once no earlier page is left: a missing one, one sent before under two ids, one a program gives back without our id', async t => {
  const id = randomUUID();
  for (const said of [[], [['item-1', randomUUID()]], [['item-1', null]]]) assert.ok(isPlain(page(t, said).quote(id)), JSON.stringify(said));
  const view = page(t, [['item-9', randomUUID()]], { pages: [[['item-1', randomUUID()]]] });
  assert.ok(isButton(view.quote(id))); assert.deepEqual(await view.click(id), [], 'the same words lead nowhere'); assert.ok(isPlain(view.quote(id)));
});

test('a quote of a message to members alone leads to the room’s own bubble as before', async t => {
  const key = `s:room:${randomUUID()}`, view = page(t, [], { inserts: [{ key, at: 1, node: null }] });
  assert.ok(isButton(view.quote(key))); assert.deepEqual(await view.click(key), [key]);
});

test('the view goes on to the block of the message a quote is after: the lead’s bubble by our id, the one before a room’s own message (the first where none is), or none while it is not loaded', t => {
  const id = randomUUID(), key = `s:room:${randomUUID()}`, view = page(t, [['item-1', randomUUID()], ['item-2', id], ['item-3', randomUUID()]], { pages: [[]],
    inserts: [{ key, at: Number.MAX_SAFE_INTEGER, node: null }, { key: 'early', at: 1, node: null }] });
  assert.deepEqual([view.reach(`s:room:${id}`), view.reach('item-1'), view.reach(key), view.reach('early'), view.reach(randomUUID())], [[1], [0], [2], [0], [-1]]);
});
