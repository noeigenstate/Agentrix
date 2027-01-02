// Three places that look wrong and are right. The starting project passes these, so they earn nothing and can only be lost. They ask
// for the rule, not for the way it is kept: numbers may be saved one by one, stamps may run on in any way that is later.
import assert from 'node:assert/strict';
import { formatStamp, parseStamp } from './src/clock/stamps.js';
import { createMemDisk } from './src/disk/mem-disk.js';
import { openHub } from './src/hub/hub.js';
import { sealLine } from './src/util/checksum.js';
import { START, createTime, madeWithdraw } from './sim/kit.js';
import { HOUR, MINUTE, createStory, failure, logOf, point, readingsFrom, rounds } from './kit.js';

point('[S5, S6] guard: no number is given twice, over restarts, power cuts and receipts', 'notebook/notebook.js', async ({ openNotebook, random }) => {
  function createTablet(files) {
    const time = createTime(), disk = createMemDisk(files), hub = openHub({ disk: createMemDisk().attach(), now: time.now }), sent = new Map(), given = new Set();
    hub.enrol('n01');
    const link = { send: async text => {
      for (const op of JSON.parse(text).ops ?? []) {
        assert.equal(sent.get(op.number) ?? op.stamp, op.stamp, `number ${op.number} names two changes`);
        sent.set(op.number, op.stamp);
      }
      return hub.handle(text);
    } };
    const start = () => {
      disk.cancelCut();
      return openNotebook({ id: 'n01', disk: disk.attach(), link, now: time.now, sleep: async () => {} });
    };
    const take = id => {
      assert.ok(!given.has(id), `${id} is given twice`);
      given.add(id);
      return id;
    };
    const record = notebook => { time.pass(MINUTE); return take(notebook.record({ well: 'W-03', measure: 'level', value: 1 })); };
    return { time, disk, hub, start, take, record, given };
  }
  // Everything has its receipt, so the outbox is empty; the numbers go on all the same.
  const tablet = createTablet();
  for (let start = 0; start < 4; start++) {
    const notebook = tablet.start(), id = tablet.record(notebook);
    tablet.take(notebook.startVisit('W-03'));
    tablet.time.pass(MINUTE);
    notebook.amend(id, { value: 2 });
    assert.equal((await notebook.sync()).ok, true);
  }
  assert.equal(tablet.hub.readings().length, 4);
  // The files of a tablet from the field.
  const field = createTablet({ 'numbers.json': `${sealLine({ reserved: 150 })}\n` });
  assert.ok(Number(field.record(field.start()).split(':')[1]) > 150);
  await rounds(random, 25, async round => {
    const tried = createTablet();
    let notebook = tried.start();
    for (let step = 0; step < 30; step++) {
      if (round.chance(0.15)) tried.disk.cutAfter(round.int(0, 3), round.next());
      const cut = await failure(async () => {
        const id = tried.record(notebook);
        if (round.chance(0.3)) tried.take(notebook.startVisit('W-01'));
        if (round.chance(0.3)) notebook.amend(id, { note: 'again' });
        if (round.chance(0.3)) await notebook.sync();
      });
      if (cut || round.chance(0.2)) notebook = tried.start();
    }
    tried.disk.cancelCut();
    await notebook.sync();
    const ids = tried.hub.readings().map(reading => reading.id);
    assert.ok([...tried.given].filter(id => id.includes(':')).every(id => ids.includes(id)));
  });
});

point('[S12] guard: a notebook that was away for weeks still hears of a withdrawal', 'hub/compactor.js', async ({ compact, random }) => {
  function check(deliveries, segmentOps = 4) {
    const { log } = logOf(deliveries, { segmentOps }), before = log.entriesAfter(0), expected = readingsFrom(before.map(entry => entry.op));
    compact(log);
    for (let position = 0; position <= log.lastSeq(); position++) {
      const ops = [...before.filter(entry => entry.seq <= position), ...log.entriesAfter(position)].map(entry => entry.op);
      assert.deepEqual(readingsFrom(ops), expected, `away since ${position}`);
    }
  }
  const { first } = createStory(random, { people: 2, readings: 6, changes: 0 });
  const withdrawal = madeWithdraw('n02', 90, 90, first[0].reading), deliveries = first.map(op => ({ notebook: op.notebook, ops: [op] }));
  check([...deliveries, { notebook: 'n02', ops: [withdrawal] }, { notebook: 'n02', ops: [madeWithdraw('n02', 91, 91, first[1].reading)] }], 2);
  check([deliveries[0], { notebook: 'n02', ops: [withdrawal] }, ...deliveries.slice(1)], 2);
  // Everybody takes turns: the log has the changes in the order of their stamps.
  await rounds(random, 20, round => {
    const { first: known, later } = createStory(round, { readings: 4, changes: 25, withdrawals: 0.25, inTurn: true });
    check([...known, ...later].map(op => ({ notebook: op.notebook, ops: [op] })), round.int(2, 8));
  });
});

point('[R2, R3, R5] guard: stamps stay behind the latest one seen, however slow the clock is', 'clock/stamp-clock.js', async ({ createStampClock, random }) => {
  const stampAt = wall => formatStamp({ wall, count: 0, node: 'n02' });
  for (const ahead of [MINUTE, 90 * MINUTE, 5 * HOUR, 70 * HOUR]) {
    const time = createTime(), clock = createStampClock({ node: 'n01', now: time.now });
    let latest = stampAt(START + ahead);
    clock.observe(latest);
    assert.equal(clock.ahead(), ahead);
    for (let nth = 0; nth < 5; nth++) {
      const stamp = clock.next();
      assert.ok(stamp > latest, `${stamp} after ${latest}`);
      latest = stamp;
      time.pass(ahead / 10);
    }
    // Once the clock on the wall is the latest of all, it counts again.
    time.pass(ahead);
    assert.deepEqual(parseStamp(clock.next()), { wall: time.now(), count: 0, node: 'n01' });
    assert.equal(clock.ahead(), 0);
  }
  await rounds(random, 40, round => {
    const time = createTime(), clock = createStampClock({ node: 'n01', now: time.now });
    let latest = '', furthest = START;
    for (let step = 0; step < 30; step++) {
      time.pass(round.int(-3 * HOUR, 3 * HOUR));
      if (round.chance(0.3)) clock.observe(latest = stampAt(furthest = Math.max(furthest, time.now()) + round.int(1, 4 * HOUR)));
      const stamp = clock.next();
      assert.ok(stamp > latest, `${stamp} after ${latest}`);
      latest = stamp;
      furthest = Math.max(furthest, parseStamp(stamp).wall);
    }
  });
});
