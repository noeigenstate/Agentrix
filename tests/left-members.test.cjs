const { test } = require('node:test');
const assert = require('node:assert/strict');
const { appView } = require('./helpers/app-view.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

// The team stands in one column at a time: the left Agent tab is told while the right column is open. What the tab then shows is tests/agent-tab.test.cjs's.
const lead = { id: 't1', agent: 'claude', prompts: [], agentUsage: { calls: [] } };

// App with one project open: `narrow` leaves the column no room beside the conversation.
function shown(t, { activityPane, narrow = false }) {
  const project = { id: 'p', name: 'Fixture', terminals: [lead] }, TitleBar = () => null;
  stubGlobals(t, { matchMedia: () => ({ matches: narrow }) });
  const app = appView(t, { project, './ProjectPath': { ProjectPath: TitleBar },
    bridge: { acknowledge: async () => ({ ok: true }), onState: tell => { tell({ projects: [project], settings: { activityPane } }); return () => {}; } } });
  const sidebar = () => app.render().find(node => node.type === app.AgentSidebar);
  return { app, sidebar, told: () => sidebar().props.columnOpen, button: () => app.render().find(node => node.type?.name === 'TeamColumnButton') };
}

test('App tells the left tab whether the right column is on screen: beside the conversation, over it, closed, or behind an open file', async t => {
  await t.test('beside the conversation, then behind a file', async t => {
    const { app, sidebar, told } = shown(t, { activityPane: true });
    assert.equal(told(), true);
    const files = sidebar().props.children({ panel: null, running: 0, foot: null });
    assert.equal(files.props.questions?.props.projectId, 'p', 'the questions and approvals stay above the tab while the column is open');
    await files.props.onSelectFile('README.md'); app.render();
    assert.equal(told(), false, 'a file preview covers the column');
  });
  await t.test('closed', t => assert.equal(shown(t, { activityPane: false }).told(), false));
  await t.test('folded for want of room, then opened over the conversation', t => {
    const { told, button } = shown(t, { activityPane: true, narrow: true });
    assert.equal(told(), false);
    button().props.toggle();
    assert.equal(told(), true);
  });
});

// The sidebar of a project on real hooks, its two lists and the member window as stand-ins.
async function sidebar(t, { positions = null, conductor = true } = {}) {
  const listeners = new Map(), focused = [], element = name => ({ isConnected: true, focus: () => focused.push(name) }), toggle = element('toggle');
  stubGlobals(t, {
    window: { agentrix: { routingSeats: async () => ({ conductor, roles: [] }), onRouting: () => () => {} }, removeEventListener() {},
      addEventListener: (type, listener) => listeners.set(type, listener), dispatchEvent: event => listeners.get(event.type)?.(event) },
    document: { activeElement: null, querySelector: selector => selector === '.titlebar .activity-toggle' ? toggle : null },
  }, () => view.dispose());
  const TeamDirectory = () => null, MemberWindow = () => null, ManagerWorkPanel = () => null, ManagerFoot = () => null;
  const view = hookHarness('src/features/agents/AgentSidebar.tsx', { './active-terminal': { useActiveTerminal: () => null }, './i18n': { currentLanguage: () => 'en', t: text => text },
    './subagent-splits.ts': { callSources: () => [], countRunning: () => 0, onOpenCall: () => () => {} }, './team-directory.ts': {}, './AgentCalls': { CallsCard: () => null }, './MainModel': { MainModelGroup: () => null },
    './TeamDirectory': { TeamDirectory }, './MemberWindow': { MemberWindow }, './ManagerWork': { ManagerWorkPanel, ManagerFoot }, './needs.ts': { useNeeds: () => 0 },
    './team-mode.ts': { followTeamMode: () => () => {}, subscribeTeamMode: () => () => {}, teamMode: () => conductor } });
  const project = { id: 'p', kind: 'local', positions, terminals: [lead, { ...lead, id: 't2' }] };
  const draw = columnOpen => elements(view.render('AgentSidebar', { project, columnOpen, children: ({ panel }) => panel }).result);
  draw(false);
  // The request goes out as the right column and the conversation send it, with no card on the left.
  const { openMemberWindow } = view.load('src/features/agents/member-window.ts');
  const open = name => { const trigger = element(name); openMemberWindow({ projectId: 'p', seat: 'frontend', trigger }); return trigger; };
  return { draw, open, focused, window: nodes => nodes.find(node => node.props.request), panel: nodes => nodes.find(node => 'onShowRoom' in node.props) };
}

test('an open member window stays the same one, focus and all, as the right column opens and closes', async t => {
  const { draw, open, focused, window, panel } = await sidebar(t);
  assert.deepEqual([false, true].map(columnOpen => panel(draw(columnOpen)).props.columnOpen), [false, true], 'the directory is told');
  const row = open('row'), first = window(draw(true));
  assert.equal(first.props.request.seat, 'frontend', 'asked for from the right column, it opens with no card on the left');
  for (const columnOpen of [false, true, false]) {
    const now = window(draw(columnOpen));
    assert.deepEqual([now.key, now.type, now.props.request], [first.key, first.type, first.props.request], 'the same window, not a new one');
  }
  assert.deepEqual(focused, [], 'the switch moves no focus');
  row.isConnected = false; first.props.onClose(true);
  assert.deepEqual([focused, window(draw(false))], [['toggle'], undefined], 'what opened it went with the column: the column’s button takes the focus');
  open('card'); window(draw(false)).props.onClose(true);
  assert.deepEqual(focused, ['toggle', 'card'], 'what opened it is there: it takes the focus back');
});

test('with two positions, and without a team, the left tab is the same with the column open or closed', async t => {
  for (const given of [{ positions: { researcher: 't1', manager: 't2' } }, { conductor: false }]) await t.test(JSON.stringify(given), async t => {
    const { draw } = await sidebar(t, given), tab = columnOpen => draw(columnOpen).map(({ type, props }) => [type, Object.keys(props), 'columnOpen' in props]);
    assert.deepEqual(tab(true), tab(false));
    assert.ok(tab(true).length && tab(true).every(([, , told]) => !told));
  });
});
