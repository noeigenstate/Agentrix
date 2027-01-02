const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createProcessBudget } = require('../electron/features/resources/process-budget.cjs');

const GB = 1024 ** 3, MB = 1024 ** 2;
const POLL_MS = 2000, WATCH_MS = 10000;

// Runs timers in order and lets each finish its work. settled() waits for the event that ends a check: its next
// reading is armed, or nothing waits and no background work runs any more.
function fakeClock(t) {
  const timers = new Set(), rests = new Set([POLL_MS, WATCH_MS]);
  let at = 1000, wake = () => {}, idle = () => true;
  t.mock.method(globalThis, 'setTimeout', (run, ms, ...args) => {
    const timer = { at: at + ms, ms, run: () => run(...args) };
    timers.add(timer); wake(); return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', timer => { timers.delete(timer); });
  const settled = async () => {
    while (!idle() && ![...timers].some(timer => rests.has(timer.ms))) await new Promise(resolve => { wake = resolve; });
  };
  return { now: () => at, timers, rests, settled,
    watch(budget, runsBackground) { idle = () => !budget.state().waiting.length && !runsBackground(); budget.onChange(() => wake()); },
    async pass(ms) {
      const end = at + ms;
      for (;;) {
        const [next] = [...timers].filter(timer => timer.at <= end).sort((a, b) => a.at - b.at);
        if (!next) break;
        timers.delete(next); at = next.at; next.run(); await settled();
      }
      at = end;
    } };
}

// 10 GB of memory keeps 1 GB free; 'other' takes 200 MB. CPU: 100 cores, so one start is half a percent.
function fixture(t, options = {}) {
  const clock = fakeClock(t);
  const machine = { memory: { total: 10 * GB, free: 8 * GB }, cpu: { free: 0.9, cores: 100 }, reads: 0 };
  const reports = [], started = [], loads = [];
  const budget = createProcessBudget({ readMemory: () => { machine.reads++; return machine.memory; }, readCpu: async () => machine.cpu,
    report: message => reports.push(message), now: clock.now,
    onLoad: () => loads.push(budget.load()), ...options });
  clock.watch(budget, () => started.some(entry => entry.release && !entry.owner && !entry.ended));
  t.after(() => budget.close());
  const free = bytes => { machine.memory = { ...machine.memory, free: bytes }; };
  const start = (kind = 'other', settings = {}) => {
    const entry = { waits: [], done: false, release: null, error: null, owner: settings.owner, ended: false };
    started.push(entry);
    entry.promise = budget.acquire(kind, { onWait: wait => entry.waits.push(wait), ...settings })
      .then(release => { entry.done = true; entry.release = () => { entry.ended = true; release(); }; }, error => { entry.error = error; });
    return entry;
  };
  return { budget, machine, reports, loads, free, start, clock, settled: clock.settled, pass: clock.pass };
}

test('exactly the reserve left is enough and one byte or tick less is not', async t => {
  const f = fixture(t);
  f.free(GB + 200 * MB - 1);
  const memory = f.start(); await f.settled();
  assert.equal(memory.done, false); assert.deepEqual(memory.waits, [{ reason: 'memory', freePercent: 12 }]);
  f.free(GB + 200 * MB); await f.pass(2000); assert.equal(memory.done, true);
  memory.release(); f.free(8 * GB);
  f.machine.cpu = { free: 0.1, cores: 10 };
  const cpu = f.start(); await f.settled();
  assert.equal(cpu.done, false); assert.deepEqual(cpu.waits, [{ reason: 'cpu', freePercent: 10 }]);
  f.machine.cpu = { free: 0.15, cores: 10 }; await f.pass(2000); assert.equal(cpu.done, true);
});

test('the Windows commit limit counts like physical memory', async t => {
  const f = fixture(t);
  f.machine.memory = { total: 10 * GB, free: 8 * GB, commitTotal: 12 * GB, commitFree: 1.3 * GB };
  const start = f.start(); await f.settled();
  assert.equal(start.done, false); assert.equal(start.waits[0].reason, 'memory');
});

test('a batch of eight passes only as far as its estimates fit', async t => {
  const f = fixture(t); f.free(GB + 600 * MB);
  const batch = Array.from({ length: 8 }, () => f.start()); await f.settled();
  assert.deepEqual(batch.map(entry => entry.done), [true, true, true, false, false, false, false, false]);
  assert.equal(f.budget.state().running, 3); assert.equal(f.budget.state().waiting.length, 5);
  await f.pass(28000); assert.equal(batch[3].done, false, 'the estimates are still held');
  await f.pass(4000); assert.equal(batch.filter(entry => entry.done).length, 6, 'the next reading shows what the first three took');
});

test('starts wait in order and a release lets the next one in', async t => {
  const f = fixture(t); f.free(GB + 250 * MB);
  const running = f.start(); await f.settled();
  const large = f.start('claude'), small = f.start(); await f.settled();
  assert.deepEqual([running.done, large.done, small.done], [true, false, false]);
  f.free(GB + 400 * MB); running.release(); running.release(); await f.settled();
  assert.deepEqual([large.done, small.done], [true, false], 'a small start does not overtake');
  large.release(); await f.settled(); assert.equal(small.done, true);
  assert.equal(f.budget.state().running, 1);
});

test('onWait comes once for each reason', async t => {
  const f = fixture(t); f.free(GB);
  const start = f.start(); await f.settled(); await f.pass(4000);
  f.free(8 * GB); f.machine.cpu = { free: 0.05, cores: 100 }; await f.pass(4000);
  assert.deepEqual(start.waits.map(wait => wait.reason), ['memory', 'cpu']);
});

test('each change of what a start waits for is told once: its place in the queue, memory, the processor, its turn', async t => {
  const f = fixture(t), told = { first: [], second: [] }; f.free(GB);
  const hear = list => ({ onReason: ({ why, at }) => list.push([why, at]) });
  f.start('other', hear(told.first)); await f.settled();
  f.start('other', hear(told.second)); await f.settled(); await f.pass(4000);
  assert.deepEqual([told.first, told.second], [[['memory', 1000]], [['queue', 1000]]]);
  f.free(8 * GB); f.machine.cpu = { free: 0.05, cores: 100 }; await f.pass(2000);
  assert.deepEqual([told.first.at(-1), told.second.length], [['cpu', 7000], 1]);
  f.machine.cpu = { free: 0.15, cores: 100 }; f.free(2 * GB); await f.pass(2000);
  assert.equal(f.budget.state().running, 1);
  assert.deepEqual(told.second.at(-1), ['turn', 9000], 'the second now waits for the first to settle');
});

test('an abort rejects a waiting start as interrupted and lets the next one be checked', async t => {
  const f = fixture(t); f.free(GB + 250 * MB);
  const control = new AbortController(), large = f.start('claude', { signal: control.signal }), small = f.start(); await f.settled();
  assert.equal(small.done, false);
  control.abort(); await f.settled();
  assert.equal(large.error.code, 'interrupted'); assert.equal(small.done, true);
  assert.equal(f.start('other', { signal: control.signal }).done, false); await f.settled();
  assert.equal(f.budget.state().waiting.length, 0);
});

test('an owner start goes ahead of the background starts already waiting', async t => {
  const f = fixture(t); f.free(GB);
  const role = f.start(); const first = f.start('other', { owner: true }); const second = f.start('other', { owner: true }); await f.settled();
  f.free(GB + 200 * MB); await f.pass(2000);
  assert.deepEqual([first.done, second.done, role.done], [true, false, false]);
  f.free(GB + 400 * MB); first.release(); await f.settled();
  f.free(GB + 600 * MB); await f.pass(2000);
  assert.deepEqual([second.done, role.done], [true, true]);
});

test('an owner start waits at most eight seconds', async t => {
  const f = fixture(t); f.free(GB);
  const role = f.start(), owner = f.start('claude', { owner: true }); await f.settled();
  await f.pass(7500); assert.equal(owner.done, false); assert.equal(owner.waits.length, 1);
  await f.pass(500); assert.equal(owner.done, true); assert.equal(role.done, false);
});

test('a lone start goes ahead after sixty seconds and says so', async t => {
  const f = fixture(t); f.free(GB);
  const owner = f.start('claude', { owner: true }); await f.pass(8000); assert.equal(owner.done, true);
  const role = f.start('codex'), next = f.start('codex'); await f.settled();
  await f.pass(58000); assert.equal(role.done, false); assert.deepEqual(f.reports, []);
  await f.pass(4000); assert.equal(role.done, true); assert.equal(f.reports.length, 1); assert.match(f.reports[0], /60 秒/);
  await f.pass(120000); assert.equal(next.done, false, 'the role that runs can still end');
  role.release(); await f.settled(); assert.equal(next.done, true);
});

test('idle conversations are freed before anything waits', async t => {
  let calls = 0;
  const f = fixture(t); f.free(GB);
  f.budget.setFreeIdle(async () => { calls++; f.free(4 * GB); return 1; });
  const first = f.start(); await f.settled();
  assert.equal(first.done, true); assert.deepEqual(first.waits, []); assert.equal(calls, 1);
  f.start(); await f.settled(); assert.equal(calls, 1, 'enough room frees nothing');
  f.free(GB); f.budget.setFreeIdle(() => { throw new Error('closing'); });
  const second = f.start(); await f.settled(); assert.equal(second.waits.length, 1);
});

test('a freeing that never answers does not hold the queue', async t => {
  const f = fixture(t); f.free(GB); f.budget.setFreeIdle(() => new Promise(() => {})); f.clock.rests.add(5000);
  const start = f.start(); await f.settled(); await f.pass(5000); assert.equal(start.waits.length, 1);
  f.free(8 * GB); await f.pass(2000); assert.equal(start.done, true);
});

test('a failed reading starts at once', async t => {
  for (const broken of [{ readMemory: () => { throw new Error('unreadable'); } }, { readCpu: async () => null },
    { readMemory: () => ({ total: NaN, free: 0 }) }]) {
    const f = fixture(t, broken), start = f.start(); await f.settled();
    assert.equal(start.done, true); assert.deepEqual(start.waits, []);
  }
});

test('no timer runs at rest', async t => {
  const f = fixture(t); f.free(GB);
  const control = new AbortController(), start = f.start('other', { signal: control.signal }), owner = f.start('claude', { owner: true });
  await f.settled(); f.free(8 * GB); await f.pass(2000);
  assert.ok(start.done && owner.done); assert.deepEqual([...f.clock.timers].map(timer => timer.ms), [WATCH_MS]);
  start.release(); assert.equal(f.clock.timers.size, 0, 'only a conversation of the owner is left'); const reads = f.machine.reads; await f.pass(120000); assert.equal(f.machine.reads, reads);
  f.free(GB); f.start('other', { signal: control.signal }); await f.settled(); control.abort(); await f.settled();
  assert.equal(f.clock.timers.size, 0, 'an abort ends the checks too');
});

test('a listener hears a wait and its end until it unsubscribes', async t => {
  const f = fixture(t); f.free(GB); const seen = [];
  const off = f.budget.onChange(() => seen.push(f.budget.state().waiting.map(entry => entry.reason)));
  f.start(); await f.settled(); assert.deepEqual(seen, [['memory']]);
  f.free(8 * GB); await f.pass(2000); assert.deepEqual(seen.at(-1), []);
  const count = seen.length; off(); f.start(); await f.settled(); assert.equal(seen.length, count);
});

test('close rejects what waits and every later start', async t => {
  const f = fixture(t); f.free(GB);
  const role = f.start(), owner = f.start('claude', { owner: true }); await f.settled();
  f.budget.close(); await f.settled();
  assert.deepEqual([role.error.code, owner.error.code], ['interrupted', 'interrupted']);
  const late = f.start(); await f.settled(); assert.equal(late.error.code, 'interrupted');
  assert.equal(f.clock.timers.size, 0);
});

test('background work that grows frees idle conversations and is reported', async t => {
  let freed = 0;
  const f = fixture(t), role = f.start(); await f.settled();
  f.budget.setFreeIdle(async () => { freed++; return 0; });
  await f.pass(WATCH_MS); assert.equal(freed, 0); assert.equal(f.budget.load(), null);
  f.free(GB - 1); await f.pass(WATCH_MS);
  assert.equal(freed, 1); assert.deepEqual(f.loads, [{ reason: 'memory', freePercent: 10, waiting: { roles: 0, conversations: 0 } }]);
  f.free(0.9 * GB); await f.pass(WATCH_MS); f.free(0.7 * GB); await f.pass(WATCH_MS);
  assert.deepEqual(f.loads.map(load => load.freePercent), [10, 9], 'told again only at a whole step of five');
  assert.equal(f.budget.load().freePercent, 7); assert.equal(f.budget.state().running, 1, 'the running role goes on');
  role.release(); assert.equal(f.budget.load(), null); assert.equal(f.loads.at(-1), null); assert.equal(f.clock.timers.size, 0);
});

test('freeing idle conversations ends the pressure before it is told', async t => {
  const f = fixture(t); f.start(); await f.settled();
  f.budget.setFreeIdle(async () => { f.free(4 * GB); return 1; });
  f.free(0.5 * GB); await f.pass(WATCH_MS); assert.equal(f.budget.load(), null); assert.deepEqual(f.loads, []);
});

test('the report ends a little above the reserve', async t => {
  const f = fixture(t); f.start(); await f.settled();
  f.free(1.1 * GB); await f.pass(WATCH_MS); assert.equal(f.budget.load(), null);
  f.free(0.9 * GB); await f.pass(WATCH_MS); f.free(1.1 * GB); await f.pass(WATCH_MS); assert.equal(f.budget.load().freePercent, 11);
  f.free(1.25 * GB); await f.pass(WATCH_MS); assert.equal(f.budget.load(), null);
  f.machine.cpu = { free: 0.05, cores: 100 }; await f.pass(WATCH_MS);
  f.machine.cpu = { free: 0.5, cores: 100 }; f.free(1.1 * GB); await f.pass(WATCH_MS);
  assert.equal(f.budget.load(), null, 'the margin is only for the limit that was short');
});

test('a processor busy with running work frees no idle conversation and is no news until a start waits', async t => {
  let freed = 0;
  const f = fixture(t); f.start(); await f.settled(); f.budget.setFreeIdle(async () => { freed++; return 0; });
  f.machine.cpu = { free: 0.02, cores: 100 }; await f.pass(WATCH_MS * 3);
  assert.equal(f.budget.load(), null); assert.deepEqual(f.loads, []);
  f.start(); await f.settled();
  assert.deepEqual(f.budget.load(), { reason: 'cpu', freePercent: 2, waiting: { roles: 1, conversations: 0 } });
  assert.equal(freed, 0);
});

test('the load counts what waits by whose it is', async t => {
  const f = fixture(t); f.free(GB);
  f.start('claude'); f.start('codex'); f.start('claude', { owner: true }); f.start('probe', { owner: true }); await f.settled();
  const load = { reason: 'memory', freePercent: 10, waiting: { roles: 2, conversations: 1 } };
  assert.deepEqual(f.budget.load(), load); assert.deepEqual(f.loads, [load]);
  await f.pass(6000); assert.equal(f.loads.length, 1, 'an equal reading tells nothing');
  await f.pass(2000); assert.deepEqual(f.loads.at(-1).waiting, { roles: 2, conversations: 0 });
});

test('after pressure background starts go one at a time', async t => {
  const f = fixture(t); f.free(GB);
  const owner = f.start('claude', { owner: true }), roles = [1, 2, 3, 4].map(() => f.start()); await f.settled();
  const done = () => roles.filter(entry => entry.done).length;
  await f.pass(8000); assert.deepEqual([owner.done, done()], [true, 0]);
  let freed = 0; f.budget.setFreeIdle(async () => { freed++; return 0; });
  f.free(2.5 * GB); await f.pass(2000); assert.equal(done(), 1, 'there is room for all four');
  assert.equal(f.budget.load(), null, 'a turn is no shortage'); assert.equal(freed, 0);
  assert.deepEqual(roles[3].waits, [{ reason: 'memory', freePercent: 10 }, { reason: 'memory', freePercent: null }]);
  roles[0].release(); await f.settled(); assert.equal(done(), 2, 'the end of one lets the next one in');
  const conversation = f.start('claude', { owner: true }); await f.settled(); assert.equal(conversation.done, true);
  await f.pass(28000); assert.equal(done(), 2);
  await f.pass(4000); assert.equal(done(), 4, 'the start has settled and the reserve is met');
});

test('ample room ends the one at a time', async t => {
  const f = fixture(t); f.free(GB);
  const roles = [1, 2, 3, 4].map(() => f.start()); await f.settled();
  f.free(8 * GB); await f.pass(2000);
  assert.deepEqual(roles.map(role => role.done), [true, true, true, true]); assert.equal(f.budget.load(), null);
});

test('close ends the readings of running work', async t => {
  const f = fixture(t), role = f.start(); await f.settled(); f.free(GB / 2); await f.pass(WATCH_MS);
  const count = f.loads.length; f.budget.close(); role.release();
  assert.equal(f.clock.timers.size, 0); assert.equal(f.budget.load(), null); assert.equal(f.loads.length, count);
});

test('close during a reading arms no further one', async t => {
  const readings = [], f = fixture(t, { readCpu: () => { const reading = Promise.withResolvers(); readings.push(reading); return reading.promise; } });
  const role = f.start(); readings[0].resolve(f.machine.cpu); await role.promise; await f.settled();
  const [watch] = f.clock.timers; f.clock.timers.delete(watch); watch.run(); assert.equal(readings.length, 2);
  f.budget.close(); readings[1].resolve({ free: 0.01, cores: 1 }); await readings[1].promise;
  for (let turn = 0; turn < 20; turn++) await null;
  assert.equal(f.clock.timers.size, 0); assert.deepEqual(f.loads, []);
});
