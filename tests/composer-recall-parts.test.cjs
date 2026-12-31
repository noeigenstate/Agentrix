// A sent message ↑ brings back into the message box, whole: its words, its quote, files, pictures and video as the chips of the box, over a draft that stays whole.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { clip } = require('./helpers/attach-box.cjs');
const drafts = require('../src/features/native-session/draft-handoff.ts');
const model = require('../src/features/native-session/native-model.ts');
const mentions = require('../src/features/reading/room-mentions.ts');

const none = () => null, settle = async () => { for (let round = 0; round < 60; round++) await Promise.resolve(); };
const REAL = /^\.{1,2}\/(?!.*\.(?:json|css|mjs)$)/, icons = { '@phosphor-icons/react': new Proxy({}, { get: () => none }) };
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match), words = { t: fill, currentLanguage: () => 'zh' };
globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, addEventListener() {} };
const pure = rendererLoader({ ...icons, './i18n': words }, REAL), { splitQuote, withQuote } = pure('src/features/reading/message-quote.ts');
const { opensRound } = pure('src/features/reading/result-round.ts');
const real = rendererLoader({ ...icons, './i18n': words, './feed-parts': { opensRound, splitQuote, ...mentions } }, REAL);

const picture = name => `data:image/png;base64,${name}`, file = (name, more) => ({ name, size: 4, path: `C:\\docs\\${name}`, ...more });
const QUOTE = { who: '前端', excerpt: 'the plan' }, NOTES = file('notes.txt'), PLAN = file('plan.pdf');
// A message as the box sends it.
const message = ({ text = '', quote, images = [], clip: film = null, files = [] }) =>
  drafts.together({ text, images, clip: film, files }, withQuote(quote?.excerpt, text, quote?.who));
const FULL = message({ text: 'look', quote: QUOTE, images: [picture('A')], files: [NOTES, PLAN] });

// The view on real hooks and drafts. said: the content of each message of the conversation; asks: what main was asked of the files, answered by the test.
function sessionView(t, id, said) {
  const asks = [], sends = [], view = { asks, sends };
  const node = { value: '', selectionStart: 0, selectionEnd: 0, focus() {}, setSelectionRange(start, end) { node.selectionStart = start; node.selectionEnd = end; } };
  const parts = { ...mentions, turnOpen: () => false, latestResult: none, blocks: entries => entries, commandList: none, composerAria: () => ({}), missedWords: none, withQuote, splitQuote, opensRound,
    useVisibleTail: () => ({ earlier: 0, hasEarlier: false }), MentionTargets() {}, UserImages: function UserImages() {}, QuoteChip: function QuoteChip() {},
    useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, toBottom() {}, holdPosition() {} }) };
  const agentrix = { nativeSession: { send: async (...args) => { sends.push({ text: args[3], images: args[4] ?? [] }); return { ok: true, value: {} }; },
    goneFiles: (terminal, paths) => new Promise(resolve => asks.push({ terminal, paths, answer: async gone => {
      resolve({ ok: true, value: gone }); await settle(); view.draw(); } })) }, findFiles: async () => ({ ok: true, value: [] }) };
  stubGlobals(t, { document: { activeElement: null, getElementById: none, documentElement: { dataset: {}, lang: '' }, addEventListener() {} },
    window: Object.assign(new EventTarget(), { agentrix }) }, () => harness.dispose());
  const harness = hookHarness('src/features/native-session/NativeSessionView.tsx', { ...icons, './i18n': words, 'react-dom': { flushSync: run => { run(); view.draw(); } },
    './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (box, hints) => hints[0] }, './action-text': { actionText: none }, './feed-parts': parts,
    './ConversationFeed': { ConversationDecorations: { Provider() {} }, ConversationFeed() {},
      latestModel: none, useLeadSpeaker: () => ({ name: '总指挥', lead: '总指挥', members: ['总指挥'] }) },
    './voice-input': { dictateInto: () => none, useVoice: none, voiceBoxChanged() {} }, './VoiceButton': {}, './VoiceUndoBar': {}, './NativeRequestCard': {}, './RoomLive': { RoomLiveSource: 'room' },
    './TaskLine': { TaskLine: ({ children }) => children }, './NewConversationAsk': {}, './NativePanel': {}, './NativeToast': {}, './NativeCutOff': {}, './native-billing-link.ts': {},
    './useNativeCommands.ts': { useNativeCommands: () => [] }, './mention-tokens': real('src/features/reading/mention-tokens.ts'), './SwitchNotice': { asksChoice: () => false, asksMode: () => false },
    './useComposerActions.ts': { useComposerActions: () => ({ renewing: false, menu: null, panel: null, told: null, forget() {}, close() {} }) },
    ...Object.fromEntries(['native-entries', 'native-notices', 'native-composer', 'native-pictures', 'native-words'].flatMap(name =>
      [`./${name}`, `./${name}.ts`].map(key => [key, real(`src/features/native-session/${name}.ts`)]))) });
  for (const name of ['useCommandPalette', 'useComposerHistory', 'useMentions']) Object.assign(parts, harness.load(`src/features/reading/${name}.ts`));
  const at = { provider: 'claude', transport: 'claude-sdk', projectId: 'p1', terminalId: id, runtimeSessionId: 'rs1', connectionEpoch: 'e' };
  const entry = { model: model.applyEvents(model.emptyModel(), [{ ...at, sequence: 1, type: 'session.state', payload: { state: 'idle', reason: null } },
    ...said.map((content, index) => ({ ...at, sequence: index + 2, type: 'item.upsert', itemId: `u${index}`, payload: { kind: 'user-message', status: 'completed', content } }))]).model };
  const handoff = { locked: false, incoming: null, offer() {}, take: none }, propsOf = name => view.all.find(({ type }) => type?.name === name)?.props;
  view.draw = () => {
    view.all = elements(harness.render('NativeSession', { terminalId: id, projectId: 'p1', entry, handoff, autoFocus: false, onError() {}, onOpenLink() {} }).result);
    view.box = view.all.find(({ type }) => type === 'textarea').props; view.box.ref.current = node;
    return view.shown();
  };
  // What the owner sees of the message in the box.
  view.chips = () => ({ quote: propsOf('QuoteChip'), files: propsOf('FileChips'), pictures: propsOf('UserImages'), video: propsOf('VideoChip') });
  view.shown = () => { const { quote, files, pictures, video } = view.chips();
    return { text: view.box.value, quote: quote?.quote ?? null, files: files.files.map(({ name }) => name), pictures: pictures?.images ?? [], video: video.clip?.name ?? null }; };
  view.notes = () => view.all.flatMap(({ type, props }) => type === 'span' && /没有带回|没有保留/.test(props.children) ? [props.children] : []);
  view.press = (key, caret = 0) => { node.setSelectionRange(caret, caret); view.box.onKeyDown({ key, nativeEvent: {}, currentTarget: node,
    timeStamp: 1000, preventDefault() {} }); return view.draw(); };
  view.send = async () => { view.press('Enter'); await settle(); return view.draw(); };
  view.type = value => { Object.assign(node, { value, selectionStart: value.length, selectionEnd: value.length }); view.box.onChange({ target: { value } }); return view.draw(); };
  view.draw();
  return view;
}
const shown = more => ({ text: '', quote: null, files: [], pictures: [], video: null, ...more });
const WHOLE = shown({ text: 'look', quote: QUOTE, files: ['notes.txt', 'plan.pdf'], pictures: [picture('A')] });
// An unsent draft with something of every kind.
const MINE = { text: 'mine', quote: { who: '测试', excerpt: 'other' }, images: [picture('B')], files: [file('mine.txt')] };
const MINE_SHOWN = shown({ text: 'mine', quote: MINE.quote, files: ['mine.txt'], pictures: MINE.images });

test('↑ brings the quote, files and pictures back as the chips of the box, only the owner’s words in it, and Enter sends the message as it was', async t => {
  const view = sessionView(t, 'parts-whole', [FULL]);
  assert.deepEqual(view.press('ArrowUp'), WHOLE, 'shown before main said anything of the files');
  assert.deepEqual(view.asks.map(({ terminal, paths }) => [terminal, paths]), [['parts-whole', [NOTES.path, PLAN.path]]]);
  assert.deepEqual([await view.send(), view.sends], [shown(), [FULL]]);
});

test('a video comes back as its chip, and a message of files alone, or one whose note main’s own words follow, shows no raw text', t => {
  const film = message({ text: 'watch', images: [picture('A')], clip: clip() });
  const noted = { text: `${message({ text: 'late', files: [NOTES] }).text}\n\n你不在场时的对话\n开发 对 测试：hi` };
  const view = sessionView(t, 'parts-kinds', [film, message({ files: [PLAN] }), noted]);
  assert.deepEqual(view.press('ArrowUp'), shown({ text: 'late', files: ['notes.txt'] }));
  assert.deepEqual(view.press('ArrowUp'), shown({ files: ['plan.pdf'] }), 'a message without words is walked to');
  assert.deepEqual(view.press('ArrowUp'), shown({ text: 'watch', pictures: [picture('A')], video: 'demo.mp4' }));
  assert.deepEqual(view.press('ArrowDown', 5), shown({ files: ['plan.pdf'] }));
});

test('sent beside a draft, the older message takes only its own parts, and the draft is in the box again whole', async t => {
  const id = 'parts-sent', view = sessionView(t, id, [{ text: 'bare' }, FULL]);
  drafts.writeBox(id, MINE); assert.deepEqual(view.draw(), MINE_SHOWN);
  const { box } = drafts.draftsOf(id);
  assert.deepEqual(view.press('ArrowUp'), WHOLE); assert.deepEqual(view.press('ArrowUp'), shown({ text: 'bare' }), 'nothing of the draft is shown with it');
  assert.deepEqual([await view.send(), view.sends], [MINE_SHOWN, [{ text: 'bare', images: [] }]]);
  assert.equal(drafts.draftsOf(id).box, box);
  view.press('ArrowUp'); view.press('ArrowUp'); view.press('ArrowDown', 4); assert.deepEqual(view.press('ArrowDown', 4), MINE_SHOWN);
});

test('an edit of the older message, or of any of its chips, makes it the draft and puts the former one whole on the unsent list', t => {
  const edits = { typed: [view => view.type('look!'), { text: 'look!' }], quote: [view => view.chips().quote.onRemove(), { quote: null }],
    file: [view => view.chips().files.onRemove(view.chips().files.files[0]), { files: ['plan.pdf'] }], picture: [view => view.chips().pictures.onRemove(0), { pictures: [] }] };
  for (const [name, [edit, change]] of Object.entries(edits)) {
    const id = `parts-edit-${name}`, view = sessionView(t, id, [FULL]);
    drafts.writeBox(id, MINE); view.draw(); view.press('ArrowUp'); edit(view);
    assert.deepEqual(view.draw(), { ...WHOLE, ...change }, name);
    const { box, unsent: [{ text, quote, images, files }, ...more] } = drafts.draftsOf(id);
    assert.deepEqual([{ text, quote, images, files }, more.length, box.text, view.sends], [MINE, 0, view.box.value, []], name);
  }
});

test('a file that is gone is left out and named in one line; the line goes with the message', async t => {
  const view = sessionView(t, 'parts-gone', [message({ files: [NOTES] }), FULL]), line = '找不到 notes.txt，没有带回。';
  view.press('ArrowUp'); await view.asks[0].answer([NOTES.path]);
  assert.deepEqual([view.draw(), view.notes()], [{ ...WHOLE, files: ['plan.pdf'] }, [line]]);
  view.type('look!'); assert.deepEqual([view.shown().files, view.notes()], [['plan.pdf'], [line]], 'edited it is the same message');
  await view.send(); assert.deepEqual([view.sends[0].text, view.notes()], [message({ text: 'look!', quote: QUOTE, files: [PLAN] }).text, []]);
});

test('an answer that comes late changes no other message’s chips, and leaves the gone file out of one already edited', async t => {
  const id = 'parts-late', view = sessionView(t, id, [message({ text: 'first', files: [NOTES] }), message({ text: 'second', files: [NOTES, PLAN] })]);
  drafts.writeBox(id, { files: [NOTES] }); view.draw();
  view.press('ArrowUp'); view.press('ArrowUp'); const first = view.shown();
  await view.asks[0].answer([NOTES.path]); assert.deepEqual([view.draw(), view.notes()], [first, []]);
  view.press('ArrowDown', 5); view.press('ArrowDown', 6);
  await view.asks[1].answer([NOTES.path]); assert.deepEqual([view.draw().files, view.notes()], [['notes.txt'], []], 'nor the draft’s');
  view.press('ArrowUp'); view.type('second!'); await view.asks.at(-1).answer([NOTES.path]);
  assert.deepEqual([view.draw().files, view.notes().length, drafts.draftsOf(id).unsent[0].files], [['plan.pdf'], 1, [NOTES]]);
});

test('pictures the record holds no more, or only as previews, are counted as missing and never sent', async t => {
  const view = sessionView(t, 'parts-missing', [{ text: 'some', images: [], imagesOmitted: true, missingImages: 3 }]), lost = '原来的 3 张图片没有保留，请重新附图';
  assert.deepEqual([view.press('ArrowUp'), view.notes()], [shown({ text: 'some' }), [lost]]);
  await view.send(); assert.deepEqual(view.sends, [{ text: 'some', images: [] }]);
  const { roomMessages, sentMessages } = real('src/features/native-session/native-entries.ts');
  const item = { kind: 'say', key: 'r', at: 1, speaker: { kind: 'owner' }, text: 'for you', to: ['qa'], deliveries: [], images: [picture('small')], imageCount: 2 };
  const [kept] = sentMessages([], [], { room: roomMessages([{ key: 'r', at: 1, node: React.createElement('div', { item }) }]) });
  assert.deepEqual(kept.whole, { text: 'for you', missing: 2 });
});
