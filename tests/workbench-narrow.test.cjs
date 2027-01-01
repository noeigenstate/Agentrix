// The workbench of a project in a narrow window: its menu, the right column over the conversation, and what its states and names say.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { placeColumn } = require('../src/features/agents/team-column.ts');

const none = () => null, fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]), icons = new Proxy({}, { get: () => none });
const pane = (id, more) => ({ id, sessionId: null, status: 'codex', cliActive: true, agent: 'claude', codexActivity: 'complete', prompts: [], agentUsage: { calls: [] }, ...more });
const project = more => ({ id: 'p', name: 'P', path: '/p', kind: 'local', unread: 0, status: 'codex', cliActive: true, codexActivity: 'complete', lastCompletedAt: 5, error: null,
  positions: { researcher: 'r', manager: 'm' }, terminals: [pane('r'), pane('m')], ...more });

// The expanded project over a page. layers: what stands open over the page; at(selector): an element inside what the selector names.
function bench(t) {
  const listeners = {}, log = [], page = { layers: [], activeElement: null };
  const on = (type, run, capture) => { assert.equal(capture, true, 'heard before the page'); listeners[type] = run; }, off = (type, run) => { if (listeners[type] === run) delete listeners[type]; };
  stubGlobals(t, { window: { agentrix: {}, addEventListener: none, removeEventListener: none },
    document: { addEventListener: on, removeEventListener: off, querySelectorAll: () => page.layers, get activeElement() { return page.activeElement; } } });
  const view = hookHarness('src/features/workspace/ProjectPanel.tsx', {
    '@phosphor-icons/react': icons, 
    './native-store.ts': { useNativeValue: select => select(new Map()), nativeTells: () => false, nativeShown: () => false },
    './routing-store.ts': { followSeats: (_project, _terminal, listener) => { page.tell = listener; } }, './ProjectTerminals': { ProjectTerminals: none }, './active-terminal': { useActiveTerminal: none }, './ActivityPane': { ActivityPane: none }, './SubagentChip': { SubagentChip: none },
    './voice-input': { useVoice: () => false }, './i18n': { t: fill }, './time': { relativeTime: () => '', relativeTimeChange: none }, './shortcuts': { shortcut: none },
    './ProjectImageDialog': {}, './IconButton': { IconButton: none } });
  stubGlobals(t, {}, () => { view.dispose(); placeColumn(null); });
  const draw = (props = {}) => elements(view.render('ProjectPanel', { project: project(), index: 0, hidden: false, focused: true, activityOpen: false, onFocus: none, ...props }).result);
  const over = value => { placeColumn({ projectId: 'p', over: value, close: () => { log.push('close'); page.activeElement = 'button'; }, onError: none });
    view.render('ColumnDismiss', { projectId: 'p' }); };
  const at = names => ({ closest: selector => names && selector.split(', ').includes(names) ? {} : null });
  const send = (type, event) => listeners[type]?.({ button: 0, target: at(''), preventDefault: () => log.push('taken'), stopPropagation: () => log.push('kept'), ...event });
  return { view, draw, over, at, send, page, log, listeners };
}
const hasMenu = nodes => nodes.some(node => node.props.className === 'panel-menu-anchor');

test('the project’s menu is there in a narrow window with the right column closed or open; a wide one is as before', t => {
  const { draw } = bench(t);
  assert.deepEqual([false, true].map(activityOpen => hasMenu(draw({ activityOpen }))), [true, true]);
  assert.equal(draw().some(node => /^status-badge/.test(node.props.className)), false, 'only the menu comes back');
  const lone = project({ positions: null, terminals: [pane('r')] });
  for (const activityOpen of [false, true]) {
    const nodes = draw({ project: lone, activityOpen });
    assert.deepEqual([hasMenu(nodes), nodes.some(node => node.type?.name === 'ColumnDismiss')], [true, true], 'one lead has the same menu and the same way to close the column');
  }
  const css = readCss('src/features/workspace/workspace.css'), open = '.app-shell.has-team-over .project-panel.has-activity';
  // Without the column a wide window keeps it away: from 1200px, where App folds the column no more.
  const closed = '.project-panel:not(.has-activity) .panel-menu-anchor';
  assert.equal(css.rule(`.focus-mode.has-team-column ${closed}`, '@media (width >= 1200px)').display, 'none');
  assertRule(css, `${open} .panel-header > .panel-menu-anchor`, { visibility: 'visible' });
  assert.ok(+css.rule(`${open} .panel-header`)['z-index'] > +css.rule(`${open} .activity-pane`)['z-index'], 'the button stands on the open column');
});

test('the header’s list of called models stands only where the right column lists no members: one lead without a team', t => {
  const { draw } = bench(t), held = item => draw({ project: item }).find(node => node.type?.name === 'WithoutTeam');
  assert.equal(held(project()), undefined, 'two positions have a team');
  const { props } = held(project({ positions: null, terminals: [pane('r')] })), { view, page } = bench(t), shown = () => view.render('WithoutTeam', props).result === props.children;
  assert.equal(shown(), false, 'not before the team is known');
  for (const [info, seen] of [[{ conductor: false }, true], [{ conductor: true }, false], [null, true]]) { page.tell(info); assert.equal(shown(), seen); }
});

test('Esc closes the column that lies over the conversation; what is open above it, or already took the key, comes first', t => {
  const { over, at, send, page, log, listeners } = bench(t), esc = event => { log.length = 0; send('keydown', { key: 'Escape', ...event }); return [...log]; };
  over(false); assert.deepEqual(Object.keys(listeners), [], 'closed, nothing listens');
  over(true);
  page.layers = [{ checkVisibility: () => true }]; assert.deepEqual(esc(), []);
  page.layers = [{ checkVisibility: () => false }];
  for (const event of [{ key: 'a' }, { defaultPrevented: true }, { isComposing: true }, { target: at('.activity-pane') }, { target: at('dialog') }, { target: at('.column-questions') }]) assert.deepEqual(esc(event), []);
  assert.deepEqual(esc(), ['taken', 'kept', 'close'], 'and the reply that runs is not stopped by it');
});

test('a click outside closes the column and gives its button the focus, but a text field clicked keeps it, so nothing typed is lost', t => {
  const { over, at, send, page, log } = bench(t);
  const click = (target = at('')) => { log.length = 0; send('pointerdown', { target }); send('click', { target }); return [...log]; };
  over(true);
  for (const own of ['.activity-pane', '.activity-toggle', '.panel-menu-anchor']) assert.deepEqual(click(at(own)), [], own);
  page.layers = [{ checkVisibility: () => true }]; assert.deepEqual(click(), [], 'it closes the menu above first');
  page.layers = []; log.length = 0; send('click'); assert.deepEqual(log, [], 'a click by the keyboard is no click outside');
  assert.deepEqual([click(), page.activeElement], [['close'], 'button']);
  const field = { matches: selector => selector.includes('textarea'), closest: none, focus: () => { page.activeElement = field; } };
  page.activeElement = field;
  assert.deepEqual([click(), page.activeElement === field], [['close'], true]);
});

// The tasks of a manager, as they are drawn. ago: how long ago each time said was.
function tasksSaid(t, tasks, manager) {
  const real = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/, words = { t: fill, currentLanguage: () => 'zh', subscribeLanguage: () => none };
  stubGlobals(t, { window: Object.assign(new EventTarget(), { agentrix: {} }) });
  const { ManagerWorkPanel } = rendererLoader({ '@phosphor-icons/react': icons, './i18n': words, './AgentBrandIcon': { brandIconOf: () => none },
    './MainModel': { useMainTurn: () => ({ cli: {} }), useLeadSwitch: none }, './native-store.ts': { useNativeEntry: none, useNativeValue: () => 0 }, './active-terminal': { showPosition: none },
    './StuckDialog': { useStuckDialog: () => ({ dialog: null }) }, './useSeatNames.ts': { useSeatNames: () => new Map() },
    './team-directory.ts': { directoryMembers: () => [], leadPresence: none, teamRoles: () => [], useDirectorySeats: none } }, real)('src/features/manager-work/ManagerWork.tsx');
  const item = project({ terminals: [pane('r'), pane('m', manager)], work: { tasks } });
  const html = renderToStaticMarkup(React.createElement(ManagerWorkPanel, { project: item, language: 'zh', onShowRoom: async () => true }));
  return [...html.matchAll(/class="work-head">.*?<\/div>/g)].map(([head]) => head.match(/<time>(.*?)<\/time>/)?.[1] ?? null);
}

test('a stopped task says when it was stopped, and no age where the page is not told', t => {
  const now = Date.now(), before = minutes => now - minutes * 60_000 - 500, part = (state, endedAt) => ({ runId: `${endedAt}`, seat: 'developer', title: '', state, startedAt: before(50), endedAt });
  const task = (no, ...parts) => ({ no, title: `${no}`, state: 'working', at: before(50), since: before(45), last: null, parts });
  const stopped = updatedAt => ({ mainTurn: { state: 'interrupted', updatedAt }, codexActivity: 'interrupted' });
  assert.deepEqual(tasksSaid(t, [task(1), task(2, part('done', before(30)), part('stopped', before(4)))], stopped(before(5))), ['5 分钟前', '4 分钟前']);
  assert.deepEqual(tasksSaid(t, [task(1), task(2, part('stopped', null))], stopped(null)), [null, null]);
  // Its members alone were stopped, after its turn had ended.
  assert.deepEqual(tasksSaid(t, [task(1, part('stopped', before(3)))], { mainTurn: { state: 'complete', updatedAt: before(20) } }), ['3 分钟前']);
});

test('自适应 is a thinking level in words, and Antigravity is named so where a name is shown', () => {
  const { effortWord } = require('../src/shared/fast-mode.ts'), { agentShortLabel } = require('../src/shared/agent-label.ts');
  assert.equal(effortWord('adaptive', text => text), '自适应');
  assert.equal(agentShortLabel('agy'), 'Antigravity');
});

test('a card not started since the app opened does not also say its last round finished just now', t => {
  const { draw } = bench(t), ago = item => draw({ project: item, focused: false }).some(node => node.type?.name === 'CompletedAgo');
  const closed = { cliActive: false, status: 'stopped', codexActivity: 'unknown', mainTurn: null };
  assert.equal(ago(project({ ...closed, terminals: [pane('r', closed), pane('m', closed)] })), false);
  assert.equal(ago(project()), true);
  assert.equal(ago(project({ ...closed, unread: 1, terminals: [pane('r', closed), pane('m', closed)] })), true, 'an answer not seen yet still says when it came');
});
