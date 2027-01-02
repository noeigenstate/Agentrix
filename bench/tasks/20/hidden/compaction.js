// src/hub/compactor.js: no reader ever notices, and what is superseded does go.
import assert from 'node:assert/strict';
import { madeAmend, madeRecord, madeWithdraw } from './sim/kit.js';
import { addTo, createStory, deliveriesOf, failure, logOf, point, readingsFrom, rounds } from './kit.js';

const COMPACTOR = 'hub/compactor.js', ID = 'n01:1';
const record = (number = 1) => madeRecord('n01', number, 0, { fields: { value: number } });
const amend = (notebook, minute, fields, reading = ID) => madeAmend(notebook, 100 + minute, minute, reading, fields);
const single = ops => ops.map(op => ({ notebook: op.notebook, ops: [op] }));
const opsIn = log => log.entriesAfter(0).map(entry => entry.op);
const randomLog = (random, options) => deliveriesOf(random, createStory(random, { changes: 30, ...options }));

// Saturday's changes come on Monday, behind Sunday's: the hand-made logs. Four numbers fill a segment.
const LATE = [
  single([record(), amend('n02', 50, { value: 5 }), amend('n03', 20, { value: 2 }), record(2), record(3)]),
  single([record(), record(2), amend('n02', 50, { value: 5, note: 'sunday' }), record(3), amend('n03', 20, { value: 2 }), amend('n03', 21, { note: 'saturday' }), record(4), record(5), record(6)]),
  single([record(), amend('n02', 50, { quality: 'bad' }), amend('n02', 51, { value: 5 }), amend('n03', 20, { value: 2, quality: 'doubtful', note: 'kept' }), record(2)]),
  single([record(), amend('n02', 50, { value: 5 }), madeWithdraw('n04', 9, 30, ID), amend('n03', 20, { value: 2 }), record(2)]),
];

point('[S12] a log that has been tidied up gives the same readings from its beginning', COMPACTOR, async ({ compact, random }) => {
  function check(deliveries, segmentOps) {
    const { log, open } = logOf(deliveries, { segmentOps }), expected = readingsFrom(opsIn(log));
    compact(log);
    assert.deepEqual(readingsFrom(opsIn(log)), expected);
    assert.deepEqual(readingsFrom(opsIn(open())), expected, 'after a restart');
  }
  LATE.forEach(deliveries => check(deliveries));
  await rounds(random, 50, round => check(randomLog(round), round.int(3, 12)));
});

point('[S12, P12] a notebook at any position reads on and ends with the same readings', COMPACTOR, async ({ compact, random }) => {
  // Notebooks stop at every position, before and between several rounds of tidying, and read on page by page at the end.
  function check(deliveries, { segmentOps = 4, every = deliveries.length, limit = 3 } = {}) {
    const { log } = logOf([], { segmentOps }), all = [], readers = [{ position: 0, ops: [] }];
    const readOn = (reader, pages = Infinity) => {
      const ops = [...reader.ops];
      let { position } = reader;
      for (let page = { more: position < log.lastSeq() }; page.more && pages > 0; pages--) {
        page = log.page(position, limit);
        ops.push(...page.entries.map(entry => entry.op));
        position = page.next;
      }
      return { position, ops };
    };
    deliveries.forEach((delivery, nth) => {
      addTo(log, delivery);
      all.push(...delivery.ops);
      readers.push(readOn(readers.at(-1)), readOn(readers[0], nth % 5));
      if ((nth + 1) % every === 0) compact(log);
    });
    const expected = readingsFrom(all);
    for (const reader of readers) assert.deepEqual(readingsFrom(readOn(reader).ops), expected, `from ${reader.position}`);
  }
  LATE.forEach(deliveries => check(deliveries));
  LATE.forEach(deliveries => check(deliveries, { segmentOps: 2, every: 2, limit: 1 }));
  await rounds(random, 12, round => check(randomLog(round, { changes: 20 }), { segmentOps: round.int(3, 8), every: round.int(3, 12), limit: round.int(1, 6) }));
});

point('[S11, S13] a change goes when sealed segments have later ones for all its fields, in whatever order they came', COMPACTOR, async ({ compact, random }) => {
  function check(deliveries, segmentOps = 4) {
    const { log } = logOf(deliveries, { segmentOps }), before = log.entriesAfter(0), sealed = log.sealed().flatMap(segment => segment.entries);
    const open = log.segments().at(-1).entries, lines = log.deliveries().map(({ first, last, key }) => [first, last, key]);
    const needless = sealed.filter(({ op }) => op.type === 'amend' && Object.keys(op.fields).every(name =>
      sealed.some(({ op: other }) => other.reading === op.reading && other.fields && name in other.fields && other.stamp > op.stamp)));
    const dropped = compact(log), left = log.entriesAfter(0);
    const numbers = new Set(left.map(entry => entry.seq));
    assert.deepEqual(needless.filter(entry => numbers.has(entry.seq)).map(entry => entry.seq), [], 'superseded and still there');
    assert.equal(dropped, before.length - left.length);
    assert.deepEqual(readingsFrom(left.map(entry => entry.op)), readingsFrom(before.map(entry => entry.op)));
    // Entries go, lines and numbers stay, and the open segment is left alone.
    assert.deepEqual(left, before.filter(entry => numbers.has(entry.seq)));
    assert.deepEqual(log.deliveries().map(({ first, last, key }) => [first, last, key]), lines);
    assert.deepEqual(log.segments().at(-1).entries, open);
    return needless.length;
  }
  assert.deepEqual(LATE.map(deliveries => check(deliveries)), [1, 2, 0, 1]);
  assert.equal(check(single([record(), amend('n02', 50, { value: 5 }), amend('n03', 20, { value: 2 }), amend('n03', 60, { value: 6 })]), 3), 1);
  let needless = 0;
  await rounds(random, 50, round => { needless += check(randomLog(round, { readings: 3 }), round.int(3, 10)); });
  assert.ok(needless > 50);
});

point('[S2, S11, S12] tidying may be repeated or cut off at any file and changes nothing anybody reads', COMPACTOR, async ({ compact, random }) => {
  const check = async (deliveries, { segmentOps = 3, cutAt, fraction }) => {
    const { log, disk, open } = logOf(deliveries, { segmentOps }), expected = readingsFrom(opsIn(log)), lastSeq = log.lastSeq();
    disk.cutAfter(cutAt, fraction);
    const cut = await failure(() => compact(log)) === 'POWER_CUT';
    disk.cancelCut();
    const again = open();
    assert.deepEqual(readingsFrom(opsIn(again)), expected, `power went at write ${cutAt}`);
    compact(again);
    assert.deepEqual([readingsFrom(opsIn(again)), again.lastSeq()], [expected, lastSeq]);
    const rest = opsIn(again);
    assert.equal(compact(again), 0);
    assert.deepEqual(opsIn(open()), rest);
    return cut;
  };
  for (const deliveries of [...LATE, LATE.flat().map(({ ops: [op] }, nth) => ({ notebook: op.notebook, ops: [{ ...op, number: nth + 1 }] }))]) {
    for (const fraction of [0, 1]) for (let cutAt = 0; await check(deliveries, { cutAt, fraction }); cutAt++);
  }
  await rounds(random, 40, round => check(randomLog(round), { segmentOps: round.int(3, 8), cutAt: round.int(0, 6), fraction: round.next() }));
});
