const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { rendererLoader } = require('./helpers/hook-harness.cjs');

// The lead changing its model or CLI, as the sidebar and the conversation's box show it: at once, without a blank in between, and with nothing lost.

const REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/;
const none = () => null, icons = new Proxy({}, { get: () => none });
const words = { currentLanguage: () => 'zh', t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '') };
const settle = async () => { for (let round = 0; round < 6; round++) await null; };
const elements = node => Array.isArray(node) ? node.flatMap(elements) : React.isValidElement(node) ? [node, ...elements(node.props.children)] : [];

// Real hooks with their effects, one set of slots per mounted view; a draw ends once no effect changed a state. box: the text box the view's own gets.
function runtime() {
  let view = null;
  const same = (a, b) => !!a && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const slot = make => { const index = view.cursor++; return view.slots[index] ??= make(); };
  const memo = (make, deps) => { const kept = slot(() => ({})); if (!same(kept.deps, deps)) Object.assign(kept, { value: make(), deps }); return kept.value; };
  const effect = (run, deps) => {
    const kept = slot(() => ({}));
    if (!deps || !same(kept.deps, deps)) view.effects.push(() => { kept.stop?.(); Object.assign(kept, { deps, stop: run() }); });
  };
  const hooks = { ...React, useMemo: memo, useCallback: (callback, deps) => memo(() => callback, deps), useEffect: effect, useLayoutEffect: effect, useId: () => 'id',
    useRef: current => slot(() => ({ current })), useSyncExternalStore: (_subscribe, read) => read(), lazy: () => none,
    useState(initial) {
      const own = view, kept = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
      return [kept.value, next => { const value = typeof next === 'function' ? next(kept.value) : next; own.dirty ||= !Object.is(value, kept.value); kept.value = value; }];
    } };
  const mount = (component, box) => {
    const own = { slots: [] };
    const draw = props => {
      let tree;
      do {
        view = Object.assign(own, { cursor: 0, effects: [], dirty: false }); tree = component(props);
        if (box) elements(tree).find(node => node.type === 'textarea').props.ref.current = box;
        own.effects.forEach(run => run());
      } while (own.dirty);
      return tree;
    };
    return Object.assign(draw, { leave: () => own.slots.forEach(slot => slot?.stop?.()) });
  };
  return { hooks, mount };
}

function bridge(t, agentrix) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { agentrix } });
  t.after(() => { if (saved) Object.defineProperty(globalThis, 'window', saved); else delete globalThis.window; });
}

const catalog = [{ model: 'gpt-6.2-sol', family: 'codex', label: 'GPT-6.2-Sol' }];
const leads = { claude: { model: 'opus', effort: 'high' }, codex: { model: 'gpt-6.2-sol', effort: 'high' } };
const moved = { conductor: true, leadAgent: 'codex', leads, catalog, roles: [{ id: 'lead', name: '总指挥', source: 'custom' }], effective: {} };
const terminal = { id: 't1', sessionId: 's1', agent: 'claude', cliActive: true, prompts: [], agentUsage: { model: 'claude-fable-5-2' } };

function mainModel(run, entry = () => undefined) {
  const { resolveSwitch } = rendererLoader({}, REAL)('src/features/native-session/native-store.ts');
  return rendererLoader({ react: run.hooks, './i18n': words, '@phosphor-icons/react': icons, './AgentCalls': { CALL_STATES: { running: {} }, ModelHead: none, TaskList: none, taskRow: none },
    './Metric': { resetTime: none }, './action-text': { actionText: none }, './native-store.ts': { resolveSwitch, useNativeEntry: entry } }, REAL)('src/features/agents/MainModel.tsx');
}

test('the lead’s switch is told from the conversation’s own events, in the words of its phase, until the terminal has its new CLI', () => {
  const state = (phase, changeId = 2) => ({ changeId, phase, fromAgent: 'claude', toAgent: 'codex' });
  const told = (events, own) => {
    const run = runtime(), model = { session: { state: 'running' }, switchState: events };
    const { useLeadSwitch } = mainModel(run, () => events && { model });
    return run.mount(() => useLeadSwitch({ ...terminal, switchState: own }, moved))({});
  };
  const waiting = '正在停止并切换到 Codex · GPT-6.2-Sol', going = '正在切换到 Codex · GPT-6.2-Sol';
  assert.equal(told(state('waiting-turn')), waiting, 'before the terminal’s state comes');
  assert.equal(told(null, state('waiting-turn')), waiting);
  for (const phase of ['preparing', 'switching']) assert.equal(told(state(phase), state('waiting-turn')), going);
  assert.equal(told(state('stable'), state('switching')), going, 'the old name is still on show: the switch is not over here');
  assert.equal(told(state('stable'), state('stable')), null);
  assert.equal(told(state('rolling-back'), state('switching')), null, 'a switch that failed goes nowhere');
});

test('the heading and the right column keep what they show while a switch starts a new session, and never show another conversation’s team for one that cannot be read', async t => {
  const reads = [], answer = value => reads.splice(0).forEach(({ resolve, reject }) => value ? resolve(value) : reject(new Error('no answer')));
  bridge(t, { onRouting: () => none, routingSeats: () => new Promise((resolve, reject) => { reads.push({ resolve, reject }); }) });
  Object.assign(window, { addEventListener: none, removeEventListener: none });
  const run = runtime(), heading = run.mount(mainModel(run).MainModelGroup);
  const load = rendererLoader({ react: run.hooks, './i18n': words, '@phosphor-icons/react': icons }, REAL), { TeamWorkList } = load('src/features/agents/TeamWork.tsx');
  const column = run.mount(load('src/features/agents/TeamColumn.tsx').TeamColumn);
  const draw = (id, sessionId) => {
    const own = { ...terminal, id, sessionId }, seats = heading({ terminal: own }).props.seats;
    return [seats, elements(column({ projectId: 'p1', terminal: own, terminals: [own], onError: assert.fail })).find(node => node.type === TeamWorkList)?.props.work];
  };
  draw('t1', 's1');
  answer(moved); await settle();
  const [, work] = draw('t1', 's1');
  const [seats, shown] = draw('t1', 's2');
  assert.equal(seats, moved, 'the heading never falls back to the one without a team');
  assert.ok(work && shown === work, 'the column stays as it is');
  assert.equal(reads.length, 2, 'both ask again for the new session');
  answer(null); await settle();
  assert.ok(draw('t1', 's2')[1], 'a read that fails takes nothing away');
  draw('t2', 's3'); answer(null); await settle();
  assert.deepEqual(draw('t2', 's3'), [null, undefined]);
});

test('a late answer asked for before conductor mode changed never puts the old mode back', async t => {
  const reads = []; let changed;
  bridge(t, { onRouting: listener => { changed = listener; return none; }, routingSeats: () => new Promise(resolve => { reads.push(resolve); }) });
  const { followTeamMode, teamMode } = rendererLoader({}, REAL)('src/features/agents/team-mode.ts');
  t.after(followTeamMode('p1'));
  changed();
  reads[1]({ conductor: true }); await settle();
  reads[0]({ conductor: false }); await settle();
  assert.equal(teamMode('p1'), true);
});

// The conversation's view on real hooks, the reading view's parts and its other neighbours stood in; `modelOf` is a session that is idle.
function nativeView(t, run) {
  bridge(t, {});
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'document'), page = { activeElement: null };
  Object.defineProperty(globalThis, 'document', { configurable: true, value: page });
  t.after(() => { if (saved) Object.defineProperty(globalThis, 'document', saved); else delete globalThis.document; });
  const QuoteChip = () => null, marks = [];
  const { applyEvents, emptyModel } = rendererLoader({}, REAL)('src/features/native-session/native-model.ts');
  const real = rendererLoader({}, REAL)('src/features/reading/message-quote.ts'), feed = { ConversationDecorations: { Provider: () => null }, ConversationFeed: none, RoleStepLabel: none,
    latestModel: none, useLeadSpeaker: () => ({ name: '总指挥', detail: null, mark: null, lead: '总指挥', members: [] }) };
  const parts = { ...real, QuoteChip, AgentMark: none, MentionPalette: none, MentionTargets: none, OwnerDecisionLine: none, PendingPromptEntries: none, ResultActions: none, ResultChecks: none,
    ResultLead: none, ResultStatus: none, TimelineStep: none, UserImages: none, WorkingLine: none, commandList: none, latestResult: none, turnOpen: () => false, opensRound: () => false,
    composerAria: () => ({}), isCommandDraft: () => false, blocks: entries => entries, useComposerHistory: () => ({ forget() {} }), useCommandPalette: () => ({ dismiss() {} }),
    useMentions: ({ targets, onTargets }) => { marks.push({ targets, onTargets }); return { addressed: { lead: true, roles: [] } }; },
    useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, toBottom() {} }), useVisibleTail: () => ({ earlier: 0, hasEarlier: false }) };
  const { NativeSession } = rendererLoader({ react: run.hooks, './i18n': words, '@phosphor-icons/react': icons, './feed-parts': parts, './ConversationFeed': feed,
    './native-store.ts': { nativeShown: () => true, useNativeEntry: none, resolveSwitch: state => state }, './action-text': { actionText: none },
    './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: () => '' }, './voice-input': { dictateInto: () => none, useVoice: () => ({ recording: null }), voiceBoxChanged: none },
    './VoiceButton': { VoiceButton: none }, './VoiceUndoBar': { VoiceUndoBar: none }, './useNativeCommands.ts': { useNativeCommands: () => [] },
    './useComposerActions.ts': { useComposerActions: () => ({ forget() {}, close() {} }) }, './NativeCutOff': { NativeCutOff: none }, './NativeRequestCard': { NativeRequestCard: none },
    './NewConversationAsk': {}, './NativePanel': { NativePanel: none }, './NativeToast': { NativeToast: none },
    './SwitchNotice': { asksChoice: () => false, asksMode: () => false, SwitchLine: none, SwitchQuestion: none, ModeQuestion: none } }, REAL)('src/features/native-session/NativeSessionView.tsx');
  const modelOf = runtimeSessionId => applyEvents(emptyModel(), [{ sequence: 1, connectionEpoch: 'e', provider: 'claude', transport: 'claude-sdk', projectId: 'p1', terminalId: 't1',
    runtimeSessionId, type: 'session.state', payload: { state: 'idle', reason: null } }]).model;
  return { NativeSession, QuoteChip, feed, marks, page, modelOf };
}

test('the draft stays in the box with its quote and @ marks when a switch starts another conversation, and typing goes on where it was', async t => {
  const run = runtime(), { NativeSession, QuoteChip, feed, marks, page, modelOf } = nativeView(t, run);
  const view = runtimeSessionId => {
    const moved = [], box = { focus() { moved.push('focus'); page.activeElement = box; }, setSelectionRange: (...at) => moved.push(at) };
    const draw = run.mount(NativeSession, box), model = modelOf(runtimeSessionId);
    const show = handoff => {
      const all = elements(draw({ terminalId: 't1', projectId: 'p1', entry: { model }, autoFocus: false, switchState: null,
        handoff: { locked: false, incoming: null, offer() {}, take: () => handoff.incoming, ...handoff } }));
      const { props } = all.find(node => node.type === 'textarea');
      return { text: props.value, type: value => props.onChange({ target: { value } }), quote: all.find(node => node.type === QuoteChip)?.props.quote,
        pick: all.find(node => node.type === feed.ConversationDecorations.Provider)?.props.value.quote.pick, targets: marks.at(-1).targets };
    };
    return { show, box, moved, leave: draw.leave };
  };
  const mark = { seat: 'qa', name: '测试' }, copy = { version: 1, text: 'main’s copy', images: [], undelivered: [] }, old = view('old');
  old.show({}).type('and this'); old.show({}).pick('后端', 'the plan'); marks.at(-1).onTargets([mark]);
  const read = ({ text, quote, targets }) => [text, quote, targets], whole = ['and this', { who: '后端', excerpt: 'the plan' }, [mark]];
  assert.deepEqual(read(old.show({})), whole);
  Object.assign(old.box, { selectionStart: 3, selectionEnd: 3 }); page.activeElement = old.box; old.leave();
  const next = view('new');
  assert.deepEqual([read(next.show({ incoming: copy })), next.moved], [whole, ['focus', [3, 3]]]);
  // A view that comes later, not in the same commit, leaves the focus where it is.
  next.leave(); await settle();
  const later = view('later');
  assert.deepEqual([read(later.show({})), later.moved], [whole, []]);
});

test('a switch of the lead is said at the conversation’s box from the stop of the old session on, and the draft is written but not sent until it is done', t => {
  const run = runtime(), { NativeSession, modelOf } = nativeView(t, run), draw = run.mount(NativeSession, { focus() {}, setSelectionRange() {} }), model = modelOf('old');
  const cross = { changeId: 2, current: 'native', target: 'native', fromAgent: 'claude', toAgent: 'codex', toModel: 'gpt-6.2-sol',
    background: { count: null, known: false }, requestId: null, reason: null };
  const show = (switchState, locked) => {
    const all = elements(draw({ terminalId: 't1', projectId: 'p1', entry: { model }, autoFocus: false, switchState, handoff: { locked, incoming: null, offer() {}, take: () => null } }));
    return { box: all.find(node => node.type === 'textarea').props, send: all.find(node => node.props?.className === 'icon-button reading-send').props };
  };
  try {
    show({ ...cross, phase: 'waiting-turn' }, true).box.onChange({ target: { value: 'next step' } });
    for (const [phase, said] of [['waiting-turn', '正在停止当前会话，随后切换到 Codex · gpt-6.2-sol'], ['preparing', '正在切换到 Codex · gpt-6.2-sol'], ['switching', '正在切换到 Codex · gpt-6.2-sol']]) {
      const { box, send } = show({ ...cross, phase }, true);
      assert.deepEqual([box.placeholder, box.value, box.disabled, send.disabled], [said, 'next step', false, true], phase);
    }
    assert.equal(show({ ...cross, phase: 'stable', outcome: 'switched' }, false).send.disabled, false, 'sent by the owner once the switch is done');
  } finally { draw.leave(); }
});
