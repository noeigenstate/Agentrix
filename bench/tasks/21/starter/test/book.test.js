import test from 'node:test';
import assert from 'node:assert/strict';
import { createBook } from '../src/index.js';

const EURO = { home: 'EUR', digits: 2, firstMonth: '2026-01' };
const FLAT = { id: 'flat', from: '2026-01', tiers: [{ upTo: null, bps: 1000 }], clawbackDays: null };

function openOffice(options = {}) {
  const book = createBook({ ...EURO, ...options });
  for (const id of ['ann', 'bob']) book.addPerson({ id, name: id, start: '2025-06-01' });
  book.setPlan(FLAT);
  return book;
}

const sell = (book, more = {}) => book.addSale({
  id: 's1', date: '2026-01-10', amount: 100000, planId: 'flat', shares: [{ personId: 'ann', parts: 1 }], ...more,
});
const refused = (work, code) => assert.throws(work, (error) => error.code === code);
const linesOf = (book, month, personId = 'ann') => book.statement({ personId, month }).lines;

test('a sale pays its commission when the month is closed', () => {
  const book = openOffice();
  assert.deepEqual(sell(book), { id: 's1' });
  const { version, payouts } = book.close({ month: '2026-01' });
  assert.equal(version, 1);
  assert.deepEqual(payouts, [{
    id: 'T1', month: '2026-01', version: 1, personId: 'ann', amount: 10000, currency: 'EUR', payAmount: 10000, status: 'due', paidOn: null,
  }]);
  assert.deepEqual(linesOf(book, '2026-01'), [{ kind: 'earned', origin: '2026-01', ref: null, amount: 10000 }]);
});

test('tiers each take their own slice', () => {
  const book = openOffice();
  book.setPlan({ id: 'steps', from: '2026-01', tiers: [{ upTo: 50000, bps: 1000 }, { upTo: null, bps: 500 }], clawbackDays: null });
  sell(book, { planId: 'steps' });
  assert.equal(book.sale({ id: 's1', asOf: '2026-01' }).commission, 7500);
});

test('left-over units go to the largest remainders, then to the earlier person', () => {
  const book = openOffice();
  sell(book, { amount: 1010, shares: [{ personId: 'bob', parts: 1 }, { personId: 'ann', parts: 1 }] });
  assert.deepEqual(book.sale({ id: 's1', asOf: '2026-01' }).shares, [{ personId: 'bob', amount: 51 }, { personId: 'ann', amount: 50 }]);
});

test('a foreign sale is turned into home money, a half going up', () => {
  const book = openOffice();
  book.addCurrency({ code: 'JPY', digits: 0 });
  book.setRate({ currency: 'JPY', month: '2026-01', rate: '0.005' });
  sell(book, { currency: 'JPY', amount: 1001 });
  assert.equal(book.sale({ id: 's1', asOf: '2026-01' }).home, 501);
});

test('a monthly cap cuts what is above it', () => {
  const book = openOffice();
  book.setCap({ personId: 'ann', from: '2026-01', monthly: 4000, yearly: null });
  sell(book);
  const { gross, allowed } = book.earnings({ personId: 'ann', month: '2026-01', asOf: '2026-01' });
  assert.deepEqual([gross, allowed], [10000, 4000]);
});

test('a refund that arrives after the closing is made up in the next one', () => {
  const book = openOffice();
  sell(book);
  book.close({ month: '2026-01' });
  assert.deepEqual(book.addRefund({ saleId: 's1', date: '2026-02-03', amount: 30000 }), { id: 'R1' });
  book.close({ month: '2026-02' });
  assert.deepEqual(linesOf(book, '2026-02'), [{ kind: 'adjust', origin: '2026-01', ref: null, amount: -3000 }]);
  assert.equal(book.statement({ personId: 'ann', month: '2026-02' }).carry, -3000);
});

test('refunds never exceed the sale', () => {
  const book = openOffice();
  sell(book);
  refused(() => book.addRefund({ saleId: 's1', date: '2026-01-11', amount: 100001 }), 'EXCEEDS');
  refused(() => book.addRefund({ saleId: 's1', date: '2026-01-09', amount: 1 }), 'EARLY');
});

test('a lead gets a part of what the team earned', () => {
  const book = openOffice();
  book.setLead({ personId: 'ann', from: '2026-01', leadId: 'bob', bps: 1000 });
  sell(book);
  book.close({ month: '2026-01' });
  assert.deepEqual(linesOf(book, '2026-01', 'bob'), [{ kind: 'override', origin: '2026-01', ref: 'ann', amount: 1000 }]);
});

test('a guarantee fills the month up', () => {
  const book = openOffice();
  book.setGuarantee({ personId: 'ann', from: '2026-01', amount: 2500 });
  assert.equal(book.earnings({ personId: 'ann', month: '2026-01', asOf: '2026-01' }).guarantee, 2500);
});

test('money held back is released after its months', () => {
  const book = openOffice();
  book.setHoldback({ personId: 'ann', from: '2026-01', bps: 2000, months: 1 });
  sell(book);
  for (const month of ['2026-01', '2026-02']) book.close({ month });
  assert.equal(linesOf(book, '2026-01').at(-1).amount, -2000);
  assert.deepEqual(linesOf(book, '2026-02'), [{ kind: 'release', origin: '2026-01', ref: null, amount: 2000 }]);
});

test('too little to pay out is carried to the next month', () => {
  const book = openOffice({ payUnit: 100 });
  book.addItem({ personId: 'ann', date: '2026-01-31', amount: 1250 });
  book.close({ month: '2026-01' });
  const { payable, carry } = book.statement({ personId: 'ann', month: '2026-01' });
  assert.deepEqual([payable, carry], [1200, 50]);
});

test('months close in order', () => {
  const book = openOffice();
  refused(() => book.close({ month: '2026-02' }), 'ORDER');
  book.close({ month: '2026-01' });
  assert.equal(book.overview().firstOpen, '2026-02');
});

test('reopening drops the payouts that are still due', () => {
  const book = openOffice();
  sell(book);
  book.close({ month: '2026-01' });
  assert.deepEqual(book.reopen({ month: '2026-01', reason: 'wrong rate' }), { reopened: ['2026-01'], dropped: ['T1'] });
  assert.equal(book.payouts()[0].status, 'dropped');
});

test('a payment leaves nothing owed', () => {
  const book = openOffice();
  sell(book);
  book.close({ month: '2026-01' });
  assert.equal(book.markPaid({ id: 'T1', date: '2026-02-05' }).status, 'paid');
  assert.deepEqual(book.balance({ personId: 'ann' }), { owed: 0, due: 0, carry: 0 });
  refused(() => book.markPaid({ id: 'T1', date: '2026-02-05' }), 'STATE');
});
