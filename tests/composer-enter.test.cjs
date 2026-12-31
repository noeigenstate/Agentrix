// Enter does what was typed: the message box on its real "/" list, "@" list and history, over a main that answers with files and commands.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const model = require('../src/features/native-session/native-model.ts');

const none = () => null, settle = async () => { for (let round = 0; round < 40; round++) await Promise.resolve(); };
const REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/, words = { t: text => text, currentLanguage: () => 'zh' }, icons = { '@phosphor-icons/react': new Proxy({}, { get: () => none }) };
const FILES = ['src/app.ts', 'src/v1/config-8.ts'].map(path => ({ path, kind: 'file' }));
const command = (name, source = 'project') => ({ name, description: name, source });
const COMMANDS = [command('/clear', 'builtin'), command('/doctor', 'builtin'), command('/new-component'), command('/status-report'), command('/cost-model'), command('/model-card'), command('/doctor-notes')];

function messageBox(t, terminalId, { sent = [], agent = 'claude' } = {}) {
  const sends = [], ran = [], node = { value: '', selectionStart: 0, selectionEnd: 0, focus() {}, setSelectionRange(start, end) { node.selectionStart = start; node.selectionEnd = end; } };
  const parts = { turnOpen: () => false, latestResult: none, blocks: entries => entries, commandList: none, composerAria: () => ({}), leadMarked: (names, text) => text, missedWords: none,
    withQuote: (quote, text) => text, splitQuote: rest => ({ quote: null, rest }), opensRound: () => false, useVisibleTail: () => ({ earlier: 0, hasEarlier: false }),
    useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, toBottom() {}, holdPosition() {} }) };
  const findFiles = async (_project, query) => ({ ok: true, value: FILES.filter(({ path }) => path.includes(query)) });
  stubGlobals(t, { document: { activeElement: null, getElementById: none, documentElement: { dataset: {}, lang: '' }, addEventListener() {} },
    window: Object.assign(new EventTarget(), { agentrix: { nativeSession: { send: async (...args) => { sends.push(args[3]); return { ok: true, value: {} }; } }, findFiles } }) }, () => harness.dispose());
  const real = rendererLoader({ ...icons, './i18n': words, './feed-parts': parts }, REAL), own = name => real(`src/features/native-session/${name}.ts`);
  const harness = hookHarness('src/features/native-session/NativeSessionView.tsx', { ...icons, './i18n': words, 'react-dom': { flushSync: run => { run(); draw(); } },
    './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (box, hints) => hints[0] }, './action-text': { actionText: none }, './feed-parts': parts,
    './ConversationFeed': { ConversationDecorations: { Provider() {} }, ConversationFeed() {}, latestModel: none, useLeadSpeaker: () => ({ name: '总指挥', members: [] }) },
    './voice-input': { dictateInto: () => none, useVoice: none, voiceBoxChanged() {} }, './VoiceButton': {}, './VoiceUndoBar': {}, './NativeRequestCard': {},
    './TaskLine': { TaskLine: ({ children }) => children }, './NewConversationAsk': {}, './NativePanel': {}, './NativeToast': {}, './NativeCutOff': {}, './native-billing-link.ts': {},
    './useNativeCommands.ts': { useNativeCommands: () => COMMANDS }, './mention-tokens': real('src/features/reading/mention-tokens.ts'), './panel-read.ts': { readPanel: none },
    './useComposerActions.ts': { useComposerActions: () => ({ renewing: false, menu: null, panel: null, told: null, forget() {}, close() {}, run: async action => { ran.push(action.command ?? action.kind); } }) },
    './SwitchNotice': { asksChoice: () => false, asksMode: () => false },
    ...Object.fromEntries(['native-entries', 'native-notices', 'native-composer', 'native-pictures'].map(name => [`./${name}.ts`, own(name)])), './native-words': own('native-words') });
  for (const name of ['useCommandPalette', 'useComposerHistory', 'useMentions']) Object.assign(parts, harness.load(`src/features/reading/${name}.ts`));
  const at = { provider: agent, transport: 'claude-sdk', projectId: 'p1', terminalId, runtimeSessionId: 'rs1', connectionEpoch: 'e' };
  const entry = { model: model.applyEvents(model.emptyModel(), [{ ...at, sequence: 1, type: 'session.state', payload: { state: 'idle', reason: null } },
    ...sent.map((text, index) => ({ ...at, sequence: index + 2, type: 'item.upsert', itemId: `u${index}`, payload: { kind: 'user-message', status: 'completed', content: { text } } }))]).model };
  const handoff = { locked: false, incoming: null, offer() {}, take: none };
  let box;
  const draw = () => {
    box = elements(harness.render('NativeSession', { terminalId, projectId: 'p1', entry, handoff, autoFocus: false, onError() {}, onOpenLink() {} }).result).find(({ type }) => type === 'textarea').props;
    box.ref.current = node;
    return box.value;
  };
  draw();
  // toEnd: what a text box does itself at the first ↓ in its only line.
  return { sends, ran, value: () => draw(), toEnd: () => node.setSelectionRange(box.value.length, box.value.length),
    async type(value) { Object.assign(node, { value, selectionStart: value.length, selectionEnd: value.length }); box.onChange({ target: { value } }); draw(); await settle(); draw(); },
    async press(key) { box.onKeyDown({ key, nativeEvent: {}, currentTarget: node, timeStamp: 0, preventDefault() {} }); draw(); await settle(); return draw(); } };
}

test('Enter sends the words typed: a package version, an address, an "@" no file answers to; an "@" after a space still picks its file', async t => {
  const box = messageBox(t, 'enter-words');
  for (const typed of ['install react@18', 'mail bob@example.com', 'ask @nobody']) { await box.type(typed); await box.press('Enter'); }
  assert.deepEqual([box.sends, box.value()], [['install react@18', 'mail bob@example.com', 'ask @nobody'], '']);
  await box.type('check @app');
  assert.deepEqual([await box.press('Enter'), box.sends.length], ['check @src/app.ts ', 3]);
});

test('a built-in command typed in full runs at Enter beside longer project commands; Tab and a row chosen with the arrows complete', async t => {
  const box = messageBox(t, 'enter-commands');
  for (const typed of ['/new', '/status', '/cost', '/model']) { await box.type(typed); await box.press('Enter'); }
  assert.deepEqual([box.ran, box.sends], [['new', 'status', 'cost', 'routing'], []]);
  await box.type('/doctor'); await box.press('Enter');
  assert.deepEqual(box.sends, ['/doctor'], 'one the list does not show is still the command typed');
  await box.type('/new'); assert.equal(await box.press('Tab'), '/new-component ');
  await box.type('/new'); await box.press('ArrowDown'); assert.equal(await box.press('Enter'), '/new-component ');
  await box.type('/stat'); assert.equal(await box.press('Enter'), '/status-report ', 'a part of a name is completed');
  assert.equal(box.ran.length, 4);
});

test('a message ↑ or ↓ brings back opens no "@" list, so the arrows go on through the history; typing opens it', async t => {
  const box = messageBox(t, 'enter-history', { sent: ['first', 'check @src/app.ts', 'third'] });
  const walked = [];
  for (const key of ['ArrowUp', 'ArrowUp', 'ArrowUp']) walked.push(await box.press(key));
  box.toEnd();
  for (const key of ['ArrowDown', 'ArrowDown', 'ArrowDown']) walked.push(await box.press(key));
  assert.deepEqual(walked, ['third', 'check @src/app.ts', 'first', 'check @src/app.ts', 'third', '']);
  await box.press('ArrowUp'); await box.press('ArrowUp'); await box.type('check @src/app');
  assert.equal(await box.press('Enter'), 'check @src/app.ts ');
});
