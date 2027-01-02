// The conversation tells a member as it is now: stuck or waiting for the owner by main's workspace, since the room's records hear of neither, and never hidden behind a newer
// run of the same member. The other places say the same of it, and the right column stays with the lead.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const none = () => null, icons = new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
const relative = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/, started = Date.now() - 9 * 60_000;
const role = (id, name) => ({ id, name, source: 'custom', kind: 'member', enabled: true, duty: '', detail: '', outputs: '' });
const info = { conductor: true, lead: 'lead', currentRoles: null, catalog: [], effective: {}, current: {}, routing: { state: 'trusted' }, roles: [role('lead', '总指挥'), role('backend', '后端')] };
const team = { names: new Map([['lead', { name: '总指挥', custom: false }], ['backend', { name: '后端', custom: false }]]), conductor: true, lead: 'lead' };
const parts = { '@phosphor-icons/react': icons, './Markdown': { Markdown: ({ text }) => text }, './useSeatNames.ts': { useTeam: () => team, useSeatNames: () => team.names } };
const directory = rendererLoader(parts, relative)('src/features/agents/team-directory.ts');
const load = rendererLoader({ ...parts, './team-directory.ts': { ...directory, useDirectorySeats: () => info }, './useRunView.ts': { useRunView: () => ({ loaded: true,
  view: { runId: 'a', state: 'running', steps: [], progress: { counts: [], phases: [], stretches: [], current: null } } }) } }, relative);
const live = load('src/features/room/room-live.ts'), runWaits = load('src/features/room/run-waits.ts'), view = load('src/features/room/RoomLive.tsx');

const speaker = (seat, runId) => ({ kind: 'agent', role: 'role', seatId: seat, seatName: '后端', agent: 'codex', model: null, modelVerified: false, runId });
const dispatch = (runId, { seat = 'backend', state = 'running', minute = 0, ...more } = {}) => ({ id: `s:room:dispatch:${runId}`, segmentId: 's', at: started + minute * 60_000,
  speaker: { ...speaker('lead', null), role: 'lead' }, blocks: [{ kind: 'dispatch', runId, seat, title: `任务 ${runId}`, state, readOnly: false, startedAt: started + minute * 60_000,
    endedAt: null, speaker: speaker(seat, runId), ...more }] });
const memory = { kind: 'resources', reason: 'memory', freePercent: 8 }, silent = runId => ({ since: started, reason: 'silent', runId });
const call = (id, more) => ({ id: `dispatch:${id}`, state: 'running', role: '执行', title: `任务 ${id}`, startedAt: started, endedAt: null, viewable: true, hidden: false, seat: 'backend',
  seatName: '后端', seatSource: 'declared', expected: null, ...more });
const project = items => ({ id: 'p', name: 'p', terminals: [{ id: 't', title: '终端 1', agent: 'claude', cliActive: false, prompts: [], agentUsage: { calls: [{ agent: 'Claude Code',
  provider: 'Anthropic', model: 'claude-sonnet-5-6', effort: 'high', fast: false, preparing: 0, running: 0, reviewing: 0, tasks: [], items }] } }] });
// A page whose workspace is what `push` last gave; listening as the lines on screen do.
function page(t) {
  let take; const listen = { addEventListener() {}, removeEventListener() {} };
  stubGlobals(t, { window: { agentrix: { onState: run => { take = run; return none; } }, ...listen, dispatchEvent: none },
    document: { documentElement: { dataset: {}, lang: '' }, getElementById: none, ...listen } });
  load('src/shared/i18n.ts').applyLanguage('zh');
  const told = { count: 0 }, stop = runWaits.subscribeWaits(() => { told.count++; });
  t.after(stop);
  return { told, push: (...items) => take({ projects: [project(items)] }) };
}
const draw = item => renderToStaticMarkup(React.createElement(view.RoomLiveItem, { item, projectId: 'p', terminalId: 't', onError: none }));
const shown = entries => live.withDoing(live.liveItems(entries), runWaits.runsDoing());
const keys = items => items.map(item => [item.runId, item.others, item.current]);

test('a stuck member says so with no clock, one that waits for the owner 待批准, and at work again it has its clock back', t => {
  const { push } = page(t), line = () => draw(live.liveItems([dispatch('a')])[0]);
  push(call('a')); assert.match(line(), /正在处理<\/span> 任务 a.*room-run-clock/);
  push(call('a', { stuck: silent('a') }));
  assert.match(line(), /room-run-dot is-failed.*room-run-state">卡住了<\/span> 任务 a/); assert.doesNotMatch(line(), /正在处理|room-run-clock/);
  push(call('a', { awaiting: true, stuck: silent('a') }));
  assert.match(line(), /room-run-dot is-waiting.*待批准<\/span> 任务 a/); assert.doesNotMatch(line(), /room-run-clock|卡住了/);
  push(call('a')); assert.match(line(), /正在处理.*room-run-clock/);
});

test('a run that waits for the owner or is stuck keeps a line of its own; only runs at work are counted on another', t => {
  const { push } = page(t), entries = ['a', 'b', 'c', 'd'].map((id, minute) => dispatch(id, { minute }));
  push(...['a', 'b', 'c', 'd'].map(id => call(id)));
  assert.deepEqual(keys(shown(entries)), [['d', 3, true]]);
  push(call('a', { awaiting: true }), call('b', { stuck: silent('b') }), call('c'), call('d', { awaiting: true }));
  assert.deepEqual(keys(shown(entries)), [['a', 0, false], ['b', 0, false], ['d', 1, true]], 'two that wait are two lines');
  push(call('a', { awaiting: true }), call('b'), call('c'), call('d'));
  assert.deepEqual(keys(shown(entries)), [['a', 3, true]]);
  push(...['a', 'b', 'c', 'd'].map(id => call(id)));
  assert.deepEqual(keys(shown(entries)), [['d', 3, true]], 'answered, the newest stands for them again');
  assert.deepEqual(keys(live.liveItems([dispatch('a', { state: 'waiting' }), dispatch('b', { minute: 1 })])), [['a', 1, true]], 'by the room’s record alone too');
});

test('beside a newer copy of the same member the one that waits is the line a small card shows; another member’s newer run stays the card’s', t => {
  const { push } = page(t), copies = [dispatch('a'), dispatch('b', { seat: 'backend#2', minute: 1 })];
  push(call('a', { awaiting: true }), call('b', { seat: 'backend#2', baseSeat: 'backend', replica: 2 }));
  assert.deepEqual(keys(shown(copies)), [['a', 0, true], ['b', 0, false]]);
  assert.deepEqual(keys(shown([...copies, dispatch('c', { seat: 'qa', minute: 2 })])), [['a', 0, false], ['b', 0, false], ['c', 0, true]]);
});

test('a run that starts to wait, or gets stuck, in the lead’s own round is shown at once', t => {
  page(t);
  let take; const pushed = [], state = (...items) => take({ projects: [project(items)] });
  const hooks = { ...React, useEffect: run => run(), useMemo: make => make(), useRef: current => ({ current }), useSyncExternalStore: (_follow, read) => read() };
  Object.assign(window.agentrix, { onState: run => { take = run; return none; }, room: { onEntries: run => { pushed.push(run); return none; } } });
  const scoped = rendererLoader({ ...parts, react: hooks }, relative), { useRoomInserts } = scoped('src/features/room/RoomLive.tsx');
  t.after(scoped('src/features/room/run-waits.ts').subscribeWaits(none));
  const urgent = () => Object.fromEntries(useRoomInserts('p', 't', none).map(insert => [insert.runId, insert.urgent]));
  urgent();
  pushed[0]({ projectId: 'p', terminalId: 't', entries: [dispatch('a'), dispatch('b', { seat: 'qa' }), dispatch('c', { seat: 'docs' })] });
  state(call('a'), call('b'), call('c')); assert.deepEqual(urgent(), { a: false, b: false, c: false });
  state(call('a', { awaiting: true }), call('b', { stuck: silent('b') }), call('c')); assert.deepEqual(urgent(), { a: true, b: true, c: false });
});

test('what one run does draws no other row again', t => {
  const { push, told } = page(t), reads = [];
  const hooks = { ...React, useMemo: make => make(), useSyncExternalStore: (_follow, read) => { reads.push(read); return read(); } };
  const scoped = rendererLoader({ react: hooks }, relative)('src/features/room/run-waits.ts');
  let take; window.agentrix.onState = run => { take = run; return none; };
  t.after(scoped.subscribeWaits(none));
  const state = (...items) => take({ projects: [project(items)] });
  state(call('a'), call('b', { waitingFor: memory }));
  scoped.useRunDoing('a', true); scoped.useRunWait('b', true); scoped.useRunsDoing(true);
  const before = reads.map(read => read());
  state(call('a'), call('b', { waitingFor: { ...memory } }), call('c', { stuck: silent('c') }));
  const after = reads.map(read => read());
  assert.deepEqual(after.map((value, index) => value === before[index]), [true, true, false], 'the rows of a and b stay as they are');
  push(call('a', { stuck: silent('a') })); const { count } = told; push(call('a', { stuck: silent('a') })); assert.equal(told.count, count, 'the same said again is no news');
});

test('conversation, right column, left list and member window tell the same of a member', t => {
  const { push } = page(t), { memberPeople } = load('src/features/agents/team-work.ts'), { TeamDirectory } = load('src/features/agents/TeamDirectory.tsx');
  const { MemberWindow } = load('src/features/agents/MemberWindow.tsx'), { t: say } = load('src/shared/i18n.ts'), failure = { reason: 'error', exitCode: 1 };
  const copy = call('b', { seat: 'backend#2', baseSeat: 'backend', replica: 2 });
  const cases = [['stuck', [call('a', { stuck: silent('a') })], /卡住了/, 'bad', 'stuck', 'is-stuck'], ['waiting', [call('a', { awaiting: true }), copy], /待批准/, 'waiting', 'awaiting', 'is-waiting'],
    ['failed', [call('a', { failure, endedAt: started + 1000 })], /失败/, 'bad', 'failed', 'is-stuck'],
    ['held', [call('a', { state: 'starting', waitingFor: memory })], /等待系统资源（内存剩余 8%）/, 'held', 'resources', 'is-starting']];
  for (const [name, items, words, column, card, dot] of cases) {
    push(...items);
    const entries = items.map((item, minute) => dispatch(item.id.slice(9), { seat: item.seat, minute, ...(item.failure && { state: 'failed', endedAt: item.endedAt }) }));
    const first = draw(shown(entries).find(item => item.current) ?? shown(entries)[0]);
    assert.match(first, words, `${name}: the conversation`); assert.doesNotMatch(first, /正在处理|room-run-clock/, name);
    const rows = items.map(item => ({ item, call: project(items).terminals[0].agentUsage.calls[0], terminalId: 't', number: 1 }));
    const [person] = memberPeople(directory.directoryMembers({ roles: info.roles.slice(1), active: rows, finished: [], t: say, unread: () => true }), { split: false, t: say });
    assert.equal(person.state, column, `${name}: the right column`);
    const list = renderToStaticMarkup(React.createElement(TeamDirectory, { project: project(items), lead: undefined, previewOpen: false }));
    assert.match(list, new RegExp(`team-member is-${card}`), `${name}: the left list`);
    const head = renderToStaticMarkup(React.createElement(MemberWindow, { project: project(items), request: { projectId: 'p', seat: 'backend' }, onClose: none, onMention: none }));
    assert.match(head, new RegExp(`member-window-dot ${dot}`), `${name}: the member window`);
  }
});

test('the right column is the lead’s: the owner’s split shell in use leaves it with the lead picked before', t => {
  stubGlobals(t, { window: { agentrix: {} } });
  let active = 'two';
  const ActivityPane = none, pane = (id, more) => ({ id, sessionId: null, status: 'codex', cliActive: true, agent: 'claude', codexActivity: 'complete', needsInput: null, prompts: [], ...more });
  const panel = hookHarness('src/features/workspace/ProjectPanel.tsx', { '@phosphor-icons/react': icons, './native-store.ts': { useNativeValue: read => read(new Map()), nativeTells: () => false,
    nativeShown: () => false }, './ProjectTerminals': { ProjectTerminals: none }, './active-terminal': { useActiveTerminal: () => active }, './ActivityPane': { ActivityPane },
  './SubagentChip': { SubagentChip: none }, './routing-store.ts': {}, './voice-input': { useVoice: () => false }, './i18n': { t: text => text }, './time': { relativeTime: () => '',
    relativeTimeChange: none }, './shortcuts': { shortcut: none }, './ProjectImageDialog': {} });
  t.after(() => panel.dispose());
  const terminals = [pane('one'), pane('two'), pane('shell', { sessionId: 's', ownerShell: true })];
  const column = activityOpen => elements(panel.render('ProjectPanel', { project: { id: 'p', name: 'p', kind: 'local', status: 'codex', cliActive: true, agent: 'claude', codexActivity: 'complete',
    unread: 0, error: null, lastCompletedAt: null, terminals }, hidden: false, focused: true, activityOpen, index: 0, onFocus: none }).result).find(node => node.props.terminal && node.props.terminals
    && node.type.name === 'ActivityPaneLater')?.props.terminal.id;
  assert.equal(column(true), 'two');
  column(false); active = 'shell'; column(false);
  assert.equal(column(true), 'two', 'opened while the shell is in use');
  active = 'one'; assert.equal(column(true), 'one');
});
