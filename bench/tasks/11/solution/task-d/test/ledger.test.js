import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCSV, toCSV, CsvError } from '../src/csv.js';
import { formatMoney, splitAmount, addTax } from '../src/money.js';
import { addBusinessDays, businessDaysBetween } from '../src/dates.js';

test('CSV quotes, header and round trip', () => {
  assert.deepEqual(parseCSV('a,"b,c","d""e"\r\n1,"x\ny",3\n'), [['a', 'b,c', 'd"e'], ['1', 'x\ny', '3']]);
  assert.deepEqual(parseCSV('n,v\n1\n', { header: true }), [{ n: '1', v: '' }]);
  assert.throws(() => parseCSV('"open'), CsvError);
  const rows = [['a, b', ' c', 'q"q'], ['', 'x\r\ny']];
  assert.deepEqual(parseCSV(toCSV(rows)), rows);
});

test('money formatting, splitting and tax', () => {
  assert.equal(formatMoney(-123450), '-$1,234.50');
  assert.equal(formatMoney(1234, 'JPY'), 'JP¥1,234');
  assert.deepEqual(splitAmount(-10, 3), [-4, -3, -3]);
  assert.equal(addTax(1050, 15), 1208);
});

test('business days skip weekends and holidays in both directions', () => {
  assert.equal(addBusinessDays('2024-03-08', 1), '2024-03-11');
  assert.equal(addBusinessDays('2024-03-11', -1, { holidays: ['2024-03-08'] }), '2024-03-07');
  assert.equal(businessDaysBetween('2024-03-04', '2024-03-11'), 5);
  assert.throws(() => addBusinessDays('2024-02-30', 1), RangeError);
});
