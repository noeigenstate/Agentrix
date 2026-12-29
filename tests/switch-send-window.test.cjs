'use strict';
// The message box while its session moves to another CLI: what it says of where a message goes, what it sends with the message, and the message that
// waits and comes back. The view runs on real hooks and the real drafts; main is a fake bridge that answers when the test lets it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { createEventStream } = require('../electron/shared/native-events.cjs');
const model = require('../src/features/native-session/native-model.ts');

const none = () => null, REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/, icons = { '@phosphor-icons/react': new Proxy({}, { get: () => none }) };
const elements = node => Array.isArray(node) ? node.flatMap(elements) : React.isValidElement(node) ? [node, ...elements(node.props.children)] : [];
const settle = async () => { for (let round = 0; round < 60; round++) await Promise.resolve(); };
globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, addEventListener() {} };
const words = { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? ''), currentLanguage: () => 'zh' }, pure = rendererLoader(icons, REAL);
const { latestResult, turnOpen, opensRound } = pure('src/features/reading/result-round.ts'), { splitQuote } = pure('src/features/reading/message-quote.ts');
const real = rendererLoader({ ...icons, './i18n': words, './feed-parts': { opensRound, splitQuote } }, REAL);
const TO = '切换完成后发给 Codex，权限：全部放开', FULL = { agent: 'codex', permissions: 'full' };
const picture = { getAsFile: () => ({ type: 'image/png', size: 4 }) };

// One terminal per test: its drafts are the module's. open(session): the view of that session takes the terminal, as a finished move does.
function pane(t, terminalId) {
  const f = { sends: [], interrupts: [], takes: () => ({ takenBack: true }), change: null, locked: true };
  const saved = ['window', 'FileReader'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: Object.assign(new EventTarget(), { agentrix: { nativeSession: {
    send: (...args) => { const answer = Promise.withResolvers(); f.sends.push({ args, answer: value => answer.resolve({ ok: true, value }) }); return answer.promise; },
    interrupt: async (...args) => { f.interrupts.push(args.slice(1)); return { ok: true, value: f.takes() }; } } } }) });
  globalThis.FileReader = class { readAsDataURL(file) { this.result = `data:${file.type};base64,AAAA`; this.onload(); } };
  const parts = { turnOpen, latestResult, blocks: entries => entries, commandList: none, composerAria: () => ({}), isCommandDraft: () => false, leadMarked: (_names, text) => text,
    missedWords: (_names) => 'missed', memberLabel: ({ name }) => name, markedWords: text => text, withQuote: (_quote, text) => text, useCommandPalette: () => ({ open: false, keys: () => false, dismiss() {} }),
    useComposerHistory: () => ({ keys: () => false, forget() {}, recalled: () => false }), useMentions: () => ({ keys: () => false, trackCaret() {}, focused() {} }),
    useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, toBottom() {}, holdPosition() {} }), useVisibleTail: () => ({ earlier: 0, hasEarlier: false }), pastedPicture: data => data.items[0] };
  const mocks = { ...icons, './i18n': words, './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (_box, hints) => hints[0] }, './action-text': { actionText: none },
    './ConversationFeed': { ConversationDecorations: { Provider() {} }, ConversationFeed() {}, latestModel: none, useLeadSpeaker: () => ({ name: '总指挥', members: [] }) },
    './feed-parts': parts, './voice-input': { dictateInto: () => () => {}, voiceBoxChanged() {}, useVoice: () => ({}) }, './VoiceButton': {}, './VoiceUndoBar': {}, './NativeRequestCard': {},
    './TaskLine': { TaskLine: ({ children }) => children }, './NewConversationAsk': {}, './NativePanel': {}, './NativeToast': {}, './NativeCutOff': {}, './native-billing-link.ts': {},
    './useNativeCommands.ts': { useNativeCommands: () => [] },
    './useComposerActions.ts': { useComposerActions: () => ({ renewing: false, menu: null, panel: null, told: null, forget() {}, close() {}, run: async action => { f.ran = action; } }) },
    './SwitchNotice': { asksChoice: () => false, asksMode: () => false },
    ...Object.fromEntries(['native-entries.ts', 'native-notices.ts', 'native-composer.ts', 'native-pictures.ts'].map(name => [`./${name}`, real(`src/features/native-session/${name}`)])),
    './native-words': real('src/features/native-session/native-words.ts') };
  const harness = hookHarness('src/features/native-session/NativeSessionView.tsx', mocks);
  t.after(() => { harness.dispose(); for (const [name, was] of saved) if (was) Object.defineProperty(globalThis, name, was); else delete globalThis[name]; });
  const stream = createEventStream({ agent: 'claude', transport: 'claude-sdk', projectId: 'p1', terminalId, runtimeSessionId: 'rs1' }, () => {});
  stream.publish('session.state', { state: 'idle', reason: null });
  const entry = { model: model.fromSnapshot(stream.snapshot({})) };
  const all = () => elements(harness.render('NativeSession', { terminalId, projectId: 'p1', entry, switchState: f.change, onError() {}, onOpenLink() {},
    handoff: { locked: f.locked, incoming: null, offer() {}, take: none } }).result);
  const box = () => all().find(node => node.type === 'textarea').props, button = () => all().find(node => /reading-send/.test(node.props.className ?? '')).props;
  const outbox = () => all().filter(node => node.type === 'li').map(row => elements(row).filter(({ type, props }) => type === 'span' || props.className === 'reading-notice-why').map(({ props }) => props.children));
  return Object.assign(f, { box, button, outbox,
    move: (toPermissions, patch) => { f.locked = true; f.change = { changeId: 3, current: 'api', target: 'native', phase: 'switching', background: { known: true, count: 0 }, requestId: null, reason: null,
      fromAgent: 'claude', toAgent: 'codex', toPermissions, ...patch }; all(); },
    over: outcome => { f.locked = false; f.change = { ...f.change, phase: 'stable', outcome }; all(); },
    line: () => { const { 'aria-describedby': id } = button(); return id && all().find(node => node.props.id === id).props.children; },
    error: () => all().find(node => node.props.className === 'form-error native-error')?.props.children,
    type: value => { box().onChange({ target: { value } }); all(); }, paste: async () => { box().onPaste({ clipboardData: { items: [picture] }, preventDefault() {} }); await settle(); },
    enter: async () => { box().onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} }); await settle(); },
    takeBack: async () => { all().find(node => node.props.children === '取回').props.onClick(); await settle(); } });
}
const WAITS = '等切换到 Codex 后自动发送。';

test('during a move the box says where a message goes and under which access, sends it with exactly that, and shows it waiting until main’s answer', async t => {
  const f = pane(t, 't-shown');
  f.move('full'); f.type('look at this'); await f.paste();
  assert.deepEqual([f.line(), f.button().disabled], [TO, false]);
  await f.enter(); await f.enter();
  assert.deepEqual(f.sends.map(({ args }) => args.slice(3)), [['look at this', ['data:image/png;base64,AAAA'], FULL]], 'two presses, one message');
  assert.deepEqual([f.box().value, f.outbox()], ['', [['look at this', '1 张图片', WAITS]]]);
  f.type('typed since');
  f.sends[0].answer({ status: 'consumed' }); await settle();
  assert.deepEqual([f.box().value, f.outbox()], ['typed since', []], 'the new CLI has it, and nothing is left to send twice');
});

test('an access nobody can promise keeps Send shut and says why; so do the way back and a change of the model', async t => {
  const f = pane(t, 't-unknown'), UNKNOWN = '还不能确认 Codex 的权限，切换完成后才能发送。';
  for (const [access, patch, line] of [['config', {}, UNKNOWN], [null, {}, UNKNOWN], [undefined, {}, UNKNOWN], [null, { reason: '新运行方式连接失败，正在恢复原会话。' }, undefined],
    ['full', { phase: 'rolling-back' }, undefined], ['full', { fromAgent: 'codex' }, undefined]]) {
    f.move(access, patch); f.type('hi'); await f.enter();
    assert.deepEqual([f.line(), f.button().disabled, f.sends.length, f.box().value], [line, true, 0, 'hi']);
  }
  f.move('ask'); assert.equal(f.line(), '切换完成后发给 Codex，权限：先询问');
});

test('a command the box runs by itself stays in the box during a move', async t => {
  const f = pane(t, 't-command');
  f.move('full');
  for (const command of ['/new', '!dir', '/status']) {
    f.type(command); await f.enter();
    assert.deepEqual([f.sends.length, f.ran, f.box().value, f.error()], [0, undefined, command, '正在切换运行方式，稍后继续']);
  }
});

test('a waiting message taken back is in the box whole, whichever of main’s two answers comes first', async t => {
  for (const first of ['send', 'interrupt']) {
    const f = pane(t, `t-back-${first}`);
    f.move('full'); f.type('take me back'); await f.paste(); await f.enter();
    f.type('typed since');
    const id = f.sends[0].args[2], answer = () => f.sends[0].answer({ status: 'rejected', reason: 'taken_back' });
    if (first === 'send') f.takes = () => { answer(); return { takenBack: true }; };
    await f.takeBack();
    if (first === 'interrupt') { answer(); await settle(); }
    assert.deepEqual([f.interrupts, f.box().value, f.outbox(), f.error()], [[['rs1', { takeBack: id }]], 'take me back', [['typed since']], undefined]);
    await f.enter();
    assert.deepEqual(f.sends[1].args.slice(3), ['take me back', ['data:image/png;base64,AAAA'], FULL]);
    f.sends[1].answer({ status: 'consumed' }); await settle();
  }
});

test('a take-back that comes too late says so and brings nothing back; a message main refuses waits with main’s reason', async t => {
  const f = pane(t, 't-late'), reason = '新的 CLI 或它的权限和发送时显示的不一样，这条消息没有发出。请确认后再发一次。';
  f.takes = () => ({ takenBack: false });
  f.move('full'); f.type('gone'); await f.enter(); await f.takeBack();
  assert.deepEqual([f.box().value, f.error()], ['', '这条消息已经在发出，没能取回。']);
  f.sends[0].answer({ status: 'consumed' }); await settle();
  assert.deepEqual([f.box().value, f.outbox()], ['', []]);
  f.type('changed'); await f.enter(); f.sends[1].answer({ status: 'rejected', reason }); await settle(); f.over('switched');
  assert.deepEqual([f.box().value, f.outbox()[0][0], JSON.stringify(f.outbox()).includes('missed')], ['', 'changed', true], 'once, among the unsent ones');
  await f.takeBack(); assert.equal(f.box().value, 'changed');
});

test('a move that fails leaves the message to main’s answer: the old CLI took it, or it is back', async t => {
  for (const taken of [true, false]) {
    const f = pane(t, `t-failed-${taken}`);
    f.move('full'); f.type('hold on'); await f.enter(); f.over('failed');
    assert.deepEqual([f.outbox().length, f.line()], [1, undefined], 'it waits until main answers');
    f.sends[0].answer(taken ? { status: 'consumed' } : { status: 'rejected', reason: 'interrupted' }); await settle();
    assert.deepEqual([f.outbox().length, f.sends.length], [taken ? 0 : 1, 1]);
  }
});
