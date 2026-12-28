const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');

// A native session reopened with a long history: the store folds bursts of events once per frame, the snapshot holds only the tail and earlier
// pages come from main on request, and the view draws about two screens, growing a page at a time from its top. A fake bridge stands in for main.
// The fake bridge answers with resolved promises: a few microtask turns let them land.
const settle = async () => { for (let round = 0; round < 20; round++) await Promise.resolve(); };
const elements = node => Array.isArray(node) ? node.flatMap(elements) : React.isValidElement(node) ? [node, ...elements(node.props.children)] : [];

function stream(base = {}) {
  let sequence = 0;
  return (type, payload, extra = {}) => {
    sequence = extra.sequence ?? sequence + 1;
    return { schemaVersion: 1, eventId: `e${sequence}`, sequence, connectionEpoch: 'ep1', provider: 'claude', transport: 'claude-sdk', projectId: 'p1', terminalId: 't1',
      runtimeSessionId: 'rs1', providerSessionId: null, runId: null, turnId: null, itemId: null, receivedAtMs: sequence, occurredAtMs: sequence, replay: false, type, payload, ...base, ...extra };
  };
}
const said = (ev, id, text, role = 'agent-message', extra = {}) => ev('item.upsert', { kind: role, status: 'completed', content: { text } }, { itemId: id, ...extra });

// The store with its hooks read directly; every change it tells its listeners about is counted.
function storeWith(bridge) {
  let notified = 0;
  const hooked = new Set(), react = { ...React, useSyncExternalStore: (subscribe, snapshot) => { if (!hooked.has(subscribe)) { hooked.add(subscribe); subscribe(() => notified++); } return snapshot(); } };
  const store = rendererLoader({ react }, /native-(model|bridge)\.ts$/)('src/features/native-session/native-store.ts');
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { agentrix: { nativeSession: bridge } } });
  store.useNativeEntries();
  return {
    store, notified: () => notified, entry: () => store.useNativeEntries().get('t1'),
    done() { store.disposeNativeStore(); if (saved) Object.defineProperty(globalThis, 'window', saved); else delete globalThis.window; },
  };
}

test('a burst of streamed events is folded once per frame; an event that changes what the owner can do folds at once with what waited', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ev = stream(), start = [ev('session.state', { state: 'running', reason: null })];
  const bridge = { onEvent: listener => { bridge.emit = listener; return () => {}; }, snapshot: async () => ({ ok: true, value: { runtimeSessionId: 'rs1', lastSequence: 1, events: start } }) };
  const h = storeWith(bridge); t.after(() => h.done());
  h.store.ensureNativeSession('t1'); await settle();
  const before = h.notified();
  for (let piece = 0; piece < 40; piece++) bridge.emit(ev('item.delta', { channel: 'text', text: 'x' }, { itemId: 'a1' }));
  assert.equal(h.notified(), before, 'nothing is told while the frame gathers');
  t.mock.timers.tick(15); assert.equal(h.notified(), before, 'not before the frame');
  t.mock.timers.tick(1);
  assert.equal(h.notified(), before + 1, 'forty pieces, one change');
  assert.equal(h.entry().model.items.a1.deltas.text, 'x'.repeat(40));
  bridge.emit(ev('item.delta', { channel: 'text', text: '!' }, { itemId: 'a1' })); bridge.emit(ev('input.receipt', { clientMessageId: 'c1', status: 'consumed' }));
  assert.equal(h.notified(), before + 2, 'a receipt is told at once, in one change with the piece before it');
  assert.deepEqual([h.entry().model.items.a1.deltas.text.at(-1), h.entry().model.receipts.c1], ['!', 'consumed']);
  assert.equal(h.store.nativeItem('t1', 'a1').deltas.text.length, 41);
});

test('a live state past a gap asks for the tail at once; a gap in streamed pieces still waits the short pause', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ev = stream();
  let calls = 0;
  const bridge = { onEvent: listener => { bridge.emit = listener; return () => {}; }, snapshot: async () => { calls++; return { ok: true, value: { runtimeSessionId: 'rs1', lastSequence: 1, events: [ev('session.state', { state: 'idle', reason: null }, { sequence: 1 })] } }; } };
  const h = storeWith(bridge); t.after(() => h.done());
  h.store.ensureNativeSession('t1'); await settle();
  bridge.emit(ev('item.delta', { channel: 'text', text: 'late' }, { itemId: 'a1', sequence: 9 })); t.mock.timers.tick(16); await settle();
  assert.equal(calls, 1, 'a streamed gap waits');
  bridge.emit(ev('session.state', { state: 'idle', reason: null }, { sequence: 30 })); await settle();
  assert.equal(calls, 2, 'the end of main’s quiet replay asks at once');
});

const tailSnapshot = (ev, extra = {}) => {
  const events = [ev('session.state', { state: 'idle', reason: null }, { sequence: 201 }), said(ev, 'u100', 'question', 'user-message'), said(ev, 'a100', 'answer')];
  return { runtimeSessionId: 'rs1', lastSequence: events.at(-1).sequence, events, hasEarlier: true, historyCursor: 'c200', ...extra };
};

test('an earlier page goes before the conversation: one ask at a time, the sequence kept, no news for the usage panel and no new message', async t => {
  const ev = stream(), old = stream(), asked = [];
  let answer;
  const page = { runtimeSessionId: 'rs1', historyCursor: 'c100', hasEarlier: true, events: [
    said(old, 'u1', 'first', 'user-message', { replay: true, sequence: 10 }), old('usage.updated', { input: 5 }, { replay: true }), said(old, 'a1', 'reply', 'agent-message', { replay: true }),
    said(old, 'a100', 'stale copy', 'agent-message', { replay: true })] };
  const bridge = { onEvent: listener => { bridge.emit = listener; return () => {}; }, snapshot: async () => ({ ok: true, value: tailSnapshot(ev) }),
    historyPage: (terminalId, sessionId, request) => { asked.push([terminalId, sessionId, request.cursor]); return new Promise(resolve => { answer = resolve; }); } };
  const h = storeWith(bridge); t.after(() => h.done());
  h.store.ensureNativeSession('t1'); await settle();
  const before = h.entry().model, revision = h.store.useUsageRevision();
  assert.deepEqual(before.history, { hasEarlier: true, cursor: 'c200', loading: false, error: null });
  const first = h.store.loadEarlierNativeHistory('t1'), second = h.store.loadEarlierNativeHistory('t1');
  assert.equal(first, second, 'one ask at a time'); assert.deepEqual(asked, [['t1', 'rs1', 'c200']]);
  assert.equal(h.entry().model.history.loading, true);
  answer({ ok: true, value: page }); assert.equal(await first, true);
  const after = h.entry().model;
  assert.deepEqual(after.order, ['u1', 'a1', 'u100', 'a100']);
  assert.equal(after.items.a100.content.text, 'answer', 'what the tail holds is never replaced by an earlier copy');
  assert.deepEqual([after.lastSequence, after.history], [before.lastSequence, { hasEarlier: true, cursor: 'c100', loading: false, error: null }]);
  assert.equal(h.store.useUsageRevision(), revision, 'a replayed page is never news');
});

test('an earlier page that comes back for another session or cursor is dropped; a refusal is said and the bridge without the call asks nothing', async t => {
  const ev = stream();
  let answer, snapshot = tailSnapshot(ev);
  const bridge = { onEvent: listener => { bridge.emit = listener; return () => {}; }, snapshot: async () => ({ ok: true, value: snapshot }),
    historyPage: () => new Promise(resolve => { answer = resolve; }) };
  const h = storeWith(bridge); t.after(() => h.done());
  h.store.ensureNativeSession('t1'); await settle();
  const asking = h.store.loadEarlierNativeHistory('t1');
  const other = stream({ runtimeSessionId: 'rs2' });
  snapshot = { ...tailSnapshot(other), runtimeSessionId: 'rs2' };
  h.store.refreshNativeSession('t1'); await settle();
  answer({ ok: true, value: { runtimeSessionId: 'rs1', historyCursor: null, hasEarlier: false, events: [said(ev, 'old', 'gone', 'agent-message', { replay: true, sequence: 3 })] } });
  assert.equal(await asking, false);
  assert.equal(h.entry().model.items.old, undefined, 'the stale page is dropped');
  const refused = h.store.loadEarlierNativeHistory('t1');
  answer({ ok: false, error: 'archive unreadable' }); assert.equal(await refused, false);
  assert.deepEqual([h.entry().model.history.loading, h.entry().model.history.error], [false, 'archive unreadable']);
  delete bridge.historyPage;
  assert.equal(await h.store.loadEarlierNativeHistory('t1'), false);
});

test('a resync of the same session keeps the earlier items already drawn, with the cursor that reached them', () => {
  const model = rendererLoader({}, /native-model\.ts$/)('src/features/native-session/native-model.ts'), ev = stream(), old = stream();
  const shown = model.prependHistoryEvents(model.fromSnapshot(tailSnapshot(ev)),
    { runtimeSessionId: 'rs1', historyCursor: 'c100', hasEarlier: true, events: [said(old, 'u1', 'first', 'user-message', { replay: true })] });
  const fresh = model.fromSnapshot({ ...tailSnapshot(ev), historyCursor: 'c201' });
  const kept = model.keepEarlier(shown, fresh);
  assert.deepEqual([kept.order, kept.history.cursor], [['u1', 'u100', 'a100'], 'c100']);
  const refused = model.keepEarlier({ ...shown, history: { ...shown.history, error: 'refused' } }, fresh);
  assert.deepEqual([refused.order, refused.history.cursor, refused.history.error], [['u1', 'u100', 'a100'], 'c201', null], 'a refresh drops a cursor whose page was refused, not the items shown');
  const again = model.prependHistoryEvents(refused, { runtimeSessionId: 'rs1', historyCursor: 'c50', hasEarlier: true,
    events: [said(stream(), 'u0', 'older', 'user-message', { replay: true }), said(old, 'u1', 'first', 'user-message', { replay: true })] });
  assert.deepEqual([again.order, again.history.cursor], [['u0', 'u1', 'u100', 'a100'], 'c50'], 'a page over what is shown adds only the older item');
  assert.equal(model.keepEarlier(shown, model.fromSnapshot({ ...tailSnapshot(stream({ runtimeSessionId: 'rs2' })), runtimeSessionId: 'rs2' })).items.u1, undefined, 'another session starts afresh');
  assert.equal(model.prependHistoryEvents(shown, { runtimeSessionId: 'rs9', historyCursor: null, hasEarlier: false, events: [] }), shown, 'a page of another session changes nothing');
});

// The native view with its real window: the conversation feed and its heavy neighbours are stood in.
function nativeView(t, { count = 300, hasEarlier = true, session = 'idle' } = {}) {
  const model = rendererLoader({}, /native-model\.ts$/)('src/features/native-session/native-model.ts'), ev = stream(), loads = [], observers = [];
  const state = { stuck: false, entry: null };
  const events = [ev('session.state', { state: session, reason: null })];
  for (let index = 0; index < count; index++) events.push(said(ev, `m${index}`, `message ${index}`, index % 2 ? 'agent-message' : 'user-message'));
  const base = model.fromSnapshot({ runtimeSessionId: 'rs1', lastSequence: events.length, events, hasEarlier, historyCursor: hasEarlier ? 'c1' : null });
  state.entry = { model: base, dismissed: null, noteDismissed: false, handoff: null };
  const saved = Object.fromEntries(['window', 'IntersectionObserver'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { agentrix: { nativeSession: { historyPage() {} } } } });
  globalThis.IntersectionObserver = class { constructor(callback) { this.callback = callback; observers.push(this); } observe() {} disconnect() {} };
  const none = () => null, feed = { ConversationDecorations: { Provider() {} }, ConversationFeed() {}, RoleStepLabel() {}, latestModel: () => null,
    useLeadSpeaker: () => ({ name: 'lead', detail: null, mark: null, lead: null }) };
  const parts = { turnOpen: () => false,
    AgentMark: none, PendingPromptEntries: none, QuoteChip: none, quoteExcerpt: text => text, withQuote: (quote, text) => text, ResultActions: none, ResultChecks: none,
    ResultLead: none, ResultStatus: none, TimelineStep: none, UserImages: none, WorkingLine: none, pastedPicture: none, latestResult: none, MentionPalette: none, MentionTargets: none,
    commandList: none, composerAria: () => ({}), isCommandDraft: () => false, leadMarked: (name, text) => text, sendToRoom: async () => ({ delivered: false }),
    useCommandPalette: () => ({ open: false, keys: () => false, dismiss() {} }), useComposerHistory: () => ({ keys: () => false, forget() {}, recalled: false }),
    useMentions: () => ({ addressed: { lead: false, roles: [] }, keys: () => false, trackCaret() {} }),
    useStickToBottom: () => ({ stuck: state.stuck, unseen: 0, ready: true, toBottom() {}, holdPosition() {} }) };
  // The view's own helpers run as they are, compiled with the same words.
  const words = { t: text => text, currentLanguage: () => 'zh' }, quotes = rendererLoader({}, /^\.\.?\//)('src/features/reading/message-quote.ts');
  const plain = rendererLoader({ './i18n': words, './feed-parts': { splitQuote: quotes.splitQuote } }, /^\.\.?\//);
  const real = Object.fromEntries(['native-entries', 'native-composer', 'native-notices', 'native-pictures', 'native-billing-link', 'native-model']
    .map(name => [`./${name}.ts`, plain(`src/features/native-session/${name}.ts`)]));
  const harness = hookHarness('src/features/native-session/NativeSessionView.tsx', {
    ...real, './role-steps.ts': plain('src/shared/role-steps.ts'), './routing-command.ts': plain('src/shared/routing-command.ts'), './native-words': plain('src/features/native-session/native-words.ts'),
    '@phosphor-icons/react': new Proxy({}, { get: () => none }), './i18n': words, './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (box, hints) => hints[0] },
    './action-text': { actionText: () => '' }, './ConversationFeed': feed, './feed-parts': parts, './voice-input': { dictateInto: () => () => {}, voiceBoxChanged: () => {} }, './VoiceButton': { VoiceButton: none }, './VoiceUndoBar': { VoiceUndoBar: none },
    './native-store.ts': { dismissNative() {}, nativeShown: () => true, useNativeEntries: () => new Map(), useNativeValue: select => select(new Map()), useNativeEntry: () => undefined, resolveSwitch: terminal => terminal,
      loadEarlierNativeHistory: id => { loads.push(id); return Promise.resolve(true); } },
    './useComposerActions.ts': { useComposerActions: () => ({ renewing: false, menu: null, panel: null, told: null, forget() {}, close() {} }) },
    './useNativeCommands.ts': { useNativeCommands: () => [] }, './NativeRequestCard': { NativeRequestCard: none },
    './TaskLine': { TaskLine: ({ children }) => children }, './NewConversationAsk': {}, './NativePanel': { NativePanel: none }, './NativeToast': { NativeToast: none },
    './SwitchNotice': { asksChoice: () => false, asksMode: () => false, SwitchLine: none, SwitchQuestion: none, ModeQuestion: none }, './NativeCutOff': { NativeCutOff: none },
  });
  const tail = harness.load('src/features/reading/useVisibleTail.ts');
  Object.assign(parts, { blocks: tail.blocks, useVisibleTail: tail.useVisibleTail });
  t.after(() => {
    harness.dispose();
    for (const [key, descriptor] of Object.entries(saved)) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
  });
  const node = { scrollTop: 0, scrollHeight: 4000, scrollTo() {}, addEventListener() {}, removeEventListener() {}, querySelector: () => ({}) };
  const tree = () => harness.render('NativeSession', { terminalId: 't1', projectId: 'p1', entry: state.entry, autoFocus: false, handoff: { locked: false, incoming: null, offer() {} },
    onError() {}, onOpenLink() {} }).result;
  const view = {
    state, loads, observers, tail,
    render() {
      const all = elements(tree()), scroll = all.find(element => element.props?.className === 'reading-scroll');
      if (!scroll.props.ref.current) { scroll.props.ref.current = node; return view.render(); }
      const decorations = all.find(element => element.props?.value?.frame).props.value, entries = all.find(element => element.type === feed.ConversationFeed).props.entries;
      const shown = tail.blocks(entries, true).slice(decorations.start).filter(tail.shownBlock).length;
      const room = all.find(element => element.props?.scroller)?.props;
      return { decorations, shown, held: room?.held, autoLoad: room?.autoLoad, earlier: elements(decorations.frame.before).find(element => element.type === 'button') };
    },
    older: () => view.render().earlier.props.onClick(),
  };
  return view;
}

test('a reopened 300-message session draws about two screens, and its top draws what the window holds before asking main, then the room', async t => {
  const view = nativeView(t), first = view.render();
  assert.equal(first.shown, 16, 'two screens, not 300 messages');
  assert.deepEqual([first.held, !!first.earlier], [true, true], 'the room waits above while the conversation has more');
  let pages = 0;
  while (view.render().decorations.start > 0) { await view.older(); pages++; }
  assert.equal(pages, Math.ceil((300 - 16) / 12)); assert.deepEqual(view.loads, [], 'main is not asked while the window holds more');
  await view.older(); assert.deepEqual(view.loads, ['t1'], 'then main’s earlier page');
  view.state.entry = { ...view.state.entry, model: { ...view.state.entry.model, history: { hasEarlier: false, cursor: null, loading: false, error: null } } };
  const last = view.render();
  assert.deepEqual([last.held, last.earlier], [false, undefined], 'with both used up the room’s history comes next');
});

test('the top of the conversation loads by itself only while scrolled up, never at the end, and an older main falls back to the window alone', async t => {
  const view = nativeView(t);
  view.state.stuck = true; view.render();
  assert.equal(view.observers.length, 0, 'at the end nothing watches the top');
  view.state.stuck = false; const start = view.render().decorations.start;
  assert.ok(view.observers.length > 0);
  view.observers.at(-1).callback([{ isIntersecting: true }]);
  assert.ok(view.render().decorations.start < start, 'scrolled up to the top, a page more');
  const short = nativeView(t, { count: 6, hasEarlier: false }).render();
  assert.deepEqual([short.shown, short.held, short.earlier], [6, false, undefined]);
});

// A resume replays for a while (agy for tens of seconds): until the snapshot is in and the session no longer starts, the room's history asks nothing,
// and the room's items older than what is shown wait as they do behind earlier pages; at the end of the view the room never pages by itself.
test('an earlier page that failed is not asked again by itself; the button still asks, and a page that came lets the top load again', t => {
  const view = nativeView(t, { count: 2 }), history = change => {
    view.state.entry = { ...view.state.entry, model: { ...view.state.entry.model, history: { ...view.state.entry.model.history, ...change } } };
  };
  view.state.stuck = true; view.render();
  view.state.stuck = false; view.render();
  assert.equal(view.observers.length, 1, 'the top in view loads by itself');
  history({ loading: true }); view.render();
  history({ loading: false, error: '历史位置已失效' });
  const failed = view.render();
  assert.equal(view.observers.length, 1, 'no new watch on the top after a failure');
  failed.earlier.props.onClick();
  assert.deepEqual(view.loads, ['t1'], 'the owner can still ask');
  history({ loading: true, error: null }); view.render();
  history({ loading: false }); view.render();
  assert.equal(view.observers.length, 2, 'it loads by itself again once a page came');
});

test('while the session restores the room waits above it, and it pages by itself only while scrolled up', t => {
  const starting = nativeView(t, { count: 6, hasEarlier: false, session: 'starting' }), restoring = starting.render();
  assert.deepEqual([restoring.held, restoring.decorations.hasEarlier, restoring.earlier], [true, true, undefined], 'starting: held, with no button of the conversation’s own');
  const shown = nativeView(t, { count: 6, hasEarlier: false });
  assert.deepEqual([shown.render().held, shown.render().decorations.hasEarlier, shown.render().autoLoad], [false, false, true], 'shown and whole: the room may come');
  shown.state.stuck = true;
  assert.equal(shown.render().autoLoad, false, 'at the end the room does not page by itself');
  shown.state.entry = { ...shown.state.entry, model: { ...shown.state.entry.model, lastSequence: null } };
  assert.deepEqual([shown.render().held, shown.render().decorations.hasEarlier], [true, true], 'no snapshot folded yet: held');
  assert.equal(nativeView(t).render().decorations.hasEarlier, true, 'main still holds earlier pages: the feed is told so');
});
