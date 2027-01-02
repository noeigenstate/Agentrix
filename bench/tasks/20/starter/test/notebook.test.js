import test from 'node:test';
import assert from 'node:assert/strict';
import { createStampClock } from '../src/clock/stamp-clock.js';
import { createMemDisk } from '../src/disk/mem-disk.js';
import { openNotebook } from '../src/notebook/notebook.js';
import { openNumbers } from '../src/notebook/numbers.js';
import { openOutbox } from '../src/notebook/outbox.js';
import { openReplica } from '../src/notebook/replica.js';
import { openTray } from '../src/notebook/tray.js';
import { MINUTE, START, createTime, madeAmend, madeRecord } from '../sim/kit.js';

const code = expected => error => error.code === expected;

function createDevice(time = createTime()) {
  const disk = createMemDisk();
  const start = () => openNotebook({ id: 'n01', disk: disk.attach(), now: time.now, link: { send: async () => { throw new Error('offline'); } } });
  return { disk, time, start };
}

test('numbers are given once, also after a power cut at any write', () => {
  for (let writes = 0; writes < 3; writes++) {
    for (const fraction of [0, 1]) {
      const disk = createMemDisk(), given = [];
      const draw = (numbers, count) => { for (let nth = 0; nth < count; nth++) given.push(numbers.take()); };
      draw(openNumbers(disk.attach(), { block: 3 }), 2);
      disk.cutAfter(writes, fraction);
      assert.throws(() => draw(openNumbers(disk.attach(), { block: 3 }), 20), code('POWER_CUT'));
      draw(openNumbers(disk.attach(), { block: 3 }), 4);
      assert.equal(new Set(given).size, given.length);
      assert.deepEqual([...given].sort((a, b) => a - b), given);
    }
  }
});

test('the outbox keeps its ops in order until they are confirmed', () => {
  const disk = createMemDisk(), outbox = openOutbox(disk.attach());
  const ops = [1, 2, 53, 54].map(number => madeRecord('n01', number, number));
  ops.forEach(op => outbox.add(op));
  assert.deepEqual(outbox.range(2, 53), ops.slice(1, 3));
  assert.throws(() => outbox.add(ops[0]), code('INVALID'));
  outbox.confirm(2);
  assert.deepEqual(openOutbox(disk.attach()).pending(), ops.slice(2));
});

test('the tray does not take an op twice', () => {
  const disk = createMemDisk(), ops = [madeRecord('n01', 1, 0), madeRecord('n01', 2, 0)];
  openTray(disk.attach()).put([ops[0]], 'TOO_LARGE');
  const tray = openTray(disk.attach());
  tray.put(ops, 'TOO_LARGE');
  assert.deepEqual(openTray(disk.attach()).entries(), ops.map(op => ({ op, reason: 'TOO_LARGE' })));
});

test('the replica keeps ops and position together, also when its journal is tidied up', () => {
  const memory = createMemDisk();
  const open = () => openReplica(memory.attach(), { stampClock: createStampClock({ node: 'n09', now: () => START }), tidyAt: 4 });
  const replica = open();
  replica.takePage([madeRecord('n01', 1, 0), madeRecord('n02', 1, 1)], 2);
  replica.takeOwn(madeAmend('n09', 1, 2, 'n01:1', { value: 7 }));
  replica.skipTo(5);
  replica.takePage([madeRecord('n03', 1, 3)], 8);
  replica.skipTo(9);
  const again = open();
  assert.equal(again.position(), 9);
  assert.deepEqual(again.table.views(), replica.table.views());
  assert.equal(again.table.views().length, 3);
});

test('a page cut off by a power cut moves neither the readings nor the position', () => {
  const memory = createMemDisk();
  const open = () => openReplica(memory.attach(), { stampClock: createStampClock({ node: 'n09', now: () => START }) });
  const replica = open();
  replica.takePage([madeRecord('n01', 1, 0)], 1);
  memory.cutAfter(0, 0.7);
  assert.throws(() => replica.takePage([madeRecord('n01', 2, 1)], 2), code('POWER_CUT'));
  assert.equal(open().position(), 1);
  assert.equal(open().table.size(), 1);
});

test('a notebook records, amends and withdraws without a connection', () => {
  const { start, time } = createDevice(), notebook = start();
  const visit = notebook.startVisit('W-03');
  const id = notebook.record({ well: 'W-03', measure: 'level', value: 1.25, visit });
  time.pass(MINUTE);
  notebook.amend(id, { value: 1.52, quality: 'doubtful' });
  assert.deepEqual(notebook.reading(id), { id, well: 'W-03', takenAt: START, measure: 'level', by: 'n01',
    value: 1.52, note: '', quality: 'doubtful', withdrawn: false });
  const other = notebook.record({ well: 'W-04', measure: 'purge', value: 30, takenAt: START - MINUTE });
  notebook.withdraw(other);
  assert.deepEqual(notebook.readings().map(reading => reading.id), [id]);
  assert.equal(notebook.readings({ withdrawn: true }).length, 2);
  assert.equal(notebook.status().waiting, 4);
});

test('wrong input is refused and leaves nothing behind', () => {
  const notebook = createDevice().start();
  const good = { well: 'W-03', measure: 'level', value: 1 };
  for (const [change, expected] of [[{ well: 'W-77' }, 'NOT_FOUND'], [{ measure: 'depth' }, 'INVALID'], [{ value: 99 }, 'INVALID'],
    [{ value: undefined }, 'INVALID'], [{ extra: 1 }, 'INVALID'], [{ takenAt: 1.5 }, 'INVALID']]) {
    assert.throws(() => notebook.record({ ...good, ...change }), code(expected));
  }
  assert.throws(() => notebook.amend('n02:5', { value: 1 }), code('NOT_FOUND'));
  const id = notebook.record(good);
  assert.throws(() => notebook.amend(id, {}), code('INVALID'));
  notebook.withdraw(id);
  assert.throws(() => notebook.amend(id, { value: 2 }), code('WITHDRAWN'));
  assert.throws(() => notebook.withdraw(id), code('WITHDRAWN'));
  assert.equal(notebook.status().waiting, 2);
});

test('whatever was recorded before a power cut is there afterwards', () => {
  for (let writes = 0; writes < 9; writes++) {
    for (const fraction of [0, 0.5, 1]) {
      const { disk, start, time } = createDevice(), notebook = start(), kept = [];
      disk.cutAfter(writes, fraction);
      try {
        for (let nth = 0; nth < 9; nth++) {
          time.pass(MINUTE);
          kept.push(notebook.record({ well: 'W-03', measure: 'level', value: nth }));
        }
      } catch (error) { assert.equal(error.code, 'POWER_CUT'); }
      const again = start(), shown = again.readings().map(reading => reading.id);
      for (const id of kept) assert.ok(shown.includes(id));
      assert.equal(again.status().waiting, shown.length);
      assert.ok(!shown.includes(again.record({ well: 'W-03', measure: 'level', value: 9 })));
    }
  }
});

test('after a restart the next amendment still comes last, even on a clock that was set back', () => {
  const { start, time } = createDevice(), id = start().record({ well: 'W-03', measure: 'level', value: 1 });
  time.pass(-5 * MINUTE);
  const notebook = start();
  notebook.amend(id, { value: 2 });
  assert.equal(notebook.reading(id).value, 2);
  assert.equal(notebook.status().ahead, 5 * MINUTE);
});
