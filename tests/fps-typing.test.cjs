// Typing in a long conversation: a key draws the message box alone, and what is done with the words (sending, ↑, main's copy) has those typed since the view was drawn.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const drafts = require('../src/features/native-session/draft-handoff.ts');
const model = require('../src/features/native-session/native-model.ts');

const none = () => null, settle = async () => { for (let round = 0; round < 40; round++) await Promise.resolve(); };
const REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/, words = { t: text => text, currentLanguage: () => 'zh' }, icons = { '@phosphor-icons/react': new Proxy({}, { get: () => none }) };

// The session's view, drawn only when it asks for it: told counts how often a change of the drafts did. The box's props stay those of the last drawing.
function sessionView(t, terminalId, room) {
  const sends = [], pictures = [], offers = [], voice = [], parts = { turnOpen: () => false, latestResult: none, blocks: entries => entries, commandList: none, composerAria: () => ({}),
    leadMarked: (names, text) => text, missedWords: none, withQuote: (quote, text) => text, splitQuote: rest => ({ quote: null, rest }), opensRound: () => false,
    useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, toBottom() {}, holdPosition() {} }), useVisibleTail: () => ({ earlier: 0, hasEarlier: false }) };
  const feed = { ConversationDecorations: { Provider() {} }, ConversationFeed() {}, latestModel: none, useLeadSpeaker: () => ({ name: '总指挥', members: [] }) };
  stubGlobals(t, { document: { activeElement: null, getElementById: none, documentElement: { dataset: {}, lang: '' }, addEventListener() {} }, window: Object.assign(new EventTarget(), {
    agentrix: { room, nativeSession: { send: async (...args) => { sends.push(args[3]); pictures.push(args[4]?.length ?? 0); return { ok: true, value: {} }; } }, findFiles: async () => ({ ok: true, value: [] }) } }) }, () => harness.dispose());
  const real = rendererLoader({ ...icons, './i18n': words, './feed-parts': parts }, REAL), view = { told: 0, flushes: 0, sends, pictures, offers, voice };
  let listening = false;
  const store = (subscribe, snapshot) => {
    if (subscribe === drafts.watchDrafts && !listening) {
      listening = true; let seen = snapshot();
      subscribe(() => { const now = snapshot(); if (now !== seen) view.told++; seen = now; });
    }
    return snapshot();
  };
  const harness = hookHarness('src/features/native-session/NativeSessionView.tsx', { ...icons, './i18n': words, 'react-dom': { flushSync: run => { view.flushes++; run(); view.draw(); } },
    './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (box, hints) => hints[0] }, './action-text': { actionText: none },
    './ConversationFeed': feed, './feed-parts': parts,
    './voice-input': { dictateInto: () => none, useVoice: () => ({}), voiceBoxChanged: (id, value) => { voice.push(value); } }, './VoiceButton': {}, './VoiceUndoBar': {}, './NativeRequestCard': {},
    './TaskLine': { TaskLine: ({ children }) => children }, './NewConversationAsk': {}, './NativePanel': {}, './NativeToast': {}, './NativeCutOff': {}, './native-billing-link.ts': {}, './useNativeCommands.ts': { useNativeCommands: () => [] },
    './mention-tokens': real('src/features/reading/mention-tokens.ts'),
    './useComposerActions.ts': { useComposerActions: () => ({ renewing: false, menu: null, panel: null, told: null, forget() {}, close() {} }) },
    './SwitchNotice': { asksChoice: () => false, asksMode: () => false },
    ...Object.fromEntries(['native-entries.ts', 'native-notices.ts', 'native-composer.ts', 'native-pictures.ts', 'native-words'].map(name =>
      [`./${name}`, real(`src/features/native-session/${name.replace(/(\.ts)?$/, '.ts')}`)])) }, { useSyncExternalStore: store });
  const reading = file => harness.load(`src/features/reading/${file}.ts`);
  Object.assign(parts, { isCommandDraft: reading('useCommandPalette').isCommandDraft, useCommandPalette: reading('useCommandPalette').useCommandPalette,
    useComposerHistory: reading('useComposerHistory').useComposerHistory, useMentions: reading('useMentions').useMentions });
  const at = { provider: 'claude', transport: 'claude-sdk', projectId: 'p1', terminalId, runtimeSessionId: 'rs1', connectionEpoch: 'e' };
  const entry = { model: model.applyEvents(model.emptyModel(), [{ ...at, sequence: 1, type: 'session.state', payload: { state: 'idle', reason: null } },
    { ...at, sequence: 2, type: 'item.upsert', itemId: 'u1', payload: { kind: 'user-message', status: 'completed', content: { text: 'sent before' } } }]).model };
  const handoff = { locked: false, incoming: null, offer: draft => offers.push(draft.text), take: none };
  const node = { value: '', selectionStart: 0, selectionEnd: 0, focus() {}, setSelectionRange(start, end) { node.selectionStart = start; node.selectionEnd = end; } };
  view.draw = () => {
    const all = elements(harness.render('NativeSession', { terminalId, projectId: 'p1', entry, handoff, autoFocus: false, onError() {}, onOpenLink() {} }).result);
    view.box = all.find(({ type }) => type === 'textarea').props; view.words = all.find(({ props }) => props.onTyped)?.props; view.box.ref.current = node;
    return view.box;
  };
  view.type = value => { Object.assign(node, { value, selectionStart: value.length, selectionEnd: value.length }); view.box.onChange({ target: { value } }); view.box.onSelect(); };
  view.press = (key, nativeEvent = {}) => view.box.onKeyDown({ key, nativeEvent, currentTarget: node, preventDefault() {} });
  view.node = node; view.draw();
  return view;
}

test('a key of ordinary words asks for no drawing of the view; the first and the last, a list’s sign and what is not typed do', t => {
  const view = sessionView(t, 'typing-1'), asks = (...values) => { const before = view.told; for (const value of values) view.type(value); return view.told - before; };
  asks('x', '');
  assert.equal(asks('你'), 1, 'the send button hears that there are words');
  assert.equal(asks('你好', '你好，', '你好，看 a/b 吗!'), 0);
  assert.equal(asks('你好 @'), 1, 'the @ list opens'); assert.equal(asks('你好 @s'), 1); assert.equal(asks('你好'), 1, 'and closes');
  assert.equal(asks('/'), 1); assert.equal(asks('/s'), 1); assert.equal(asks('!'), 1); assert.equal(asks('ab'), 1);
  assert.equal(asks('  '), 1, 'nothing to send is told'); assert.equal(asks('abc'), 1);
  const before = view.told;
  drafts.writeBox('typing-1', { text: 'abc dictated' });
  assert.equal(view.told - before, 1, 'the view puts the caret after words it did not see typed');
});

test('Enter sends the words typed since the view was drawn, once, and nothing while composing; main’s copy and the dictation’s offer hear them too', async t => {
  const view = sessionView(t, 'typing-2');
  view.type('排'); view.draw(); view.type('排查'); view.type('排查掉帧');
  view.words.onTyped('排查掉帧');
  assert.deepEqual([view.offers.at(-1), view.voice.at(-1)], ['排查掉帧', '排查掉帧']);
  view.press('Enter', { isComposing: true }); await settle();
  assert.deepEqual([view.sends, drafts.draftsOf('typing-2').box.text], [[], '排查掉帧']);
  view.press('Enter'); view.press('Enter'); await settle();
  assert.deepEqual([view.sends, drafts.draftsOf('typing-2').box.text, view.draw().value], [['排查掉帧'], '', '']);
});

test('↑ keeps the words typed since the view was drawn, and ↓ brings them back with the caret at their end', t => {
  const view = sessionView(t, 'typing-3');
  view.type('a'); view.draw(); view.type('a longer draft');
  view.node.setSelectionRange(0, 0); view.press('ArrowUp');
  assert.equal(view.draw().value, 'sent before');
  view.node.setSelectionRange(11, 11); view.press('ArrowDown');
  assert.deepEqual([view.draw().value, view.node.selectionStart], ['a longer draft', 14]);
});

test('↑ draws the words typed since only where the walk through sent messages begins: not while composing, inside the text, with a key held or on a selection', t => {
  const view = sessionView(t, 'typing-5');
  view.type('a'); view.draw(); view.type('a\nsecond line');
  const up = (start, end = start, native = {}, held = {}) => {
    view.node.setSelectionRange(start, end);
    view.box.onKeyDown({ key: 'ArrowUp', nativeEvent: native, currentTarget: view.node, preventDefault() {}, ...held });
    return view.flushes;
  };
  assert.deepEqual([up(0, 0, { isComposing: true }), up(13), up(2), up(0, 1), up(0, 0, {}, { shiftKey: true }), up(0, 0, {}, { ctrlKey: true })], [0, 0, 0, 0, 0, 0]);
  assert.deepEqual([up(0), view.draw().value], [1, 'sent before']);
});

test('Enter pressed again before the next drawing sends nothing more: neither a message ↑ brought nor an empty one after a picture', async t => {
  const walked = sessionView(t, 'typing-6');
  walked.press('ArrowUp'); walked.draw(); walked.press('Enter'); walked.press('Enter'); await settle(); walked.press('Enter'); await settle();
  assert.deepEqual([walked.sends, walked.draw().value], [['sent before'], '']);
  const picture = sessionView(t, 'typing-7');
  drafts.writeBox('typing-7', { text: 'look', images: ['data:image/png;base64,AAAA'] }); picture.draw();
  picture.press('Enter'); picture.press('Enter'); await settle(); picture.press('Enter'); await settle();
  assert.deepEqual([picture.sends, picture.pictures], [['look'], [1]]);
});

test('a draft with a mark and a picture stays whole beside an older message sent again, and a waiting send does not go once ↑ put other words into the box', async t => {
  const reads = [], lead = { seat: 'orchestrator', name: '总指挥' }, team = { ok: true, value: [lead] };
  const room = { send: none, members: () => new Promise(answer => reads.push(() => answer(team))) };
  const marked = async id => {
    const view = sessionView(t, id, room);
    // The team is known first; the mark then waits for the next read of it.
    view.type('@'); view.draw(); reads.shift()(); await settle();
    drafts.writeBox(id, { text: '', images: ['data:image/png;base64,AAAA'] }); view.draw();
    window.dispatchEvent(new CustomEvent('agentrix:room-mention', { detail: { projectId: 'p1', seat: lead.seat, action: 'add' } })); await settle();
    assert.equal(drafts.draftsOf(id).box.targets.length, 1); view.draw(); view.node.setSelectionRange(0, 0);
    return view;
  };
  const once = await marked('typing-8');
  once.press('ArrowUp'); once.draw(); once.press('Enter'); await settle();
  assert.deepEqual(once.sends, ['sent before'], 'the older message has no mark to wait for');
  reads.shift()(); await settle(); once.press('Enter'); await settle();
  assert.deepEqual([once.sends, once.pictures], [['sent before', ''], [0, 1]], 'the draft goes after it, with its own picture');
  const other = await marked('typing-9');
  other.type('mine'); other.draw(); other.press('Enter'); other.node.setSelectionRange(0, 0); other.press('ArrowUp');
  reads.shift()(); await settle();
  assert.deepEqual([other.sends, other.draw().value, drafts.draftsOf('typing-9').box.text], [[], 'sent before', 'mine']);
});

test('the box writes only words it does not hold, never through its text node, and tells of those the view has not drawn', t => {
  const id = 'typing-4', harness = hookHarness('src/features/native-session/composer-text.ts'), heard = [], writes = [];
  t.after(() => harness.dispose());
  let held = '';
  const input = { current: { get value() { return held; }, set value(text) { held = text; writes.push(text); } } };
  const draw = (drawn, walked = null) => harness.render('BoxWords', { terminalId: id, walked, input, onTyped: text => heard.push(text),
    children: React.createElement('textarea', { value: drawn, rows: 1 }) }).result.props;
  drafts.writeBox(id, { text: 'kept' });
  const props = draw('kept');
  assert.deepEqual([props.value, props.defaultValue, props.rows, writes, heard], [undefined, '', 1, ['kept'], []]);
  held = 'kept 拼'; drafts.writeBox(id, { text: held }); draw('kept');
  assert.deepEqual([writes, heard], [['kept'], ['kept 拼']], 'words being composed are not written over');
  draw('sent before', 'sent before'); draw('kept 拼'); drafts.emptyBox(id); draw('');
  assert.deepEqual([writes, heard.length], [['kept', 'sent before', 'kept 拼', ''], 1]);
});

test('words deleted back to those the view drew last are told too, and no words twice', t => {
  const id = 'typing-10', harness = hookHarness('src/features/native-session/composer-text.ts'), heard = [], input = { current: { value: '' } };
  t.after(() => harness.dispose());
  const draw = (drawn, text) => { drafts.writeBox(id, { text }); harness.render('BoxWords', { terminalId: id, walked: null, input, onTyped: words => heard.push(words),
    children: React.createElement('textarea', { value: drawn }) }); };
  draw('a', 'a'); draw('a', 'ab'); draw('a', 'ab'); draw('a', 'a'); draw('a', 'a');
  assert.deepEqual(heard, ['ab', 'a']);
  draw('a', 'ab'); draw('ab', 'ab'); draw('abc', 'abc'); draw('abc', 'ab');
  assert.deepEqual(heard, ['ab', 'a', 'ab', 'ab'], 'the view tells of what it draws itself');
});

test('a box that grows with its words measures no hint; another width, hint or text size does', t => {
  const log = { styles: 0 }, seen = [], node = { value: '', clientWidth: 400, clientHeight: 32, parentElement: null };
  let view;
  stubGlobals(t, { document: { createElement: () => ({ getContext: () => ({ measureText: text => ({ width: text.length * 10 }) }) }) },
    ResizeObserver: class { constructor(report) { seen.push(report); } observe() {} disconnect() {} },
    getComputedStyle: () => { log.styles++; return { font: '14px sans', paddingLeft: '0', paddingRight: '0' }; } }, () => view?.dispose());
  view = hookHarness('src/shared/useFittingHint.ts');
  const box = { current: node }, draw = hints => view.render('useFittingHint', box, hints).result;
  const report = change => { Object.assign(node, change); const before = log.styles; seen.at(-1)(); return log.styles - before; };
  draw(['a long hint', 'short']);
  assert.equal(report({}), 1);
  assert.deepEqual([report({ value: 'a\nb', clientHeight: 56 }), report({ value: 'a\nb\nc', clientHeight: 80 }), report({ value: '', clientHeight: 32 })], [0, 0, 0]);
  assert.equal(report({ clientWidth: 60 }), 1); assert.equal(draw(['a long hint', 'short']), 'short');
  assert.equal(report({ clientHeight: 40 }), 1, 'a larger text size');
  draw(['another hint', 'short']);
  assert.equal(report({}), 1, 'another language');
});
