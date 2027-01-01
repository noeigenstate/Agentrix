const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

// A start that waits for free memory or CPU is told calmly where the work itself is told, starts by itself and is never the owner's to settle.
const none = () => null;
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);
const icons = new Proxy({}, { get: () => none });
const memory = { kind: 'resources', reason: 'memory', freePercent: 8 }, cpu = { kind: 'resources', reason: 'cpu', freePercent: 9.7 };

const item = (id, patch = {}) => ({ id, state: 'starting', role: '执行', title: id, startedAt: 1, endedAt: null, viewable: true, hidden: false, expected: null,
  seat: id, seatName: id, ...patch });
const terminal = (items = [], patch = {}) => ({ id: 't1', sessionId: null, status: 'codex', cliActive: true, agent: 'claude', codexActivity: 'complete', needsInput: null, prompts: [],
  waitingFor: null, mainTurn: { state: 'complete', updatedAt: 5, background: null }, agentUsage: { calls: [{ agent: 'Claude Code', model: 'opus', items }] }, ...patch });
const project = (terminals, patch = {}) => ({ id: 'p', name: 'p', kind: 'local', status: 'codex', cliActive: true, agent: 'claude', codexActivity: 'complete', unread: 0, error: null,
  lastCompletedAt: null, terminals, ...patch });

test('a role held for room is a wait of its own, never the owner’s; another at work or a real question comes first, and room again clears it', async () => {
  const { projectState } = await import('../src/shared/project-state.ts');
  const held = item('开发', { waitingFor: memory }), kindOf = (terminals, patch) => projectState(project(terminals, patch)).kind;
  const state = projectState(project([terminal([held])], { codexActivity: 'working' }));
  assert.deepEqual([state.kind, state.wait, state.items.map(({ id }) => id)], ['resources', memory, ['开发']]);
  const beside = projectState(project([terminal([held, item('审查', { state: 'running' })])]));
  assert.deepEqual([beside.kind, beside.items.map(({ id }) => id)], ['working', ['审查']], 'only the one at work is counted as working');
  assert.equal(kindOf([terminal([held, item('审查', { awaiting: true })])]), 'awaiting');
  assert.equal(kindOf([terminal([held], { needsInput: '允许运行命令？' })]), 'decide');
  assert.equal(kindOf([terminal([item('开发')])]), 'working', 'cleared: it starts');
  assert.equal(kindOf([terminal([{ ...held, state: 'done', endedAt: 9 }])]), 'complete', 'stopped during the wait');
});

test('a conversation held for room is a wait until it starts; a pane really at work keeps 正在处理, and an error is not hidden', async () => {
  const { projectState } = await import('../src/shared/project-state.ts');
  const turn = { mainTurn: { state: 'working', updatedAt: 5, background: null } }, busy = { codexActivity: 'working' };
  const kindOf = (terminals, patch) => projectState(project(terminals, patch)).kind;
  assert.equal(kindOf([terminal([], { ...turn, waitingFor: cpu })], busy), 'resources', 'a message sent to a released conversation');
  assert.equal(kindOf([terminal([], { cliActive: false, waitingFor: cpu })], { cliActive: false }), 'resources', 'a first start');
  assert.equal(kindOf([terminal([], { ...turn, waitingFor: cpu }), terminal([], turn)], busy), 'working');
  assert.equal(kindOf([terminal([], { waitingFor: cpu })], { error: 'boom' }), 'error');
  assert.equal(kindOf([terminal([], turn)], busy), 'working', 'cleared: it runs');
  assert.equal(kindOf([terminal()], { unread: 1 }), 'review', 'cleared: what was there before shows again');
});

test('the wait in words: memory or CPU, rounded down so 9.7 % never reads as the 10 % kept free, and no number when none is known', async () => {
  const { resourceWords } = await import('../src/shared/project-state.ts');
  assert.equal(resourceWords(memory, fill), '等待系统资源（内存剩余 8%）');
  assert.equal(resourceWords(cpu, fill), '等待系统资源（处理器剩余 9%）');
  assert.equal(resourceWords({ ...memory, freePercent: null }, fill), '等待系统资源');
});

test('the project card’s tag says the wait quietly, as no button and in no attention colour', t => {
  stubGlobals(t, { window: { agentrix: {} } });
  const view = hookHarness('src/features/workspace/ProjectPanel.tsx', { '@phosphor-icons/react': icons,
    './native-store.ts': { useNativeValue: select => select(new Map()), nativeTells: () => false }, './ProjectTerminals': { ProjectTerminals: none },
    './terminal-visibility.ts': require('../src/features/terminal/terminal-visibility.ts'), './active-terminal': { useActiveTerminal: none },
    './ActivityPane': { ActivityPane: none }, './SubagentChip': { SubagentChip: none }, './voice-input': { useVoice: () => ({}) }, './i18n': { t: fill },
    './time': { relativeTime: () => '', relativeTimeChange: () => null }, './shortcuts': { shortcut: none }, './ProjectImageDialog': {}, './IconButton': { IconButton: none } });
  t.after(() => view.dispose());
  const tag = terminals => elements(view.render('ProjectPanel', { project: project(terminals), hidden: false, focused: false, index: 0, onFocus: none }).result)
    .find(node => typeof node.props.className === 'string' && node.props.className.startsWith('status-badge'));
  for (const terminals of [[terminal([item('开发', { waitingFor: memory })])], [terminal([], { waitingFor: memory })]]) {
    const { type, props } = tag(terminals);
    assert.deepEqual([type, props.className.trim(), props.title], ['span', 'status-badge', '等待系统资源（内存剩余 8%）']);
    assert.ok(elements(props.children).some(node => node.props.children === '等待系统资源'));
  }
  assert.match(tag([terminal([item('开发')])]).props.className, /is-working/, 'cleared');
});

// The real session view over the given events, with the reading view's parts stood in by plain ones.
function session(t, events) {
  const stopped = [], bridge = { interrupt: async (...args) => { stopped.push(args); return { ok: true }; } };
  stubGlobals(t, { window: { agentrix: { nativeSession: bridge } }, document: { activeElement: null, hidden: false } });
  const REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/, words = { t: fill, currentLanguage: () => 'zh' }, part = name => ({ [name]: none });
  const WorkingLine = () => null, ConversationFeed = () => null, Provider = () => null, OwnerDecisionLine = () => null;
  const { applyEvents, emptyModel } = rendererLoader({}, REAL)('src/features/native-session/native-model.ts');
  const { model } = applyEvents(emptyModel(), events.map(([type, payload, itemId = null], index) => ({ schemaVersion: 1, eventId: `e${index}`, sequence: index + 1, connectionEpoch: 'ep1',
    provider: 'claude', transport: 'claude-sdk', projectId: 'p', terminalId: 't1', runtimeSessionId: 'rs1', providerSessionId: null, runId: null, turnId: 'turn1', itemId,
    receivedAtMs: index + 1, occurredAtMs: index + 1, replay: false, type, payload })));
  const feed = { ...Object.fromEntries(['AgentMark', 'PendingPromptEntries', 'QuoteChip', 'ResultActions', 'ResultChecks', 'ResultLead', 'ResultStatus', 'TimelineStep',
    'UserImages', 'MentionPalette', 'MentionTargets', 'commandList', 'pastedPicture', 'missedWords'].map(name => [name, none])),
  WorkingLine, OwnerDecisionLine, latestResult: () => null, turnOpen: () => true, opensRound: () => false,
  quoteExcerpt: text => text, withQuote: (quote, text) => text, splitQuote: text => ({ quote: null, who: null, rest: text }), composerAria: () => ({}), isCommandDraft: () => false,
  leadMarked: (names, text) => text, blocks: entries => entries, useCommandPalette: () => ({ open: false, keys: () => false, dismiss() {} }),
  useComposerHistory: () => ({ keys: () => false, forget() {}, recalled: false }), useMentions: () => ({ addressed: { lead: true, roles: [] }, keys: () => false, trackCaret() {}, focused() {} }),
  useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, toBottom() {}, holdPosition() {} }), useVisibleTail: () => ({ earlier: 0, hasEarlier: false, showEarlier: async () => {} }) };
  // Hooks that keep state, refs and memos; effects do not run.
  const slots = []; let cursor = 0;
  const slot = make => slots[cursor++] ??= make(), skip = () => { cursor++; };
  const useMemo = (make, deps) => { const kept = slot(() => ({})); if (!kept.deps || deps.some((value, at) => !Object.is(value, kept.deps[at])))
    Object.assign(kept, { value: make(), deps }); return kept.value; };
  const hooks = { ...React, useMemo, useCallback: (call, deps) => useMemo(() => call, deps), useRef: current => slot(() => ({ current })), useEffect: skip, useLayoutEffect: skip,
    useState: initial => { const kept = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
      return [kept.value, next => { kept.value = typeof next === 'function' ? next(kept.value) : next; }]; }, useSyncExternalStore: (subscribe, read) => read() };
  const saysOwner = node => node.type?.name === 'DecisionWord' || /待回答|待批准|待决定/.test([node.props.children, node.props.label].filter(said => typeof said === 'string').join());
  const { NativeSession } = rendererLoader({ react: hooks, './i18n': words, '@phosphor-icons/react': icons, './feed-parts': feed,
    './native-store.ts': { dismissNative() {}, placeSession: () => () => {}, loadEarlierNativeHistory: async () => false,
      nativeShown: () => true, resolveSwitch: state => state ?? null, useNativeEntry: none },
    './ConversationFeed': { ConversationDecorations: { Provider }, ConversationFeed, RoleStepLabel: none, latestModel: none,
      useLeadSpeaker: () => ({ name: '总指挥', detail: null, mark: null, lead: '总指挥', members: [] }) },
    './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (box, hints) => hints[0] }, './action-text': { actionText: () => '' },
    './voice-input': { dictateInto: () => () => {}, voiceBoxChanged() {}, useVoice: () => false }, './VoiceButton': part('VoiceButton'), './VoiceUndoBar': part('VoiceUndoBar'),
    './useComposerActions.ts': { useComposerActions: () => ({ renewing: false, menu: null, panel: null, told: null, forget() {}, close() {} }) },
    './useNativeCommands.ts': { useNativeCommands: () => [] },
    './NativeRequestCard': part('NativeRequestCard'), './NewConversationAsk': {}, './NativePanel': part('NativePanel'), './NativeToast': part('NativeToast'),
    './SwitchNotice': { asksChoice: () => false, asksMode: () => false, SwitchLine: none, SwitchQuestion: none, ModeQuestion: none } }, REAL)('src/features/native-session/NativeSessionView.tsx');
  const handoff = { locked: false, incoming: null, offer() {}, take: none };
  return { stopped, draw(waitingFor) {
    cursor = 0;
    const all = elements(NativeSession({ terminalId: 't1', projectId: 'p', entry: { model, dismissed: null, handoff: null }, autoFocus: false, handoff, waitingFor,
      roleAwaiting: false, onError() {}, onOpenLink() {} }));
    const conversation = all.find(node => node.type === Provider), shown = elements([conversation, conversation.props.value.status]);
    return { line: shown.find(node => node.type === WorkingLine)?.props ?? null, running: conversation.props.value.running,
      asksOwner: shown.some(node => node.type === OwnerDecisionLine || saysOwner(node)), stop: all.find(node => node.type === 'button' && node.props['aria-label'] === '中断（Esc）') };
  } };
}

test('the conversation’s status line says the wait, keeps the stop and asks nothing of the owner; it goes when the wait is over', async t => {
  const { stopped, draw } = session(t, [['session.state', { state: 'idle', reason: null }], ['item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'hi' } }, 'a1']]);
  assert.deepEqual([draw(null).line, !!draw(null).stop], [null, false]);
  const held = draw(memory);
  assert.equal(held.line.label, '等待系统资源（内存剩余 8%）');
  assert.equal(held.line.waiting, true, 'its silence is never told as an agent gone quiet');
  assert.deepEqual([held.asksOwner, held.running], [false, false], 'the round that ended stays ended');
  held.stop.props.onClick();
  await Promise.resolve();
  assert.deepEqual(stopped.map(args => args.slice(0, 2)), [['t1', 'rs1']]);
  const over = draw(null);
  assert.deepEqual([over.line, !!over.stop], [null, false]);
});

test('with a round under way the wait replaces the thinking line, and the line thinks again after it', t => {
  const { draw } = session(t, [['session.state', { state: 'running', reason: null }], ['turn.started', { origin: 'user', clientMessageId: null }]]);
  assert.equal(draw(cpu).line.label, '等待系统资源（处理器剩余 9%）');
  const after = draw(null).line;
  assert.deepEqual([after.label, after.waiting], ['正在思考', false]);
});

test('a request that is open asks the owner in the same line', t => {
  const { draw } = session(t, [['session.state', { state: 'running', reason: null }], ['turn.started', { origin: 'user', clientMessageId: null }],
    ['request.opened', { requestId: 'q1', kind: 'command', blocking: true }]]);
  assert.equal(draw(null).asksOwner, true);
});

test('a session that ended shows no wait', t => {
  const { draw } = session(t, [['session.state', { state: 'stopped', reason: null }]]);
  assert.deepEqual([draw(memory).line, !!draw(memory).stop], [null, false]);
});
