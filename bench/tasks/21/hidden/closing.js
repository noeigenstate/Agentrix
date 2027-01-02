// What a closing writes on a statement and pays out (chapters 1, 2, 3, 6 and 7).
import assert from 'node:assert/strict';
import { APR, audit, close, FEB, JAN, lines, MAR, months, office, point, refused, same, sell, stories, totals } from './kit.js';

point('[3.12, 6.3, 6.6] money is held back from commission and its later changes together, never from anything else', (api) => {
  const book = office(api);
  book.setHoldback({ personId: 'ann', from: JAN, bps: 1500, months: 12 });
  book.setHoldback({ personId: 'bob', from: JAN, bps: 10000, months: 12 });
  book.setLead({ personId: 'ann', from: JAN, leadId: 'bob', bps: 1000 });
  sell(book, 's1', '2026-01-10', 10000);
  book.addItem({ personId: 'ann', date: '2026-01-11', amount: 5000 });
  close(book, JAN);
  assert.deepEqual(lines(book, JAN), ['earned 2026-01 1000', 'item 2026-01 I1 5000', 'hold 2026-01 -150']);
  assert.deepEqual(lines(book, JAN, 'bob'), ['override 2026-01 ann 100']);
  book.addRefund({ saleId: 's1', date: '2026-02-01', amount: 5000 });
  sell(book, 's2', '2026-02-01', 10010);
  close(book, FEB);
  assert.deepEqual(lines(book, FEB), ['earned 2026-02 1001', 'adjust 2026-01 -500', 'hold 2026-02 -75']);
  book.voidSale({ id: 's2', date: '2026-03-01' });
  sell(book, 's3', '2026-03-01', 10000);
  book.addItem({ personId: 'ann', date: '2026-03-02', amount: 5000 });
  close(book, MAR);
  assert.deepEqual(lines(book, MAR), ['earned 2026-03 1000', 'adjust 2026-02 -1001', 'item 2026-03 I2 5000']);
  book.correctSale({ id: 's1', date: '2026-04-01', amount: 11000 });
  close(book, APR);
  assert.deepEqual(lines(book, APR), ['adjust 2026-01 100', 'hold 2026-04 -15']);
  audit(book);
  stories(api, ['holdbacks', 'refunds', 'corrections', 'items', 'leads']);
});

point('[3.5, 3.12, 6.7] each month\'s holdback comes back after the number of months agreed for that month', (api) => {
  const book = office(api), hold = (from, bps, count, personId = 'ann') => book.setHoldback({ personId, from, bps, months: count });
  hold(JAN, 1000, 3);
  hold(FEB, 2000, 1);
  hold(MAR, 3000, 1);
  hold(APR, 0, 12);
  hold(JAN, 1000, 12, 'bob');
  for (const month of months(JAN, 3)) sell(book, month, `${month}-10`, 20000, 'ann bob');
  close(book, ...months(JAN, 13));
  assert.deepEqual(months(JAN, 5).map((month) => lines(book, month)), [
    ['earned 2026-01 1000', 'hold 2026-01 -100'], ['earned 2026-02 1000', 'hold 2026-02 -200'],
    ['earned 2026-03 1000', 'hold 2026-03 -300', 'release 2026-02 200'], ['release 2026-01 100', 'release 2026-03 300'], []]);
  assert.deepEqual([lines(book, '2026-12', 'bob'), lines(book, '2027-01', 'bob')], [[], ['release 2026-01 100']]);
  assert.equal(book.ledger({ account: 'held' }).filter(({ personId }) => personId === 'ann').reduce((total, { amount }) => total + amount, 0), 0);
  audit(book);
  stories(api, ['holdbacks', 'late', 'year']);
});

point('[3.3, 6.7, 6.9, 6.10] someone who has left gets all at once, has debts written off, and later money in full', (api) => {
  const book = office(api, { payUnit: 1000 });
  book.updatePerson({ id: 'ann', minPayout: 900000 });
  book.setHoldback({ personId: 'ann', from: JAN, bps: 1000, months: 6 });
  sell(book, 's1', '2026-01-10', 10000);
  sell(book, 's2', '2026-02-10', 10010);
  sell(book, 's3', '2026-03-10', 10010);
  close(book, JAN, FEB);
  assert.deepEqual([lines(book, FEB), totals(book, FEB).carry], [['earned 2026-02 1001', 'hold 2026-02 -100'], 1801]);
  book.leave({ personId: 'ann', date: '2026-03-31' });
  close(book, MAR);
  assert.deepEqual(lines(book, MAR), ['earned 2026-03 1001', 'release 2026-01 100', 'release 2026-02 100']);
  assert.deepEqual(totals(book, MAR), { opening: 1801, paid: 0, total: 3002, payable: 3002, carry: 0 });
  book.addRefund({ saleId: 's1', date: '2026-04-02', amount: 7000 });
  close(book, APR);
  assert.deepEqual([lines(book, APR), totals(book, APR).total], [['adjust 2026-01 -700', 'writeoff 2026-04 700'], 0]);
  book.correctSale({ id: 's1', date: '2026-05-02', amount: 10050 });
  close(book, '2026-05', '2026-06');
  assert.deepEqual([lines(book, '2026-05'), totals(book, '2026-05').payable, lines(book, '2026-06')], [['adjust 2026-01 5'], 5, []]);
  assert.deepEqual(book.ledger({ account: 'loss' }).map(({ kind, amount }) => [kind, amount]), [['writeoff', -700]]);
  audit(book);
  stories(api, ['holdbacks', 'leaves', 'payee', 'refunds']);
});

point('[3.1, 6.8, 6.10] the whole units are taken first and then held against the least payout; the rest and debts go on', (api) => {
  const book = office(api, { payUnit: 100 }), item = (date, amount, personId = 'ann') => book.addItem({ personId, date, amount });
  book.updatePerson({ id: 'ann', minPayout: 1050 });
  book.updatePerson({ id: 'bob', minPayout: 1000 });
  for (const personId of ['ann', 'bob']) item('2026-01-10', 1099, personId);
  close(book, JAN);
  assert.deepEqual(totals(book, JAN), { opening: 0, paid: 0, total: 1099, payable: 0, carry: 1099 });
  assert.deepEqual(totals(book, JAN, 'bob'), { opening: 0, paid: 0, total: 1099, payable: 1000, carry: 99 });
  item('2026-02-10', 1);
  item('2026-02-10', -400, 'bob');
  close(book, FEB);
  assert.deepEqual(totals(book, FEB), { opening: 1099, paid: 0, total: 1100, payable: 1100, carry: 0 });
  assert.deepEqual(totals(book, FEB, 'bob'), { opening: 99, paid: 0, total: -301, payable: 0, carry: -301 });
  item('2026-03-10', 1301, 'bob');
  close(book, MAR);
  assert.deepEqual(totals(book, MAR, 'bob'), { opening: -301, paid: 0, total: 1000, payable: 1000, carry: 0 });
  same(book.payouts().map(({ id, personId, amount }) => [id, personId, amount]), [['T1', 'bob', 1000], ['T2', 'ann', 1100], ['T3', 'bob', 1000]]);
  audit(book);
  stories(api, ['payee', 'items', 'late']);
});

point('[1.5, 1.10, 6.2, 6.11] statements and their lines stand in order, for everybody there was at the closing', (api) => {
  const ids = ['toString', 'b', 'a_b', 'a1', 'a-b', 'Z', 'constructor', '0'], sorted = ['0', 'Z', 'a-b', 'a1', 'a_b', 'b', 'constructor', 'toString'];
  const book = office(api, { people: ids });
  for (const personId of ids.slice(1)) book.setLead({ personId, from: JAN, leadId: 'toString', bps: 10000 });
  book.addSale({ id: 'constructor', date: '2026-01-10', amount: 80, planId: 'ten', shares: ids.map((personId) => ({ personId, parts: 1 })) });
  same(close(book, JAN).statements.map(({ personId }) => personId), sorted);
  assert.deepEqual(lines(book, JAN, 'toString'), ['earned 2026-01 1', ...sorted.slice(0, -1).map((id) => `override 2026-01 ${id} 1`)]);
  for (let nth = 1; nth <= 11; nth += 1) book.addItem({ personId: 'b', date: nth === 11 ? '2026-01-20' : '2026-02-01', amount: nth });
  book.addPerson({ id: 'B', name: 'late', start: '2026-01-01' });
  const { statements } = close(book, FEB);
  same(statements.map(({ personId }) => personId), ['0', 'B', ...sorted.slice(1)]);
  same(statements[1], { month: FEB, version: 1, personId: 'B', opening: 0, lines: [], paid: 0, total: 0, payable: 0, payoutId: null, carry: 0 });
  assert.deepEqual(lines(book, FEB, 'b'), ['item 2026-01 I11 11', ...Array.from({ length: 10 }, (_, index) => `item 2026-02 I${index + 1} ${index + 1}`)]);
  refused('NOT_FOUND', () => lines(book, JAN, 'B'), () => lines(book, JAN, 'B', 1), () => lines(book, FEB, 'nobody'));
  audit(book);
  stories(api, ['order', 'items', 'leads', 'guarantees', 'holdbacks', 'refunds']);
});

point('[2.5, 2.6, 6.3, 7.1] a payout is changed into the person\'s currency at the rate of the month being closed', (api) => {
  const book = office(api, { people: ['ann', 'bob', 'cid', 'dan'], rates: { JPY: [0, '0.006'], KWD: [3, '3.2'], BIG: [0, '9999.5'] } });
  for (const [id, currency] of [['ann', 'JPY'], ['bob', 'KWD'], ['cid', 'BIG']]) book.updatePerson({ id, currency });
  book.setRate({ currency: 'JPY', month: FEB, rate: '0.008' });
  book.setRate({ currency: 'KWD', month: MAR, rate: '0.00012345' });
  sell(book, 's1', '2026-01-10', 40000, 'ann bob cid dan');
  sell(book, 's2', '2026-01-10', 1000, 'ann', { currency: 'JPY' });
  const paid = (month) => close(book, month).payouts.map(({ id, personId, amount, currency, payAmount }) => [id, personId, amount, currency, payAmount].join(' '));
  assert.deepEqual(paid(JAN), ['T1 ann 1060 JPY 1767', 'T2 bob 1000 KWD 3125', 'T3 cid 1000 BIG 0', 'T4 dan 1000 EUR 1000']);
  book.correctSale({ id: 's2', date: '2026-02-10', amount: 3000 });
  book.addItem({ personId: 'bob', date: '2026-01-31', currency: 'JPY', amount: 1000 });
  assert.deepEqual(paid(FEB), ['T5 ann 120 JPY 150', 'T6 bob 600 KWD 1875']);
  book.addItem({ personId: 'bob', date: '2026-03-01', amount: 100000000 });
  assert.deepEqual(paid(MAR), ['T7 bob 100000000 KWD 8100445524504']);
  audit(book);
  stories(api, ['payee', 'fx', 'items', 'late']);
});
