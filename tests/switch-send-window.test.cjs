'use strict';
// The message box while its session moves to another CLI: what it says of where a message goes, what it sends with the message, and the message that
// waits and comes back. The view runs on real hooks and the real drafts; main is a fake bridge that answers when the test lets it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { createEventStream } = require('../electron/shared/native-events.cjs');
const model = require('../src/features/native-session/native-model.ts');
const STORE = 'src/features/native-session/native-store.ts', store = hookHarness(STORE).load(STORE);
const drafts = require('../src/features/native-session/draft-handoff.ts');

const none = () => null, REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/, icons = { '@phosphor-icons/react': new Proxy({}, { get: () => none }) };
const elements = node => Array.isArray(node) ? node.flatMap(elements) : React.isValidElement(node) ? [node, ...elements(node.props.children)] : [];
const settle = async () => { for (let round = 0; round < 60; round++) await Promise.resolve(); };
globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, addEventListener() {} };
const words = { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? ''), currentLanguage: () => 'zh' }, pure = rendererLoader(icons, REAL);
const { latestResult, turnOpen, opensRound } = pure('src/features/reading/result-round.ts'), { splitQuote } = pure('src/features/reading/message-quote.ts');
const real = rendererLoader({ ...icons, './i18n': words, './feed-parts': { opensRound, splitQuote } }, REAL);
const TO = '切换完成后发给 Codex，权限：全部放开', FULL = { agent: 'codex', permissions: 'full' };
// The store listens once for all panes.
let heard;
const picture = { getAsFile: () => ({ type: 'image/png', size: 4 }) };

// One terminal per test: its drafts are the module's. open(session): the view of that session takes the terminal, as a finished move does.
function pane(t, terminalId) {
  const f = { terminalId, sends: [], interrupts: [], errors: [], calledOff: [], takes: () => ({ takenBack: true }), change: null, locked: true };
  const saved = ['window', 'FileReader'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: Object.assign(new EventTarget(), { agentrix: { nativeSession: {
    send: (...args) => { const answer = Promise.withResolvers(); f.sends.push({ args, answer: value => answer.resolve({ ok: true, value }) }); return answer.promise; },
    onEvent: listener => { heard = listener; return () => {}; }, snapshot: async () => ({ ok: true, value: f.told }),
    interrupt: async (...args) => { f.interrupts.push(args.slice(1)); return { ok: true, value: f.takes() }; } } } }) });
  window.addEventListener('agentrix:start-called-off', ({ detail }) => f.calledOff.push(detail));
  globalThis.FileReader = class { readAsDataURL(file) { this.result = `data:${file.type};base64,AAAA`; this.onload(); } };
  const parts = { turnOpen, latestResult, blocks: entries => entries, commandList: none, composerAria: () => ({}), isCommandDraft: () => false, leadMarked: (_names, text) => text,
    missedWords: rows => { f.reason = rows[0].reason; f.meant = rows[0].name; return 'missed'; }, memberLabel: ({ name }) => name, markedWords: text => text, withQuote: (_quote, text) => text, useCommandPalette: () => ({ open: false, keys: () => false, dismiss() {} }),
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
    './native-words': real('src/features/native-session/native-words.ts'), './native-store.ts': store };
  const harness = hookHarness('src/features/native-session/NativeSessionView.tsx', mocks);
  t.after(() => { harness.dispose(); for (const [name, was] of saved) if (was) Object.defineProperty(globalThis, name, was); else delete globalThis[name]; });
  const session = (agent, transport, runtimeSessionId) => {
    const stream = createEventStream({ agent, transport, projectId: 'p1', terminalId, runtimeSessionId }, () => {});
    stream.publish('session.state', { state: 'idle', reason: null });
    return stream.snapshot({});
  };
  const old = session('claude', 'claude-sdk', 'rs1');
  let entry = { model: model.fromSnapshot(old) };
  const entryNow = () => ({ ...entry, leadMove: store.useNativeEntry(terminalId)?.leadMove, leftBehind: store.useNativeEntry(terminalId)?.leftBehind });
  const all = () => elements(harness.render('NativeSession', { terminalId, projectId: 'p1', entry: entryNow(), switchState: f.change, onError: message => f.errors.push(message), onOpenLink() {},
    handoff: { locked: f.locked, incoming: null, offer() {}, take: none } }).result);
  const box = () => all().find(node => node.type === 'textarea').props, button = () => all().find(node => /reading-send/.test(node.props.className ?? '')).props;
  const outbox = () => all().filter(node => node.type === 'li').map(row => elements(row).filter(({ type, props }) => type === 'span' || props.className === 'reading-notice-why').map(({ props }) => props.children));
  return Object.assign(f, { box, button, outbox,
    move: (toPermissions, patch) => { f.locked = true; f.change = { changeId: 3, current: 'api', target: 'native', phase: 'switching', background: { known: true, count: 0 }, requestId: null, reason: null,
      fromAgent: 'claude', toAgent: 'codex', toPermissions, ...patch }; all(); },
    over: (outcome, patch) => { f.locked = false; f.change = { ...f.change, phase: 'stable', outcome, ...patch }; all(); },
    // Main says with the session's snapshot that its saved conversation is about to move to Codex; words: what the pane's own box sent before.
    about: async words => {
      if (words) require('../src/shared/first-message.ts').holdFirstMessage(terminalId, words);
      f.locked = false; f.told = { ...old, leadMovesTo: 'codex' };
      await store.refreshNativeSession(terminalId); all();
    },
    // The window read the pane before its conversation opened, and hears of that one by its first event.
    early: async () => {
      f.locked = false; f.told = null; store.ensureNativeSession(terminalId, null); await settle();
      f.told = { ...old, leadMovesTo: 'codex' }; heard(old.events[0]); await settle(); all();
    },
    // The pane changed in main's workspace: the move has begun, or none will.
    push: async state => { f.told = { ...old, ...state }; store.ensureNativeSession(terminalId, 'rs1'); await settle(); all(); },
    // The move is over: the new lead's conversation is the pane's.
    opens: (agent = 'codex', transport = 'codex-app-server') => { entry = { model: model.fromSnapshot(session(agent, transport, 'rs2')) }; f.over('switched'); all(); },
    // The silent conversation was given up: the new lead's own is the pane's, with no switch.
    anew: async () => {
      const now = session('codex', 'codex-app-server', 'rs2');
      // Main names its room, another conversation than the one before.
      require('../src/shared/room-types.ts').anotherConversation(terminalId); await settle();
      f.told = { ...now, leftBehind: 'claude' }; await store.refreshNativeSession(terminalId);
      entry = { model: model.fromSnapshot(now) }; all();
    },
    // The old program carries a cut-off turn on.
    works: () => { const stream = createEventStream({ agent: 'claude', transport: 'claude-sdk', projectId: 'p1', terminalId, runtimeSessionId: 'rs1' }, () => {});
      stream.publish('session.state', { state: 'running', reason: null }); stream.publish('turn.started', { origin: 'resume', clientMessageId: null }); entry = { model: model.fromSnapshot(stream.snapshot({})) }; all(); },
    // The silent program is being ended, its conversation still the one drawn.
    ending: () => { const stream = createEventStream({ agent: 'claude', transport: 'claude-sdk', projectId: 'p1', terminalId, runtimeSessionId: 'rs1' }, () => {});
      stream.publish('session.state', { state: 'stopped', reason: null }); entry = { model: model.fromSnapshot(stream.snapshot({})) }; all(); },
    refuse: (error, meanwhile = () => {}) => { window.agentrix.nativeSession.interrupt = async () => { meanwhile(); return { ok: false, error }; }; },
    hold: () => { const answer = Promise.withResolvers(); window.agentrix.nativeSession.interrupt = (...args) => { f.interrupts.push(args.slice(1)); return answer.promise; }; return answer; },
    // The view has gone for the pane's own box, which has the drafts: what each came back with.
    left: () => !store.nativeShown(store.useNativeEntry(terminalId)), boxWords: () => drafts.draftsOf(terminalId).box.text,
    drafts: () => drafts.draftsOf(terminalId).unsent.map(({ text, why }) => [text, why?.['']]),
    stopButton: () => all().find(node => node.props['aria-label'] === '中断（Esc）').props, notes: () => all().filter(node => node.props.standing).map(node => node.props),
    line: () => { const { 'aria-describedby': id } = button(); return id && all().find(node => node.props.id === id).props.children; },
    error: () => all().find(node => node.props.className === 'form-error native-error')?.props.children,
    type: value => { box().onChange({ target: { value } }); all(); }, paste: async () => { box().onPaste({ clipboardData: { items: [picture] }, preventDefault() {} }); await settle(); },
    enter: async () => { box().onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} }); await settle(); },
    press: key => box().onKeyDown({ key, nativeEvent: {}, preventDefault() {} }),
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
  f.type('changed'); await f.enter(); f.sends[1].answer({ status: 'rejected', reason }); await settle(); f.box(); assert.equal(f.meant, 'Codex'); f.over('switched');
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

test('what is sent before the saved conversation begins its move waits in the window, and goes in order to the new lead alone', async t => {
  const f = pane(t, 't-about');
  await f.about('first'); f.type('second'); await f.paste(); await f.enter();
  const waiting = [['first', WAITS], ['second', '1 张图片', WAITS]];
  assert.deepEqual([f.sends.length, f.box().value, f.outbox()], [0, '', waiting]);
  f.move('full'); await f.push({ switchState: f.change }); f.type('third'); await f.enter();
  assert.deepEqual([f.sends.length, f.outbox()], [0, [...waiting, ['third', WAITS]]], 'one sent during the move stays behind them');
  f.over('switched'); assert.equal(f.sends.length, 0, 'the old conversation still drawn takes none');
  f.opens(); await settle();
  assert.deepEqual(f.sends.map(({ args }) => [args[1], args[3], args.length]), [['rs2', 'first', 5], ['rs2', 'second', 5], ['rs2', 'third', 5]]);
  f.opens(); assert.deepEqual([f.sends.length, f.outbox()], [3, []]);
});

test('a conversation that begins to open after the window read its pane is known to move as soon as it is drawn', async t => {
  const f = pane(t, 't-early');
  await f.early(); f.type('first'); await f.enter();
  assert.deepEqual([f.sends.length, f.outbox()], [0, [['first', WAITS]]]);
});

test('what waits goes to the lead the owner chose last, whether the window hears of it before the move, by the move or during it', async t => {
  for (const heardBy of ['word', 'move', 'during']) {
    const f = pane(t, `t-latest-${heardBy}`);
    await f.about('first'); f.type('second'); await f.enter();
    if (heardBy === 'word') { await f.push({ leadMovesTo: 'agy' }); assert.ok(f.outbox().every(row => row.includes('等切换到 Antigravity 后自动发送。'))); }
    if (heardBy === 'during') { f.move('full'); await f.push({ switchState: f.change }); }
    f.move('full', { toAgent: 'agy', changeId: 4 }); await f.push({ switchState: f.change });
    assert.deepEqual([f.sends.length, f.outbox().length], [0, 2]);
    f.opens('agy', 'agy-acp'); await settle(); f.opens('agy', 'agy-acp');
    assert.deepEqual([f.sends.map(({ args }) => [args[1], args[3]]), f.outbox()], [[['rs2', 'first'], ['rs2', 'second']], []], heardBy);
  }
});

test('a move that fails or never begins gives back what waited for it, with the reason, and the old lead gets none of it', async t => {
  const reason = '运行方式切换失败，已保留原会话。';
  for (const begun of [true, false]) {
    const f = pane(t, `t-about-${begun}`);
    await f.about('first'); f.type('second'); await f.enter();
    if (begun) { f.move('full'); await f.push({ switchState: f.change }); f.over('failed', { reason }); } else { await f.push({}); f.box(); }
    await settle();
    assert.deepEqual([f.sends.length, f.outbox().map(([words]) => words), f.outbox().some(row => row.includes(WAITS))], [0, ['first', 'second'], false]);
    assert.ok(f.outbox().every(row => row.length === 2), 'each says why');
    assert.deepEqual([f.reason, f.meant], [begun ? reason : '没有切换到 Codex，这条消息没有发出。请确认后再发一次。', 'Codex'], 'for the lead it was meant for');
    f.type('now'); await f.enter();
    assert.deepEqual(f.sends.map(({ args }) => args[3]), ['now']);
  }
});

test('words that wait for a silent conversation go once and in order to the lead that begins without it, and one line that can be closed says so', async t => {
  const f = pane(t, 't-anew');
  await f.about('first'); f.type('second'); await f.enter(); await f.anew(); await settle();
  assert.deepEqual(f.sends.map(({ args }) => [args[1], args[3]]), [['rs2', 'first'], ['rs2', 'second']]);
  const [note, ...more] = f.notes();
  assert.deepEqual([note.text, more], ['之前的 Claude Code 对话没能接过来。换回 Claude Code 后，可以在历史记录里打开它。', []]);
  note.onDismiss(); await f.anew(); assert.deepEqual([f.notes(), f.sends.length], [[], 2]);
});

test('a cut-off turn that is carried on while words wait for the move can be stopped, by the button and by Esc', async t => {
  const f = pane(t, 't-about-stop');
  await f.about('first'); f.works();
  assert.equal(f.stopButton().disabled, false); f.stopButton().onClick(); await settle(); f.press('Escape'); await settle();
  assert.deepEqual([f.interrupts.map(([session]) => session), f.sends.length, f.outbox()], [['rs1', 'rs1'], 0, [['first', WAITS]]]);
});

const OFF = '本轮已停止，这条消息没有发出。需要的话，请再发一次。';
test('a Stop, by button and by Esc, while the silent conversation opens or its program is ended gives back what waits, and leaves the ended view at once', async t => {
  for (const ending of [false, true]) for (const press of [f => f.stopButton().onClick(), f => f.press('Escape')]) {
    const f = pane(t, `t-stop-${ending}-${press}`), answer = f.hold();
    await f.about('first'); f.type('second'); await f.enter(); f.type('typed'); if (ending) f.ending();
    assert.deepEqual([f.stopButton().disabled, f.box().disabled, f.box().readOnly, f.left()], [false, false, ending, false], 'the box keeps the focus, so it hears Esc');
    press(f); f.box();
    if (!ending) { assert.equal(f.left(), false, 'the session is still there'); f.ending(); f.box(); }
    assert.deepEqual([f.left(), f.calledOff.map(({ terminalId }) => terminalId)], [true, [f.terminalId]], 'before main answers');
    assert.deepEqual([f.drafts(), f.boxWords(), f.sends.length], [[['first', `codex\ninterrupted`], ['second', `codex\ninterrupted`]], 'typed', 0]);
    let told = false; void f.calledOff[0].stopped.then(() => { told = true; });
    await settle(); assert.equal(told, false, 'a start there waits for main'); answer.resolve({ ok: true, value: {} }); await settle();
    assert.deepEqual([told, f.interrupts, store.useNativeEntry(f.terminalId).leadMove], [true, [['rs1']], undefined]);
  }
});

test('a Stop main refuses says so, and the silent conversation can be stopped again; one refused as its program is slow to go has left all the same', async t => {
  const f = pane(t, 't-stop-refused');
  await f.about('first'); f.refuse('session_changed'); f.stopButton().onClick(); await settle();
  assert.deepEqual([f.error(), f.stopButton().disabled, f.outbox().length, f.sends.length, f.left()], ['会话在切换途中发生了变化', false, 1, 0, false]);
  assert.deepEqual([f.reason, f.meant], [OFF, 'Codex']);
  f.refuse('process_stop_timeout', f.ending); f.stopButton().onClick(); await settle(); f.box();
  assert.deepEqual([f.errors, f.left(), f.outbox().length], [['旧会话没有按时退出'], true, 1]);
});

test('an ended or crashed session stays drawn: with no stop, and where a stop left it open and it ended later', async t => {
  const f = pane(t, 't-ended');
  await f.about(); f.ending(); f.box();
  assert.deepEqual([f.left(), f.calledOff], [false, []]);
  const g = pane(t, 't-ended-later');
  await g.about('first'); g.stopButton().onClick(); await settle(); g.box(); await g.push({}); g.box();
  assert.equal(g.button().disabled, true, 'an empty box of an open session'); g.ending(); g.box();
  assert.deepEqual([g.left(), g.calledOff, g.box().disabled], [false, [], true]);
});

test('a message that waits for the move can be taken back, and a command is not run on the old lead', async t => {
  const f = pane(t, 't-about-back');
  await f.about('first'); f.type('/status'); await f.enter();
  assert.deepEqual([f.ran, f.error()], [undefined, '正在切换运行方式，稍后继续']);
  f.type(''); await f.takeBack();
  assert.deepEqual([f.box().value, f.outbox(), f.sends.length], ['first', [], 0]);
  f.move('full'); await f.push({ switchState: f.change }); f.opens(); await settle();
  assert.deepEqual([f.box().value, f.sends.length], ['first', 0]);
});
