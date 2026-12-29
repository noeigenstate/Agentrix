// Several sessions answering at once on the overview, on the real store: a small card's view is told of growing words at the pace its reply is drawn, and of all else at once.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const settle = async () => { for (let round = 0; round < 20; round++) await Promise.resolve(); };
const event = (terminalId, sequence, type, payload, itemId = null) => ({ schemaVersion: 1, eventId: `${terminalId}-${sequence}`, sequence, connectionEpoch: 'e',
  provider: 'claude', transport: 'claude-sdk', projectId: 'p', terminalId, runtimeSessionId: `rs-${terminalId}`, providerSessionId: null, runId: null, turnId: 'turn', itemId,
  receivedAtMs: sequence, occurredAtMs: sequence, replay: false, type, payload });

// The sessions `ids`, each with a reply begun; those of `cards` have their view in a small card. page.focus: a project is opened. told counts what each view hears.
async function overview(t, ids = ['t1'], cards = ids) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  const page = { focus: false, hidden: false }, frames = new Map(), told = {}, slots = {}, leave = {}, sequence = Object.fromEntries(ids.map(id => [id, 1]));
  let asked = 0, emit, reader;
  const snapshot = async id => ({ ok: true, value: { runtimeSessionId: `rs-${id}`, lastSequence: 1, events: [event(id, 1, 'session.state', { state: 'running', reason: null })] } });
  stubGlobals(t, { document: { get hidden() { return page.hidden; } }, requestAnimationFrame: run => { frames.set(++asked, run); return asked; }, cancelAnimationFrame: id => frames.delete(id),
    window: { agentrix: { nativeSession: { onEvent: listener => { emit = listener; return () => {}; }, snapshot } } } }, () => store.disposeNativeStore());
  const react = { useSyncExternalStore: (subscribe, read) => { const name = reader; if (name) { told[name] = 0; subscribe(() => { told[name]++; }); } return read(); } };
  const store = rendererLoader({ react }, /native-(model|bridge)\.ts$/)('src/features/native-session/native-store.ts');
  for (const id of ids) store.ensureNativeSession(id);
  await settle();
  for (reader of ids) store.useNativeEntry(reader);
  reader = null;
  for (const id of cards) {
    const slot = slots[id] = Object.assign(new EventTarget(), { heard: 0 });
    leave[id] = store.placeSession(id, { closest: name => name === '.project-slot' ? slot : name === '.app-shell:not(.focus-mode) .project-slot' ? page.focus ? null : slot : assert.fail(name) });
  }
  const w = { store, page, frames, told, slots, leave, send: (id, type, payload, item) => emit(event(id, ++sequence[id], type, payload, item)),
    say: (id, text, channel = 'text') => w.send(id, 'item.delta', { channel, text }, 'a1'), pass: ms => t.mock.timers.tick(ms),
    draw: async () => { const due = [...frames.values()]; frames.clear(); for (const run of due) run(0); await settle(); },
    text: id => store.useNativeEntry(id).model.items.a1?.deltas.text ?? '' };
  for (const id of ids) w.say(id, 'a');
  while (frames.size) await w.draw();
  return w;
}

test('the paces are the ones the replies are drawn at, a small card’s half as often as an opened one’s', async t => {
  const w = await overview(t);
  const { PACE, CARD_PACE } = require('../src/features/reading/card-turns.ts');
  assert.deepEqual([w.store.PACE, w.store.CARD_PACE, PACE, CARD_PACE], [100, 200, 100, 200]);
});

test('a small card hears of more words once in 0.2 s, with all that came, and no frame is asked for while it waits', async t => {
  const w = await overview(t);
  assert.equal(w.told.t1, 1, 'the first words are told with their frame');
  for (const piece of ['b', 'c', 'd']) { w.pass(60); w.say('t1', piece); await w.draw(); }
  assert.deepEqual([w.told.t1, w.text('t1'), w.frames.size], [1, 'abcd', 0], 'the store has them, the view is not told yet');
  w.pass(19); assert.equal(w.frames.size, 0);
  w.pass(1); await w.draw();
  assert.equal(w.told.t1, 2);
  w.pass(1000); assert.deepEqual([w.told.t1, w.frames.size], [2, 0], 'and with nothing more to say nothing runs');
});

test('usage, a diff and a thinking summary wait with the words', async t => {
  const w = await overview(t);
  w.send('t1', 'usage.updated', {}); w.send('t1', 'turn.diff', {}); w.send('t1', 'plan.updated', {}); w.say('t1', 'hm', 'reasoning-summary'); await w.draw();
  assert.equal(w.told.t1, 1);
  w.pass(200); await w.draw(); assert.equal(w.told.t1, 2);
});

test('a question, an approval and an error are told at once, with the words that waited', async t => {
  const w = await overview(t);
  const urgent = [['request.opened', { requestId: 'q', kind: 'question' }], ['request.resolved', { requestId: 'q' }], ['request.opened', { requestId: 'p', kind: 'tool' }],
    ['error', { message: 'no', willRetry: true }]];
  for (const [index, [type, payload]] of urgent.entries()) {
    w.say('t1', 'b'); await w.draw(); w.send('t1', type, payload);
    assert.deepEqual([w.told.t1, w.text('t1')], [index + 2, `a${'b'.repeat(index + 1)}`], type);
  }
});

test('a turn’s start and end, the owner’s message, a queued one, a step and a reply’s first words are told with the next frame', async t => {
  const w = await overview(t);
  const news = [['item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'and this' } }, 'u1'], ['input.receipt', { clientMessageId: 'u2', status: 'queued' }],
    ['item.upsert', { kind: 'command', status: 'running', content: {} }, 'c1'], ['item.delta', { channel: 'text', text: 'first' }, 'a2'],
    ['turn.completed', { status: 'completed' }], ['session.state', { state: 'idle', reason: null }], ['turn.started', {}]];
  for (const [index, [type, payload, item]] of news.entries()) {
    w.say('t1', 'b'); w.send('t1', type, payload, item); await w.draw();
    assert.equal(w.told.t1, index + 2, type);
  }
});

test('a reply that ends is told whole: its last words are in what the view hears with the end, also those of the same frame', async t => {
  const w = await overview(t);
  w.say('t1', 'b'); await w.draw(); w.say('t1', 'c');
  w.send('t1', 'turn.completed', { status: 'completed' }); await w.draw();
  assert.deepEqual([w.told.t1, w.text('t1')], [2, 'abc']);
  w.pass(1000); assert.deepEqual([w.told.t1, w.frames.size], [2, 0]);
});

test('news of one card leaves the words of another waiting', async t => {
  const w = await overview(t, ['t1', 't2']);
  w.say('t1', 'b'); w.say('t2', 'b'); await w.draw();
  w.send('t1', 'turn.completed', { status: 'completed' }); await w.draw();
  assert.deepEqual([w.told.t1, w.told.t2], [2, 1]);
  w.pass(200); await w.draw(); assert.deepEqual([w.told.t1, w.told.t2], [2, 2]);
});

test('the click that opens a card tells it all before the handler that opens it, words still waiting for the frame too; no other card is told', async t => {
  const w = await overview(t, ['t1', 't2']), seen = [];
  for (const id of ['t1', 't2']) w.say(id, 'b');
  await w.draw(); w.say('t1', 'c');
  w.slots.t1.addEventListener('click', () => seen.push(w.told.t1, w.text('t1')));
  w.slots.t1.dispatchEvent(new Event('click'));
  assert.deepEqual([seen, w.told.t2], [[2, 'abc'], 1]);
  w.leave.t1(); w.say('t1', 'd'); w.slots.t1.dispatchEvent(new Event('click'));
  assert.equal(w.told.t1, 2, 'a view that is gone listens no more');
});

test('a card opened any other way has all its words with the opening’s own render, and the next with their frame', async t => {
  const w = await overview(t);
  w.say('t1', 'b'); await w.draw(); w.page.focus = true;
  assert.equal(w.text('t1'), 'ab', 'the view reads the store as it is drawn');
  w.say('t1', 'c'); await w.draw(); assert.equal(w.told.t1, 2);
  w.say('t1', 'd'); await w.draw(); assert.equal(w.told.t1, 3, 'an opened project keeps its rate');
});

test('a session with no view in a small card, as in a member window, is told with every frame', async t => {
  const w = await overview(t, ['t1'], []);
  for (const piece of ['b', 'c']) { w.say('t1', piece); await w.draw(); }
  assert.equal(w.told.t1, 3);
});

test('a page without frames that is still seen is told after 16 ms, whatever waited for its pace', async t => {
  const w = await overview(t);
  w.page.hidden = true; w.say('t1', 'b'); w.pass(16);
  assert.deepEqual([w.told.t1, w.text('t1'), w.frames.size], [2, 'ab', 0]);
  w.page.hidden = false; w.say('t1', 'c'); await w.draw(); assert.equal(w.told.t1, 2);
  w.page.hidden = true; w.pass(200); w.pass(16);
  assert.deepEqual([w.told.t1, w.frames.size], [3, 0], 'words that waited as it was hidden');
});

test('a piece of a reply draws neither the message box nor the dictation’s listener again; the box’s own words do; the view tells the store where it stands', t => {
  const none = () => null, words = { t: text => text, currentLanguage: () => 'zh' }, icons = { '@phosphor-icons/react': new Proxy({}, { get: () => none }) }, placed = [];
  const drafts = require('../src/features/native-session/draft-handoff.ts'), model = require('../src/features/native-session/native-model.ts');
  const list = { open: false, keys: () => false, dismiss() {}, recalled: () => false, forget() {}, members: [] };
  const parts = { turnOpen: () => false, latestResult: none, blocks: entries => entries, commandList: none, composerAria: () => ({ 'aria-expanded': false }), isCommandDraft: () => false,
    splitQuote: rest => ({ quote: null, rest }), opensRound: () => false, useCommandPalette: () => ({ ...list }), useComposerHistory: () => ({ ...list }), useMentions: () => ({ ...list }),
    useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, toBottom() {}, holdPosition() {} }), useVisibleTail: () => ({ earlier: 0, hasEarlier: false }) };
  stubGlobals(t, { document: { activeElement: null }, window: { agentrix: {} } }, () => view.dispose());
  const real = rendererLoader({ ...icons, './i18n': words, './feed-parts': parts }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/), store = require('../src/features/native-session/native-store.ts');
  const view = hookHarness('src/features/native-session/NativeSessionView.tsx', { ...icons, './i18n': words, './feed-parts': parts, './action-text': { actionText: none },
    './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (box, hints) => hints[0] }, './voice-input': { dictateInto: () => none, voiceBoxChanged() {} },
    './ConversationFeed': { ConversationDecorations: { Provider() {} }, latestModel: none, useLeadSpeaker: () => ({ name: '总指挥', members: [] }) },
    './VoiceButton': {}, './VoiceUndoBar': {}, './NativeRequestCard': {},
    './TaskLine': { TaskLine: ({ children }) => children }, './NewConversationAsk': {}, './NativePanel': {}, './NativeToast': {}, './NativeCutOff': {}, './native-billing-link.ts': {},
    './useNativeCommands.ts': { useNativeCommands: () => [] }, './useComposerActions.ts': { useComposerActions: () => ({ forget() {}, close() {} }) },
    './native-store.ts': { ...store, placeSession: (...args) => { placed.push(args); return none; } }, './SwitchNotice': { asksChoice: () => false, asksMode: () => false },
    ...Object.fromEntries(['native-entries.ts', 'native-notices.ts', 'native-composer.ts', 'native-pictures.ts', 'native-words'].map(name =>
      [`./${name}`, real(`src/features/native-session/${name.replace(/(\.ts)?$/, '.ts')}`)])) }, { useSyncExternalStore: (subscribe, read) => read() });
  let now = model.applyEvents(model.emptyModel(), [event('t1', 1, 'session.state', { state: 'running', reason: null }), event('t1', 2, 'item.delta', { channel: 'text', text: 'a' }, 'a1')]).model;
  const draw = (terminalId = 'pace-box') => {
    const all = elements(view.render('NativeSession', { terminalId, projectId: 'p', entry: { model: now }, handoff: { locked: false, incoming: null, offer() {}, take: none },
      autoFocus: false, onError() {}, onOpenLink() {} }).result);
    return { box: all.find(({ props }) => props.onTyped), starts: all.find(({ props }) => props.onStart).props, scroller: all.find(({ props }) => props.className === 'reading-scroll').props.ref };
  };
  const first = draw();
  now = model.applyEvents(now, [event('t1', 3, 'item.delta', { channel: 'text', text: 'b' }, 'a1')]).model;
  const grown = draw();
  assert.deepEqual([grown.box.props === first.box.props, grown.starts === first.starts], [true, true]);
  drafts.writeBox('pace-box', { text: 'mine' });
  assert.equal(draw().box.props.children.props.value, 'mine');
  first.scroller.current = {}; draw('pace-other');
  assert.deepEqual(placed, [['pace-other', first.scroller.current]]);
});
