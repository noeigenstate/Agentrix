const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { rendererLoader } = require('./helpers/hook-harness.cjs');

// A session without a terminal answers in batches about one frame apart. Its news must redraw only its own view: no other card, no other
// pane list and no other session view, and in its own conversation the messages that did not change keep their objects. Typing in its box
// redraws the box alone. A redraw here is what React does: a store reader renders again when the value it reads changes (Object.is), and a
// child renders again when its element is new.

const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? `{${name}}`);
const words = { t: fill, currentLanguage: () => 'zh' };
const none = () => null;
// Every relative module is compiled for real unless stood in; style sheets and data are not code.
const REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/;
const elements = node => Array.isArray(node) ? node.flatMap(elements) : React.isValidElement(node) ? [node, ...elements(node.props.children)] : [];
const settle = async () => { for (let round = 0; round < 20; round++) await Promise.resolve(); };

// The hooks of components drawn one at a time by name. A state setter and a ref keep their identity, effects do not run, and a store reader
// counts a redraw of its component each time the store tells it of a change to the value it read.
function runtime() {
  const instances = new Map();
  let current = null;
  const slot = make => { const { slots } = current, index = current.cursor++; if (!(index in slots)) slots[index] = make(); return slots[index]; };
  const same = (a, b) => !!a && !!b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const hooks = {
    ...React,
    useState: initial => {
      const box = slot(() => { const made = { value: typeof initial === 'function' ? initial() : initial }; made.set = next => { made.value = typeof next === 'function' ? next(made.value) : next; }; return made; });
      return [box.value, box.set];
    },
    useRef: initial => slot(() => ({ current: initial })),
    useMemo: (factory, deps) => { const memo = slot(() => ({})); if (!same(deps, memo.deps)) Object.assign(memo, { value: factory(), deps }); return memo.value; },
    useCallback: (callback, deps) => hooks.useMemo(() => callback, deps),
    useEffect: () => { current.cursor++; }, useLayoutEffect: () => { current.cursor++; }, useId: () => slot(() => `id-${current.cursor}`),
    useSyncExternalStore: (subscribe, snapshot) => {
      const instance = current, reader = slot(() => ({ subscribed: false }));
      reader.snapshot = snapshot; reader.value = snapshot();
      if (!reader.subscribed) {
        reader.subscribed = true;
        subscribe(() => { const value = reader.snapshot(); if (!Object.is(value, reader.value)) { reader.value = value; instance.redraws++; } });
      }
      return reader.value;
    },
  };
  return {
    hooks,
    render(name, component, props) {
      current = instances.get(name) ?? { slots: [], cursor: 0, redraws: 0 };
      instances.set(name, current); current.cursor = 0;
      try { return component(props); } finally { current = null; }
    },
    redraws: name => instances.get(name)?.redraws ?? 0,
  };
}

function stream(terminalId, sessionId) {
  let sequence = 0;
  return (type, payload, extra = {}) => ({ schemaVersion: 1, eventId: `${terminalId}-e${++sequence}`, sequence, connectionEpoch: 'ep1', provider: 'claude', transport: 'claude-sdk',
    projectId: `p-${terminalId}`, terminalId, runtimeSessionId: sessionId, providerSessionId: null, runId: null, turnId: 'turn1', itemId: null, receivedAtMs: sequence,
    occurredAtMs: sequence, replay: false, type, payload, ...extra });
}
const said = (ev, id, text, kind = 'agent-message') => ev('item.upsert', { kind, status: 'completed', content: { text } }, { itemId: id });

// Projects with one native session each (two unless told), on the real store and the real draft handoff, and the card, its pane list, each
// pane's handoff and each session view drawn on the counting hooks.
async function window2(t, count = 2) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const run = runtime(), emit = [], snapshots = {}, ids = Array.from({ length: count }, (_, index) => `t${index + 1}`);
  for (const id of ids) {
    const ev = stream(id, `rs-${id}`);
    snapshots[id] = { ev, value: { runtimeSessionId: `rs-${id}`, lastSequence: 3, events: [ev('session.state', { state: 'running', reason: null }), said(ev, 'u1', 'hello', 'user-message'), said(ev, 'a1', 'hi')] } };
  }
  const bridge = { onEvent: listener => { emit.push(listener); return () => {}; }, snapshot: async id => ({ ok: true, value: snapshots[id].value }) };
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { agentrix: { nativeSession: bridge } } });
  const store = rendererLoader({ react: run.hooks }, /native-(model|bridge)\.ts$/)('src/features/native-session/native-store.ts');
  t.after(() => { store.disposeNativeStore(); if (saved) Object.defineProperty(globalThis, 'window', saved); else delete globalThis.window; });
  const handoff = rendererLoader({ react: run.hooks, './native-store.ts': store }, /native-bridge\.ts$/)('src/features/native-session/draft-handoff.ts');
  const shared = { react: run.hooks, './native-store.ts': store, './i18n': words, '@phosphor-icons/react': new Proxy({}, { get: () => none }) };
  const { ProjectPanel } = rendererLoader({ ...shared, './ProjectTerminals': { ProjectTerminals: none }, './active-terminal': { useActiveTerminal: () => null, setActiveTerminal() {} },
    './ActivityPane': { ActivityPane: none }, './SubagentChip': { SubagentChip: none }, './AgentBrandIcon.ts': { brandIconOf: () => null },
    './voice-input': { useVoice: () => ({}), toggleDictation() {} }, './shortcuts': { shortcut: none }, './ProjectImageDialog': { ProjectImageDialog: none },
    './IconButton': { IconButton: none }, './time': { relativeTime: () => '', relativeTimeChange: () => null } }, /terminal-visibility|agent-label|owner-mention/)('src/features/workspace/ProjectPanel.tsx');
  // The note over each card is the real one: it reads its own session from the store.
  const { NativePathNote } = rendererLoader(shared, REAL)('src/features/native-session/NativePathNote.tsx');
  const { ProjectTerminals } = rendererLoader({ ...shared, './draft-handoff.ts': handoff, './LeadStart': { LeadStart: none },
    './TerminalPane': { TerminalPane: none },
    './NativePathNote': { NativePathNote }, './NativeToast': { NativeToast: none },
    './NativeSessionView': { NativeSessionView: none }, './useProjectReorder': { TERMINAL_SPLITS: {}, useReorder: () => ({}) } }, /terminal-visibility/)('src/features/terminal/ProjectTerminals.tsx');
  const { NativeSessionView } = sessionModule(run.hooks, store);
  for (const id of ids) store.ensureNativeSession(id);
  await settle();
  const projects = ids.map(id => ({ id: `p-${id}`, name: id, kind: 'ssh', status: 'codex', error: 'boom', lastCompletedAt: null, terminals: [{ id, title: id, sessionId: null, status: 'stopped', nativeMode: 'claude-sdk', nativeRuntimeSessionId: `rs-${id}` }] }));
  const draw = () => projects.map(project => {
    const id = project.terminals[0].id;
    run.render(`card ${id}`, ProjectPanel, { project, index: 0, hidden: false, focused: false, fontSize: 13, activityOpen: false, onFocus() {}, onAction: async () => {}, onError() {}, onOpenLink() {}, onRevealProject() {} });
    const grid = run.render(`grid ${id}`, ProjectTerminals, { project, focused: false, fontSize: 13, activeId: null, setActiveId() {}, onExpand() {}, onAction: async () => {}, onError() {}, onOpenLink() {} });
    // The pane's handoff wrapper, drawn again by itself as React does when the store tells it: its child is what it hands the session view.
    const split = elements(grid).find(element => element.type.name === 'WithHandoff');
    const handoff = () => run.render(`handoff ${id}`, split.type, split.props).props.children;
    const note = elements(handoff()).find(element => element.type === NativePathNote);
    run.render(`note ${id}`, NativePathNote, note.props);
    run.render(`view ${id}`, NativeSessionView, { terminalId: id, projectId: project.id, handoff: {}, onError() {}, onOpenLink() {} });
    return { body: handoff(), handoff };
  });
  return { run, store, draw, emit: event => emit.forEach(listener => listener(event)), ev: id => snapshots[id].ev };
}

// NativeSessionView.tsx on the given hooks, with the reading view's parts stood in by plain ones; the view's own helpers are real.
function sessionModule(hooks, store, feed = sessionFeed()) {
  const parts = { turnOpen: () => false, AgentMark: none, PendingPromptEntries: none, QuoteChip: none, quoteExcerpt: text => text, withQuote: (quote, text) => text, ResultActions: none,
    ResultChecks: none, ResultLead: none, ResultStatus: none, TimelineStep: none, UserImages: none, WorkingLine: none, OwnerDecisionLine: none, pastedPicture: none, latestResult: () => null,
    MentionPalette: none, MentionTargets: none, commandList: none, composerAria: () => ({}), isCommandDraft: () => false, leadMarked: (names, text) => text, missedWords: none,
    sendToRoom: async () => ({ delivered: false, missed: [] }), blocks: entries => entries,
    useCommandPalette: () => ({ open: false, keys: () => false, dismiss() {} }), useComposerHistory: () => ({ keys: () => false, forget() {}, recalled: false }),
    useMentions: () => ({ addressed: { lead: true, roles: [] }, keys: () => false, trackCaret() {} }),
    useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, toBottom() {}, holdPosition() {} }),
    useVisibleTail: () => ({ earlier: 0, hasEarlier: false, showEarlier: async () => {} }) };
  const quotes = rendererLoader({}, REAL)('src/features/reading/message-quote.ts');
  return rendererLoader({ react: hooks, './native-store.ts': store, './i18n': words, '@phosphor-icons/react': new Proxy({}, { get: () => none }),
    './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (box, hints) => hints[0] }, './action-text': { actionText: () => '' },
    './ConversationFeed': feed, './feed-parts': { ...parts, splitQuote: quotes.splitQuote, opensRound: () => false }, './voice-input': { dictateInto: () => () => {}, voiceBoxChanged: () => {} }, './VoiceButton': { VoiceButton: none }, './VoiceUndoBar': { VoiceUndoBar: none },
    './useComposerActions.ts': { useComposerActions: () => ({ renewing: false, menu: null, panel: null, told: null, forget() {}, close() {} }) },
    './useNativeCommands.ts': { useNativeCommands: () => [] }, './NativeRequestCard': { NativeRequestCard: none }, './NewConversationAsk': {}, './NativePanel': { NativePanel: none },
    './NativeToast': { NativeToast: none }, './SwitchNotice': { asksChoice: () => false, asksMode: () => false, SwitchLine: none, SwitchQuestion: none, ModeQuestion: none },
  }, REAL)('src/features/native-session/NativeSessionView.tsx');
}
// The lead's speaker is made anew on every render, as the real one is; its members list keeps its identity.
function sessionFeed() {
  const members = [];
  return { ConversationDecorations: { Provider: function Provider() {} }, ConversationFeed: function ConversationFeed() {}, RoleStepLabel: none,
    latestModel: () => null, useLeadSpeaker: () => ({ name: '总指挥', detail: null, mark: React.createElement('i'), lead: '总指挥', members }) };
}

test('fifty batches of one session redraw no other card, pane list or session view, and the view under each handoff stays the same element', async t => {
  const w = await window2(t);
  const before = w.draw(), ev = w.ev('t1');
  for (let batch = 0; batch < 50; batch++) {
    w.emit(ev('item.delta', { channel: 'text', text: 'x' }, { itemId: 'a2' }));
    t.mock.timers.tick(16);
  }
  assert.equal(w.store.nativeItem('t1', 'a2').deltas.text, 'x'.repeat(50), 'all fifty batches reached the store');
  assert.equal(w.run.redraws('view t1'), 50, 'the answering session’s own view draws each batch');
  for (const name of ['card t2', 'grid t2', 'view t2', 'handoff t2', 'note t2', 'card t1', 'grid t1']) assert.equal(w.run.redraws(name), 0, `${name} is not redrawn`);
  for (const pane of before) assert.equal(pane.handoff(), pane.body, 'the handoff hands the same element on: the session view under it is not drawn again');
});

test('with twelve cards, news of one native session redraws none of the other eleven: card, pane list, handoff, path note or session view', async t => {
  const w = await window2(t, 12), ev = w.ev('t1');
  w.draw();
  for (let batch = 0; batch < 10; batch++) {
    w.emit(ev('item.delta', { channel: 'text', text: 'x' }, { itemId: 'a2' }));
    t.mock.timers.tick(16);
  }
  assert.equal(w.run.redraws('view t1'), 10, 'the answering session’s own view draws each batch');
  for (let index = 2; index <= 12; index++) {
    for (const part of ['card', 'grid', 'handoff', 'note', 'view']) assert.equal(w.run.redraws(`${part} t${index}`), 0, `${part} t${index} is not redrawn`);
  }
});

test('a new batch keeps every unchanged message of the conversation as the same object; a turn’s end remakes its steps and not its messages', () => {
  const load = rendererLoader({ './i18n': words, './feed-parts': { opensRound: () => false, splitQuote: text => ({ rest: text }) } }, REAL);
  const { nativeEntries } = load('src/features/native-session/native-entries.ts'), { applyEvents, emptyModel } = load('src/features/native-session/native-model.ts');
  const ev = stream('t1', 'rs1');
  let { model } = applyEvents(emptyModel(), [ev('session.state', { state: 'running', reason: null }), said(ev, 'u1', 'hello', 'user-message'), said(ev, 'a1', 'first'),
    ev('item.upsert', { kind: 'command', status: 'in_progress', content: { command: 'npm test' } }, { itemId: 'c1' }), said(ev, 'a2', 'go')]);
  const first = nativeEntries(model);
  ({ model } = applyEvents(model, [ev('item.delta', { channel: 'text', text: 'ing' }, { itemId: 'a2' })]));
  const second = nativeEntries(model);
  assert.deepEqual(second.map((entry, index) => entry === first[index]), [true, true, true, false], 'only the growing answer is a new entry');
  assert.match(second[3].text, /ing$/);
  ({ model } = applyEvents(model, [ev('session.state', { state: 'idle', reason: null })]));
  const settled = nativeEntries(model);
  assert.deepEqual(settled.map((entry, index) => entry === second[index]), [true, true, false, true], 'the step left open is remade as cut off; the messages stay');
  assert.equal(settled[2].tool.done, true);
});

// One session's view on its own, over the given events.
function oneSession(t, events) {
  const run = runtime(), feed = sessionFeed();
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: {} });
  t.after(() => { if (saved) Object.defineProperty(globalThis, 'window', saved); else delete globalThis.window; });
  const store = { dismissNative() {}, loadEarlierNativeHistory: async () => false, nativeShown: () => true, resolveSwitch: terminal => terminal ?? null, useNativeEntry: () => undefined };
  // The room loads as chunks of their own; here a chunk is marked lazy as React's are, with its loader for the test to open.
  const hooks = { ...run.hooks, lazy: open => ({ $$typeof: Symbol.for('react.lazy'), open }) };
  const { NativeSession } = sessionModule(hooks, store, feed), { applyEvents, emptyModel } = rendererLoader({}, REAL)('src/features/native-session/native-model.ts');
  const ev = stream('t1', 'rs1');
  const { model } = applyEvents(emptyModel(), [ev('session.state', { state: 'idle', reason: null }), ...events(ev)]);
  const props = { terminalId: 't1', projectId: 'p1', entry: { model, dismissed: null, noteDismissed: false, handoff: null }, autoFocus: false,
    handoff: { locked: false, incoming: null, offer() {}, take: () => null }, onError() {}, onOpenLink() {} };
  return () => {
    const all = elements(run.render('session', NativeSession, props));
    const lazy = all.filter(element => element.type?.$$typeof === Symbol.for('react.lazy'));
    return { conversation: all.find(element => element.type === feed.ConversationDecorations.Provider), history: lazy[0], live: lazy[1], box: all.find(element => element.type === 'textarea'),
      entries: all.find(element => element.type === feed.ConversationFeed)?.props.entries };
  };
}

test('a new language writes the conversation again, both ways, and the same one keeps it as drawn', t => {
  const { t: say, currentLanguage } = words;
  t.after(() => Object.assign(words, { t: say, currentLanguage }));
  const speak = language => Object.assign(words, { currentLanguage: () => language, t: (text, values) => `${language}:${fill(text, values)}` });
  speak('zh');
  const draw = oneSession(t, ev => [said(ev, 'u1', 'hello', 'user-message'), ev('context.compacted', { trigger: 'manual', preTokens: null, postTokens: null })]);
  const line = () => draw().entries.find(entry => entry.notice).text;
  assert.match(line(), /^zh:/);
  assert.equal(draw().conversation, draw().conversation, 'nothing new: the conversation keeps its element');
  for (const language of ['en', 'zh']) { speak(language); assert.match(line(), new RegExp(`^${language}:`)); }
});

test('typing twenty characters in a native session’s box redraws neither the conversation nor the room’s history and live items', async t => {
  const draw = oneSession(t, ev => [said(ev, 'u1', 'hello', 'user-message'), said(ev, 'a1', 'hi')]);
  const shallowSame = (a, b) => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(key => Object.is(a[key], b[key]));
  const first = draw();
  assert.ok(first.conversation && first.history && first.live, 'the conversation, the room’s history and its live items are drawn');
  assert.equal((await first.history.type.open()).default.$$typeof, Symbol.for('react.memo'), 'the history is skipped when its props are the same');
  assert.equal((await first.live.type.open()).default.$$typeof, Symbol.for('react.memo'), 'the live items are skipped when their props are the same');
  let last = first, conversationRedraws = 0, roomRedraws = 0;
  for (const key of 'abcdefghijklmnopqrst') {
    last.box.props.onChange({ target: { value: last.box.props.value + key } });
    const next = draw();
    if (next.conversation !== last.conversation) conversationRedraws++;
    if (!shallowSame(next.history.props, last.history.props) || !shallowSame(next.live.props, last.live.props)) roomRedraws++;
    last = next;
  }
  assert.equal(last.box.props.value, 'abcdefghijklmnopqrst', 'every key reached the box');
  assert.equal(conversationRedraws, 0, 'the conversation keeps its element');
  assert.equal(roomRedraws, 0, 'the room’s history and live items get the same props');
});
