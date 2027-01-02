import test from 'node:test';
import assert from 'node:assert/strict';
import { completeFields, pickFields } from '../src/domain/fields.js';
import { foldValues, formatValue, requireMeasure, requireValue } from '../src/domain/measures.js';
import { amendOp, checkOp, recordOp } from '../src/domain/ops.js';
import { toStored } from '../src/domain/units.js';
import { listWells, requireWell } from '../src/domain/wells.js';
import { createRandom } from '../src/util/prng.js';
import { padLeft, padRight, shorten } from '../src/util/text.js';
import { madeAmend, madeRecord, madeWithdraw } from '../sim/kit.js';

const code = expected => error => error.code === expected;

test('values stay inside the range of their measure', () => {
  assert.equal(requireValue('level', -50), -50);
  for (const [measure, value] of [['level', 50.1], ['salinity', -1], ['level', '1'], ['level', NaN], ['depth', 1]]) {
    assert.throws(() => requireValue(measure, value), code('INVALID'));
  }
  assert.throws(() => requireMeasure('constructor'), code('INVALID'));
  assert.equal(formatValue('salinity', 31.5), '31.50 PSU');
});

test('a day is folded as its measure asks', () => {
  assert.equal(foldValues('level', [1, 2, 4]), 2.333);
  assert.equal(foldValues('purge', [10.5, 20, 0.3]), 30.8);
  assert.equal(foldValues('turbidity', [3, 9, 4]), 9);
  assert.equal(foldValues('level', []), null);
});

test('older units are converted to the stored one', () => {
  assert.equal(toStored('level', 10, 'ft'), 3.048);
  assert.equal(toStored('temperature', 50, 'F'), 10);
  assert.equal(toStored('purge', 5, 'gal'), 18.9);
  assert.throws(() => toStored('level', 10, 'gal'), code('INVALID'));
  assert.throws(() => toStored('level', 10, 'toString'), code('INVALID'));
});

test('wells are known by id and by stretch', () => {
  assert.equal(requireWell('W-03').name, 'Salt marsh');
  assert.throws(() => requireWell('W-99'), code('NOT_FOUND'));
  assert.throws(() => requireWell('3'), code('INVALID'));
  assert.equal(listWells('north').length + listWells('middle').length + listWells('south').length, listWells().length);
});

test('fields are checked and come in a fixed order', () => {
  assert.deepEqual(Object.keys(pickFields({ quality: 'bad', value: 1 }, 'level')), ['value', 'quality']);
  assert.deepEqual(completeFields({ value: 1 }, 'level'), { value: 1, note: '', quality: 'good' });
  assert.throws(() => pickFields({ quality: 'fine' }, 'level'), code('INVALID'));
  assert.throws(() => pickFields({ note: 'x'.repeat(401) }, 'level'), code('INVALID'));
});

test('an op has exactly the fields of its type', () => {
  for (const op of [madeRecord('n01', 1, 0), madeAmend('n01', 2, 1, 'n02:1', { value: 2 }), madeWithdraw('n01', 3, 2, 'n02:1')]) {
    assert.equal(checkOp(op), op);
    assert.throws(() => checkOp({ ...op, extra: 1 }), code('INVALID'));
    assert.throws(() => checkOp({ ...op, stamp: 'now' }), code('INVALID'));
    assert.throws(() => checkOp({ ...op, number: 0 }), code('INVALID'));
  }
  assert.throws(() => checkOp(null), code('INVALID'));
  assert.throws(() => checkOp({ type: 'erase' }), code('INVALID'));
  assert.throws(() => checkOp({ ...madeRecord('n01', 1, 0), fields: { value: 1 } }), code('INVALID'));
});

test('a reading has the number of its record, and an amendment changes something', () => {
  const op = recordOp({ notebook: 'n04', number: 118, visit: 'n04-v117', stamp: 's', well: 'W-01', takenAt: 0, measure: 'level', fields: { value: 1 } });
  assert.equal(op.reading, 'n04:118');
  assert.throws(() => amendOp({ measure: 'level', fields: {} }), code('INVALID'));
});

test('the seeded generator repeats itself', () => {
  const draw = seed => { const random = createRandom(seed); return Array.from({ length: 5 }, () => random.int(1, 1000)); };
  assert.deepEqual(draw(7), draw(7));
  assert.notDeepEqual(draw(7), draw(8));
  const random = createRandom(1), list = [1, 2, 3, 4, 5];
  assert.deepEqual(random.shuffle(list).sort(), list);
});

test('text is measured in signs, not in code units', () => {
  assert.equal(padRight('海', 3), '海  ');
  assert.equal(padLeft('🌊', 2), ' 🌊');
  assert.equal(shorten('🌊🌊🌊', 2), '🌊…');
  assert.equal(shorten('ab', 2), 'ab');
});
