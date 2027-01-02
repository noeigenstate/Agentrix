// The roundtable opens by itself once as researchers begin to discuss, never over what the owner is at, and the right column counts as closed while it stands.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { appView } = require('./helpers/app-view.cjs');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const store = require('../src/features/roundtable/roundtable-store.ts');

const noop = () => {}, none = () => null;
const PANEL = { '@phosphor-icons/react': new Proxy({}, { get: () => none }), './i18n': { t: text => text }, './shortcuts': {}, './native-store.ts': {}, './routing-store.ts': {},
  './ProjectTerminals': {},
  './active-terminal': {}, './ActivityPane': {}, './SubagentChip': {}, './voice-input': {}, './time': {}, './ProjectImageDialog': {} };
let now = 1000, admits = true, turn = 0, project;
const screen = (patch = {}) => store.placeScreen({ projectId: project, covered: false, shows: () => true, admit: () => admits, ...patch });
const talk = (key = `discussion:${project}`, startedAt = now + 3600_000) => ({ kind: 'discussion', key, of: 3, question: '放哪层？', runs: [{ runId: 'a', dispatch: { startedAt } }] });
beforeEach(() => { project = `p${++turn}`; now = Date.now(); admits = true; store.placeScreen(null); });

test('a discussion that begins in the project on screen opens its table once; folded, only the owner opens it again', () => {
  screen();
  const item = talk();
  store.seatDiscussion(project, 't', item);
  assert.equal(store.tableOn(project, 't')?.item, item);
  store.foldTable(project); store.seatDiscussion(project, 't', { ...item });
  assert.equal(store.tableOf(project), null, 'its next news opens nothing');
  store.openTable(project, 't', item);
  assert.equal(store.tableOf(project)?.item, item);
});

test('one that began before its project came on the screen, or in another one, opens nothing', () => {
  store.seatDiscussion(project, 't', talk(undefined, now - 1));
  screen(); store.seatDiscussion(project, 't', talk('old', now - 60_000)); store.seatDiscussion('other', 't', talk('away'));
  assert.deepEqual([store.tableOf(project), store.tableOf('other')], [null, null]);
});

test('what stands in the way is waited for while the discussion goes on, and a pane not shown is none', () => {
  screen(); admits = false; store.seatDiscussion(project, 't', talk());
  assert.equal(store.tableOf(project), null);
  admits = true; screen({ shows: id => id !== 't' }); assert.equal(store.tableOf(project), null, 'the other position is shown');
  screen(); assert.ok(store.tableOf(project), 'the way is free');
  store.foldTable(project);
  admits = false; store.seatDiscussion(project, 't', talk('second')); store.leaveWaiting('t');
  admits = true; screen(); assert.equal(store.tableOf(project), null, 'it ended meanwhile');
});

test('a second discussion never takes the place of the open table, also not once that is folded', () => {
  screen(); store.seatDiscussion(project, 't', talk()); store.seatDiscussion(project, 't', talk('second'));
  assert.equal(store.tableOf(project).item.key, `discussion:${project}`);
  store.foldTable(project); store.seatDiscussion(project, 't', talk('second'));
  assert.equal(store.tableOf(project), null);
});

test('a table under an open file, in a small card or in another project is not drawn, and is there again after', () => {
  screen(); store.seatDiscussion(project, 't', talk());
  screen({ covered: true }); assert.equal(store.tableOn(project, 't'), null);
  store.placeScreen(null); assert.equal(store.tableOn(project, 't'), null);
  screen(); assert.ok(store.tableOn(project, 't')); assert.equal(store.tableOn(project, 'u'), null);
});

test('the way back closes the answer being read first, then folds the table', () => {
  screen(); store.seatDiscussion(project, 't', talk()); store.readAnswer(project, 'a');
  store.stepBack(project); assert.equal(store.tableOf(project).reading, null);
  store.stepBack(project); assert.equal(store.tableOf(project), null);
});

// at: the selectors the focused element is inside of.
function page(t, at, found = []) {
  const focused = [], active = { closest: query => at.includes(query) ? {} : null, matches: () => at.includes('field') };
  stubGlobals(t, { document: { activeElement: active, querySelector: query => query.includes('activity-toggle') ? { focus: () => focused.push('toggle') } : found.includes(query) ? {} : null } });
  return focused;
}
test('it opens over no dialog, no unsaved file and no text being written, and never takes the focus from the message box', t => {
  const closed = [], close = () => closed.push(1);
  let focused = page(t, []);
  assert.equal(store.mayOpen(() => true, null), false, 'a dialog');
  assert.equal(store.mayOpen(() => false, null), true); assert.deepEqual(focused, []);
  page(t, [], ['.file-tab-dirty']); assert.equal(store.mayOpen(() => false, close), false, 'unsaved edits');
  page(t, ['.file-preview']); assert.equal(store.mayOpen(() => false, close), false, 'the keyboard is in the file');
  page(t, ['.activity-pane', 'field']); assert.equal(store.mayOpen(() => false, null), false, 'words typed in the right column');
  assert.deepEqual(closed, []);
  page(t, []); assert.equal(store.mayOpen(() => false, close), false, 'a file with nothing unsaved closes first'); assert.deepEqual(closed, [1]);
  focused = page(t, ['.activity-pane']); assert.equal(store.mayOpen(() => false, null), true);
  assert.deepEqual(focused, ['toggle'], 'the column that goes gives its focus to its own button');
});

test('while the table stands the right column counts as closed and a round that ends under it is not seen', async t => {
  let push; const seen = [], card = { id: project, name: 'Fixture', unread: 1, lastCompletedAt: 5, status: 'codex', terminals: [{ id: 't', status: 'codex' }] };
  const ProjectCard = () => null, workspace = { projects: [card], settings: { activityPane: true } };
  const view = appView(t, { project: card, bridge: { onState(fn) { push = fn; fn(workspace); return noop; }, acknowledge: async id => { seen.push(id); return { ok: true }; } },
    dom: { querySelector: () => null, activeElement: null }, './ProjectPanel': { ProjectCard, layerOpen: () => false },
    './round-seen.ts': { followFront: noop, isInFront: () => true, roundToSee: () => true } });
  const open = () => { const all = view.render(); return [all.find(({ type }) => type === ProjectCard).props.activityOpen,
    JSON.stringify(all.map(({ props }) => props.className ?? '')).includes('has-team-column')]; };
  assert.deepEqual(open(), [true, true]); assert.equal(seen.length, 1);
  store.seatDiscussion(project, 't', talk()); push({ ...workspace, projects: [{ ...card, unread: 2, lastCompletedAt: 6 }] });
  assert.deepEqual(open(), [false, true], 'closed by itself'); assert.equal(seen.length, 1);
  store.foldTable(project); assert.deepEqual(open(), [true, true], 'and back with the conversation'); assert.equal(seen.length, 2);
});

test('Escape anywhere but in the left column folds the table before the message box hears it', t => {
  const keys = []; stubGlobals(t, { window: { agentrix: {} }, document: { querySelectorAll: () => [], querySelector: () => null, addEventListener: (_, heard) => keys.push(heard),
    removeEventListener() {} } });
  const view = hookHarness('src/features/workspace/ProjectPanel.tsx', PANEL), press = inside => { const told = []; keys.at(-1)({ key: 'Escape', target: { closest: () => inside },
    preventDefault: () => told.push(1), stopPropagation: () => told.push(2) }); return told; };
  screen(); store.seatDiscussion(project, 't', talk()); view.render('TableDismiss', { projectId: project });
  assert.deepEqual(press({}), []); assert.ok(store.tableOf(project));
  assert.deepEqual(press(null), [1, 2]); assert.equal(store.tableOf(project), null);
});

test('seats stand around the table in order, as many as there are, the labels away from it', () => {
  const { seatPlaces } = rendererLoader({})('src/features/roundtable/seats.ts');
  for (const count of [2, 9, 12]) {
    const places = seatPlaces(count), at = places.map(({ angle }) => [Math.cos(angle * Math.PI / 180), Math.sin(angle * Math.PI / 180)]);
    assert.equal(places.length, count);
    for (let i = 1; i < count; i++) assert.ok(places[i].angle > places[i - 1].angle, 'clockwise');
    at.forEach(([x, y], i) => assert.equal(places[i].side, Math.abs(x) >= .7 ? x < 0 ? 'left' : 'right' : y < 0 ? 'top' : 'bottom'));
    for (const [i, a] of at.entries()) for (const b of at.slice(i + 1)) assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1]) > .5, 'no two on one place');
  }
  assert.deepEqual(seatPlaces(2).map(({ side }) => side), ['left', 'right']);
  assert.deepEqual(seatPlaces(9).slice(0, 3).map(({ side }) => side), ['top', 'top', 'top'], 'the second of nine at the head, as in the picture');
});
