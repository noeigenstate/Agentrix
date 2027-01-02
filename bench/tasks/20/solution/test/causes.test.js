// One test per cause of the lost and doubled readings, each at the module the cause was in, and the places around them that
// look odd and have to stay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createStampClock } from '../src/clock/stamp-clock.js';
import { createMemDisk } from '../src/disk/mem-disk.js';
import { compact } from '../src/hub/compactor.js';
import { openLog } from '../src/hub/log.js';
import { catchUp, rebuildSheets } from '../src/hub/sheet-rebuild.js';
import { createSheets } from '../src/hub/sheets.js';
import { createTable } from '../src/merge/table.js';
import { cutBatches, sizeOf } from '../src/sync/batcher.js';
import { ENVELOPE_BYTES } from '../src/sync/limits.js';
import { createResumePoint } from '../src/sync/resume-point.js';
import { createRandom } from '../src/util/prng.js';
import { runSeed } from '../sim/world.js';
import { MINUTE, START, createOffice, createTime, madeAmend, madeRecord, madeWithdraw, stampAt } from '../sim/kit.js';

const level = (value, more = {}) => ({ well: 'W-03', measure: 'level', value, ...more });
const DAY = '2026-03-06';

function filledLog(ops, segmentOps = 4) {
  const log = openLog(createMemDisk().attach(), { segmentOps });
  ops.forEach((op, at) => log.append({ key: `k${at + 1}`, notebook: op.notebook, at: START, ops: [op] }));
  return log;
}

function viewsOf(ops) {
  const table = createTable();
  ops.forEach(op => table.apply(op));
  return table.views({ withdrawn: true });
}

test('R3: a stamp of the same moment but a higher count is topped too', () => {
  for (const counts of [[0, 3], [3, 0], [5, 6, 2], [1, 9998]]) {
    const clock = createStampClock({ node: 'n01', now: createTime().now });
    counts.forEach(count => clock.observe(stampAt(90, 'n02', count)));
    const own = clock.next();
    for (const count of counts) assert.ok(own > stampAt(90, 'n02', count), `${own} after ${counts}`);
  }
});

test('R3, R4: amendments in turn win each time while the clocks are behind, across restarts', async () => {
  const office = createOffice(['n01', 'n02']), { time } = office;
  const id = office.notebooks.n01.record(level(0));
  time.pass(-60 * MINUTE);
  for (let value = 1; value <= 8; value++) {
    const own = value % 3 ? 'n01' : 'n02';
    const notebook = office.restart(own);
    await notebook.sync();
    notebook.amend(id, { value });
    assert.equal(notebook.reading(id).value, value);
    await notebook.sync();
  }
  assert.equal(office.hub.reading(id).value, 8);
});

test('I7-I9: no batch is above the limits, whatever visits and sizes come together', () => {
  const random = createRandom(20);
  for (let round = 0; round < 300; round++) {
    let visit = 1;
    const ops = Array.from({ length: random.int(1, 40) }, (_, at) => {
      if (random.chance(0.3)) visit += 1;
      return madeRecord('n01', at + 1, at, { visit: random.chance(0.1) ? null : `n01-v${visit}`,
        fields: { note: (random.chance(0.5) ? '海' : 'x').repeat(random.int(0, 130)) } });
    });
    const limits = { maxOps: random.int(3, 15), maxBytes: random.int(1000, 3000) };
    const batches = cutBatches(ops, limits);
    assert.deepEqual(batches.flat(), ops);
    for (const batch of batches) {
      const bytes = ENVELOPE_BYTES + batch.reduce((sum, op) => sum + sizeOf(op), 0);
      assert.ok(batch.length === 1 || (batch.length <= limits.maxOps && bytes <= limits.maxBytes), `${batch.length} ops, ${bytes} bytes`);
    }
  }
});

test('P7: a batch whose answer was lost is known by its key in the next session', async () => {
  const office = createOffice(['n01']), { links, hub, time } = office;
  let notebook = office.notebooks.n01;
  const ids = [notebook.record(level(1)), notebook.record(level(2))];
  links.n01.faults.push(undefined, undefined, ...Array(4).fill('answer'));
  assert.equal((await notebook.sync()).reason, 'LINK_TIMEOUT');
  time.pass(48 * 60 * MINUTE);
  notebook = office.restart('n01');
  ids.push(notebook.record(level(3, { takenAt: START })));
  assert.equal((await notebook.sync()).ok, true);
  assert.deepEqual(hub.sheet('W-03', DAY).map(({ id }) => id), ids);
  assert.equal(hub.status().lastSeq, 3);
  assert.equal(new Set(links.n01.sent.filter(({ type }) => type === 'deliver').map(({ key }) => key)).size, 2);
});

test('R10, R12: every order of arrival gives the same reading', () => {
  const ops = [madeRecord('n01', 1, 0), madeAmend('n02', 1, 5, 'n01:1', { value: 2 }), madeAmend('n03', 1, 6, 'n01:1', { note: 'late' }),
    madeWithdraw('n04', 1, 4, 'n01:1'), madeAmend('n05', 1, 3, 'n01:1', { quality: 'bad', note: 'early' })];
  const expected = viewsOf(ops), random = createRandom(4);
  assert.deepEqual([expected[0].value, expected[0].note, expected[0].quality, expected[0].withdrawn], [2, 'late', 'bad', true]);
  for (let round = 0; round < 60; round++) assert.deepEqual(viewsOf(random.shuffle([...ops, random.pick(ops)])), expected);
});

test('S12: compaction keeps the latest change, which need not be the last one in the log', () => {
  const ops = [madeRecord('n01', 1, 0), madeAmend('n02', 1, 50, 'n01:1', { value: 2 }), madeAmend('n03', 1, 20, 'n01:1', { value: 3, note: 'a' }),
    madeAmend('n04', 1, 30, 'n01:1', { value: 4 }), madeRecord('n01', 2, 60)];
  const log = filledLog(ops);
  assert.equal(compact(log), 1, 'the change of minute 30 is of no use any more, the one of minute 20 still gives the note');
  const left = log.entriesAfter(0);
  for (let read = 0; read <= ops.length; read++) {
    assert.deepEqual(viewsOf([...ops.slice(0, read), ...left.filter(({ seq }) => seq > read).map(({ op }) => op)]), viewsOf(ops));
  }
});

test('I12, I13: an own delivery moves the position only when nothing stands before it', () => {
  let position = 4;
  const resumePoint = createResumePoint({ replica: { position: () => position, skipTo(next) { position = next; }, takePage(_, next) { position = next; } } });
  resumePoint.ownDelivery({ firstSeq: 7, lastSeq: 9 });
  assert.equal(position, 4);
  resumePoint.pageTaken({ entries: [], next: 6 });
  resumePoint.ownDelivery({ firstSeq: 7, lastSeq: 9 });
  assert.equal(position, 9);
  resumePoint.ownDelivery({ firstSeq: 5, lastSeq: 8 });
  assert.equal(position, 9);
});

test('S14: an index built from a compacted log has every record once', () => {
  const ops = [madeRecord('n01', 1, 0), madeAmend('n01', 2, 1, 'n01:1', { value: 2 }), madeAmend('n01', 3, 2, 'n01:1', { value: 3 }),
    madeRecord('n01', 4, 3), madeAmend('n01', 5, 4, 'n01:1', { value: 4 }), madeRecord('n01', 6, 5), madeRecord('n01', 7, 6), madeRecord('n01', 8, 7),
    madeRecord('n01', 9, 8)];
  const log = filledLog(ops), grown = catchUp(createSheets(), log);
  assert.equal(compact(log), 2);
  const rebuilt = rebuildSheets(log);
  assert.deepEqual(rebuilt.dump(), grown.dump());
  assert.equal(rebuilt.through(), log.lastSeq());
});

test('S5: after a confirmed sync and a restart no number comes again', async () => {
  const office = createOffice(['n01']), ids = new Set();
  for (let round = 0; round < 4; round++) {
    ids.add(office.notebooks.n01.record(level(round)));
    await office.notebooks.n01.sync();
    office.restart('n01');
  }
  assert.equal(ids.size, 4);
});

test('S12: a notebook that was away hears of a withdrawal after compaction', async () => {
  const office = createOffice(['n01', 'n02'], { segmentOps: 1 }), { n01, n02 } = office.notebooks;
  const id = n01.record(level(1));
  await n01.sync();
  await n02.sync();
  n01.withdraw(id);
  await n01.sync();
  n01.record(level(2));
  await n01.sync();
  office.hub.housekeeping();
  office.restartHub();
  await n02.sync();
  assert.equal(n02.reading(id).withdrawn, true);
  assert.equal(office.hub.reading(id).withdrawn, true);
});

test('R3: stamps stay ahead of a clock that was set right', () => {
  const time = createTime(), clock = createStampClock({ node: 'n01', now: time.now });
  clock.observe(stampAt(5 * 60, 'n02'));
  const stamps = Array.from({ length: 5 }, () => { time.pass(30 * MINUTE); return clock.next(); });
  assert.ok(stamps[0] > stampAt(5 * 60, 'n02'));
  assert.deepEqual([...stamps].sort(), stamps);
});

test('forty weekends end well', async () => {
  for (let seed = 1; seed <= 40; seed++) assert.deepEqual((await runSeed(seed)).problems, [], `seed ${seed}`);
});
