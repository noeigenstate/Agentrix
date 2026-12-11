const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const jsx = require('react/jsx-runtime');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { blocks } = require('../src/features/reading/useVisibleTail.ts');

// Typing in the reading view's message box redraws the box only: the conversation and the room's history and live items above and in it keep
// their elements, so React skips them. A redraw here is what React would do: a child whose element is new (or whose context value is new) renders
// again, unless it is a memo whose props are all the same.
const elements = node => Array.isArray(node) ? node.flatMap(elements) : React.isValidElement(node) ? [node, ...elements(node.props.children)] : [];
const shallowSame = (a, b) => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(key => Object.is(a[key], b[key]));
const noop = () => null;
const conversation = [
  { id: 'u1', role: 'user', text: 'first ask', at: 1000, sender: { kind: 'owner' } },
  { id: 'a1', role: 'assistant', text: 'first answer', at: 2000 },
  { id: 'u2', role: 'user', text: 'second ask', at: 3000, sender: { kind: 'owner' } },
  { id: 'a2', role: 'assistant', text: 'second answer', at: 4000 },
];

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
    './RoomLive': { RoomLiveItem: () => null }, './useRoomLive': { usePaneEntries: () => new Map() },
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
