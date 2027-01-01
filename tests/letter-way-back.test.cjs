// A letter's line leads back to its task from any tab of the sidebar: the first tab is shown, and its column unfolds, goes to and lights the task.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { explorerView } = require('./helpers/explorer-view.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const jumps = require('../src/shared/message-jump.ts');

const none = () => null, task = (no, state = 'working') => ({ no, title: `${no}`, state, at: 1, since: 2, last: null, parts: [], asks: null, letter: null, files: [] });
const project = (tasks, more) => ({ id: 'p', name: 'Fixture', path: '/project', kind: 'local', positions: { researcher: 'r', manager: 'm' }, terminals: [{ id: 'r' }, { id: 'm' }], work: { tasks }, ...more });

test('with Files or Git open a letter’s line still leads to its task: the first tab is shown and its column asked', t => {
  const { render } = explorerView(t), taken = [];
  const draw = given => render({ project: given ?? project([task(3), task(null)]) }), named = label => draw().find(node => node.props['aria-label'] === label);
  for (const tab of ['资源管理器', 'Git 历史']) {
    named(tab).props.onClick(); draw();
    assert.deepEqual([3, 4, null].map(no => jumps.leadsToTask('p', no)), [true, false, false], tab);
    jumps.showTask('p', 3);
    assert.equal(named('任务').props['aria-pressed'], true, tab);
    jumps.onTaskAsked('p', no => taken.push(no))();
  }
  assert.deepEqual(taken, [3, 3]);
  draw(project([task(4)])); assert.deepEqual([3, 4].map(no => jumps.leadsToTask('p', no)), [false, true]);
  draw(project([task(4)], { positions: null })); assert.equal(jumps.leadsToTask('p', 4), false, 'one lead has no such column');
});

test('a task asked for before its column is drawn waits for that column alone, and is taken once', () => {
  const taken = [], column = (id, name = id) => jumps.onTaskAsked(id, no => taken.push([name, no]));
  jumps.askForTask('p', 3);
  const other = column('q'), first = column('p'); first();
  const again = column('p', 'again'); jumps.askForTask('p', 5);
  assert.deepEqual(taken, [['p', 3], ['again', 5]]);
  again(); other();
});

test('the column unfolds the finished tasks for the one asked for, goes to it and lights it', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  stubGlobals(t, { document: { documentElement: { dataset: { motion: 'off' } } }, window: {} });
  const went = [], row = { dispatchEvent() {}, scrollIntoView: () => went.push('there'), classList: { add: name => went.push(name), remove() {} } };
  const view = hookHarness('src/features/manager-work/ManagerWork.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => none }), './i18n': { t: text => text }, './message-jump.ts': jumps,
    './active-terminal': {}, './position-shown.ts': {}, './native-store.ts': {}, './native-words.ts': {}, './AgentBrandIcon': {}, './MainModel': {}, './member-window.ts': {},
    './StuckDialog': { useStuckDialog: () => ({ dialog: null }) }, './subagent-splits.ts': { projectCalls: () => ({ groups: [] }), getSplits: none, callSources: none },
    './team-directory.ts': { directoryMembers: () => [], teamRoles: () => [], useDirectorySeats: none }, './useSeatNames.ts': { useSeatNames: () => new Map() }, './position-bar.ts': {}, './time.ts': {} });
  t.after(() => view.dispose());
  const draw = () => elements(view.render('ManagerWorkPanel', { project: project([task(1), task(2, 'done')]), language: 'zh', onShowRoom: async () => true }).result);
  const fold = nodes => nodes.find(({ props }) => props.className === 'work-fold').props['aria-expanded'], nodes = draw();
  assert.equal(fold(nodes), false);
  // The finished task is on the page from its second look on, once unfolded.
  let looks = 0;
  nodes.find(({ type }) => type === 'section').props.ref.current = { querySelector: selector => selector === '[data-task="2"]' && looks++ ? row : null };
  jumps.askForTask('p', 2);
  assert.equal(fold(draw()), true); assert.deepEqual(went, ['there', 'is-flash']);
});

test('the one search for an earlier message waits for a part on its way, sees what it brought, and without an answer goes on only while more is drawn', async t => {
  stubGlobals(t, { requestAnimationFrame: run => queueMicrotask(() => { frames++; if (frames === 2) { button.disabled = false; there = brought; } run(); }) });
  let frames = 0, there = false, brought = true, presses = 0, drawn = 0, more = 2;
  const button = { disabled: true, click() { presses++; if (more-- > 0) drawn++; } }, { signal } = new AbortController();
  const where = { earlier: () => button, find: () => there ? 'message' : null, idOf: () => 'u', drawn: () => drawn };
  assert.deepEqual([await jumps.bringIn(where, signal), presses], ['message', 0], 'brought by the reader’s own scrolling');
  there = false; brought = false;
  assert.deepEqual([await jumps.bringIn(where, signal), presses], [null, 3]);
  assert.equal(await jumps.bringIn({ ...where, drawn: undefined }, signal), null);
  assert.equal(await jumps.bringIn(where, AbortSignal.abort()), null); assert.equal(presses, 4);
});
