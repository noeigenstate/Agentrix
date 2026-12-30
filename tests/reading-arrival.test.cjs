const { test } = require('node:test');
const assert = require('node:assert/strict');
const { conversationView } = require('./helpers/conversation-view.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const React = require('react');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { readCss } = require('./helpers/css-rules.cjs');
const { advance, emptyArrival, turnEnter } = require('../src/features/reading/live-arrival.ts');
const { applyEvents, emptyModel } = require('../src/features/native-session/native-model.ts');
const { createEventStream } = require('../electron/shared/native-events.cjs');

globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
// What a conversation says of before its view opened comes a moment after the view (a resumed session is ready before its talk is read back): it is no news.
const none = () => null, NOW = 1_000_000;
const said = (id, role, at) => ({ id, role, at, text: `${role} ${id}` });
const old = [said('left-out', 'assistant', NOW + 5), said('u1', 'user', NOW - 900), said('a1', 'assistant', NOW - 800)];
function feed(t) {
  t.mock.method(Date, 'now', () => NOW);
  const decorations = { start: 0, status: null, running: false, beforeResult: null, afterResult: null };
  const view = conversationView({
    './useVisibleTail': require('../src/features/reading/useVisibleTail.ts'),
    './result-round': { latestResult: none, writtenBy: () => [], unconfirmed: () => false, failureReason: () => '', roundStartAt: none },
    './reply-links.ts': { generatedCopies: () => new Map(), replyLinkPath: async () => null, openReplyLink() {} },
    './useReadingPaths': { useReadingPaths: () => ({ ref: { current: null } }) }, './ReplyQuote': { quotedAsks: () => [], ReplyQuote: none },
    './Timeline': { TimelineStep: none, AgentTurnItem: none, AgentMark: none, stepTime: () => '' },
    './ResultCard': { RunningStatus: none, StepState: none, groupSummary: () => '', ImageProgress: none }, './FileCards': { FileCards: none, previewable: () => false },
  }, { useContext: () => decorations });
  t.after(() => view.dispose());
  // What enters: the turns by their record, and the inserts by what they draw.
  return (entries, inserts = []) => {
    const tree = elements(view.render('ConversationFeed', { agent: 'claude', projectId: 'p', live: true, onError() {}, entries, inserts }).result);
    return tree.flatMap(({ props }) => props?.turn && props.enter ? [props.turn.id] : props?.entry && props.enter ? [props.entry.id]
      : typeof props?.children === 'string' && props.value ? [props.children] : []);
  };
}

test('the talk of before the view opened stands at once; the message under it and every answer after it enter as before', t => {
  const draw = feed(t), sent = [{ key: 'pending:p', at: NOW + 1, pending: true, text: 'next', node: 'bubble' }];
  assert.deepEqual(draw([]), []);
  assert.deepEqual(draw([], sent), ['bubble']);
  assert.deepEqual(draw(old, sent), ['bubble'], 'none of it, nor the line above it that names no time of its own');
  const echo = { ...said('u2', 'user', NOW + 10), text: 'next' };
  assert.deepEqual(draw([...old, echo]), []);
  assert.deepEqual(draw([...old, echo, said('a2', 'assistant', NOW + 20)]), ['a2']);
  assert.deepEqual(draw([...old, echo, said('a2', 'assistant', NOW + 20), said('u3', 'user', NOW - 5)]), ['a2', 'u3'], 'a clock that runs behind hides no news');
});

test('an answer that comes into an empty conversation enters, also with the old talk in the same drawing', t => {
  const empty = feed(t);
  empty([]);
  assert.deepEqual(empty([said('a9', 'assistant', NOW + 9)]), ['a9']);
  const both = feed(t);
  both([]);
  assert.deepEqual(both([...old, said('u2', 'user', NOW + 10), said('a2', 'assistant', NOW + 20)]), ['u2', 'a2']);
});

test('one room item of before the view opened stands as several do; one said since enters', t => {
  const first = feed(t), item = (key, at) => ({ key, at, room: true, node: key });
  first([]);
  assert.deepEqual(first([], [item('run:1', NOW - 5)]), []);
  assert.deepEqual(first([], [item('run:1', NOW - 5), item('run:2', NOW + 5)]), ['run:2']);
});

test('a message sent as the conversation opened does not enter again when its own copy comes, while the talk is read back or after', () => {
  const sent = [{ key: 'pending:p', text: ' next ' }], echo = { id: 'u2', kind: 'user', text: 'next' };
  for (const restoring of [false, true]) {
    const opened = advance(emptyArrival(), { live: true, restoring: true, turns: [], inserts: sent });
    const state = advance(opened, { live: true, restoring, turns: [], inserts: sent });
    const copied = advance(state, { live: true, restoring, turns: [echo], inserts: [] });
    const after = advance(copied, { live: true, restoring: false, turns: [echo], inserts: [] });
    assert.deepEqual([turnEnter(copied, 'u2'), copied.pendingTexts.size], [undefined, 0]);
    assert.equal(turnEnter(advance(after, { live: true, restoring: false, turns: [echo, { ...echo, id: 'u3' }], inserts: [] }), 'u3'), 'user', 'the same words said again enter');
  }
});

test('the room stays as far down as the start screen had it when main’s page leaves its items to the live room; records with nothing drawn make no space', t => {
  const mount = first => {
    let groups = first;
    const view = hookHarness('src/features/room/RoomHistory.tsx', { '@phosphor-icons/react': { Question: none }, './room.css': {},
      './useRoomHistory': { useRoomHistory: () => ({ groups, more() {}, loading: false, done: true, pages: 1 }), ROOM_PAGE: 20 }, './i18n': { t: text => text },
      './ConversationFeed': { ConversationDecorations: React.createContext(null) }, './feed-parts': {}, './room-shown': { showInHistory() {} }, './RoomLive': {},
      './room-entries': { withLive: found => found.map(group => ({ ...group, entries: [] })), historyIds: () => [] },
      './useRoomLive': { usePaneEntries: () => new Map() }, './useSeatNames.ts': {}, './role-steps.ts': {} });
    t.after(() => view.dispose());
    return next => { groups = next; return view.render('RoomHistory', { projectId: 'p', terminalId: 't', session: 's', scroller: { current: null }, onError() {} }).result.props.className; };
  };
  const held = [{ segment: { id: 's' }, entries: [{ id: 'e' }] }], opened = mount(held), alone = mount([]);
  assert.deepEqual([opened(held), opened([])], ['room-history has-history', 'room-history has-history']);
  assert.deepEqual([alone([]), alone(held)], ['room-history', 'room-history']);
});

test('the line of a conversation on its way takes no room under the room’s items, and the way to the newest message lies over the speakers’ pictures', () => {
  const rule = (file, selector) => readCss(file).blocks.find(({ selectors, context }) => !context.length && selectors.includes(selector)).properties;
  // The gap before it, its own height and its drop are all taken back.
  assert.equal(rule('src/features/room/room-live.css', '.room-live ~ .reading-status.is-opening').margin, 'calc(var(--drop) - var(--step-space)) 0 calc(-1lh - var(--drop))');
  const layer = (file, selector) => Number(rule(file, selector)['z-index'] ?? 0);
  assert.ok(layer('src/features/reading/reading.css', '.reading-latest') >= layer('src/features/reading/reading-flow.css', '.reading-node'));
});

// The view of a session that goes on with an earlier talk, with what main says of it; where its working line stands: in the talk's last turn, or on its own under the sent message.
function working(t) {
  const fill = text => text, words = { t: fill, currentLanguage: () => 'zh' }, icons = { '@phosphor-icons/react': new Proxy({}, { get: () => none }) };
  const REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/, real = rendererLoader({ ...icons, './i18n': words }, REAL), { turnOpen, opensRound } = real('src/features/reading/result-round.ts');
  const own = rendererLoader({ ...icons, './i18n': words, './feed-parts': { opensRound } }, REAL), use = name => own(`src/features/native-session/${name}.ts`);
  const events = [], stream = createEventStream({ agent: 'claude', transport: 'claude-sdk', projectId: 'p1', terminalId: 'still', runtimeSessionId: 'rs1' }, event => events.push(event));
  const parts = { turnOpen, blocks: entries => entries, latestResult: none, commandList: none, composerAria: () => ({}), isCommandDraft: () => false, TimelineStep() {}, WorkingLine() {}, PendingPromptEntries() {},
    useCommandPalette: () => ({ keys: () => false, dismiss() {} }), useComposerHistory: () => ({ forget() {} }), useMentions: () => ({}), useVisibleTail: () => ({ earlier: 0, hasEarlier: false }),
    useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, toBottom() {}, holdPosition() {} }) }, Provider = () => {};
  stubGlobals(t, { window: Object.assign(new EventTarget(), { agentrix: { nativeSession: {} } }) });
  const view = hookHarness('src/features/native-session/NativeSessionView.tsx', { ...icons, './i18n': words, './feed-parts': parts, './TaskLine': { TaskLine() {} }, './action-text': { actionText: none },
    './ConversationFeed': { ConversationDecorations: { Provider }, ConversationFeed() {}, latestModel: none, useLeadSpeaker: () => ({ name: '总指挥', members: [] }) },
    './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (box, hints) => hints[0] }, './voice-input': { dictateInto: () => () => {}, voiceBoxChanged() {}, useVoice: () => ({}) },
    './useNativeCommands.ts': { useNativeCommands: () => [] }, './useComposerActions.ts': { useComposerActions: () => ({}) }, './SwitchNotice': { asksChoice: () => false, asksMode: () => false },
    ...Object.fromEntries(['VoiceButton', 'VoiceUndoBar', 'NativeRequestCard', 'NewConversationAsk', 'NativePanel', 'NativeToast', 'NativeCutOff', 'native-billing-link.ts'].map(name => [`./${name}`, {}])),
    ...Object.fromEntries(['native-entries', 'native-notices', 'native-composer', 'native-pictures'].map(name => [`./${name}.ts`, use(name)])), './native-words': use('native-words') });
  t.after(() => view.dispose());
  const item = (kind, id, content = {}) => stream.publish('item.upsert', { kind, status: 'completed', content: { text: id, ...content } }, { itemId: id });
  return { stream, item, ask: id => { stream.publish('input.receipt', { clientMessageId: id, status: 'queued' }); item('user-message', id, { clientMessageId: id }); },
    begin: id => { stream.turn(`turn-${id}`); stream.publish('turn.started', { origin: 'user', clientMessageId: id }); },
    line: () => { const entry = { model: applyEvents(emptyModel(), events).model }, handoff = { incoming: null, offer() {}, take: none };
      const all = elements(view.render('NativeSession', { terminalId: 'still', projectId: 'p1', entry, handoff, onError() {}, onOpenLink() {} }).result);
      return all.find(({ type }) => type === Provider).props.value.status ? 'in the turn' : all.some(({ type, props }) => type === parts.TimelineStep && props.state === 'running') ? 'under the message' : 'none'; } };
}

test('the working line of a round stays under the message that opened it until that is in the conversation; behind a running reply it stays in the reply', t => {
  const { stream, item, ask, begin, line } = working(t);
  item('user-message', 'before'); item('agent-message', 'an earlier answer'); stream.publish('session.state', { state: 'idle', reason: null });
  assert.equal(line(), 'none');
  begin('first'); ask('first');
  assert.equal(line(), 'under the message', 'never in the earlier answer, which would move everything up and back');
  stream.publish('input.receipt', { clientMessageId: 'first', status: 'consumed' });
  assert.equal(line(), 'under the message');
  item('agent-message', 'reply'); ask('second');
  assert.equal(line(), 'in the turn');
});
