// What the window says of a released conversation that cannot start again, and where the note of another model, depth or speed stands.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { applyEvents, emptyModel } = require('../src/features/native-session/native-model.ts');

const none = () => null, settle = async () => { for (let round = 0; round < 40; round++) await Promise.resolve(); };
const REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/, icons = { '@phosphor-icons/react': new Proxy({}, { get: () => none }) };
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match), words = { t: fill, currentLanguage: () => 'zh' };
const WHY = 'Claude Code 启动后退出（退出码 1），尚未发送消息。', failed = (code = 'sdk_startup_failed', message = WHY) => ['error', { code, message, retryable: true, willRetry: false, stage: 'startup' }];
const ROUND = [['turn.started', {}], ['item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'done' } }, 'a1'], ['turn.completed', { status: 'completed' }]];
const routed = (reason, runs) => ['routing.updated', { declared: { model: 'opus', effort: 'high', fast: false }, effective: runs, observed: {}, reason }];

// A card's session on the real model, words and drafts; the reading view's parts are stood in and main is a fake bridge.
function card(t, terminalId, answer) {
  const parts = { turnOpen: () => false, latestResult: () => ({ kind: 'answer', answered: true, request: '' }), blocks: entries => entries, commandList: none,
    composerAria: () => ({}), isCommandDraft: () => false,
    leadMarked: (names, text) => text, memberLabel: target => target.name, withQuote: (quote, text) => text, splitQuote: rest => ({ quote: null, rest }), opensRound: () => false,
    useCommandPalette: () => ({ open: false, keys: () => false, dismiss() {} }), useComposerHistory: () => ({ keys: () => false, forget() {}, recalled: () => false }),
    useMentions: () => ({ keys: () => false, trackCaret() {}, focused() {} }),
    useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, toBottom() {}, holdPosition() {}, following: () => true }),
    useVisibleTail: () => ({ earlier: 0, hasEarlier: false }) };
  const feed = { ConversationDecorations: { Provider() {} }, ConversationFeed() {}, latestModel: none, useLeadSpeaker: () => ({ name: '总指挥', members: [] }) }, warmed = [];
  stubGlobals(t, { document: { activeElement: null, getElementById: none, documentElement: { dataset: {}, lang: '' },
    addEventListener() {}, removeEventListener() {} }, window: Object.assign(new EventTarget(), { agentrix: { native: { warm: id => warmed.push(id) }, nativeSession: { send: async () => answer() } } }) }, () => harness.dispose());
  const real = rendererLoader({ ...icons, './i18n': words, './feed-parts': parts }, REAL), NativeToast = function NativeToast() {};
  parts.missedWords = missed => missed.map(({ name, reason }) => `${name} 未送达${reason ? `：${reason}` : ''}`).join('；');
  const harness = hookHarness('src/features/native-session/NativeSessionView.tsx', { ...icons, './i18n': words,
    './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (box, hints) => hints[0] },
    './action-text': { actionText: none }, './ConversationFeed': feed, './feed-parts': parts, './voice-input': { dictateInto: () => none, useVoice: () => ({}), voiceBoxChanged() {} },
    './VoiceButton': {}, './VoiceUndoBar': {}, './NativeRequestCard': {},
    './TaskLine': { TaskLine: ({ children }) => children }, './NewConversationAsk': {}, './NativePanel': {}, './NativeToast': { NativeToast, fastFallbackText: String },
    './NativeCutOff': {}, './native-billing-link.ts': {},
    './useNativeCommands.ts': { useNativeCommands: () => [] },
    './useComposerActions.ts': { useComposerActions: () => ({ renewing: false, menu: null, panel: null, told: null, forget() {}, close() {} }) },
    './SwitchNotice': { asksChoice: () => false, asksMode: () => false },
    ...Object.fromEntries(['native-entries.ts', 'native-notices.ts', 'native-composer.ts', 'native-pictures.ts', 'native-words'].map(name =>
      [`./${name}`, real(`src/features/native-session/${name.replace(/(\.ts)?$/, '.ts')}`)])) });
  let sequence = 0, model = emptyModel();
  const log = [], at = { provider: 'claude', transport: 'claude-sdk', projectId: 'p1', terminalId, runtimeSessionId: terminalId, connectionEpoch: 'e', receivedAtMs: 1 };
  const view = { warmed, NativeToast, nodes: () => elements(harness.render('NativeSession', { terminalId, projectId: 'p1', entry: { model },
    handoff: { locked: false, incoming: null, offer() {}, take: none }, autoFocus: false, onError() {}, onOpenLink() {} }).result) };
  view.hear = (...events) => { const heard = events.map(([type, payload, itemId = null]) => ({ ...at, sequence: ++sequence, type, payload, itemId })); log.push(...heard);
    model = applyEvents(model, heard).model; view.nodes(); };
  view.readAgain = () => { model = applyEvents(emptyModel(), structuredClone(log), false).model; view.nodes(); };
  view.texts = className => view.nodes().filter(node => node.props.className === className).map(node => [node.props.children].flat().filter(Boolean).join(''));
  view.told = () => [view.texts('form-error'), view.texts('reading-notice-why')];
  view.box = () => view.nodes().find(node => node.type === 'textarea').props;
  view.visit = () => { view.box().onBlur(); view.box().onFocus(); view.nodes(); };
  view.send = async text => { view.box().onChange({ target: { value: text } }); view.box().onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} }); await settle(); view.nodes(); };
  view.hear(['session.state', { state: 'idle', reason: null }], ...ROUND);
  return view;
}

test('a released conversation that cannot start says why in one line, also under a result, until a start is tried again', t => {
  const view = card(t, 'wake-1');
  view.visit(); view.hear(failed());
  assert.deepEqual(view.told(), [[WHY], []]);
  view.readAgain(); assert.deepEqual(view.told(), [[WHY], []], 'the events read again keep it');
  view.visit(); assert.deepEqual([view.told(), view.warmed.length], [[[], []], 2], 'the visit starts it again: nothing is said when that works');
  view.readAgain(); assert.deepEqual(view.told(), [[], []], 'nor does the old reason come back');
  view.hear(failed()); assert.deepEqual(view.told(), [[WHY], []], 'the same failure again is news');
  view.hear(...ROUND); assert.deepEqual(view.told(), [[], []]);
  view.hear(ROUND[0], ['turn.completed', { status: 'interrupted', message: '本轮已中断。' }]); view.hear(failed());
  assert.deepEqual(view.told(), [[WHY], []], 'also after a round the owner stopped');
});

test('an error the round itself got over is not said under its result', t => {
  const view = card(t, 'wake-2');
  view.hear(ROUND[0]); view.hear(failed('context_compaction_failed', '压缩没有完成。')); view.hear(...ROUND.slice(1)); view.nodes();
  assert.deepEqual(view.told(), [[], []]);
  view.readAgain(); assert.deepEqual(view.told(), [[], []]);
});

test('an unsent message tells the known cause, and the line does not say it again', async t => {
  const { refusalWords } = rendererLoader({ './i18n': words }, REAL)('src/features/native-session/native-words.ts'), called = error => refusalWords({ ok: false, error });
  assert.deepEqual(['codex_start_failed', 'brand_new_code', 'closed'].map(called), ['Codex 没能启动', '未能识别的问题', 'closed']);
  let code = 'sdk_startup_failed';
  const view = card(t, 'wake-3', () => { view.hear(failed(code)); return { ok: true, value: { status: 'rejected', reason: code } }; });
  await view.send('hello');
  assert.deepEqual(view.told(), [[WHY], ['总指挥 未送达：Claude Code 没能启动']]);
  code = 'brand_new_code'; await view.send('again');
  assert.deepEqual(view.told(), [[WHY], ['总指挥 未送达：Claude Code 没能启动', '总指挥 未送达：原因见上方提示。']], 'a cause without words is said by the line, and 未送达 once');
});

test('the standing note is a line of its own under the conversation, and only the short one lies over it', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const view = card(t, 'note-1'), area = () => view.nodes().find(node => node.props.className === 'reading-scroll-area');
  const notes = root => elements(root).filter(node => node.type === view.NativeToast).map(node => [node.props.text, !!node.props.standing]);
  view.hear(routed('model_mismatch', { model: 'sonnet', effort: 'high', fast: false })); view.nodes();
  const all = view.nodes(), note = all.find(node => node.type === view.NativeToast), said = '设置的是 opus，实际运行的是 sonnet。';
  assert.deepEqual([notes(area()), note.props.text, note.props.standing], [[], said, true]);
  const place = all.map(node => node.props.className === 'reading-scroll-area' ? 'area' : node === note ? 'note' : node.props.className === 'reading-composer' ? 'box' : '').filter(Boolean);
  assert.deepEqual(place, ['area', 'note', 'box']);
  view.hear(routed('fast_unsupported', { model: 'sonnet', effort: 'high', fast: false })); view.nodes();
  assert.equal(notes(area()).length, 1); assert.ok(view.nodes().some(node => node.props.standing && node.props.text === said), 'the line stays while the short one is there');
  t.mock.timers.tick(2000); assert.deepEqual(notes(area()), []);
  note.props.onDismiss(); assert.equal(view.nodes().some(node => node.type === view.NativeToast), false);
});

test('the standing note is a row that takes its own room and wraps; the role window’s head grows with its note', () => {
  const native = readCss('src/features/native-session/native-panel.css'), member = readCss('src/features/agents/member-window.css');
  const { NativeToast } = rendererLoader({ ...icons, './i18n': words }, REAL)('src/features/native-session/NativeToast.tsx');
  const row = renderToStaticMarkup(createElement(NativeToast, { text: 'other', standing: true, onDismiss() {} }));
  assert.match(row, /^<div class="reading-attachments native-note" role="status"><span>other<\/span><button/);
  assertRule(readCss('src/features/reading/reading.css'), '.reading-attachments', { position: 'relative', display: 'flex' }); assert.equal(native.rule('.native-note')?.position, undefined);
  assertRule(native, '.native-note > span', { 'min-width': '0', 'overflow-wrap': 'anywhere' });
  assert.match(member.rule('.member-window')['grid-template-rows'], /^minmax\(64px, auto\) /);
  assertRule(member, '.member-window-head', { padding: '8px 12px 8px 16px' });
});
