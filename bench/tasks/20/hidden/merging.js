// src/merge/table.js: a reading follows from the set of its ops, not from their order.
import assert from 'node:assert/strict';
import { createTable as ownTable } from './src/merge/table.js';
import { madeAmend, madeRecord, madeWithdraw } from './sim/kit.js';
import { createStory, point, readingsFrom, rounds, shownBy } from './kit.js';

const TABLE = 'merge/table.js', ID = 'n01:1';
const record = madeRecord('n01', 1, 0, { fields: { value: 1, note: 'first' } });
const amend = (notebook, minute, fields, reading = ID) => madeAmend(notebook, 10 + minute, minute, reading, fields);
const withdraw = (notebook, minute, reading = ID) => madeWithdraw(notebook, 10 + minute, minute, reading);

const filled = (createTable, ops) => {
  const table = createTable();
  ops.forEach(op => table.apply(op));
  return table;
};
const check = (createTable, ops) => assert.deepEqual(shownBy(filled(createTable, ops)), readingsFrom(ops));
const allOf = ({ first, later }) => [...first, ...later];

point('[R7, R12] a change with an earlier stamp keeps its place in the fields nobody changed later', TABLE, async ({ createTable, random }) => {
  const show = ops => { const { value, note, quality } = filled(createTable, ops).views()[0]; return [value, note, quality]; };
  assert.deepEqual(show([record, amend('n02', 9, { value: 2 }), amend('n03', 5, { note: 'late' })]), [2, 'late', 'good']);
  assert.deepEqual(show([record, amend('n02', 9, { note: 'x' }), amend('n03', 5, { value: 3, note: 'late', quality: 'bad' })]), [3, 'x', 'bad']);
  assert.deepEqual(show([record, amend('n02', 9, { quality: 'doubtful' }), amend('n03', 8, { value: 4 }), amend('n01', 7, { value: 5, note: 'z' })]), [4, 'z', 'doubtful']);
  assert.deepEqual(show([record, amend('n02', 9, { value: 2 }), amend('n03', 5, { value: 3 })]), [2, 'first', 'good']);
  await rounds(random, 60, round => check(createTable, [record, ...round.shuffle([1, 2, 3, 4, 5, 6].map(minute =>
    amend(round.pick(['n02', 'n03']), minute, round.pick([{ value: minute }, { note: `${minute}` }, { value: minute, quality: 'bad' }]))))]));
});

point('[R9] a withdrawal counts whatever its stamp, and nothing brings the reading back', TABLE, async ({ createTable, random }) => {
  for (const ops of [
    [record, amend('n02', 9, { value: 2 }), withdraw('n03', 5)],
    [record, amend('n02', 9, { value: 2 }), withdraw('n03', 5), amend('n02', 12, { value: 3 }), amend('n01', 2, { note: 'old' })],
    [amend('n02', 9, { value: 2 }), withdraw('n03', 5), record],
    [record, withdraw('n03', 9), withdraw('n02', 5), amend('n04', 20, { quality: 'bad' })],
  ]) {
    const table = filled(createTable, ops);
    assert.deepEqual(table.views(), []);
    assert.equal(table.size(), 1);
    check(createTable, ops);
  }
  await rounds(random, 40, round => {
    const ops = round.shuffle(allOf(createStory(round, { readings: 4, changes: 20, withdrawals: 0.3 })));
    const table = filled(createTable, ops), gone = new Set(ops.filter(op => op.type === 'withdraw').map(op => op.reading));
    check(createTable, ops);
    assert.ok(table.views().every(reading => !gone.has(reading.id)));
  });
});

point('[R10, R11] every order of arrival and every repetition gives the same readings', TABLE, async ({ createTable, random }) => {
  const permutations = ops => (ops.length < 2 ? [ops] : ops.flatMap((op, at) => permutations(ops.toSpliced(at, 1)).map(rest => [op, ...rest])));
  // All orders of a few ops, the record among them.
  for (const ops of [
    [record, amend('n02', 4, { value: 2 }), amend('n03', 6, { note: 'b' }), amend('n02', 8, { value: 3, quality: 'bad' })],
    [record, amend('n02', 4, { value: 2, note: 'a' }), withdraw('n03', 3), amend('n03', 6, { note: 'b' })],
    [record, madeAmend('n02', 7, 5, ID, { value: 2 }), madeAmend('n03', 7, 5, ID, { value: 3 }), madeAmend('n02', 8, 5, ID, { note: 'c' }, 1)],
  ]) for (const order of permutations(ops)) check(createTable, order);
  // A change met before its record is listed nowhere and is not lost.
  const early = filled(createTable, [amend('n02', 5, { value: 8 })]);
  assert.deepEqual(early.views({ withdrawn: true }), []);
  early.apply(record);
  assert.equal(early.views()[0].value, 8);
  await rounds(random, 40, round => {
    const ops = allOf(createStory(round, { people: 4, readings: 4, changes: 30, withdrawals: 0.1 })), expected = readingsFrom(ops);
    for (let order = 0; order < 4; order++) {
      const again = ops.filter(() => round.chance(0.3));
      assert.deepEqual(shownBy(filled(createTable, round.shuffle([...ops, ...again]))), expected);
    }
  });
});

point('[I15, S3] the table says when an op brought something, and goes on from stored rows', TABLE, async ({ createTable, random }) => {
  const table = filled(createTable, [record, amend('n02', 9, { value: 2 })]);
  const seen = [amend('n03', 5, { note: 'late' }), amend('n03', 4, { note: 'older', value: 7 }), record, amend('n02', 9, { value: 2 }), withdraw('n04', 3), withdraw('n04', 3)]
    .map(op => table.apply(op).changed);
  assert.deepEqual(seen, [true, false, false, false, true, false]);
  // Rows as a notebook's file has them, written by the version before or by this one.
  for (const write of [ownTable, createTable]) {
    const again = createTable(JSON.parse(JSON.stringify(filled(write, [record, amend('n02', 9, { value: 2 })]).rows())));
    assert.equal(again.apply(amend('n02', 9, { value: 2 })).changed, false);
    assert.equal(again.apply(amend('n03', 6, { quality: 'bad' })).changed, true);
    assert.deepEqual(shownBy(again), readingsFrom([record, amend('n02', 9, { value: 2 }), amend('n03', 6, { quality: 'bad' })]));
  }
  await rounds(random, 30, round => {
    const ops = allOf(createStory(round, { readings: 3, changes: 24, withdrawals: 0.1 })), met = [];
    let tried = createTable();
    for (const op of round.shuffle([...ops, ...ops.slice(0, 8)])) {
      const before = JSON.stringify([tried.rows(), tried.views({ withdrawn: true })]), shown = readingsFrom(met);
      // Nothing new: the op was here, or each of its fields has a later change.
      const known = met.includes(op) || (op.type === 'amend' && Object.keys(op.fields).every(name =>
        met.some(other => other.reading === op.reading && other.fields && name in other.fields && other.stamp > op.stamp)));
      const { row, changed } = tried.apply(op);
      met.push(op);
      assert.equal(row.reading, op.reading);
      if (known) assert.equal(changed, false, `${op.type} of ${op.reading} brings nothing`);
      if (!changed) assert.equal(JSON.stringify([tried.rows(), tried.views({ withdrawn: true })]), before);
      if (JSON.stringify(readingsFrom(met)) !== JSON.stringify(shown)) assert.equal(changed, true, `${op.type} of ${op.reading} is new`);
      if (round.chance(0.1)) tried = createTable(JSON.parse(JSON.stringify(tried.rows())));
      assert.deepEqual(shownBy(tried), readingsFrom(met));
    }
  });
});
