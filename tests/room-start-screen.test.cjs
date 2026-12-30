const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');

// A pane whose conversation is not entered yet (LeadStart) has the room's history and no live view beside it: the history draws the newest messages
// itself, and leaves them to the live view of the conversation that opens.
globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const icons = new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
const team = { names: new Map([['lead', { name: '总指挥', custom: false }], ['qa', { name: '测试', custom: false }]]), conductor: true, lead: 'lead' };
const load = rendererLoader({ '@phosphor-icons/react': icons, './Markdown': { Markdown: ({ text }) => React.createElement('div', null, text) },
  './useSeatNames.ts': { useTeam: () => team, useSeatNames: () => team.names } }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
load('src/shared/i18n.ts').applyLanguage('zh');
const entries = load('src/features/room/room-entries.ts'), room = load('src/features/room/room-live.ts'), shown = load('src/features/room/room-shown.ts');
const { RoomGroups } = load('src/features/room/RoomHistory.tsx');

const lead = { kind: 'agent', role: 'lead', seatId: 'lead', seatName: 'lead', agent: 'claude', model: null, modelVerified: false, runId: null };
const role = runId => ({ ...lead, role: 'role', seatId: 'qa', seatName: 'qa', runId });
const entry = (id, at, speaker, block, extra) => ({ id: `now:room:${id}`, roomId: 't', segmentId: 'now', turnId: null, at, speaker, provenance: 'runtime_event', blocks: [block], ...extra });
const message = (id, at, words, status, extra) => entry(id, at, { kind: 'owner' }, { kind: 'text', text: words },
  { targets: [{ seat: 'qa' }], deliveries: [{ target: { seat: 'qa' }, runId: null, status }], ...extra });
const report = (runId, at, summary) => entry(`handback:${runId}`, at, role(runId), { kind: 'handback', runId, summary, changedFiles: 0, checks: { passed: 0, failed: 0 }, needsDecision: 0 });
const working = (runId, at, endedAt = null) => entry(`dispatch:${runId}`, at, lead,
  { kind: 'dispatch', runId, seat: 'qa', title: '再看看', state: endedAt ? 'done' : 'running', readOnly: true, startedAt: at, endedAt });
const segment = { id: 'now', agent: 'claude', providerSessionId: 'x', startedAt: 0, endedAt: null, speaker: lead };
const paneOf = list => new Map(list.map(item => [room.entryKey(item), item]));

// The history on its real loader and store of what it shows; `live` is what main pushed of the pane (useRoomLive.ts).
function history(t, held, live, props) {
  const previous = globalThis.window;
  globalThis.window = { agentrix: { room: { history: async () => ({ ok: true, value: { activeSegment: segment, activeEntries: held, segments: [], nextCursor: null, timelineAvailable: true } }) } } };
  let first = null, taken;
  const read = new Promise(resolve => { taken = resolve; }), pane = { live }, useRoomLive = { usePaneEntries: () => pane.live, subscribeLanguage: () => () => {} };
  const harness = hookHarness('src/features/room/RoomHistory.tsx', { '@phosphor-icons/react': icons, './room.css': {}, './RoomLive': {}, './feed-parts': {},
    './ConversationFeed': { ConversationDecorations: React.createContext(null) }, './room-entries': entries, './room-live': room, './room-shown': shown, './useRoomLive': useRoomLive,
    './room-loader': load('src/features/room/room-loader.ts'), './i18n': load('src/shared/i18n.ts'), './useSeatNames.ts': { useTeam: () => team },
    './useRoomHistory': { ROOM_PAGE: 20, useRoomHistory: (...args) => harness.load('src/features/room/useRoomHistory.ts').useRoomHistory(...args) } }, {}, () => { if (first) taken(); });
  t.after(() => { harness.dispose(); globalThis.window = previous; });
  const draw = () => {
    const { props: { className, children } } = harness.render('RoomHistory', { projectId: 'p', terminalId: 't', session: null, scroller: { current: null }, onError() {}, ...props }).result;
    const groups = React.Children.toArray(children).find(child => child.props.groups)?.props.groups;
    return { shows: className.includes('has-history'), html: groups ? renderToStaticMarkup(React.createElement(RoomGroups, { groups, projectId: 'p', terminalId: 't', onError() {} })) : '' };
  };
  // first: its first drawing, before main answered anything; read: main's page has come.
  first = draw();
  return { pane, first, draw, read: () => read };
}
const times = (html, words) => html.split(words).length - 1;

test('with no live view beside it the history draws the newest messages, each once, with main’s newest word on them and what came since', async t => {
  const held = [message('m1', 1, '看下按钮', 'waiting'), report('r1', 2, '按钮好了。'), working('r2', 3)];
  const view = history(t, held, paneOf(held), { standalone: true });
  await view.read();
  const { html, shows } = view.draw();
  assert.deepEqual(['看下按钮', '按钮好了。', '再看看'].map(words => times(html, words)), [1, 1, 1], 'the message, the report and the role at work');
  assert.equal(shows, true);
  view.pane.live = paneOf([held[1], working('r2', 3, 4), { ...message('m1', 1, '看下按钮', 'resumed'), id: 'm1' }, report('r2', 4, '又看了一遍。')]);
  const later = view.draw().html;
  assert.deepEqual(['看下按钮', '已接着上次的会话', '又看了一遍。', '正在处理'].map(words => times(later, words)), [1, 1, 1, 0]);
});

test('a pane with nothing of the room to read shows no history', async t => {
  const both = [message('m1', 1, '你们俩看下', 'delivered', { withLead: true })];
  const view = history(t, both, paneOf(both), { standalone: true });
  await view.read();
  assert.deepEqual(view.draw(), { shows: false, html: '' }, 'the lead’s conversation holds that message, and draws it once it opens');
});

test('the conversation that opens draws those messages at once and its history leaves them to it: no gap and no double', async t => {
  const held = [message('m1', 1, '看下按钮', 'waiting'), report('r1', 2, '按钮好了。')], older = message('m0', 0, '更早的一条', 'delivered');
  shown.showInHistory('p', 't', ['m1']);
  const start = history(t, [older, ...held], paneOf(held), { standalone: true });
  await start.read();
  assert.equal(times(start.draw().html, '看下按钮'), 1);
  assert.equal(shown.historyShown('p', 't').size, 0, 'the live view of the conversation finds nothing left to the history, from its first drawing on');
  const open = history(t, [older, ...held], paneOf(held), { session: 's' });
  await open.read();
  const { html } = open.draw();
  assert.deepEqual(['更早的一条', '看下按钮', '按钮好了。'].map(words => times(html, words)), [1, 0, 0]);
  assert.deepEqual([...shown.historyShown('p', 't')], ['m0']);
});

test('the view drawn in the start screen’s place begins with what that screen showed, before main answers, and lets it go for its own page', async t => {
  const held = [message('m1', 1, '看下按钮', 'waiting'), report('r1', 2, '按钮好了。')], older = message('m0', 0, '更早的一条', 'delivered'), said = ['更早的一条', '看下按钮', '按钮好了。'];
  const seen = html => said.map(words => times(html, words)), none = new Map();
  const start = history(t, [older, ...held], none, { standalone: true });
  assert.deepEqual(start.first, { shows: false, html: '' }, 'nothing was read of this pane yet');
  await start.read(); start.draw();
  const expanded = history(t, [older, ...held], paneOf(held), { standalone: true });
  assert.deepEqual([seen(expanded.first.html), expanded.first.shows], [[1, 1, 1], true], 'the card expanded: the same screen mounted anew');
  assert.deepEqual(seen(history(t, [], none, { session: 's' }).first.html), [1, 1, 1], 'the conversation, with no live item to draw them yet');
  const open = history(t, [older, ...held], paneOf(held), { session: 's' });
  assert.deepEqual(seen(open.first.html), [1, 0, 0], 'the live items draw theirs: no double');
  assert.deepEqual([...shown.historyShown('p', 't')], ['m0']);
  await open.read(); open.draw();
  assert.deepEqual(history(t, [], none, { session: 's2' }).first, { shows: false, html: '' }, 'once the conversation read its own page the screen’s is let go');
});

test('what the start screen read goes with the conversation left and with the pane', () => {
  const page = [{ segment, entries: [report('r1', 2, '按钮好了。')], switchAfter: null, standalone: true }];
  for (const forget of [shown.forgetRead, shown.forgetShown]) {
    shown.keepRead('p', 't', page); shown.keepRead('p', 'other', page);
    forget(new Set(['t']));
    assert.deepEqual([shown.readBefore('p', 't').length, shown.readBefore('p', 'other').length], [0, 1]);
  }
  shown.keepRead('p', 'other', []);
  assert.equal(shown.readBefore('p', 'other').length, 0);
});

// The real views on one loader. passive: whether effects that run after the browser painted run at all; those before the paint always do, as they are drawn.
function opened(t) {
  const previous = globalThis.window, idle = globalThis.requestIdleCallback, at = { passive: true };
  const code = new Set(['RoomHistory', 'RoomLiveSource']);
  at.loaded = new Promise(resolve => { at.memo = view => { if (code.delete(view.name) && !code.size) resolve(); return React.memo(view); }; });
  const once = on => run => { const ran = React.useRef(false); if (on() && !ran.current) { ran.current = true; run(); } };
  globalThis.window = Object.assign(new EventTarget(), { agentrix: { room: { onEntries: listener => { at.push = listener; return () => {}; } } } });
  globalThis.requestIdleCallback = run => { run(); return 0; };
  t.after(() => { globalThis.window = previous; if (idle) globalThis.requestIdleCallback = idle; else delete globalThis.requestIdleCallback; });
  at.load = rendererLoader({ react: { ...React, useEffect: once(() => at.passive), useLayoutEffect: once(() => at.layout), memo: at.memo,
    useSyncExternalStore: (watch, now) => React.useSyncExternalStore(watch, now, now) }, '@phosphor-icons/react': icons, './voice-audio': { MicrophoneCapture: class {} }, './voice-audio.ts': {},
    './Markdown': { Markdown: ({ text }) => React.createElement('div', null, text) }, './useSeatNames.ts': { useTeam: () => team, useSeatNames: () => team.names } }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
  return at;
}

test('the conversation’s first drawing holds the room: its code was loaded ahead, and nothing waits behind an empty place', async t => {
  const at = opened(t), { NativeSession } = at.load('src/features/native-session/NativeSessionView.tsx');
  at.passive = false;
  await at.loaded;
  at.load('src/features/room/room-shown.ts').keepRead('p', 't', [{ segment, entries: [report('r1', 2, '按钮好了。')], switchAfter: null, standalone: true }]);
  const model = at.load('src/features/native-session/native-model.ts');
  const event = { provider: 'claude', transport: 'claude-sdk', projectId: 'p', terminalId: 't', runtimeSessionId: 's', connectionEpoch: 'e', sequence: 1 };
  const entry = { model: model.applyEvents(model.emptyModel(), [{ ...event, type: 'session.state', payload: { state: 'idle', reason: null } }]).model };
  const html = renderToStaticMarkup(React.createElement(NativeSession, { projectId: 'p', terminalId: 't', entry, autoFocus: false, roleAwaiting: false,
    handoff: { locked: false, incoming: null, offer() {}, take: () => null }, onError() {}, onOpenLink() {} }));
  assert.equal(times(html, '按钮好了。'), 1);
});

test('the live items are handed to the conversation before the browser paints it, and what was there then enters with no motion', t => {
  const at = opened(t), { RoomLiveSource } = at.load('src/features/room/RoomLive.tsx'), { InsertEnter } = at.load('src/features/reading/feed-parts.ts');
  const source = onInserts => renderToStaticMarkup(React.createElement(RoomLiveSource, { projectId: 'p', terminalId: 't', onError() {}, onInserts }));
  source(() => {});
  at.push({ projectId: 'p', terminalId: 't', entries: [report('r1', 2, '按钮好了。')] });
  Object.assign(at, { passive: false, layout: true });
  let handed = [];
  source(inserts => { handed = inserts; });
  assert.deepEqual(handed.map(({ key }) => key), ['run:r1']);
  const html = renderToStaticMarkup(React.createElement(InsertEnter.Provider, { value: 'reply' }, handed[0].node));
  assert.match(html, /按钮好了。/);
  assert.doesNotMatch(html, /data-enter/);
});

test('the start screen mounts its history as the pane’s only view of the room', () => {
  const none = () => () => {}, previous = globalThis.window;
  globalThis.window = { agentrix: {} };
  const words = load('src/shared/i18n.ts');
  const harness = hookHarness('src/features/terminal/LeadStart.tsx', { '@phosphor-icons/react': icons, './i18n': words, './cli-names': { cliNames: () => '' }, './RoomHistory': {},
    './UserAvatar': {}, './feed-parts': {}, './native-store.ts': {}, './native-bridge.ts': { nativeBridge: () => null }, './voice-input': { dictateInto: none }, './VoiceButton': {},
    './useFittingHint': { HIDDEN_NOTE: {}, useFittingHint: () => '', fullHintProps: () => ({}) } });
  try {
    const { result } = harness.render('LeadStart', { terminalId: 't', projectId: 'p', agents: null, armed: false, onAction() {}, onNewTerminal() {} });
    const elements = node => Array.isArray(node) ? node.flatMap(elements) : React.isValidElement(node) ? [node, ...elements(node.props.children)] : [];
    assert.equal(elements(result).find(({ props }) => props.scroller).props.standalone, true);
  } finally { harness.dispose(); globalThis.window = previous; }
});
