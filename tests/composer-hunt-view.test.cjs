const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { createEventStream } = require('../electron/shared/native-events.cjs');

// What the owner sends keeps its pictures, and a conversation read again loses none of its messages nor the model that spoke. The view runs on real hooks
// and the real drafts, with the reading view's parts stood in; main is a fake bridge, and its snapshots come from main's own event stream.
const none = () => null;
const elements = node => Array.isArray(node) ? node.flatMap(elements) : React.isValidElement(node) ? [node, ...elements(node.props.children)] : [];
const settle = async () => { for (let round = 0; round < 40; round++) await Promise.resolve(); };
const model = require('../src/features/native-session/native-model.ts');
const REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/;
const icons = { '@phosphor-icons/react': new Proxy({}, { get: () => none }) }, pure = rendererLoader(icons, REAL);
globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, addEventListener() {} };
const { latestResult, turnOpen, opensRound } = pure('src/features/reading/result-round.ts'), { splitQuote } = pure('src/features/reading/message-quote.ts');
const words = { t: text => text, currentLanguage: () => 'zh' }, real = rendererLoader({ ...icons, './i18n': words, './feed-parts': { opensRound, splitQuote } }, REAL);

const spec = { agent: 'claude', transport: 'claude-sdk', projectId: 'p1', terminalId: 't1', runtimeSessionId: 'rs1' };
const mainStream = () => {
  const stream = createEventStream(spec, () => {}), item = (kind, id, content = {}) => stream.publish('item.upsert', { kind, status: 'completed', content: { text: id, ...content } }, { itemId: id });
  return { stream, ask: (id, content) => item('user-message', id, { clientMessageId: id, ...content }), say: id => item('agent-message', id),
    routing: name => stream.publish('routing.updated', { declared: { model: name }, effective: { model: name }, observed: { model: null }, reason: null }),
    state: state => stream.publish('session.state', { state, reason: null }) };
};

function sessionView(t, terminalId, stream, sends, now = () => model.fromSnapshot(stream.snapshot({}))) {
  const parts = { turnOpen, latestResult, blocks: entries => entries, commandList: none, composerAria: () => ({}), isCommandDraft: () => false, leadMarked: (names, words) => words,
    missedWords: () => null, withQuote: (quote, words) => words, useCommandPalette: () => ({ open: false, keys: () => false, dismiss() {} }),
    useComposerHistory: () => ({ keys: () => false, forget() {}, recalled: () => false }), useMentions: () => ({ addressed: { lead: true, roles: [] }, keys: () => false, trackCaret() {} }),
    useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, toBottom() {}, holdPosition() {} }), useVisibleTail: () => ({ earlier: 0, hasEarlier: false }),
    pastedPicture: data => data.items[0], ResultActions: function ResultActions() {} };
  const feed = { ConversationDecorations: { Provider() {} }, ConversationFeed() {}, latestModel: none, useLeadSpeaker: () => ({ name: '总指挥', members: [] }) };
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: Object.assign(new EventTarget(), { agentrix: { nativeSession: {
    send: async (...args) => { sends.push(args); return { ok: true, value: {} }; } } } }) });
  const harness = hookHarness('src/features/native-session/NativeSessionView.tsx', { './i18n': words,
    ...icons, './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (box, hints) => hints[0] },
    './action-text': { actionText: none }, './ConversationFeed': feed, './feed-parts': parts, './voice-input': { dictateInto: () => () => {}, voiceBoxChanged() {}, useVoice: () => ({}) },
    './VoiceButton': {}, './VoiceUndoBar': {}, './NativeRequestCard': {},
    './TaskLine': { TaskLine: ({ children }) => children }, './NewConversationAsk': {}, './NativePanel': {}, './NativeToast': {}, './NativeCutOff': {}, './native-billing-link.ts': {}, './useNativeCommands.ts': { useNativeCommands: () => [] },
    './useComposerActions.ts': { useComposerActions: () => ({ renewing: false, menu: null, panel: null, told: null, forget() {}, close() {} }) },
    './SwitchNotice': { asksChoice: () => false, asksMode: () => false },
    ...Object.fromEntries(['native-entries.ts', 'native-notices.ts', 'native-composer.ts', 'native-pictures.ts'].map(name => [`./${name}`, real(`src/features/native-session/${name}`)])),
    './native-words': real('src/features/native-session/native-words.ts') });
  t.after(() => { harness.dispose(); if (saved) Object.defineProperty(globalThis, 'window', saved); else delete globalThis.window; });
  const props = { terminalId, projectId: 'p1', handoff: { locked: false, incoming: null, offer() {}, take: none }, onError() {}, onOpenLink() {} };
  const all = () => elements(harness.render('NativeSession', { ...props, entry: { model: now() } }).result), box = () => all().find(node => node.type === 'textarea').props;
  return { box, feed: () => all().find(node => node.type === feed.ConversationFeed).props,
    unsent: () => all().filter(node => node.props.className === 'reading-notice-text').map(node => node.props.children),
    takeBack: () => { all().find(node => node.props.children === '取回').props.onClick(); all(); }, error: () => all().find(node => node.props.role === 'alert')?.props.children,
    after: () => all().find(node => node.type === feed.ConversationDecorations.Provider).props.value.afterResult, type: value => { box().onChange({ target: { value } }); all(); },
    enter: () => { box().onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} }); all(); },
    paste: type => { box().onPaste({ clipboardData: { items: [{ getAsFile: () => ({ type, size: 4 }) }] }, preventDefault() {} }); all(); } };
}
// Pictures are read when the test lets them be.
function heldReader(t) {
  const held = [], saved = globalThis.FileReader;
  globalThis.FileReader = class { readAsDataURL(file) { held.push((ok = true) => { this.result = `data:${file.type};base64,AAAA`; if (ok) this.onload(); else this.onerror(); }); } };
  t.after(() => { globalThis.FileReader = saved; });
  return held;
}

test('Enter while a pasted picture is still being read empties the box and sends the words with the picture, once; one that cannot be read leaves the message unsent', async t => {
  const held = heldReader(t), sends = [], main = mainStream();
  main.state('idle');
  const view = sessionView(t, 't-picture', main.stream, sends);
  view.type('look at this'); view.paste('image/png'); await settle();
  view.enter(); view.enter(); await settle();
  assert.deepEqual([sends.length, view.box().value, view.unsent()], [0, '', ['look at this']], 'the message waits whole for its picture');
  view.type('typed since');
  held.shift()(); await settle();
  assert.deepEqual(sends.map(([, , , text, images]) => [text, images]), [['look at this', ['data:image/png;base64,AAAA']]]);
  assert.deepEqual([view.box().value, view.unsent()], ['typed since', []], 'what is typed meanwhile is no part of it');
  view.type('and this'); view.paste('image/png'); view.paste('image/png'); view.enter(); await settle();
  held.shift()(); await settle(); held.shift()(false); await settle();
  assert.deepEqual([sends.length, view.unsent(), view.error()], [1, ['and this'], '无法读取这张图片。']);
  view.takeBack(); view.enter(); await settle();
  assert.deepEqual(sends[1].slice(3), ['and this', ['data:image/png;base64,AAAA']], 'taken back, it goes with what was read');
});

test('retrying a failed round sends its pictures again with its words, and none of an earlier round', async t => {
  const sends = [], main = mainStream();
  main.ask('u1', { images: ['data:image/png;base64,OLD'] }); main.say('a1');
  main.ask('u2', { images: ['data:image/png;base64,NEW'] }); main.say('a2');
  main.stream.publish('turn.completed', { status: 'failed', error: 'boom' }); main.state('idle');
  const view = sessionView(t, 't-retry', main.stream, sends);
  elements(view.after()).find(node => node.type.name === 'ResultActions').props.onRetry(); await settle();
  assert.deepEqual(sends[0].slice(3), ['u2', ['data:image/png;base64,NEW']]);
});

test('a reopened conversation gives its feed the model routing told, and a later switch does not rename the turns before it', t => {
  const main = mainStream();
  main.ask('u1'); main.say('a1'); main.routing('claude-opus-5-6'); main.state('idle');
  let now = model.fromSnapshot(main.stream.snapshot({}));
  const view = sessionView(t, 't-model', main.stream, [], () => now);
  assert.deepEqual([view.feed().model, view.feed().entries.find(entry => entry.role === 'assistant').model], ['claude-opus-5-6', undefined], 'the replayed turn names none itself');
  now = model.applyEvents(now, [main.ask('u2'), main.say('a2'), main.routing('claude-fable-5-2')]).model;
  assert.deepEqual([now.model, view.feed().model], ['claude-fable-5-2', 'claude-opus-5-6']);
});

test('a conversation read again keeps the messages between an old unsent one and main’s tail', () => {
  const main = mainStream(), read = options => model.fromSnapshot(main.stream.snapshot(options));
  main.ask('u0'); main.ask('stopped', { unsent: true }); main.stream.publish('input.receipt', { clientMessageId: 'stopped', status: 'rejected' });
  for (let round = 1; round <= 40; round++) { main.ask(`u${round}`); main.say(`a${round}`); }
  main.state('idle');
  const shown = read({ tailVisible: 1000, tailRaw: 1000 }), fresh = read({});
  assert.deepEqual([fresh.order[0], fresh.order.includes('u5')], ['stopped', false], 'main’s tail holds the unsent message ahead of itself');
  assert.deepEqual(model.keepEarlier(shown, fresh).order, shown.order);
});

test('a message in doubt that the tail held takes its place among the earlier page’s messages', () => {
  const main = mainStream();
  main.ask('u0'); main.say('a0'); main.ask('doubt'); main.stream.publish('input.receipt', { clientMessageId: 'doubt', status: 'unknown' });
  for (let round = 1; round <= 12; round++) { main.ask(`u${round}`); main.say(`a${round}`); }
  const tail = model.fromSnapshot(main.stream.snapshot({})), whole = model.fromSnapshot(main.stream.snapshot({ tailVisible: 1000, tailRaw: 1000 }));
  assert.equal(tail.order[0], 'doubt');
  assert.deepEqual(model.prependHistoryEvents(tail, main.stream.historyPage({ cursor: tail.history.cursor })).order, whole.order);
});
