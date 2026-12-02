const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const jsx = require('react/jsx-runtime');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { parseAgentScreen, waitingTitle } = require('../src/features/agents/agent-screen.ts');
const { blocks } = require('../src/features/reading/useVisibleTail.ts');

// Typing in the reading view's message box redraws the box only: the conversation and the room's history and live items above and in it keep
// their elements, so React skips them. A redraw here is what React would do: a child whose element is new (or whose context value is new) renders
// again, unless it is a memo whose props are all the same.
const elements = node => Array.isArray(node) ? node.flatMap(elements) : React.isValidElement(node) ? [node, ...elements(node.props.children)] : [];
const shallowSame = (a, b) => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(key => Object.is(a[key], b[key]));
const idle = ['› Ask Codex to do anything', '', 'gpt-6.1-sol · high · 100% context left'];
const noop = () => null;
const conversation = [
  { id: 'u1', role: 'user', text: 'first ask', at: 1000, sender: { kind: 'owner' } },
  { id: 'a1', role: 'assistant', text: 'first answer', at: 2000 },
  { id: 'u2', role: 'user', text: 'second ask', at: 3000, sender: { kind: 'owner' } },
  { id: 'a2', role: 'assistant', text: 'second answer', at: 4000 },
];

function typingHarness(t, { original = '' } = {}) {
  const previous = { window: global.window, document: global.document, textarea: global.HTMLTextAreaElement };
  global.HTMLTextAreaElement = class {};
  const node = Object.assign(new HTMLTextAreaElement(), { value: '', dataset: {}, disabled: false, selectionStart: 0, selectionEnd: 0,
    matches: selector => selector.split(/,\s*/).includes('textarea'), setSelectionRange() {}, focus() { document.activeElement = this; } });
  global.document = { body: {}, activeElement: null, getElementById: () => null };
  global.window = { addEventListener() {}, removeEventListener() {}, agentrix: {
    terminalCommands: async () => ({ ok: true, value: [] }), terminalFocus() {}, writeTerminal() {}, pasteTerminal: async () => ({ ok: true }),
    saveImage: async () => ({ ok: true, value: '/pictures/one.png' }),
  } };
  const runtime = Object.fromEntries(['jsx', 'jsxs'].map(name => [name, (...args) => {
    const tree = jsx[name](...args);
    if (tree.type === 'textarea') { tree.props.ref.current = node; node.value = tree.props.value; }
    return tree;
  }]));
  function ConversationFeed() {} function RoomHistory() {} function RoomLiveSource() {}
  const ConversationDecorations = React.createContext(null), entries = conversation, compact = async () => {};
  // What the stores hand the view stays the same object until it changes, as theirs do.
  const frame = { rows: idle }, pending = [], members = [];
  const arrived = Promise.resolve(original);
  // The next state change of the view's own, as its hooks report it.
  let changed = () => {};
  const changes = () => new Promise(resolve => { changed = () => { changed = () => {}; resolve(); }; });
  const offers = [], handoff = { locked: false, incoming: null, take: () => null, offer: draft => offers.push(draft) };
  const harness = hookHarness('src/features/reading/ReadingView.tsx', {
    'react/jsx-runtime': runtime,
    '@phosphor-icons/react': new Proxy({}, { get: () => noop }),
    './action-text': { actionText: () => '' },
    './reading-command': require('../src/features/reading/reading-command.ts'),
    // The picture itself arrives before its thumbnail, whose arrival redraws the box.
    './image-thumbnail': { dataUrl: () => arrived, thumbnail: async () => { await arrived; return 'data:image/png;base64,thumb'; } },
    './pasted-pictures': { rememberPicture() {} },
    './typing': require('../src/features/reading/typing.ts'),
    './pending-prompts': require('../src/features/reading/pending-prompts.ts'),
    './terminal-screen': { useScreen: () => frame, readScreen: () => frame, bindApproval: choice => choice },
    './agent-screen': { parseAgentScreen, waitingTitle }, './cli-panel': require('../src/features/reading/cli-panel.ts'),
    './reading-mode': { setChoiceVisible() {} }, './reading.css': {}, './reading-flow.css': {},
    './Markdown': { Markdown: noop }, './ConversationFeed': { ConversationFeed, ConversationDecorations, StepLabel: noop,
      latestModel: () => null, useLeadSpeaker: () => ({ name: '总指挥', detail: null, mark: null, lead: '总指挥', members }) },
    './RoomHistory': { RoomHistory }, './RoomLive': { RoomLiveSource },
    './ReadingQuote': { QuoteChip: noop }, './message-quote': require('../src/features/reading/message-quote.ts'),
    './ReadingTerminalPopup': { ReadingTerminalPopup: noop }, './WaitingCard': { WaitingCard: noop },
    './CliNotice': { CliNotice: noop, cliNoticeText: () => null },
    './ReadingWelcome': { ReadingWelcome: noop }, './reading-welcome': { useWelcomeStarting: () => false },
    './reading-ready': require('../src/features/reading/reading-ready.ts'),
    './useReadingConversation': { useReadingHistory: () => ({ entries, compact }) },
    './useStickToBottom': { useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, holdPosition() {}, toBottom() {} }) },
    './useVisibleTail': { blocks, useVisibleTail: grouped => ({ visible: grouped, earlier: 0, hasEarlier: false, showEarlier: async () => {} }) },
    './useFittingHint': { ...require('../src/shared/useFittingHint.ts'), useFittingHint: (box, hints) => hints[0] },
    './cli-input': { useCliInput: () => ({ readInput: () => null }) },
    './usePendingPrompts': { usePendingPrompts: () => ({ pending, echo: noop, cancelEcho() {} }) },
    './useMentions': { useMentions: () => ({ open: false, keys: () => false }) },
    './MentionPalette': { MentionPalette: noop, MentionTargets: noop }, './PendingPromptEntries': { PendingPromptEntries: noop, UserImages: noop, missedWords: noop },
    './Timeline': { TimelineStep: noop, AgentMark: noop },
    './ResultCard': { ResultActions: noop, ResultChecks: noop, ResultStatus: noop, WorkingLine: noop, OwnerDecisionLine: noop }, './ReplyQuote': { ResultLead: noop },
    './result-round': require('../src/features/reading/result-round.ts'), './AgentCommandRun': { AgentCommandRun: noop },
    './voice-input': { dictateInto: () => () => {} }, './VoiceButton': { VoiceButton: noop },
    './i18n': { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match) },
  // The room loads as chunks of their own; here a chunk is its loader, opened by the test.
  }, { lazy: open => ({ open }) }, () => changed());
  const props = { projectId: 'fixture', terminal: { id: 'typing-fixture', sessionId: 'fixture-session', agent: 'codex', cliActive: true,
    codexActivity: 'complete', status: 'codex', needsInput: null }, active: true, autoFocus: false, handoff, onError: assert.fail, onOpenLink() {} };
  const trees = [];
  const render = () => { const { renders } = harness.render('ReadingView', props); trees.push(...renders); return renders.at(-1); };
  t.after(() => { harness.dispose(); global.window = previous.window; global.document = previous.document;
    if (previous.textarea === undefined) delete global.HTMLTextAreaElement; else global.HTMLTextAreaElement = previous.textarea; });
  render();
  const box = () => elements(trees.at(-1)).find(element => element.type === 'textarea');
  return { node, offers, trees, render, changes, ConversationFeed,
    type(text) { for (let length = 1; length <= text.length; length++) { box().props.onChange({ target: { value: text.slice(0, length) } }); render(); } },
    paste(file) {
      box().props.onPaste({ clipboardData: { getData: () => '', items: [{ kind: 'file', type: file.type, getAsFile: () => file }] }, preventDefault() {} });
      render();
    },
    // The chunk's component, as React gets it once the chunk has loaded.
    async loaded(element) { return (await element.type.open()).default; },
  };
}

// How many of the renders since `from` React would redraw the element `find` picks; memoized: the loaded component is a memo. A state setter keeps
// its identity in React (not in the test's hooks), so a prop the test proves is one is left out of the comparison.
function redraws(trees, from, find, memoized = false, setter = null) {
  const props = element => { const { [setter]: _, ...rest } = element.props; return rest; };
  let count = 0;
  for (let index = from + 1; index < trees.length; index++) {
    const before = find(trees[index - 1]), after = find(trees[index]);
    if (before.element !== after.element && !(memoized && shallowSame(props(before.element), props(after.element))) || !Object.is(before.value, after.value)) count++;
  }
  return count;
}

test('typing twenty characters redraws neither the conversation nor the room’s history and live items', async t => {
  const h = typingHarness(t);
  const feed = tree => {
    const all = elements(tree), element = all.find(item => item.type === h.ConversationFeed);
    return { element, value: all.find(item => item.props?.value?.frame)?.props.value };
  };
  const chunk = index => tree => ({ element: elements(tree).filter(item => item.type?.open)[index] });
  const from = h.trees.length - 1;
  h.type('twenty characters ok');
  assert.equal(h.node.value, 'twenty characters ok', 'the box shows what was typed');
  assert.ok(h.trees.length - from >= 20, 'every character rendered the view');
  assert.equal(redraws(h.trees, from, feed), 0, 'the conversation is not drawn again');
  const [history, live] = [0, 1].map(index => chunk(index)(h.trees.at(-1)).element);
  assert.equal((await h.loaded(history)).$$typeof, Symbol.for('react.memo'), 'the history is skipped when its props are the same');
  assert.equal((await h.loaded(live)).$$typeof, Symbol.for('react.memo'), 'the live items are skipped when their props are the same');
  assert.equal(redraws(h.trees, from, chunk(0), true), 0, 'the room’s history is not drawn again');
  assert.equal(redraws(h.trees, from, chunk(1), true, 'onInserts'), 0, 'the room’s live items are not drawn again');
  const said = [{ key: 'said', at: 2500, node: null }];
  live.props.onInserts(said); h.render();
  assert.equal(feed(h.trees.at(-1)).element.props.inserts[0], said[0], 'the live items’ handler is the view’s own state setter');
});

test('typing with a picture attached never serialises the picture, and a switch is still offered the picture itself', async t => {
  const marker = 'PICTURE-BYTES-' + 'A'.repeat(200_000), original = 'data:image/png;base64,' + marker;
  const h = typingHarness(t, { original });
  h.paste({ type: 'image/png', size: 1000, arrayBuffer: async () => new ArrayBuffer(4) });
  await h.changes(); h.render();
  assert.deepEqual(h.offers.at(-1).images, [original], 'the thumbnail’s arrival offers the picture itself, which came first');
  const real = JSON.stringify; let serialised = 0;
  JSON.stringify = (...args) => { const text = real(...args); if (typeof text === 'string' && text.includes(marker)) serialised++; return text; };
  try { h.type('with a picture'); } finally { JSON.stringify = real; }
  assert.equal(serialised, 0, 'no keystroke serialises the picture');
  assert.deepEqual(h.offers.at(-1), { text: 'with a picture', images: [original], undelivered: [] }, 'what main is offered is unchanged: the words and the picture');
  h.offers.slice(1).forEach((offer, index) => assert.notDeepEqual(offer, h.offers[index], 'an offer only when something changed'));
  assert.equal(h.offers.filter(offer => offer.images.length).length, 'with a picture'.length + 1, 'the picture’s arrival and each keystroke');
});

// The room's history: the owner pages far up, then goes back to the end. The history keeps the newest pages drawn, as the conversation below does.
test('after paging the room’s history far up and back to the end, it draws no more records than its limit, and paging up again shows them in place', () => {
  const load = rendererLoader({}, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
  const entries = load('src/features/room/room-entries.ts');
  const team = { names: new Map(), conductor: false, lead: null };
  const at = minute => 1_000_000 + minute * 60_000;
  const speaker = { kind: 'agent', role: 'lead', seatId: 'lead', seatName: '总指挥', agent: 'claude', model: null, modelVerified: false, runId: null };
  const segment = { id: 's1', agent: 'claude', providerSessionId: 's1-thread', startedAt: at(0), endedAt: at(999), speaker };
  const record = index => ({ id: `r${index}`, roomId: 'pane', segmentId: 's1', turnId: null, at: at(index), speaker: index % 2 ? speaker : { kind: 'owner' },
    provenance: 'memory', blocks: [{ kind: 'text', text: `record ${index}` }] });
  // Main's pages, oldest last: twenty records each, as one segment cut between pages.
  const pages = Array.from({ length: 12 }, (_, page) => Array.from({ length: 20 }, (_, index) => record(1000 - page * 20 - 20 + index)));
  let room = { groups: [], loading: false, done: false, pages: 0 }, asked = 0;
  const more = () => { asked++; const page = pages[room.pages];
    room = { ...room, groups: entries.prependPage([{ segment, entries: page }], room.groups), pages: room.pages + 1, done: room.pages + 1 === pages.length }; };
  // The top edge of the history coming into view, as the browser tells it.
  const observers = [], previousObserver = globalThis.IntersectionObserver;
  globalThis.IntersectionObserver = class { constructor(seen) { this.seen = seen; observers.push(this); } observe() {} disconnect() { this.gone = true; } };
  const near = () => observers.filter(observer => !observer.gone).at(-1).seen([{ isIntersecting: true }]);
  const runtime = Object.fromEntries(['jsx', 'jsxs'].map(name => [name, (...args) => {
    const tree = jsx[name](...args);
    if (tree.props.className === 'room-edge') tree.props.ref.current = {};
    return tree;
  }]));
  const harness = hookHarness('src/features/room/RoomHistory.tsx', {
    'react/jsx-runtime': runtime,
    '@phosphor-icons/react': new Proxy({}, { get: () => noop }), './useRoomHistory': { useRoomHistory: () => ({ ...room, more }), ROOM_PAGE: 20 },
    './room.css': {}, './ConversationFeed': { ConversationDecorations: React.createContext(null), ConversationFeed: noop },
    './feed-parts': { TimelineStep: noop, UserImages: noop }, './room-entries': entries, './room-shown': { showInHistory() {} },
    './useSeatNames.ts': { useTeam: () => team }, './i18n': { t: text => text }, './role-steps.ts': { roleName: () => null },
  });
  try {
    const show = autoLoad => elements(harness.render('RoomHistory', { projectId: 'p', terminalId: 't', session: 's', scroller: { current: {} }, autoLoad, onError() {} }).result);
    const drawn = tree => tree.filter(element => element.props?.groups).flatMap(element => element.props.groups.flatMap(group => group.entries.map(entry => entry.id)));
    // Scrolled up, the top of the history keeps coming near: page after page.
    let tree = show(true);
    for (let step = 0; step < 10; step++) { near(); tree = show(true); }
    assert.equal(asked, 10, 'page after page while the owner scrolls up');
    assert.equal(drawn(tree).length, 200);
    tree = show(false);
    const kept = drawn(tree);
    assert.ok(kept.length <= 120, `back at the end it draws at most its limit (${kept.length})`);
    assert.deepEqual(kept, room.groups.flatMap(group => group.entries.map(entry => entry.id)).slice(-kept.length), 'the newest records stay');
    // Scrolling up again shows what was loaded first, in place, and asks main for nothing until all of it is drawn.
    tree = show(true); near(); tree = show(true);
    assert.equal(asked, 10, 'the loaded pages come back before main is asked again');
    assert.ok(drawn(tree).length > kept.length, 'a page more is drawn above');
    assert.deepEqual(drawn(tree).slice(-kept.length), kept, 'what was drawn stays where it was');
  } finally { harness.dispose(); globalThis.IntersectionObserver = previousObserver; }
});
