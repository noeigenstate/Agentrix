import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyRow, isListed, mergeOp, viewOf } from '../src/merge/merge.js';
import { createTable } from '../src/merge/table.js';
import { START, madeAmend, madeRecord, madeWithdraw } from '../sim/kit.js';

const ID = 'n01:1';
const record = madeRecord('n01', 1, 0, { fields: { value: 1.5, note: 'first' } });

const filled = ops => {
  const table = createTable();
  ops.forEach(op => table.apply(op));
  return table;
};

test('a record becomes a reading', () => {
  const table = filled([record]);
  assert.deepEqual(table.views(), [{ id: ID, well: 'W-03', takenAt: START, measure: 'level', by: 'n01',
    value: 1.5, note: 'first', quality: 'good', withdrawn: false }]);
});

test('an amendment changes only its fields', () => {
  const [view] = filled([record, madeAmend('n02', 3, 5, ID, { note: 'second' })]).views();
  assert.equal(view.note, 'second');
  assert.equal(view.value, 1.5);
});

test('of two amendments of one field the later stamp wins, in either order of arrival', () => {
  const early = madeAmend('n02', 3, 5, ID, { value: 2 }), late = madeAmend('n01', 9, 6, ID, { value: 3 });
  for (const ops of [[record, early, late], [record, late, early]]) assert.equal(filled(ops).views()[0].value, 3);
});

test('equal times are decided the same way everywhere', () => {
  const one = madeAmend('n02', 3, 5, ID, { value: 2 }), other = madeAmend('n03', 4, 5, ID, { value: 3 });
  for (const ops of [[record, one, other], [record, other, one]]) assert.equal(filled(ops).views()[0].value, 3);
});

test('an op that comes again changes nothing and says so', () => {
  const amend = madeAmend('n02', 3, 5, ID, { value: 2 }), table = filled([record, amend]);
  const before = table.row(ID);
  for (const op of [record, amend]) assert.equal(table.apply(op).changed, false);
  assert.equal(table.row(ID), before);
  assert.equal(table.apply(madeAmend('n02', 4, 6, ID, { value: 4 })).changed, true);
});

test('a withdrawn reading leaves the list but not the table', () => {
  const table = filled([record, madeWithdraw('n02', 3, 5, ID)]);
  assert.deepEqual(table.views(), []);
  assert.equal(table.views({ withdrawn: true })[0].withdrawn, true);
  table.apply(madeAmend('n03', 4, 6, ID, { value: 9 }));
  assert.deepEqual(table.views(), []);
});

test('an amendment met before its record waits for it', () => {
  const table = filled([madeAmend('n02', 3, 5, ID, { value: 2 })]);
  assert.deepEqual(table.views({ withdrawn: true }), []);
  assert.equal(table.row(ID).recorded, null);
});

test('merging leaves the row it was given alone', () => {
  const row = mergeOp(emptyRow(ID), record), copy = structuredClone(row);
  mergeOp(row, madeAmend('n02', 3, 5, ID, { value: 2 }));
  assert.deepEqual(row, copy);
  assert.ok(isListed(row));
  assert.equal(viewOf(row).value, 1.5);
});

test('rows come in the order of their ids and can start a new table', () => {
  const table = filled([madeRecord('n02', 2, 1), record, madeRecord('n01', 10, 2)]);
  assert.deepEqual(table.rows().map(row => row.reading), ['n01:1', 'n01:10', 'n02:2']);
  const again = createTable(JSON.parse(JSON.stringify(table.rows())));
  assert.deepEqual(again.views(), table.views());
  assert.equal(again.size(), 3);
});
