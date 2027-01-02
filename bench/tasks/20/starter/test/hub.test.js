import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemDisk } from '../src/disk/mem-disk.js';
import { compact } from '../src/hub/compactor.js';
import { openHub } from '../src/hub/hub.js';
import { openLog } from '../src/hub/log.js';
import { createReceipts } from '../src/hub/receipts.js';
import { rebuildSheets } from '../src/hub/sheet-rebuild.js';
import { loadSheets, saveSheets } from '../src/hub/sheet-store.js';
import { createSheets } from '../src/hub/sheets.js';
import { createTable } from '../src/merge/table.js';
import { MINUTE, START, createTime, madeAmend, madeRecord, madeWithdraw } from '../sim/kit.js';

const code = expected => error => error.code === expected;
const DAY = '2026-03-06';

// A log filled with one delivery per op.
function filledLog(ops, { disk = createMemDisk(), segmentOps = 4 } = {}) {
  const log = openLog(disk.attach(), { segmentOps });
  ops.forEach((op, at) => log.append({ key: `k${at + 1}`, notebook: op.notebook, at: START, ops: [op] }));
  return { disk, log };
}
const records = count => Array.from({ length: count }, (_, at) => madeRecord('n01', at + 1, at));
const numbers = entries => entries.map(entry => entry.seq);
const tableOf = log => {
  const table = createTable();
  for (const { op } of log.entriesAfter(0)) table.apply(op);
  return table.views({ withdrawn: true });
};

function createHub(options = {}) {
  const disk = createMemDisk(), time = createTime();
  const start = () => openHub({ disk: disk.attach(), now: time.now, segmentOps: 4, ...options });
  const hub = start();
  hub.enrol('n01');
  const ask = (message, to = hub) => JSON.parse(to.handle(JSON.stringify(message)));
  const open = (notebook = 'n01', to = hub) => ask({ type: 'open', notebook }, to).session;
  const deliver = (session, ops, key = 'k', to = hub) =>
    ask({ type: 'deliver', session, notebook: ops[0].notebook, key, from: ops[0].number, to: ops.at(-1).number, ops }, to);
  return { disk, time, hub, start, ask, open, deliver };
}

test('the log numbers entries from 1 and starts a new segment when one is full', () => {
  const { disk, log } = filledLog(records(9));
  assert.equal(log.lastSeq(), 9);
  assert.deepEqual(log.segments().map(segment => [segment.firstSeq, segment.lastSeq]), [[1, 4], [5, 8], [9, 9]]);
  assert.equal(log.sealed().length, 2);
  const again = openLog(disk.attach(), { segmentOps: 4 });
  assert.equal(again.lastSeq(), 9);
  assert.deepEqual(again.entriesAfter(0), log.entriesAfter(0));
});

test('a delivery is logged as a whole or not at all', () => {
  for (const fraction of [0, 0.4, 0.95]) {
    const { disk, log } = filledLog(records(4));
    disk.cutAfter(0, fraction);
    const ops = [madeRecord('n01', 10, 10), madeRecord('n01', 11, 11)];
    assert.throws(() => log.append({ key: 'late', notebook: 'n01', at: START, ops }), code('POWER_CUT'));
    const again = openLog(disk.attach(), { segmentOps: 4 });
    assert.equal(again.lastSeq(), 4);
    assert.deepEqual(again.append({ key: 'late', notebook: 'n01', at: START, ops }), { firstSeq: 5, lastSeq: 6 });
  }
});

test('pages follow each other without gaps', () => {
  const { log } = filledLog(records(7));
  const first = log.page(0, 3), second = log.page(first.next, 3), third = log.page(second.next, 3);
  assert.deepEqual([first, second, third].map(({ next, more }) => [next, more]), [[3, true], [6, true], [7, false]]);
  assert.deepEqual([...first.entries, ...second.entries, ...third.entries], log.entriesAfter(0));
  assert.deepEqual(log.page(7, 3), { entries: [], next: 7, more: false });
});

test('compaction drops amendments that were amended again', () => {
  const ops = [...records(2), madeAmend('n01', 3, 3, 'n01:1', { value: 2 }), madeAmend('n01', 4, 4, 'n01:1', { value: 3 }),
    madeAmend('n01', 5, 5, 'n01:1', { value: 4, note: 'x' }), madeAmend('n01', 6, 6, 'n01:1', { note: 'y' }), ...records(1)];
  const { disk, log } = filledLog(ops);
  const before = tableOf(log);
  assert.equal(compact(log), 1);
  assert.deepEqual(numbers(log.entriesAfter(0)), [1, 2, 4, 5, 6, 7], 'entry 5 stands in the open segment');
  assert.deepEqual(tableOf(log), before);
  assert.equal(compact(log), 0);
  const again = openLog(disk.attach(), { segmentOps: 4 });
  assert.deepEqual(again.entriesAfter(0), log.entriesAfter(0));
  assert.deepEqual(log.page(2, 1), { entries: [], next: 3, more: true });
});

test('compaction keeps a withdrawal and the record it belongs to', () => {
  const { log } = filledLog([...records(2), madeWithdraw('n01', 3, 3, 'n01:1'), madeRecord('n01', 4, 4), madeRecord('n01', 5, 5)]);
  compact(log);
  assert.deepEqual(numbers(log.entriesAfter(0)), [1, 2, 3, 4, 5]);
});

test('the key of a delivery is known after compaction and a restart', () => {
  const { disk, log } = filledLog([...records(1), madeAmend('n01', 3, 3, 'n01:1', { value: 2 }), madeAmend('n01', 4, 4, 'n01:1', { value: 3 }),
    madeRecord('n01', 5, 5), madeRecord('n01', 6, 6)]);
  compact(log);
  const receipts = createReceipts(openLog(disk.attach(), { segmentOps: 4 }));
  assert.deepEqual(receipts.find('k2'), { firstSeq: 2, lastSeq: 2 });
  assert.equal(receipts.find('k9'), null);
});

test('the sheet index has one line per record', () => {
  const sheets = createSheets();
  [madeRecord('n01', 1, 0), madeAmend('n01', 2, 1, 'n01:1', { value: 2 }), madeRecord('n02', 1, 2), madeRecord('n01', 3, 20 * 60)]
    .forEach(op => sheets.post({ op }));
  assert.deepEqual(sheets.lines('W-03', DAY), ['n01:1', 'n02:1']);
  assert.deepEqual(sheets.keys(), [{ well: 'W-03', day: DAY, lines: 2 }, { well: 'W-03', day: '2026-03-07', lines: 1 }]);
  assert.deepEqual(sheets.lines('W-04', DAY), []);
});

test('an index built anew is the one that grew', () => {
  const { log } = filledLog([...records(5), madeAmend('n01', 6, 6, 'n01:1', { value: 2 }), madeRecord('n02', 1, 7)]);
  const grown = createSheets();
  log.entriesAfter(0).forEach(grown.post);
  grown.markThrough(log.lastSeq());
  assert.deepEqual(rebuildSheets(log).dump(), grown.dump());
});

test('a stored index is caught up with, a damaged or foreign one is built anew', () => {
  const { disk, log } = filledLog(records(3)), sheets = rebuildSheets(log);
  saveSheets(disk.attach(), sheets);
  const handle = disk.attach(), longer = openLog(handle, { segmentOps: 4 });
  longer.append({ key: 'more', notebook: 'n02', at: START, ops: [madeRecord('n02', 1, 9)] });
  const expected = rebuildSheets(longer).dump();
  assert.deepEqual(loadSheets(handle, longer).dump(), expected);
  for (const text of ['garbage', null]) {
    if (text === null) handle.remove('sheets.json'); else handle.write('sheets.json', text);
    assert.deepEqual(loadSheets(handle, longer).dump(), expected);
  }
});

test('only an enrolled notebook with an open session is served', () => {
  const { ask, open, time, deliver } = createHub({ limits: { sessionMs: 60 * MINUTE } });
  assert.equal(ask({ type: 'open', notebook: 'n02' }).code, 'NOT_ENROLLED');
  assert.equal(ask({ type: 'pull', session: 'n01-x', after: 0, limit: 5 }).code, 'SESSION');
  const session = open();
  time.pass(59 * MINUTE);
  assert.equal(ask({ type: 'pull', session, after: 0, limit: 5 }).ok, true);
  time.pass(59 * MINUTE);
  assert.equal(deliver(session, records(1)).ok, true);
  time.pass(61 * MINUTE);
  assert.equal(ask({ type: 'pull', session, after: 0, limit: 5 }).code, 'SESSION');
});

test('requests the hub cannot read are refused and change nothing', () => {
  const { ask, hub, open, deliver } = createHub();
  const session = open(), [op] = records(1);
  assert.equal(JSON.parse(hub.handle('{')).code, 'BAD_REQUEST');
  assert.equal(ask({ type: 'toString' }).code, 'BAD_REQUEST');
  assert.equal(ask({ type: 'pull', session, after: -1, limit: 5 }).code, 'BAD_REQUEST');
  for (const ops of [[{ ...op, extra: 1 }], [{ ...op, notebook: 'n02' }], [op, op]]) assert.equal(deliver(session, ops).code, 'BAD_REQUEST');
  assert.equal(hub.status().lastSeq, 0);
});

test('a delivery that comes again gets its first receipt, after a restart too', () => {
  const { start, open, deliver, hub } = createHub(), ops = records(2);
  const first = deliver(open(), ops, 'same');
  assert.deepEqual([first.firstSeq, first.lastSeq, first.repeated], [1, 2, false]);
  assert.deepEqual(deliver(open(), ops, 'same'), { ...first, repeated: true });
  assert.equal(hub.status().lastSeq, 2);
  const again = start();
  assert.deepEqual(deliver(open('n01', again), ops, 'same', again), { ...first, repeated: true });
  assert.equal(again.sheet('W-03', DAY).length, 2);
});

test('a request above the limit is refused by its bytes', () => {
  const { hub } = createHub({ limits: { maxBytes: 600 } });
  const text = length => JSON.stringify({ type: 'open', notebook: 'n01', pad: '海'.repeat(length) });
  assert.equal(JSON.parse(hub.handle(text(50))).ok, true);
  assert.equal(JSON.parse(hub.handle(text(250))).code, 'TOO_LARGE');
});

test('housekeeping and a restart change nothing anybody sees', () => {
  const { hub, start, open, deliver, disk } = createHub();
  const ops = [...records(3), madeAmend('n01', 4, 4, 'n01:1', { value: 5 }), madeAmend('n01', 5, 5, 'n01:1', { value: 6 }),
    madeWithdraw('n01', 6, 6, 'n01:2'), madeRecord('n01', 7, 7)];
  ops.forEach((op, at) => deliver(open(), [op], `k${at}`));
  const readings = hub.readings(), sheet = hub.sheet('W-03', DAY);
  hub.housekeeping();
  assert.deepEqual(start().readings(), readings);
  assert.deepEqual(start().sheet('W-03', DAY), sheet);
  assert.ok(disk.files.has('sheets.json'));
  assert.deepEqual(hub.notebooks().map(({ id }) => id), ['n01']);
});
