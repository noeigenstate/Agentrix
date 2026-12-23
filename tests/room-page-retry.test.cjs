const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const load = rendererLoader({}, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
const { createRoomLoader, RETRY_MS } = load('src/features/room/room-loader.ts');

const speaker = { kind: 'agent', role: 'lead', seatId: 'lead', seatName: 'Lead', agent: 'claude', model: null, modelVerified: false, runId: null };
const page = (ids, nextCursor, timelineAvailable = true) => ({ ok: true, value: { activeSegment: null, nextCursor, timelineAvailable, segments: ids.length ? [{
  segment: { id: 's', agent: 'claude', providerSessionId: 't', startedAt: 0, endedAt: 9, speaker }, switchAfter: null,
  entries: ids.map(id => ({ id, roomId: 'r', segmentId: 's', turnId: null, at: Number(id), speaker, provenance: 'memory', blocks: [{ kind: 'text', text: id }] })) }] : [] } });
function fixture(answer) {
  const queue = [], calls = [];
  const loader = createRoomLoader(async cursor => { calls.push(cursor); return answer(cursor); }, 20, () => {},
    { set: run => { queue.push(run); return run; }, clear() {} });
  return { calls, queue, loader, spend: async () => { while (queue.length) await queue.shift()(); },
    shown: () => loader.state.groups.flatMap(group => group.entries.map(entry => entry.id)) };
}
const ROUND = RETRY_MS.length + 1;

test('a page that stays unreadable is never skipped: the loader rests on it, and the next ask reads that same page', async () => {
  let readable = false;
  const { calls, queue, loader, spend, shown } = fixture(cursor => cursor === null ? page(['5'], 'c1')
    : cursor === 'c1' ? page(readable ? ['3', '4'] : ['4'], 'c2', readable) : page(['1'], null));
  await loader.more(); await loader.more(); await spend();
  assert.deepEqual(calls, [null, ...Array(ROUND).fill('c1')], 'the page after it is not asked');
  assert.deepEqual(shown(), ['4', '5'], 'what could be read stays');
  assert.deepEqual([loader.state.loading, loader.state.done, loader.state.stalled, queue.length], [false, false, true, 0]);
  await loader.more();
  assert.deepEqual([loader.state.loading, loader.state.stalled], [true, false]);
  await spend();
  assert.equal(calls.length, 1 + 2 * ROUND, 'each ask has its own bounded retries');
  readable = true;
  await loader.more();
  assert.deepEqual([shown(), loader.state.stalled, loader.state.done], [['3', '4', '5'], false, false]);
  await loader.more();
  assert.deepEqual([shown(), loader.state.done], [['1', '3', '4', '5'], true]);
});

test('requests that keep failing leave what was read on screen, and do not say the beginning was reached', async () => {
  let failing = false;
  const { loader, spend, shown } = fixture(cursor => failing ? { ok: false, error: 'x' } : cursor === null ? page(['5'], 'c1') : page(['1'], null));
  await loader.more();
  failing = true; await loader.more(); await spend();
  assert.deepEqual([shown(), loader.state.done, loader.state.stalled], [['5'], false, true]);
  failing = false; await loader.more(); await loader.more();
  assert.deepEqual([shown(), loader.state.done], [['1', '5'], true]);
});

test('the view asks a stalled page again only by the button, on scrolling up anew or when shown again, never by itself', t => {
  let asked = 0, observer = null, room;
  stubGlobals(t, { IntersectionObserver: class { constructor(seen) { this.seen = seen; observer = this; } observe() {} disconnect() { observer = null; } } }, () => harness.dispose());
  const noop = () => null, jsx = require('react/jsx-runtime');
  const runtime = Object.fromEntries(['jsx', 'jsxs'].map(name => [name, (...args) => {
    const tree = jsx[name](...args);
    if (tree.props.className === 'room-edge') tree.props.ref.current = {};
    return tree;
  }]));
  const more = () => { asked++; };
  const harness = hookHarness('src/features/room/RoomHistory.tsx', { 'react/jsx-runtime': runtime, './useRoomHistory': { useRoomHistory: () => room, ROOM_PAGE: 20 },
    '@phosphor-icons/react': {}, './ConversationFeed': { ConversationDecorations: React.createContext(null) }, './feed-parts': {}, './room-entries': load('src/features/room/room-entries.ts'),
    './room-shown': { showInHistory() {} }, './RoomLive': {}, './useRoomLive': { usePaneEntries: () => new Map() }, './useSeatNames.ts': {},
    './i18n': { t: text => text }, './role-steps.ts': {} });
  const scroller = { current: {} };
  const show = (state, props) => { room = { groups: [], loading: false, done: false, stalled: false, pages: 1, more, ...state };
    return harness.render('RoomHistory', { projectId: 'p', terminalId: 't', session: 's', scroller, autoLoad: true, onError() {}, ...props }).result.props.children[1]; };
  const see = isIntersecting => observer.seen([{ isIntersecting }]);
  const stall = () => { show({ loading: true }); return show({ stalled: true }); };
  stall(); see(true);
  assert.equal(asked, 0, 'the top still in view asks nothing');
  see(false); see(true);
  assert.equal(asked, 1, 'scrolled away and up again');
  stall(); see(true);
  assert.equal(asked, 1);
  show({ stalled: true }, { paused: true }); show({ stalled: true }); see(true);
  assert.equal(asked, 2, 'shown again');
  show({ loading: true, pages: 0 });
  const button = show({ stalled: true, pages: 0 }, { autoLoad: false });
  assert.deepEqual([asked, observer], [2, null], 'nothing at the end of the view');
  button.props.onClick();
  assert.equal(asked, 3, 'the button is there though no page was read');
});
