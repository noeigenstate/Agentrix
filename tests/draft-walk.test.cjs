// A sent message ↑ brought back and sent while a member's mark is still checked: the unsent draft under it stays whole, also once the message went or was changed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const drafts = require('../src/features/native-session/draft-handoff.ts');
const model = require('../src/features/native-session/native-model.ts');
const { anotherConversation } = require('../src/shared/room-types.ts');
const mentions = require('../src/features/reading/room-mentions.ts');
const { withFiles } = require('../src/shared/message-files.ts');

const none = () => null, settle = async () => { for (let round = 0; round < 40; round++) await Promise.resolve(); };
const REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/, words = { t: text => text, currentLanguage: () => 'zh' }, icons = { '@phosphor-icons/react': new Proxy({}, { get: () => none }) };
const LEAD = { seat: 'orchestrator', name: '总指挥', running: [] }, QA = { seat: 'qa', name: '测试', running: [] }, TEAM = [LEAD, QA], PICTURE = 'data:image/png;base64,AAAA';

// bridge: what main answers to a command run from the box, with the real command actions; none, and the view has no commands.
function sessionView(t, terminalId, { room, useVoice = none, bridge, older = 'sent before', goneFiles } = {}) {
  const sends = [], view = { sends };
  const commands = { useComposerActions: () => ({ renewing: false, menu: null, panel: null, told: null, forget() {}, close() {} }) };
  const node = { value: '', selectionStart: 0, selectionEnd: 0, focus() {}, setSelectionRange(start, end) { node.selectionStart = start; node.selectionEnd = end; } };
  const parts = { ...mentions, MentionTargets: function MentionTargets() {}, turnOpen: () => false,
    latestResult: none, blocks: entries => entries, commandList: none, composerAria: () => ({}), leadMarked: (names, text) => text, missedWords: none,
    withQuote: (quote, text) => text, splitQuote: rest => ({ quote: null, rest }), opensRound: () => false, useVisibleTail: () => ({ earlier: 0, hasEarlier: false }),
    useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, toBottom() {}, holdPosition() {} }) };
  const send = async (...args) => { sends.push([args[3], args[4]?.length ?? 0]); return { ok: true, value: {} }; };
  stubGlobals(t, { document: { activeElement: null, getElementById: none, documentElement: { dataset: {}, lang: '' }, addEventListener() {} },
    window: Object.assign(new EventTarget(), { agentrix: { room, nativeSession: { send, goneFiles, ...bridge }, findFiles: async () => ({ ok: true, value: [] }) } }) }, () => harness.dispose());
  const real = rendererLoader({ ...icons, './i18n': words, './feed-parts': parts }, REAL), own = name => real(`src/features/native-session/${name}.ts`);
  const harness = hookHarness('src/features/native-session/NativeSessionView.tsx', { ...icons, './i18n': words, 'react-dom': { flushSync: run => { run(); view.draw(); } },
    './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (box, hints) => hints[0] }, './action-text': { actionText: none }, './feed-parts': parts,
    './ConversationFeed': { ConversationDecorations: { Provider() {} }, ConversationFeed() {},
      latestModel: none, useLeadSpeaker: () => ({ name: '总指挥', lead: '总指挥', members: ['总指挥', '测试'] }) },
    './voice-input': { dictateInto: () => none, useVoice, voiceBoxChanged() {} }, './VoiceButton': {}, './VoiceUndoBar': {}, './NativeRequestCard': {},
    './TaskLine': { TaskLine: ({ children }) => children }, './NewConversationAsk': {}, './NativePanel': {}, './NativeToast': {},
    './NativeCutOff': {}, './native-billing-link.ts': {}, './useNativeCommands.ts': { useNativeCommands: () => [] }, './mention-tokens': real('src/features/reading/mention-tokens.ts'),
    './useComposerActions.ts': commands, './panel-read.ts': { readPanel: none },
    './SwitchNotice': { asksChoice: () => false, asksMode: () => false }, './native-entries.ts': own('native-entries'), './native-notices.ts': own('native-notices'),
    './native-composer.ts': own('native-composer'), './native-pictures.ts': own('native-pictures'), './native-words': own('native-words') });
  for (const name of ['useCommandPalette', 'useComposerHistory', 'useMentions']) Object.assign(parts, harness.load(`src/features/reading/${name}.ts`));
  if (bridge) Object.assign(commands, harness.load('src/features/native-session/useComposerActions.ts'));
  const at = { provider: 'claude', transport: 'claude-sdk', projectId: 'p1', terminalId, runtimeSessionId: 'rs1', connectionEpoch: 'e' };
  const entry = { model: model.applyEvents(model.emptyModel(), [{ ...at, sequence: 1, type: 'session.state', payload: { state: 'idle', reason: null } },
    { ...at, sequence: 2, type: 'item.upsert', itemId: 'u1', payload: { kind: 'user-message', status: 'completed', content: { text: older } } }]).model };
  const handoff = { locked: false, incoming: null, offer() {}, take: none };
  view.draw = () => {
    view.all = elements(harness.render('NativeSession', { terminalId, projectId: 'p1', entry, handoff, autoFocus: false, onError() {}, onOpenLink() {} }).result);
    view.box = view.all.find(({ type }) => type === 'textarea').props; view.box.ref.current = node;
    return view.box.value;
  };
  view.type = value => { Object.assign(node, { value, selectionStart: value.length, selectionEnd: value.length }); view.box.onChange({ target: { value } }); view.draw(); };
  // Every press has its time: after, how long since the one before.
  let clock = 0;
  view.key = (key, after, held = {}) => view.box.onKeyDown({ key, nativeEvent: {}, currentTarget: node, timeStamp: clock += after, preventDefault() {}, ...held });
  view.press = (key, caret = node.selectionStart, after = 1000) => { node.setSelectionRange(caret, caret); view.key(key, after); view.draw(); };
  view.click = after => { view.all.find(({ props }) => props?.['aria-label'] === '发送').props.onClick({ timeStamp: clock += after }); view.draw(); };
  const brief = ({ text, images }) => [text, images.length];
  view.draft = () => brief(drafts.draftsOf(terminalId).box); view.unsent = () => drafts.draftsOf(terminalId).unsent.map(brief);
  view.draw();
  return view;
}

// A draft with a picture and a mark main has not answered for, the older message to the lead and a member over it and sent with Enter: answer is what main says of
// the team then.
async function waiting(t, id, files = []) {
  const reads = [], members = () => new Promise(resolve => reads.push(resolve)), gone = Promise.withResolvers();
  const room = { members, send: async (_project, _terminal, { messageId }) => ({ ok: true, value: { messageId, deliveries: [] } }) };
  const view = Object.assign(sessionView(t, id, { room, older: withFiles('@总指挥 @测试 sent before', files), goneFiles: () => gone.promise }), { gone });
  view.type('@'); reads.shift()({ ok: true, value: TEAM }); await settle();
  drafts.writeBox(id, { text: 'my draft', images: [PICTURE] }); view.draw();
  window.dispatchEvent(new CustomEvent('agentrix:room-mention', { detail: { projectId: 'p1', seat: LEAD.seat, action: 'add' } })); await settle(); view.draw();
  view.press('ArrowUp', 0); view.press('Enter'); await settle();
  assert.deepEqual([view.sends, view.draw(), view.draft()], [[], 'sent before', ['my draft', 1]], 'it waits, over the draft');
  view.answer = async (result = { ok: true, value: TEAM }) => { reads.pop()(result); await settle(); view.draw(); };
  view.answerNewest = async (value = [LEAD]) => { reads.pop()({ ok: true, value }); await settle(); view.draw(); };
  return view;
}

test('a check that refuses the member or fails sends nothing, and ↓ brings the draft back whole', async t => {
  for (const [id, result] of [['walk-refused', { ok: true, value: [LEAD] }], ['walk-failed', { ok: false, error: 'offline' }]]) {
    const view = await waiting(t, id);
    await view.answer(result);
    assert.deepEqual([view.sends, view.draw(), view.draft()], [[], 'sent before', ['my draft', 1]], id);
    view.press('ArrowDown', 'sent before'.length);
    assert.deepEqual([view.draw(), view.draft()], ['my draft', ['my draft', 1]], id);
  }
});

test('↓ during the wait cancels the sending, also when ↑ brings the same message again', async t => {
  for (const again of [false, true]) {
    const view = await waiting(t, `walk-down-${again}`);
    view.press('ArrowDown', 'sent before'.length);
    if (again) view.press('ArrowUp', 0);
    await view.answer();
    assert.deepEqual([view.sends, view.draw(), view.draft()], [[], again ? 'sent before' : 'my draft', ['my draft', 1]]);
  }
});

test('typing during the wait cancels the sending, also when the words are the same again', async t => {
  const view = await waiting(t, 'walk-typed');
  view.type('sent before!'); view.type('sent before');
  await view.answer();
  assert.deepEqual([view.sends, view.draft(), view.unsent()], [[], ['sent before', 0], [['my draft', 1]]], 'it is the draft now, and the former one waits whole');
  view.press('Enter'); await settle();
  assert.deepEqual([view.sends, view.unsent()], [[['sent before', 0]], [['my draft', 1]]], 'the next Enter sends it alone');
});

test('a message main bears out goes once, with its own parts alone, however often Enter was pressed, and the draft is in the box again', async t => {
  const view = await waiting(t, 'walk-sent');
  view.press('Enter'); await view.answer(); view.press('Enter', 0, 200); await settle();
  assert.deepEqual([view.sends, view.draw(), view.draft(), view.unsent()], [[['sent before', 0]], 'my draft', ['my draft', 1], []]);
});

test('the second Enter of a double press on the older message never sends the draft that is in the box again; a later one does', async t => {
  const id = 'walk-double', view = sessionView(t, id);
  drafts.writeBox(id, { text: 'my draft', images: [PICTURE] }); view.draw();
  view.press('ArrowUp', 0); view.press('Enter'); view.press('Enter', 0, 200); await settle();
  assert.deepEqual([view.sends, view.draft()], [[['sent before', 0]], ['my draft', 1]]);
  for (const after of [120, 400, 400]) { view.press('Enter', 0, after); await settle(); }
  assert.deepEqual([view.sends.length, view.draft()], [1, ['my draft', 1]], 'nor any further press of the same row');
  view.press('ArrowUp', 0, 100); view.press('Enter', 0, 100); await settle(); assert.equal(view.sends.length, 2, 'another message ↑ brought is no second press');
  view.press('Enter', 0, 501); await settle(); assert.deepEqual([view.sends.at(-1), view.draft()], [['my draft', 1], ['', 0]]);
});

test('a file of it found gone during the wait cancels the sending: the owner sees first what is left', async t => {
  const view = await waiting(t, 'walk-gone', [{ name: 'a.txt', size: 1, path: '/a.txt' }]);
  view.gone.resolve({ ok: true, value: ['/a.txt'] }); await settle(); view.draw();
  await view.answer();
  assert.deepEqual([view.sends, view.draw(), view.draft()], [[], 'sent before', ['my draft', 1]]);
  view.press('Enter'); await settle();
  assert.deepEqual([view.sends, view.draw()], [[['sent before', 0]], 'my draft']);
});

test('a box follows only whether it is the one being dictated into', t => {
  let recording = null;
  const read = [], useVoice = (select = voice => voice) => { read.push(select({ recording })); return read.at(-1); };
  const listener = sessionView(t, 'walk-voice', { useVoice }).all.find(({ type }) => type?.name === 'DictationStart');
  assert.equal(typeof listener.type, 'function');
  for (recording of [null, 'another', 'walk-voice', null]) listener.type({ ...listener.props, onStart() {} });
  assert.deepEqual(read, [false, false, true, false]);
});

// Main's side of the commands: each call is kept, and refused when it fails.
function commandsOf(fails) {
  const ran = [], call = name => async (...args) => { ran.push([name, args[3] ?? '']); return fails ? { ok: false, error: 'offline' } : { ok: true, value: {} }; };
  return { ran, bridge: { onEvent: () => none, snapshot: () => new Promise(none), send: call('send'), shell: call('shell'), newConversation: call('new') } };
}
const COMMANDS = [['/status', ['send', '/status']], ['!echo hi', ['shell', 'echo hi']], ['/clear', ['new', '']]];

test('Enter twice on a command runs it once and leaves the picture in the draft', async t => {
  for (const [command, call] of COMMANDS) for (const drawn of [false, true]) {
    const { ran, bridge } = commandsOf(false), id = `walk-twice-${command}-${drawn}`, view = sessionView(t, id, { bridge });
    drafts.writeBox(id, { images: [PICTURE] }); view.draw(); view.type(command);
    view.key('Enter', 1000); if (drawn) view.draw(); view.key('Enter', 200); await settle(); view.draw();
    assert.deepEqual([ran, view.draft()], [[call], ['', 1]], id);
    if (command !== '/status') continue;
    view.press('Enter'); await settle();
    assert.deepEqual([ran.length, view.draft()], [2, ['', 0]], 'the picture alone still goes at a press of its own');
  }
});

test('a held Enter runs a command once', async t => {
  const { ran, bridge } = commandsOf(false), view = sessionView(t, 'walk-held', { bridge });
  drafts.writeBox('walk-held', { images: [PICTURE] }); view.draw(); view.type('/status'); view.press('Enter');
  for (let count = 0; count < 3; count++) { view.key('Enter', 400, { repeat: true }); view.draw(); }
  assert.deepEqual([ran.length, view.draft()], [1, ['', 1]]);
});

test('only a press within half a second of the one that ran the command is its second: a later one sends at once, by Enter and by the button', async t => {
  for (const [by, press] of [['enter', (view, after) => view.press('Enter', 0, after)], ['button', (view, after) => view.click(after)]]) for (const after of [500, 501]) {
    const { ran, bridge } = commandsOf(false), id = `walk-late-${by}-${after}`, view = sessionView(t, id, { bridge });
    drafts.writeBox(id, { images: [PICTURE] }); view.draw(); view.type('/status');
    press(view, 1000); await settle(); view.draw(); press(view, after); await settle();
    assert.deepEqual([ran.length, view.draft()], after > 500 ? [2, ['', 0]] : [1, ['', 1]], id);
  }
});

test('a command ↑ brought runs over the unsent draft and leaves it whole, also when it fails', async t => {
  for (const [older, call] of COMMANDS) for (const fails of [false, true]) {
    const { ran, bridge } = commandsOf(fails), id = `walk-command-${older}-${fails}`, view = sessionView(t, id, { bridge, older });
    drafts.writeBox(id, { text: 'my draft', images: [PICTURE], targets: [{ ...LEAD, lead: true }] }); view.draw();
    const { box } = drafts.draftsOf(id);
    view.press('ArrowUp', 0); assert.equal(view.draw(), older);
    view.press('Enter'); view.press('Enter', 0, 200); await settle();
    assert.deepEqual([ran, view.draw()], [[call], 'my draft'], id);
    assert.deepEqual(drafts.draftsOf(id).box, box, id);
  }
});

test('taking a mark off the older message during the wait cancels the sending and makes it the draft; one of the draft under it has no part in it', async t => {
  for (const value of [TEAM, [LEAD]]) {
    const id = `walk-unmarked-${value.length}`, view = await waiting(t, id);
    view.all.find(({ type }) => type?.name === 'MentionTargets').props.onRemove('qa'); view.draw();
    await view.answer({ ok: true, value });
    assert.deepEqual([view.sends, view.draft(), view.unsent()], [[], ['sent before', 0], [['my draft', 1]]], id);
  }
  const id = 'walk-unmarked-draft', view = await waiting(t, id);
  drafts.writeBox(id, { targets: [] }); view.draw();
  await view.answer();
  assert.deepEqual([view.sends, view.draft()], [[['sent before', 0]], ['my draft', 1]]);
});

test('a check that never answers is settled by a newer read of the team', async t => {
  const view = await waiting(t, 'walk-hangs');
  view.press('ArrowDown', 'sent before'.length); view.type('@');
  await view.answerNewest();
  view.type('my draft'); view.press('Enter'); await settle();
  assert.deepEqual([view.sends, view.draft()], [[['my draft', 1]], ['', 0]]);
});

test('a read of the team in a new conversation answers no mark of the one before: nothing goes with it unconfirmed', async t => {
  const id = 'walk-left', view = await waiting(t, id);
  view.press('ArrowDown', 'sent before'.length); anotherConversation(id); view.draw(); view.type('@');
  await view.answerNewest([]);
  view.type('my draft'); view.press('Enter'); await settle();
  assert.deepEqual([view.sends, view.draft()], [[], ['my draft', 1]]);
});
