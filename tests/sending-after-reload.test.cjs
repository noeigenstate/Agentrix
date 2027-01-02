// What was sent while a saved conversation still opens is drawn as on its way again after the page reloaded, until main says what became of it. Each page is the real
// view over the real drafts, loaded anew over the same sessionStorage; main is its own event stream behind a fake bridge that answers no send.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { pageStorage, settle } = require('./helpers/attach-box.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { createEventStream } = require('../electron/shared/native-events.cjs');
const model = require('../src/features/native-session/native-model.ts');

const none = () => null, REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/, PICTURE = 'data:image/png;base64,AAAA', quote = { who: '前端', excerpt: 'the plan' };
const LEAD = { seat: 'lead', name: '总指挥', lead: true };
const icons = { '@phosphor-icons/react': new Proxy({}, { get: () => none }) }, words = { t: text => text, currentLanguage: () => 'zh' }, pure = rendererLoader({ ...icons, './i18n': words }, REAL);
const { latestResult, turnOpen, opensRound } = pure('src/features/reading/result-round.ts'), { splitQuote, withQuote } = pure('src/features/reading/message-quote.ts');
const { leadMarked } = pure('src/features/reading/room-mentions.ts'), real = rendererLoader({ ...icons, './i18n': words, './feed-parts': { opensRound, splitQuote } }, REAL);
const elements = node => Array.isArray(node) ? node.flatMap(elements) : React.isValidElement(node) ? [node, ...elements(node.props.children)] : [];

// One pane's session in main, still opening; waiting: the messages main holds until it is open.
function mainSession(terminalId) {
  const stream = createEventStream({ agent: 'claude', transport: 'claude-sdk', projectId: 'p1', terminalId, runtimeSessionId: `rs-${terminalId}` }, () => {}), waiting = new Set(), sends = [];
  const receipt = (id, status, reason) => stream.publish('input.receipt', { clientMessageId: id, status, ...(reason && { reason }) });
  const item = (id, text, more) => stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text, clientMessageId: id, ...more } }, { itemId: `own-${id}` });
  stream.publish('session.state', { state: 'starting', reason: null });
  return { terminalId, stream, waiting, sends, receipt, item, open: () => stream.publish('session.state', { state: 'idle', reason: null }),
    settle(id, run) { waiting.delete(id); run(); },
    send: (_terminal, _session, id, text, images) => { sends.push({ id, text, images }); waiting.add(id); return new Promise(() => {}); } };
}
const PARTS = { turnOpen, latestResult, splitQuote, withQuote, leadMarked, PendingPromptEntries: none, blocks: entries => entries, commandList: none, composerAria: () => ({}), isCommandDraft: () => false, missedWords: none,
  useCommandPalette: () => ({ open: false, keys: () => false, dismiss() {} }), useComposerHistory: () => ({ keys: () => false, forget() {}, recalled: () => false }),
  useMentions: () => ({ keys: () => false, trackCaret() {}, proving: none, readTeam: async () => null }), useVisibleTail: () => ({ earlier: 0, hasEarlier: false }),
  useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, toBottom() {}, holdPosition() {} }) };
const feed = { ConversationDecorations: { Provider() {} }, ConversationFeed() {}, latestModel: none, useLeadSpeaker: () => ({ name: '总指挥', lead: '总指挥', members: [] }) };

// The page as it is loaded, with a pane for each of main's sessions.
function page(t, storage, ...mains) {
  const mainOf = id => mains.find(({ terminalId }) => terminalId === id);
  const nativeSession = { send: (...args) => mainOf(args[0]).send(...args),
    snapshot: async id => ({ ok: true, value: { ...mainOf(id).stream.snapshot({}), waiting: [...mainOf(id).waiting] } }) };
  stubGlobals(t, { window: Object.assign(new EventTarget(), { sessionStorage: storage, agentrix: { nativeSession } }) });
  const modelOf = id => model.fromSnapshot(mainOf(id).stream.snapshot({ tailVisible: 20, tailRaw: 20 }));
  const hooks = { ...React, useCallback: run => run, useEffect: run => { run(); }, useRef: current => ({ current }), useState: value => [value, () => {}] };
  const drafts = rendererLoader({ react: hooks, './native-store.ts': { resolveSwitch: none, takeHandoff: none, useNativeEntry: id => ({ model: modelOf(id) }) } }, REAL)('src/features/native-session/draft-handoff.ts');
  const pane = ({ terminalId, sends }, position = null) => {
    const view = hookHarness('src/features/native-session/NativeSessionView.tsx', { ...icons, './i18n': words, './draft-handoff.ts': drafts, './feed-parts': PARTS, './ConversationFeed': feed,
      './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (_box, hints) => hints[0] }, './action-text': { actionText: none },
      './voice-input': { dictateInto: () => none, voiceBoxChanged() {}, useVoice: none }, './VoiceButton': {}, './VoiceUndoBar': {}, './NativeRequestCard': {}, './NewConversationAsk': {}, './NativePanel': {},
      './NativeToast': {}, './NativeCutOff': {}, './native-billing-link.ts': {}, './TaskLine': { TaskLine: none }, './useNativeCommands.ts': { useNativeCommands: () => [] },
      './useComposerActions.ts': { useComposerActions: () => ({ forget() {}, close() {} }) }, './SwitchNotice': { asksChoice: none, asksMode: none },
      ...Object.fromEntries(['native-entries.ts', 'native-notices.ts', 'native-composer.ts', 'native-pictures.ts'].map(name => [`./${name}`, real(`src/features/native-session/${name}`)])),
      './native-words': real('src/features/native-session/native-words.ts') });
    t.after(() => view.dispose());
    const draw = () => elements(view.render('NativeSession', { terminalId, projectId: 'p1', position, handoff: { locked: false, incoming: null, offer() {}, take: none }, entry: { model: modelOf(terminalId) },
      onError() {}, onOpenLink() {} }).result);
    // The drafts that came back by what main said are drawn with the next one, as the page's own subscription does.
    const all = () => { drafts.useHandoff(terminalId, null, null); draw(); return draw(); }, shown = () => all().find(({ type }) => type === feed.ConversationFeed).props;
    return { send: async (text, more) => { all(); drafts.writeBox(terminalId, { text, ...more }); all().find(({ type }) => type === 'textarea').props.onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} });
      await settle(); return sends.at(-1).id; },
    bubbles: () => shown().inserts.filter(({ key }) => key.startsWith('pending:')).map(({ node: { props } }) => props.prompts[0]),
    said: () => shown().entries.map(({ text }) => text), drafts, unsent: () => { all(); return drafts.draftsOf(terminalId).unsent.map(({ text, images }) => [text, images.length]); } };
  };
  return mains.map((main, index) => pane(main, mains.length > 1 ? ['researcher', 'manager'][index] : null));
}
const texts = pane => pane.bubbles().map(({ text, sending }) => [text, sending]);

test('after a reload, and another one, what was sent while the conversation opens is drawn as before, in its order and with its pictures, and nothing is sent again', async t => {
  const storage = pageStorage(), main = mainSession('t1'), [first] = page(t, storage, main);
  await first.send('look', { images: [PICTURE], quote, targets: [LEAD] }); await first.send('second');
  const before = first.bubbles();
  assert.deepEqual(before.map(({ text, images, sending }) => [text, images?.length, sending]), [['> **前端**：\n> the plan\n\n@总指挥 look', 1, true], ['second', undefined, true]]);
  for (let load = 0; load < 2; load++) {
    const [next] = page(t, storage, main);
    assert.deepEqual(next.bubbles(), before); await settle();
    assert.deepEqual([next.bubbles(), next.unsent(), main.sends.length], [before, [], 2]);
  }
});

test('with two positions each pane draws what was sent in it', async t => {
  const storage = pageStorage(), mains = [mainSession('r'), mainSession('m')], [researcher] = page(t, storage, ...mains);
  await researcher.send('for the Researcher');
  const next = page(t, storage, ...mains);
  assert.deepEqual(next.map(texts), [[['for the Researcher', true]], []]);
});

test('a message drawn again goes as it arrives, whichever of its receipt and its words comes first, and one that arrived meanwhile is never drawn', async t => {
  const storage = pageStorage(), main = mainSession('t1'), [first] = page(t, storage, main), one = await first.send('one'), two = await first.send('two'), three = await first.send('three');
  const [next] = page(t, storage, main);
  assert.equal(next.bubbles().length, 3);
  main.open(); main.settle(one, () => { main.receipt(one, 'delivered'); });
  assert.deepEqual([next.bubbles().map(({ text }) => text), next.said()], [['one', 'two', 'three'], []], 'its words are not in the conversation yet');
  main.item(one, 'one'); main.receipt(one, 'consumed');
  main.settle(two, () => { main.receipt(two, 'queued'); main.item(two, 'two'); });
  assert.deepEqual([next.bubbles().map(({ text }) => text), next.said()], [['two', 'three'], ['one']]);
  main.receipt(two, 'consumed');
  // The page reloads as the last one arrives, and the rounds after it have pushed it out of main's tail.
  main.settle(three, () => { main.item(three, 'three'); main.receipt(three, 'consumed'); });
  for (let step = 0; step < 40; step++) { main.item(`u${step}`, `u${step}`); main.stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: `a${step}` } }, { itemId: `a${step}` }); }
  const [last] = page(t, storage, main);
  assert.deepEqual([last.said().includes('three'), last.bubbles(), last.unsent(), main.sends.length], [false, [], [], 3]);
});

test('one that comes back, or was withdrawn by a stop, is an unsent draft once and no bubble, also after another reload', async t => {
  for (const [status, reason] of [['rejected', 'input_rejected'], ['rejected', 'interrupted'], ['unknown']]) for (const meanwhile of [false, true]) {
    const storage = pageStorage(), main = mainSession('t1'), [first] = page(t, storage, main), id = await first.send('back', { images: [PICTURE] });
    await first.send('stays');
    const ends = () => main.settle(id, () => { if (reason) main.item(id, 'back', { images: [PICTURE], unsent: true }); main.receipt(id, status, reason); });
    if (meanwhile) ends();
    const [next] = page(t, storage, main);
    if (!meanwhile) { assert.equal(next.bubbles().length, 2); ends(); }
    for (const pane of [next, ...page(t, storage, main)]) assert.deepEqual([texts(pane), pane.unsent()], [[['stays', true]], [['back', 1]]], `${status} ${reason} ${meanwhile}`);
    assert.equal(main.sends.length, 2);
  }
});

test('one main no longer knows becomes a draft with its warning, and its bubble goes', async t => {
  const storage = pageStorage(), main = mainSession('t1'), [first] = page(t, storage, main), id = await first.send('lost');
  main.waiting.delete(id);
  const [next] = page(t, storage, main);
  next.bubbles(); await settle();
  assert.deepEqual([next.bubbles(), next.unsent(), next.drafts.isUnsure('t1', next.drafts.draftsOf('t1').unsent[0])], [[], [['lost', 0]], true]);
});

test('a picture the page had no room to keep is counted, and the rest is never taken for all of them', async t => {
  const storage = pageStorage(), main = mainSession('t1'), [first] = page(t, storage, main), id = await first.send('two pictures', { images: [PICTURE, PICTURE.replace('AAAA', 'BBBB')] });
  const put = storage.getItem; storage.getItem = key => put(key)?.endsWith('BBBB') ? null : put(key);
  const [next] = page(t, storage, main);
  assert.deepEqual(next.bubbles().map(({ images }) => images), [[PICTURE]]);
  const { nativeEntries, nativePending } = real('src/features/native-session/native-entries.ts'), mine = [{ id, text: 'two pictures', at: 1, images: [PICTURE], missing: 1 }], now = () => model.fromSnapshot(main.stream.snapshot({}));
  assert.equal(nativePending(now(), mine).missing.get(id), 1);
  main.item(id, 'two pictures', { imagesOmitted: true, missingImages: 2 });
  assert.deepEqual(nativeEntries(now(), mine).map(({ images, imagesOmitted }) => [images, imagesOmitted]), [[undefined, true]]);
});
