// A member's run that ended while the app was closed is settled before the manager is opened.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createManagerWork } = require('../electron/app/manager-work.cjs');

// The saved work of one start of the app: a task with one member run at work, and no session of the manager.
function restarted(t, { view = null, receipt } = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-work-restart-')), file = path.join(folder, 'work-p.json');
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const project = { id: 'p', name: 'p', kind: 'local', path: folder, positions: { researcher: 'talk', manager: 'p' }, terminals: [{ id: 'talk' }] };
  const run = { id: 'run', seat: 'developer', title: 'Build', cwd: folder, state: 'working', startedAt: 10, endedAt: null, begun: true, owners: false, readOnly: false, task: 1 };
  fs.writeFileSync(file, JSON.stringify({ format: 'agentrix.manager-work', version: 1, runs: [run] }));
  const asked = [], h = { asked, sessions: new Map(), view, receipt, clock: 1000 };
  const host = { sessions: h.sessions, store: { projects: [project], findTerminal: () => null }, broadcast() {}, report: assert.fail,
    letters: { timedTasks: () => [{ no: 1, title: 'Dark login', state: 'working', at: 5, since: 5, last: null }], all: () => [] },
    readRunView: async () => ({ view: h.view }), readRoleReceipt: async (_cwd, _id, bootstrap) => { asked.push(bootstrap); return h.receipt; } };
  const work = createManagerWork(host, { folder, now: () => h.clock });
  h.part = () => { const { state, endedAt } = work.of(project).tasks[0].parts[0]; return [state, endedAt]; };
  // All it asks is answered at once, so its settling is a matter of promises alone.
  h.settled = async () => { h.part(); for (let turn = 0; turn < 50; turn++) await null; return h.part(); };
  h.saved = () => JSON.parse(fs.readFileSync(file, 'utf8')).runs[0].state;
  return h;
}

test('a run with a recorded end is settled and saved without a session of the manager', async t => {
  for (const state of ['done', 'failed', 'stopped']) {
    const h = restarted(t, { view: { state, endedAt: 500 } });
    assert.deepEqual(await h.settled(), [state, 500]);
    assert.equal(h.saved(), state);
  }
  const h = restarted(t, { receipt: { endedAt: 600, ended: { reason: 'killed', detail: 'gone' } } });
  assert.deepEqual(await h.settled(), ['failed', 600], 'its receipt tells the end the record lacks');
});

test('without a recorded end the run stays open until the manager is there, whose first look does not wait', async t => {
  const h = restarted(t, { view: { state: 'running', endedAt: null }, receipt: null });
  assert.deepEqual(await h.settled(), ['working', null], 'a receipt not found proves nothing while the folder may be away');
  h.sessions.set('p', { bootstrapFile: 'boot.json' });
  assert.deepEqual(await h.settled(), ['stopped', null]);
  assert.deepEqual(h.asked, [undefined, 'boot.json']);
});
