import test from 'node:test';
import assert from 'node:assert/strict';
import { createFilter } from '../src/services/filter.js';

const FIELDS = { name: 'text', sev: 'number', open: 'flag', tags: 'list' };
const ROWS = [
  { name: 'Lights out', sev: 3, open: true, tags: ['power', 'hall'] },
  { name: 'Cold room', sev: 5, open: true, tags: ['heat'] },
  { name: 'Old printer', sev: 1, open: false },
];
const code = (wanted, at) => (error) => error.code === wanted && error.at === at;
const find = (text) => createFilter({ fields: FIELDS }).run({ text, rows: ROWS }).rows;

test('conditions are combined', () => {
  assert.deepEqual(find('sev >= 3 and open = yes'), [0, 1]);
  assert.deepEqual(find('tags = heat or not open = yes'), [1, 2]);
  assert.deepEqual(find('(sev > 1 sev < 5) or name ~ printer'), [0, 2]);
  assert.deepEqual(find('sev in (1, 5) tags is set'), [1]);
});

test('a bare word is looked for everywhere', () => {
  assert.deepEqual(find('HALL'), [0]);
  assert.deepEqual(find('"cold room"'), [1]);
});

test('rows are sorted and cut', () => {
  assert.deepEqual(createFilter({ fields: FIELDS }).run({ text: 'sort sev desc limit 2', rows: ROWS }), { total: 3, rows: [1, 0] });
});

test('a line is written back in one form', () => {
  const filter = createFilter({ fields: { a: 'number', b: 'number' } });
  assert.deepEqual(filter.check({ text: 'NOT(a=1 b=2.50) sort a ASC,b DESC' }), {
    text: 'not (a = 1 and b = 2.5) sort a, b desc', fields: ['a', 'b'], limit: null,
  });
});

test('saved filters are used by name, and errors say where', () => {
  const filter = createFilter({ fields: FIELDS });
  filter.save({ name: 'bad', text: 'sev >= 3' });
  assert.deepEqual(filter.run({ text: '@bad open = yes', rows: ROWS }).rows, [0, 1]);
  assert.throws(() => filter.check({ text: 'sev >= 3 and' }), code('SYNTAX', 12));
  assert.throws(() => filter.check({ text: 'size = 3' }), code('UNKNOWN', 0));
  assert.throws(() => filter.check({ text: 'sev = high' }), code('TYPE', 6));
});
