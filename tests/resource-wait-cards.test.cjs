const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

// A role held until the computer has room for its process says so where its start was said: calm, no clock, 停止 at hand, never the owner's to settle.
const icons = new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
const role = (id, name) => ({ id, name, source: 'custom', kind: 'member', enabled: true, duty: '', detail: '', outputs: '' });
const info = { conductor: true, lead: 'lead', currentRoles: null, catalog: [], effective: {}, current: {}, routing: { state: 'trusted' }, roles: [role('lead', '总指挥'), role('backend', '后端')] };
const relative = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/;
const plain = rendererLoader({ '@phosphor-icons/react': icons }, relative);
const directory = plain('src/features/agents/team-directory.ts');
const team = { names: new Map([['lead', { name: '总指挥', custom: false }], ['backend', { name: '后端', custom: false }]]), conductor: true, lead: 'lead' };
const load = rendererLoader({ '@phosphor-icons/react': icons, './Markdown': { Markdown: ({ text }) => text }, './team-directory.ts': { ...directory, useDirectorySeats: () => info },
  './useRunView.ts': { useRunView: () => ({ loaded: true, view: { runId: 'a', state: 'starting', steps: [], missing: 'not-started', progress: { counts: [], phases: [], stretches: [], current: null } } }) }, './useSeatNames.ts': { useTeam: () => team, useSeatNames: () => team.names } }, relative);

const memory = { kind: 'resources', reason: 'memory', freePercent: 8 }, WORDS = '等待系统资源（内存剩余 8%）';
const OWNERS = /待回答|待批准|待决定|启动中 · 未确认|再等等|is-awaiting|is-waiting|is-unread/, CLOCK = /\d:\d\d/;
const started = Date.now() - 60_000;
const item = (id, patch = {}) => ({ id: `dispatch:${id}`, state: 'starting', role: '执行', title: `任务 ${id}`, startedAt: started, endedAt: null, viewable: true, hidden: false,
  seat: 'backend', seatName: '后端', seatSource: 'declared', expected: null, ...patch });
const terminal = items => ({ id: 't1', title: '终端 1', agent: 'claude', cliActive: false, prompts: [], agentUsage: { calls: [{ agent: 'Claude Code', provider: 'Anthropic',
  model: 'claude-sonnet-5-5', effort: 'high', fast: false, preparing: 0, running: 0, reviewing: 0, tasks: [], items }] } });
const project = items => ({ id: 'p', name: 'p', terminals: [terminal(items)] });
function page(t, agentrix = {}) {
  const listen = { addEventListener() {}, removeEventListener() {} };
  stubGlobals(t, { window: { agentrix, ...listen }, document: { documentElement: { dataset: {}, lang: '' }, getElementById: () => null, ...listen } });
  load('src/shared/i18n.ts').applyLanguage('zh');
}

test('the member card says the wait in place of the start, in the neutral mark, with no clock and with 停止; beside other work the card is at work', t => {
  const stopped = [];
  page(t, { stopAgent: async (...args) => { stopped.push(args); return { ok: true }; } });
  const { TeamDirectory } = load('src/features/agents/TeamDirectory.tsx');
  const card = items => renderToStaticMarkup(React.createElement(TeamDirectory, { project: project(items), lead: undefined, previewOpen: false })).split('<li ')
    .find(part => part.includes('team-member-name">后端'));
  const held = card([item('a', { waitingFor: memory })]);
  assert.match(held, /^class="team-member is-resources"/);
  assert.ok(held.includes(`team-member-preview">${WORDS} · 任务 a<`), held);
  assert.ok(held.includes(`aria-label="后端，${WORDS} · 任务 a"`), 'the wait is read out once');
  assert.ok(held.includes('team-member-indicator"></span>') && /<button[^>]*>停止<\/button>/.test(held));
  assert.doesNotMatch(held, OWNERS); assert.doesNotMatch(held, CLOCK); assert.doesNotMatch(held, /正在启动|干活中/);
  const beside = card([item('a', { waitingFor: memory }), item('b', { state: 'running' })]);
  assert.match(beside, /^class="team-member is-working"/);
  assert.match(beside, /team-member-preview">任务 b</);
  assert.match(beside, /activity-call-notice is-held"><span>任务 a<\/span>/, 'the 停止 names its run');
  assert.match(card([item('a', { state: 'running', awaiting: 'owner' })]), OWNERS, 'one that does wait for the owner says so');
  assert.match(card([item('a')]), /is-working.*正在启动 · 任务 a/s, 'room again: it starts as before');
  const { heldStop } = load('src/features/agents/AgentCalls.tsx');
  elements(heldStop('t1', 'dispatch:a', '任务 a')).find(node => node.type === 'button').props.onClick();
  assert.deepEqual(stopped, [['t1', 'dispatch:a']]);
});

test('the called models’ list says the wait on the row, draws it as not begun and counts it as running nowhere', t => {
  page(t);
  const { CallsCard, AgentTabScope } = load('src/features/agents/AgentCalls.tsx'), { countRunning, callSources } = load('src/features/agents/subagent-splits.ts');
  const held = terminal([item('a', { state: 'running', waitingFor: memory })]);
  const one = renderToStaticMarkup(React.createElement(CallsCard, { calls: held.agentUsage.calls, terminalId: 't1' }));
  const all = renderToStaticMarkup(React.createElement(AgentTabScope.Provider, { value: 'p' }, React.createElement(CallsCard, { calls: [], terminalId: 't1', terminals: [held] })));
  for (const html of [one, all]) {
    assert.ok(html.includes(WORDS) && html.includes('is-starting') && /<button[^>]*>停止<\/button>/.test(html), html);
    assert.doesNotMatch(html, OWNERS); assert.doesNotMatch(html, CLOCK); assert.doesNotMatch(html, /is-running|CircleNotch/);
  }
  assert.equal(countRunning(callSources([held])), 0);
  assert.equal(countRunning(callSources([terminal([item('a')])])), 1);
});

test('the member window says the wait in its head and beside the task, with the mark of a run that has not begun and no time', t => {
  page(t);
  const { MemberWindow } = load('src/features/agents/MemberWindow.tsx');
  const draw = items => renderToStaticMarkup(React.createElement(MemberWindow, { project: project(items), lead: undefined, request: { projectId: 'p', seat: 'backend' }, onClose() {}, onMention() {} }));
  const single = draw([item('a', { waitingFor: memory })]);
  assert.equal(single.split(WORDS).length, 2, 'once: the title does not repeat the head');
  assert.match(single, /member-window-dot is-starting/); assert.match(single, /还没开始/);
  assert.doesNotMatch(single, OWNERS); assert.doesNotMatch(single, CLOCK); assert.doesNotMatch(single, /启动中|刚开始|is-running/);
  const two = draw([item('a', { waitingFor: memory }), item('b', { state: 'running', startedAt: started - 1000 })]);
  assert.match(two, /2 个进行中/);
  assert.match(two, new RegExp(`任务 a</span><span class="member-window-task-sub is-starting">${WORDS}<`), 'the held task has no time in the list');
});

test('the room’s line at work says the wait with no clock, as the workspace has it now and as it changes, and lets go of it unwatched', async t => {
  let push, offs = 0, answer;
  page(t, { onState: listener => { push = listener; return () => { offs++; }; }, getState: () => new Promise(resolve => { answer = resolve; }) });
  const { subscribeWaits } = load('src/features/room/run-waits.ts'), { RoomLiveItem } = load('src/features/room/RoomLive.tsx'), { liveItems } = load('src/features/room/room-live.ts');
  const speaker = { kind: 'agent', role: 'role', seatId: 'backend', seatName: '后端', agent: 'codex', model: null, modelVerified: false, runId: 'a' };
  const [run] = liveItems([{ id: 's:room:dispatch:a', segmentId: 's', at: started, speaker, blocks: [{ kind: 'dispatch', runId: 'a', seat: 'backend', title: '任务 a', state: 'running',
    readOnly: false, startedAt: started, endedAt: null, speaker }] }]);
  const draw = () => renderToStaticMarkup(React.createElement(RoomLiveItem, { item: run, projectId: 'p', terminalId: 't1', onError() {} }));
  const state = patch => ({ projects: [project([item('a', patch)])] });
  let told = 0;
  const stop = subscribeWaits(() => { told++; });
  assert.match(draw(), /正在处理<\/span> 任务 a/);
  answer({ ok: true, value: state({ waitingFor: memory }) }); await new Promise(resolve => { queueMicrotask(resolve); });
  const held = draw();
  assert.match(held, new RegExp(`room-run-dot is-held.*room-run-state">${WORDS}</span> 任务 a`));
  assert.match(held, /<button type="button" class="room-run-line"/, 'it still opens the member window');
  assert.doesNotMatch(held, OWNERS); assert.doesNotMatch(held, /正在处理|room-run-clock/);
  push(state({ waitingFor: { ...memory } }));
  assert.equal(told, 1, 'the same wait said again draws nothing');
  push(state({}));
  assert.match(draw(), /正在处理<\/span> 任务 a.*room-run-clock/);
  push(state({ waitingFor: memory })); stop();
  assert.equal(offs, 1);
  assert.match(draw(), /正在处理/, 'nobody listens: no old wait is kept');
});
