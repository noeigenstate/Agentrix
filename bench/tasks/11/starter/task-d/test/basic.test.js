import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCSV, toCSV } from '../src/csv.js';
import { formatMoney, splitAmount } from '../src/money.js';
import { addBusinessDays } from '../src/dates.js';

test('parses a simple CSV', () => {
  assert.deepEqual(parseCSV('a,b\n1,2\n'), [['a', 'b'], ['1', '2']]);
  assert.equal(toCSV([['a', 'b'], ['1', '2']]), 'a,b\n1,2');
});

test('formats a small amount', () => {
  assert.equal(formatMoney(1250), '$12.50');
  assert.deepEqual(splitAmount(900, 3), [300, 300, 300]);
});

test('adds business days within a week', () => {
  assert.equal(addBusinessDays('2024-03-04', 2), '2024-03-06');
});
