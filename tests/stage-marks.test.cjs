// Marks made in the main process: one call that never throws or waits, written in batches by the memory thread.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { saveRoleHandback } = require('../electron/features/agents/dispatch-memory.cjs');
const { openMemoryDb, resolveDbPath } = require('../electron/features/memory/db.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { markStage } = require('../electron/features/memory/stage-marks.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { registerRoleStarts, releasesStart } = require('../electron/features/resources/role-starts.cjs');

// The memory thread, held: each request is answered by the test.
function heldMemory(t, options = {}) {
  const thread = Object.assign(new EventEmitter(), { sent: [], ref() {}, unref() {}, terminate: async () => {},
    postMessage(message) { thread.sent.push(message); thread.emit('sent', message); } });
  const log = [], reports = [], memory = createMainMemory({ userData: os.tmpdir(), startWorker: () => thread, log: line => log.push(line), report: text => reports.push(text), ...options });
  t.after(() => memory.flush(0));
  return { memory, thread, log, reports, answer: (message, reply) => thread.emit('message', { id: message.id, ...reply }) };
}
const mark = n => ({ subject: 'run', kind: 'room-asked', n, at: n });
function project(t) {
  const cwd = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agentrix-marks-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  initMemoryTestGit(cwd);
  return cwd;
}

test('marks go to the memory thread in batches, one batch under way at a time, and the rest at the quit', async t => {
  const { memory, thread, answer } = heldMemory(t), first = once(thread, 'sent');
  markStage('/work', mark(1)); markStage('/work', mark(2));
  assert.deepEqual(thread.sent, [], 'the caller goes on before anything is sent');
  const [one] = await first;
  assert.deepEqual([one.op, one.data.marks.map(({ n }) => n), one.scope.cwd], ['write', [1, 2], '/work']);
  for (let n = 3; n < 50; n++) markStage('/work', mark(n));
  assert.equal(thread.sent.length, 1);
  const second = once(thread, 'sent');
  answer(one, { result: { available: true } });
  const [two] = await second;
  assert.equal(two.data.marks.length, 47, 'forty-seven marks, one write');
  markStage('/work', mark(50));
  const quit = memory.flush(1000);
  assert.deepEqual(thread.sent.slice(2).map(({ op }) => op), ['write', 'flush']);
  markStage('/work', mark(51));
  for (const message of thread.sent.slice(1)) answer(message, { result: true });
  await quit;
  assert.equal(thread.sent.length, 4, 'nothing is sent after the quit');
});

test('a write that fails reaches the log alone: no caller, no notice to the owner, and the next batch goes on', async t => {
  const { thread, log, reports, answer } = heldMemory(t), first = once(thread, 'sent');
  markStage('/work', mark(1));
  const [one] = await first;
  markStage('/work', mark(2));
  const second = once(thread, 'sent');
  answer(one, { error: { message: 'x', code: 'memory.invalid_input' } });
  const [two] = await second;
  assert.deepEqual(two.data.marks.map(({ n }) => n), [2]);
  assert.deepEqual([log.map(({ event }) => event), reports], [['memory_write_failed'], []]);
  assert.doesNotThrow(() => { markStage(undefined, mark(3)); markStage('/work', null); });
});

test('the real memory thread stores what was marked until the quit, and a replay changes nothing', async t => {
  const cwd = project(t), memory = createMainMemory({ userData: path.join(cwd, 'app'), report: text => assert.fail(text) });
  for (const n of [1, 2, 2]) markStage(cwd, mark(n));
  await memory.flush(20_000);
  const db = openMemoryDb(resolveDbPath(cwd).dbPath);
  try { assert.deepEqual(db.prepare('SELECT kind,n FROM stage_marks ORDER BY n').all().map(row => [row.kind, row.n]), [['room-asked', 1], ['room-asked', 2]]); }
  finally { db.close(); }
});

// role-starts.cjs with a budget and a clock of the test. `marks` are what the memory thread would get.
function starts(t) {
  const clock = { at: 1000 }, asks = [], marks = [], handlers = {};
  const { channel } = require('node:diagnostics_channel'), heard = ({ mark: made }) => marks.push(made);
  channel('agentrix.stage.mark').subscribe(heard);
  t.after(() => channel('agentrix.stage.mark').unsubscribe(heard));
  registerRoleStarts({ now: () => clock.at, control: { onRequest: (type, run) => { handlers[type] = run; } },
    processBudget: { acquire: (_kind, options) => new Promise(resolve => asks.push({ ...options, grant: () => resolve(() => {}) })) } });
  const hold = (runId, since) => {
    const run = { runId, agent: 'claude', cwd: '/work' }, control = {};
    const done = handlers['resources.hold'](run, { since }, { emit() {}, onControl(listener) { control.say = listener; } });
    return { run, done, leave: () => control.say({ type: 'disconnect' }) };
  };
  const waits = (ask, why, at) => { clock.at = at; ask.onReason({ why, at }); };
  return { clock, asks, hold, waits, of: id => marks.filter(({ subject }) => subject === id).map(({ kind, at, code, stats }) => [kind, at, code, stats]) };
}

test('a wait for the computer is marked as asked, really waiting, and granted with the time of each reason', async t => {
  const f = starts(t), held = f.hold('a', 900), [ask] = f.asks;
  f.waits(ask, 'queue', 1100); f.waits(ask, 'memory', 1400); f.waits(ask, 'cpu', 2000);
  f.clock.at = 2500; ask.grant(); await held.done;
  assert.deepEqual(f.of('a'), [['room-asked', 900, undefined, undefined], ['room-wait', 1100, 'queue', undefined],
    ['room-granted', 2500, undefined, { queue: 300, memory: 600, cpu: 500 }]]);
  await releasesStart(async () => {})(held.run);
  assert.equal(f.of('a').length, 3, 'the end of the worker is no second answer');
  const free = f.hold('b'); f.asks[1].grant(); await free.done;
  assert.deepEqual(f.of('b').map(([kind]) => kind), ['room-asked', 'room-granted'], 'a start with room at once never waited');
});

test('a helper that leaves cancels its wait, and a start that takes another’s place keeps its own times', async t => {
  const f = starts(t), late = f.hold('late', 30), early = f.hold('early', 10), [first, second] = f.asks;
  f.waits(first, 'memory', 1100); f.waits(second, 'queue', 1200);
  f.clock.at = 1500; first.grant(); await early.done;
  assert.deepEqual(f.of('early').at(-1), ['room-granted', 1500, undefined, { queue: 300 }]);
  f.waits(second, 'cpu', 1700);
  f.clock.at = 1900; await late.leave(); await late.done;
  assert.deepEqual(f.of('late').slice(1), [['room-wait', 1100, 'memory', undefined], ['room-cancelled', 1900, 'disconnected', { memory: 400, queue: 200, cpu: 200 }]]);
});

test('a role’s saved handback is marked with the time and revision it was accepted', t => {
  const cwd = project(t), { dbPath } = resolveDbPath(cwd, { create: true }), at = Date.now();
  const open = use => { const db = openMemoryDb(dbPath); try { return use(db); } finally { db.close(); } };
  const { task_id: taskId } = open(db => createMemoryWriter(db).createRun({ run_id: 'a', title: 'Task', description: 'Brief', agent: 'claude', started_at: at }));
  saveRoleHandback({ cwd, dbPath, runId: 'a', taskId }, {}, { answer: 'Done', calls: 2, at: at + 7 });
  assert.deepEqual(open(db => ({ ...db.prepare('SELECT subject,kind,n,at FROM stage_marks').get() })), { subject: 'a', kind: 'handback-ready', n: 2, at: at + 7 });
});
