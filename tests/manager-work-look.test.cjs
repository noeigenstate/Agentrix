// The task list at work: one result open at a time, where the focus goes, the way back to a folded or opened task, and the tab's number.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss } = require('./helpers/css-rules.cjs');
const jumps = require('../src/shared/message-jump.ts');

const none = () => null, turns = async () => { for (let turn = 0; turn < 9; turn++) await null; };
const task = (no, state = 'working', more) => ({ no, title: `${no}`, state, at: 1, since: 2, last: null, parts: [], asks: null, letter: `l${no}`, files: [], ...more });
const project = (tasks, more) => ({ id: 'p', kind: 'local', positions: { researcher: 'r', manager: 'm' }, terminals: [{ id: 'r' }, { id: 'm' }], work: { tasks }, ...more });

// fresh: the numbers of the results not looked at yet.
function column(t, tasks, fresh = new Set()) {
  const went = [], looked = [], focused = [], row = no => ({ focus: () => focused.push(no), dispatchEvent() {}, scrollIntoView: () => went.push(['row', no]), classList: { add() {}, remove() {} } });
  stubGlobals(t, { document: { documentElement: { dataset: { motion: 'off' } } }, window: {} });
  // The rows on the page as its effects run: those made for the section drawn last.
  let made = [], page = [];
  const runtime = require('react/jsx-runtime'), noted = make => (type, props, key) => {
    if (type === 'row') made.push(props.task.no);
    if (type === 'section') { page = made; made = []; }
    return make(type, props, key);
  };
  const view = hookHarness('src/features/manager-work/ManagerWork.tsx', { 'react/jsx-runtime': { ...runtime, jsx: noted(runtime.jsx), jsxs: noted(runtime.jsxs) }, '@phosphor-icons/react': new Proxy({}, { get: () => none }), './i18n': { t: text => text },
    './message-jump.ts': { ...jumps, revealMessage: async (...asked) => went.push(asked) }, './member-window.ts': {}, './StuckDialog': { useStuckDialog: () => ({ dialog: null }) },
    './team-directory.ts': { directoryMembers: () => [], teamRoles: () => [], useDirectorySeats: none }, './useSeatNames.ts': { useSeatNames: () => new Map() },
    './ManagerFoot': { showTalk: async () => true }, './needs.ts': { activeCalls: () => [], heldOf: () => new Map(), questionOf: async () => null }, './TaskRows': { TaskRow: 'row', Elapsed: none, startOf: none },
    './seen-results.ts': { useSeenResults: () => ({ isNew: ({ no }) => fresh.has(no), look: ({ no }) => { looked.push(no); fresh.delete(no); } }) } });
  t.after(() => view.dispose());
  const draw = () => elements(view.render('ManagerWorkPanel', { project: project(tasks), language: 'zh', onShowRoom: async () => true }).result);
  const rows = () => draw().filter(({ type }) => type === 'row').map(({ props }) => props), shows = () => rows().map(({ task: { no }, place, opened }) => `${no}${place ? ` ${place}` : ''}${opened ? ' open' : ''}`);
  const section = () => draw().find(({ type }) => type === 'section').props, button = name => draw().find(({ props }) => props.className === name).props;
  section().ref.current = { querySelector: selector => {
    if (selector === '.work-fold') return row('fold');
    const no = Number(/"(\d+)"/.exec(selector)[1]);
    return page.includes(no) ? row(no) : null;
  } };
  const act = (no, stay) => { const props = rows().find(({ task: { no: each } }) => each === no); props.acts.current.openResult(props.task, stay); };
  return { went, looked, focused, shows, section, button, act, draw };
}

test('an ended task opens its result and leads to its letter; one is open at a time, and the same click or Escape closes it', async t => {
  const { went, looked, focused, shows, section, act } = column(t, [task(1, 'done'), task(2, 'failed'), task(3)], new Set([1, 2])), asked = () => went.filter(([to]) => to !== 'row');
  assert.deepEqual(shows(), ['3', '2 new', '1 new']);
  act(2); await turns();
  assert.deepEqual([shows(), looked, asked()], [['3', '2 new open', '1 new'], [2], [['r', ['notice:letter:l2']]]], 'looked at, it stays where it is while open');
  assert.deepEqual(went.filter(([to]) => to === 'row'), [['row', 2]], 'the card is brought into view');
  act(1, true); await turns();
  assert.deepEqual([shows(), asked().length], [['3', '1 new open'], 1], 'its changes alone leave the conversation as it is');
  assert.deepEqual(focused, [1], 'the button pressed is gone');
  act(1); assert.deepEqual([shows(), focused.at(-1)], [['3'], 'fold'], 'closed, it is among the earlier ones, and the focus at their button');
  const log = [], key = more => section().onKeyDown({ key: 'Escape', preventDefault: () => log.push('taken'), stopPropagation: () => log.push('kept'), ...more });
  key(); assert.deepEqual(log, [], 'with nothing open Escape is not the column’s');
  section(); const earlier = column(t, [task(1, 'done')]); earlier.button('work-fold').onClick(); earlier.act(1);
  earlier.section().onKeyDown({ key: 'Escape', preventDefault: () => log.push('taken'), stopPropagation: () => log.push('kept') });
  assert.deepEqual([earlier.shows(), log, earlier.focused], [['1 earlier'], ['taken', 'kept'], [1]]);
});

test('a letter’s way back finds its task among the next ones left out, the folded earlier ones and an opened result', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const waits = [1, 2, 3, 4, 5].map(no => task(no, 'waiting')), { went, shows, button, act, draw } = column(t, [...waits, task(6, 'done')]);
  assert.deepEqual([shows(), button('work-more')['aria-expanded']], [['1', '2', '3'], false]);
  jumps.askForTask('p', 5); draw();
  assert.deepEqual([shows(), went], [['1', '2', '3', '4', '5', '6 earlier'], [['row', 5]]]);
  act(6); jumps.askForTask('p', 6); draw();
  assert.deepEqual([shows().at(-1), went.at(-1)], ['6 earlier open', ['row', 6]], 'the result stays open');
});

test('the tab’s number counts what needs the owner, with main’s word on the members, and is 0 with one lead', () => {
  const call = item => ({ id: 'm', agentUsage: { calls: [{ agent: 'claude', model: 'm', items: [{ id: 'dispatch:a', seat: 'dev', title: '', state: 'running', startedAt: 1, endedAt: null, ...item }] }] } });
  const view = hookHarness('src/features/manager-work/needs.ts'), part = { runId: 'a', seat: 'dev', title: '', state: 'working', startedAt: 1, endedAt: null };
  const count = given => view.render('useNeeds', given).result, tasks = [task(1, 'working', { parts: [part] }), task(2, 'question', { asks: 'q' }), task(3), task(4, 'done')];
  assert.deepEqual([count(project(tasks, { terminals: [call({ awaiting: true })] })), count(project(tasks)), count(project([], { work: null }))], [2, 1, 0]);
});

test('below 1440px the rows are a step closer, and the whole of a question or a name is never cut in the foot', () => {
  const css = readCss('src/features/manager-work/manager-work.css');
  assert.deepEqual([css.rule('.work-column')['--work-row'], css.rule('.work-column', '@media (width < 1440px)')['--work-row']], ['36px', '32px']);
  assert.equal(css.rule('.work-manager-words')['flex-wrap'], 'wrap');
});

test('a press anywhere on a row is the row’s: its second line lies under the way, the row’s other buttons above it', () => {
  const css = readCss('src/features/manager-work/manager-work.css'), layer = selector => Number(css.rule(selector)['z-index']);
  assert.ok(css.rule('.work-meta')['clip-path'], 'cut, the line is a layer of its own');
  assert.ok(layer('.work-go::after') > 0 && layer(':is(.work-caret, .work-changes)') > layer('.work-go::after') && layer('.is-result .work-there') > layer('.work-go::after'));
});
