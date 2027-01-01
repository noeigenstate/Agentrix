// Which ended tasks are new to the owner, and what of it outlasts a restart.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const task = (no, state, since) => ({ no, state, since, at: 1 }), NAME = 'agentrix:seen-results:p';
// A start of the app over this storage. wroteAt: when the owner last wrote to the Researcher.
function start(t, stored, refuse = false) {
  const localStorage = { getItem: name => stored[name] ?? null, setItem(name, text) { if (refuse) throw new Error('full'); stored[name] = text; } };
  stubGlobals(t, { window: { localStorage } });
  let wroteAt = 0;
  const view = hookHarness('src/features/manager-work/seen-results.ts', { './native-store.ts': { useNativeValue: () => wroteAt } });
  const see = tasks => view.render('useSeenResults', { id: 'p', kind: 'local', positions: { researcher: 'r', manager: 'm' }, work: tasks && { tasks } }).result;
  const fresh = tasks => { see(tasks); const { isNew } = see(tasks); return tasks.filter(each => each.state !== 'working' && isNew(each)).map(({ no }) => no); };
  return { view, see, fresh, write: at => { wroteAt = at; } };
}

test('what had ended when a project is first seen counts as looked at; what ends after is new until looked at, over a restart too', t => {
  const stored = {}, first = start(t, stored), tasks = [task(1, 'done', 10), task(2, 'working', 11)], later = [tasks[0], task(2, 'failed', 20), task(3, 'done', 21)];
  first.see(null); assert.deepEqual(stored, {}, 'nothing is decided before main has told the tasks');
  assert.deepEqual([first.fresh(tasks), first.fresh(later)], [[], [2, 3]]);
  first.see(later).look(later[1]);
  assert.deepEqual([first.fresh(later), start(t, stored).fresh(later)], [[3], [3]]);
  assert.deepEqual(start(t, stored).fresh([later[1]]), []); assert.deepEqual(JSON.parse(stored[NAME]), { 2: 20 }, 'only of the tasks there are');
});

test('a result is looked at once the owner wrote to the Researcher after it, and one ended anew is new again', t => {
  const stored = { [NAME]: '{}' }, { fresh, write } = start(t, stored), tasks = [task(1, 'done', 10), task(2, 'done', 30)];
  write(20); assert.deepEqual(fresh(tasks), [2]);
  write(0); assert.deepEqual(fresh(tasks), [2], 'and stays so when the page no longer knows when');
  assert.deepEqual(fresh([task(1, 'done', 40), tasks[1]]), [1, 2]);
});

test('a broken or full storage loses nothing while the window is open', t => {
  const { see, fresh } = start(t, { [NAME]: '{' }, true), tasks = [task(1, 'done', 10)];
  assert.deepEqual(fresh(tasks), []);
  const more = [...tasks, task(null, 'failed', 20)];
  assert.deepEqual(fresh(more), [null]); see(more).look(more[1]); assert.deepEqual(fresh(more), []);
});

test('the owner’s last words are the newest message of their own, none of main’s', t => {
  const { view } = start(t, {}), { lastWrote } = view.load('src/features/manager-work/seen-results.ts'), item = (at, kind = 'user-message', content = {}) => ({ at, kind, content });
  const items = { a: item(1), b: item(2), c: item(3, 'user-message', { internal: true }), d: item(4, 'letter'), e: item(5, 'user-message', { discarded: true }) };
  assert.deepEqual([lastWrote({ order: ['a', 'b', 'c', 'd', 'e'], items }), lastWrote({ order: [], items }), lastWrote(undefined)], [2, 0, 0]);
});
