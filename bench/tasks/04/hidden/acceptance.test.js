import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCSV, toCSV, CsvError } from '../src/csv.js';
import { formatMoney, splitAmount, addTax } from '../src/money.js';
import { addBusinessDays, businessDaysBetween } from '../src/dates.js';

// CSV
test('csv: quoted commas, doubled quotes and newlines inside quotes', () => {
  assert.deepEqual(parseCSV('id,note\n1,"a, b"\n2,"say ""hi"""\n3,"line1\nline2"\n'),
    [['id', 'note'], ['1', 'a, b'], ['2', 'say "hi"'], ['3', 'line1\nline2']]);
});

test('csv: CRLF line ends, a trailing newline and blank lines', () => {
  assert.deepEqual(parseCSV('a,b\r\n1,2\r\n\r\n3,4\r\n'), [['a', 'b'], ['1', '2'], ['3', '4']]);
  assert.deepEqual(parseCSV('x\n\n   \ny\n'), [['x'], ['y']]);
  assert.deepEqual(parseCSV('"a\r\nb",c\r\n'), [['a\r\nb', 'c']]);
});

test('csv: an unclosed quote throws CsvError', () => {
  assert.throws(() => parseCSV('a,"b\nc,d\n'), CsvError);
  assert.throws(() => parseCSV('"'), CsvError);
});

test('csv: header mode fills missing fields and refuses extra ones', () => {
  assert.deepEqual(parseCSV('name,amount,memo\nrent,100\nfood,"1,5",lunch\n', { header: true }),
    [{ name: 'rent', amount: '100', memo: '' }, { name: 'food', amount: '1,5', memo: 'lunch' }]);
  assert.throws(() => parseCSV('a,b\n1,2,3\n', { header: true }), CsvError);
});

test('csv: toCSV quotes what needs it and escapes quotes', () => {
  assert.equal(toCSV([['plain', 'a,b', 'say "x"', ' pad', 'two\nlines']]), 'plain,"a,b","say ""x"""," pad","two\nlines"');
  assert.equal(toCSV([['a', 'b'], ['c', 'd']]), 'a,b\nc,d');
});

test('csv: any table survives a round trip', () => {
  const tables = [
    [['a', 'b'], ['1', '2']],
    [['', 'x'], ['y', '']],
    [['comma,inside', 'quote"inside', 'cr\r\nlf'], [' lead', 'trail ', '""']],
    [['多字节', '¥1,000'], ['tab\there', 'end']],
  ];
  for (const rows of tables) assert.deepEqual(parseCSV(toCSV(rows)), rows, JSON.stringify(rows));
});

// Money
test('money: thousands, two decimals and negatives', () => {
  assert.equal(formatMoney(0), '$0.00');
  assert.equal(formatMoney(5), '$0.05');
  assert.equal(formatMoney(123456789), '$1,234,567.89');
  assert.equal(formatMoney(-123450), '-$1,234.50');
  assert.equal(formatMoney(-5), '-$0.05');
});

test('money: currencies, JPY without decimals, unsupported and non-integer input', () => {
  assert.equal(formatMoney(100000, 'CNY'), '¥1,000.00');
  assert.equal(formatMoney(99, 'EUR'), '€0.99');
  assert.equal(formatMoney(1234567, 'JPY'), 'JP¥1,234,567');
  assert.equal(formatMoney(-1234, 'JPY'), '-JP¥1,234');
  assert.throws(() => formatMoney(100, 'GBP'), RangeError);
  assert.throws(() => formatMoney(100, 'toString'), RangeError);
  assert.throws(() => formatMoney(10.5), TypeError);
});

test('money: splitAmount sums to the total, differs by at most one, larger first', () => {
  assert.deepEqual(splitAmount(10, 3), [4, 3, 3]);
  assert.deepEqual(splitAmount(100, 3), [34, 33, 33]);
  assert.deepEqual(splitAmount(-10, 3), [-4, -3, -3]);
  assert.deepEqual(splitAmount(2, 4), [1, 1, 0, 0]);
  assert.deepEqual(splitAmount(7, 1), [7]);
  for (const [total, parts] of [[1001, 7], [-999, 4], [5, 9]]) {
    const shares = splitAmount(total, parts);
    assert.equal(shares.reduce((a, b) => a + b, 0), total);
    assert.ok(Math.max(...shares) - Math.min(...shares) <= 1);
  }
});

test('money: splitAmount refuses a bad number of parts', () => {
  assert.throws(() => splitAmount(10, 0), RangeError);
  assert.throws(() => splitAmount(10, -2), RangeError);
  assert.throws(() => splitAmount(10, 1.5), RangeError);
});

test('money: addTax rounds half away from zero with no float error', () => {
  assert.equal(addTax(1050, 15), 1208);
  assert.equal(addTax(100, 7.5), 108);
  assert.equal(addTax(1000, 8.25), 1083);
  assert.equal(addTax(-1050, 15), -1208);
  assert.equal(addTax(333, 0), 333);
  assert.equal(addTax(10, 5), 11);
});

test('money: addTax on amounts where floating point goes wrong', () => {
  assert.equal(addTax(50, 15), 58);
  assert.equal(addTax(650, 15), 748);
  assert.equal(addTax(1450, 15), 1668);
});

// Dates
test('dates: addBusinessDays skips weekends forwards and backwards', () => {
  assert.equal(addBusinessDays('2024-03-08', 1), '2024-03-11');
  assert.equal(addBusinessDays('2024-03-08', 6), '2024-03-18');
  assert.equal(addBusinessDays('2024-03-11', -1), '2024-03-08');
  assert.equal(addBusinessDays('2024-03-13', -8), '2024-03-01');
  assert.equal(addBusinessDays('2024-03-09', 0), '2024-03-09');
});

test('dates: holidays are skipped, across month and year ends', () => {
  const holidays = ['2024-12-25', '2024-12-26', '2025-01-01'];
  assert.equal(addBusinessDays('2024-12-24', 1, { holidays }), '2024-12-27');
  assert.equal(addBusinessDays('2024-12-31', 1, { holidays }), '2025-01-02');
  assert.equal(addBusinessDays('2025-01-02', -2, { holidays }), '2024-12-30');
  assert.equal(addBusinessDays('2024-02-28', 1), '2024-02-29');
});

test('dates: businessDaysBetween counts after the start up to and including the end', () => {
  assert.equal(businessDaysBetween('2024-03-04', '2024-03-11'), 5);
  assert.equal(businessDaysBetween('2024-03-08', '2024-03-11'), 1);
  assert.equal(businessDaysBetween('2024-03-09', '2024-03-10'), 0);
  assert.equal(businessDaysBetween('2024-03-05', '2024-03-05'), 0);
  assert.equal(businessDaysBetween('2024-03-11', '2024-03-04'), -5);
  assert.equal(businessDaysBetween('2024-12-20', '2025-01-03', { holidays: ['2024-12-25', '2025-01-01'] }), 8);
});

test('dates: invalid or impossible dates throw RangeError', () => {
  for (const bad of ['2024-02-30', '2023-02-29', '2024-2-3', '2024/02/03', '', 'tomorrow', '2024-13-01']) {
    assert.throws(() => addBusinessDays(bad, 1), RangeError, bad);
    assert.throws(() => businessDaysBetween('2024-03-01', bad), RangeError, bad);
  }
});

test('dates: results do not depend on the machine time zone', () => {
  const zone = process.env.TZ;
  try {
    for (const tz of ['America/Los_Angeles', 'Pacific/Kiritimati', 'UTC']) {
      process.env.TZ = tz;
      assert.equal(addBusinessDays('2024-03-08', 1), '2024-03-11', tz);
      assert.equal(addBusinessDays('2024-11-01', 2), '2024-11-05', tz);
      assert.equal(businessDaysBetween('2024-03-04', '2024-03-11'), 5, tz);
    }
  } finally {
    if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
  }
});
