// The worked example of the prompt, and the refusals and limits the other tests do not reach.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBook, loadBook } from '../src/index.js';

const JAN = '2026-01', FEB = '2026-02', from = JAN;
const code = (work) => {
  try {
    work();
  } catch (error) {
    return error.code;
  }
  return 'done';
};
const short = (book, personId, month) => {
  const { lines, total, payable, carry } = book.statement({ personId, month });
  return [lines.map(({ kind, amount }) => `${kind} ${amount}`).join(), total, payable, carry];
};

function openOffice(options = {}) {
  const book = createBook({ home: 'EUR', digits: 2, firstMonth: JAN, payUnit: 100, ...options });
  book.addCurrency({ code: 'USD', digits: 2 });
  book.addPerson({ id: 'ann', name: 'Ann', start: '2025-01-01' });
  book.addPerson({ id: 'bob', name: 'Bob', start: '2026-01-15' });
  book.addPerson({ id: 'eva', name: 'Eva', start: '2025-01-01', minPayout: 1000 });
  book.setPlan({ id: 'std', from, tiers: [{ upTo: 100000, bps: 1000 }, { upTo: null, bps: 500 }], clawbackDays: 30 });
  book.setAgreement({ clientId: 'acme', from, planId: 'std', shares: [{ personId: 'ann', parts: 2 }, { personId: 'bob', parts: 1 }] });
  return book;
}

test('the worked example of the prompt', () => {
  const book = openOffice();
  book.setRate({ currency: 'USD', month: JAN, rate: '0.9' });
  book.setCap({ personId: 'ann', from, monthly: 12000, yearly: null });
  book.setLead({ personId: 'ann', from, leadId: 'eva', bps: 500 });
  book.setHoldback({ personId: 'ann', from, bps: 1000, months: 1 });
  book.addSale({ id: 's1', date: '2026-01-10', currency: 'USD', amount: 200000, clientId: 'acme' });
  book.addSale({ id: 's2', date: '2026-01-20', amount: 50001, clientId: 'acme' });
  book.close({ month: JAN });
  assert.deepEqual(['ann', 'bob', 'eva'].map((id) => short(book, id, JAN)),
    [['earned 12000,hold -1200', 10800, 10800, 0], ['earned 1667', 1667, 1600, 67], ['override 600', 600, 0, 600]]);
  book.markPaid({ id: 'T1', date: '2026-02-02' });
  book.addRefund({ saleId: 's1', date: '2026-02-09', amount: 120000 });
  book.addRefund({ saleId: 's2', date: '2026-02-20', amount: 10000 });
  book.setRate({ currency: 'USD', month: FEB, rate: '0.8' });
  book.close({ month: FEB });
  assert.deepEqual(['ann', 'bob', 'eva'].map((id) => short(book, id, FEB)),
    [['adjust -1467,release 1200', -267, 0, -267], ['', 67, 0, 67], ['override -73', 527, 0, 527]]);
  assert.deepEqual(book.reopen({ month: JAN, reason: 'late refund' }), { reopened: [FEB, JAN], dropped: ['T2'] });
  book.addRefund({ saleId: 's1', date: '2026-01-31', amount: 80000 });
  for (const month of [JAN, FEB]) book.close({ month });
  assert.deepEqual(short(book, 'ann', JAN), ['earned 12000,hold -1200', 0, 0, 0]);
  assert.equal(book.statement({ personId: 'bob', month: JAN }).payoutId, 'T3');
  assert.deepEqual([short(book, 'ann', FEB), short(book, 'eva', FEB)],
    [['adjust -8667,release 1200', -7467, 0, -7467], ['override -433', 167, 0, 167]]);
});

test('terms of a closed month are refused, and a refusal leaves no trace', () => {
  const book = openOffice();
  book.close({ month: JAN });
  const before = book.exportBook();
  const refusals = [
    ['setRate', { currency: 'USD', month: JAN, rate: '1' }, 'CLOSED'], ['leave', { personId: 'ann', date: '2026-01-31' }, 'CLOSED'],
    ['setRate', { currency: 'EUR', month: FEB, rate: '1' }, 'INVALID'], ['setRate', { currency: 'USD', month: FEB, rate: '0.00' }, 'INVALID'],
    ['setTarget', { personId: 'nobody', month: JAN, amount: 1, bonus: 1 }, 'NOT_FOUND'], ['setLead', { personId: 'ann', from: FEB, leadId: null, bps: 5 }, 'INVALID'],
    ['addSale', { id: 's1', date: '2025-12-31', amount: 1, clientId: 'acme' }, 'INVALID'], ['addSale', { id: 's1', date: '2026-02-30', amount: 1, clientId: 'acme' }, 'INVALID'],
    ['addSale', { id: 's1', date: '2026-02-01', amount: 1, clientId: 'constructor' }, 'NO_TERMS'], ['addSale', { id: 's1', date: '2026-02-01', amount: 1, planId: 'std' }, 'INVALID'],
    ['addItem', { personId: 'ann', date: '2026-02-01', amount: 0 }, 'INVALID'], ['removeItem', { id: 'I1', date: '2026-02-01' }, 'NOT_FOUND'],
    ['close', { month: '2099-12' }, 'INVALID'], ['close', { month: JAN }, 'ORDER'], ['reopen', { month: FEB, reason: 'x' }, 'STATE'], ['updatePerson', { id: 'ann' }, 'INVALID'],
  ];
  assert.deepEqual(refusals.map(([op, input]) => code(() => book[op](input))), refusals.map(([, , expected]) => expected));
  assert.equal(book.exportBook(), before);
});

test('missing rates are named in two rounds', () => {
  const book = openOffice(), missing = (month) => {
    const named = [];
    assert.throws(() => book.close({ month }), (error) => error.code === 'NO_RATE' && named.push(...error.missing) > 0);
    return named;
  };
  book.updatePerson({ id: 'ann', currency: 'USD' });
  book.addCurrency({ code: 'GBP', digits: 2 });
  book.addItem({ personId: 'ann', date: '2026-01-03', amount: 5000, currency: 'GBP' });
  assert.deepEqual(missing(JAN), [{ currency: 'GBP', month: JAN }]);
  book.setRate({ currency: 'GBP', month: JAN, rate: '1.15' });
  assert.deepEqual(missing(JAN), [{ currency: 'USD', month: JAN }]);
});

test('a person who has left is paid to the last unit, and a debt is written off', () => {
  const book = openOffice();
  for (const personId of ['ann', 'eva']) book.leave({ personId, date: '2026-01-20' });
  book.addItem({ personId: 'ann', date: '2026-01-31', amount: -70 });
  book.addItem({ personId: 'eva', date: '2026-01-31', amount: 7 });
  book.close({ month: JAN });
  assert.deepEqual([short(book, 'ann', JAN), short(book, 'eva', JAN)], [['item -70,writeoff 70', 0, 0, 0], ['item 7', 7, 7, 0]]);
  assert.equal(book.exportCsv({ kind: 'statement', month: JAN }).split('\r\n')[2], 'ann,item,2026-01,I1,-0.70');
  book.removeItem({ id: 'I1', date: '2026-02-01' });
  assert.equal(code(() => book.removeItem({ id: 'I1', date: '2026-02-01' })), 'STATE');
  book.close({ month: FEB });
  assert.deepEqual(short(book, 'ann', FEB), ['item 70', 70, 70, 0]);
});

test('corrections count by their day, whatever the order they arrive in', () => {
  const book = openOffice(), correct = (date, amount) => book.correctSale({ id: 's1', date, amount });
  book.addSale({ id: 's1', date: '2026-01-20', amount: 1000, clientId: 'acme' });
  correct('2026-02-10', 500);
  correct('2026-01-25', 800);
  const amount = (asOf) => book.sale({ id: 's1', asOf }).amount;
  assert.deepEqual([amount(JAN), amount(FEB)], [800, 500]);
  assert.equal(code(() => book.addRefund({ saleId: 's1', date: '2026-01-26', amount: 600 })), 'EXCEEDS');
  book.voidSale({ id: 's1', date: '2026-02-20' });
  assert.equal(code(() => correct('2026-01-21', 900)), 'STATE');
});

test('the preview is the closing, and a broken log names its entry', () => {
  const book = openOffice();
  book.addItem({ personId: 'ann', date: '2026-01-03', amount: 900 });
  assert.deepEqual(book.preview(), book.close({ month: JAN }));
  const saved = JSON.parse(book.exportBook());
  saved.log[3].input.start = 'soon';
  assert.throws(() => loadBook(JSON.stringify(saved)), (error) => error.code === 'IMPORT' && error.index === 3);
});

test('a table names each bad row and goes on without it', () => {
  const book = openOffice(), before = book.exportBook();
  const text = ['', 'type,id,date,client,currency,amount,plan,shares', 'sale,s1,2026-01-10,acme,XXX,1.005,,', 'refund,s1,2026-01-10,,,1,,',
    'sale,s1,2026-01-10,acme,,1,,', 'refund,s1,2026-01-10,,EUR,1,,', 'refund,s1,2026-01-10,,,2,,', 'sale,s1,2026-01-10,acme,,1,,ann:01', 'sale,"s'].join('\r\n');
  for (const dryRun of [false, true]) {
    assert.throws(() => book.importSales({ text, dryRun }), (error) => {
      assert.deepEqual(error.problems.map(({ line, code: why }) => `${line} ${why}`),
        ['3 NOT_FOUND', '4 NOT_FOUND', '6 INVALID', '7 EXCEEDS', '8 INVALID', '9 INVALID']);
      return true;
    });
  }
  assert.equal(book.exportBook(), before);
});
