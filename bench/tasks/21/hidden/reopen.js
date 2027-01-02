// Payments, reopened months, the ledger and balances (chapters 3, 6, 7, 8 and 10).
import assert from 'node:assert/strict';
import { audit, close, FEB, JAN, lines, MAR, months, office, point, refused, same, sell, stories, totals } from './kit.js';

const pay = (book, ...ids) => ids.forEach((id) => book.markPaid({ id, date: '2026-06-01' }));
const reopen = (book, month) => book.reopen({ month, reason: `again from ${month}` });

point('[1.10, 6.8, 7.3, 7.5] reopening drops what is due and keeps what is paid, which then counts against the month', (api) => {
  const book = office(api, { people: ['ann', 'bob', 'cid', 'dan'] });
  for (const month of months(JAN, 3)) sell(book, month, `${month}-10`, 40000, 'ann bob cid dan');
  close(book, ...months(JAN, 3));
  pay(book, 'T1', 'T6', 'T9');
  same(reopen(book, JAN), { reopened: [MAR, FEB, JAN], dropped: ['T2', 'T3', 'T4', 'T5', 'T7', 'T8', 'T10', 'T11', 'T12'] });
  refused('STATE', () => reopen(book, JAN), () => pay(book, 'T2'), () => pay(book, 'T1'));
  book.addRefund({ saleId: JAN, date: '2026-01-20', amount: 20000 });
  same(close(book, JAN).payouts.map(({ id, version, personId, amount }) => [id, version, personId, amount]),
    [['T13', 2, 'bob', 500], ['T14', 2, 'cid', 500], ['T15', 2, 'dan', 500]]);
  assert.deepEqual(totals(book, JAN), { opening: 0, paid: 1000, total: -500, payable: 0, carry: -500 });
  close(book, FEB, MAR);
  assert.deepEqual(totals(book, FEB), { opening: -500, paid: 0, total: 500, payable: 500, carry: 0 });
  assert.deepEqual(totals(book, FEB, 'bob'), { opening: 0, paid: 1000, total: 0, payable: 0, carry: 0 });
  assert.deepEqual(totals(book, MAR), { opening: 0, paid: 1000, total: 0, payable: 0, carry: 0 });
  audit(book);
  stories(api, ['reopen', 'pay', 'refunds', 'late']);
});

point('[3.2, 6.10, 7.5, 7.6] a month closed again pays only what is left, by the payee\'s terms of today', (api) => {
  const book = office(api, { payUnit: 100, rates: { USD: [2, '0.5'] } }), add = (amount) => book.addItem({ personId: 'ann', date: '2026-01-10', amount });
  const again = (amount) => { reopen(book, JAN); add(amount); return close(book, JAN)
    .payouts.map(({ id, version, amount: home, currency, payAmount }) => [id, version, home, currency, payAmount].join(' ')); };
  add(1050);
  close(book, JAN);
  pay(book, 'T1');
  book.updatePerson({ id: 'ann', currency: 'USD', minPayout: 500 });
  assert.deepEqual(again(400), []);
  assert.deepEqual(totals(book, JAN), { opening: 0, paid: 1000, total: 450, payable: 0, carry: 450 });
  assert.deepEqual(again(100), ['T2 3 500 USD 1000']);
  assert.deepEqual(again(1), ['T3 4 500 USD 1000']);
  pay(book, 'T3');
  book.updatePerson({ id: 'ann', currency: 'EUR', minPayout: 0 });
  assert.deepEqual(again(200), ['T4 5 200 EUR 200']);
  assert.deepEqual(totals(book, JAN), { opening: 0, paid: 1500, total: 251, payable: 200, carry: 51 });
  same(book.payouts({ personId: 'ann' }).map(({ id, currency, amount, status }) => [id, currency, amount, status]),
    [['T1', 'EUR', 1000, 'paid'], ['T2', 'USD', 500, 'dropped'], ['T3', 'USD', 500, 'paid'], ['T4', 'EUR', 200, 'due']]);
  audit(book);
  stories(api, ['reopen', 'pay', 'payee', 'items']);
});

point('[3.12, 6.5, 6.7, 7.4] what a reopened month held back, gave back or carried on is as if it had never been', (api) => {
  const book = office(api), hold = (count) => book.setHoldback({ personId: 'ann', from: JAN, bps: 1000, months: count });
  hold(1);
  book.updatePerson({ id: 'ann', minPayout: 100000 });
  sell(book, 's1', '2026-01-10', 10000);
  book.addItem({ personId: 'ann', date: '2026-01-11', amount: 70 });
  close(book, JAN, FEB);
  assert.deepEqual([lines(book, FEB), totals(book, FEB).carry], [['release 2026-01 100'], 1070]);
  reopen(book, FEB);
  close(book, FEB);
  assert.deepEqual([lines(book, FEB), totals(book, FEB).carry], [['release 2026-01 100'], 1070]);
  reopen(book, JAN);
  hold(2);
  close(book, JAN, FEB, MAR);
  assert.deepEqual(months(JAN, 3).map((month) => lines(book, month)), [['earned 2026-01 1000', 'item 2026-01 I1 70', 'hold 2026-01 -100'], [], ['release 2026-01 100']]);
  assert.deepEqual(totals(book, MAR), { opening: 970, paid: 0, total: 1070, payable: 0, carry: 1070 });
  reopen(book, FEB);
  book.leave({ personId: 'ann', date: '2026-02-01' });
  close(book, FEB, MAR);
  assert.deepEqual([lines(book, FEB), totals(book, FEB).payable, lines(book, MAR)], [['release 2026-01 100'], 1070, []]);
  audit(book);
  stories(api, ['reopen', 'holdbacks', 'items', 'leaves']);
});

point('[4.7, 6.3, 7.4, 7.7] late facts join their own month when it is closed again, and the old statement stays', (api) => {
  const book = office(api);
  book.setLead({ personId: 'ann', from: JAN, leadId: 'bob', bps: 1000 });
  sell(book, 's1', '2026-01-10', 10000);
  close(book, JAN);
  sell(book, 's2', '2026-01-20', 5000);
  book.addRefund({ saleId: 's1', date: '2026-02-03', amount: 2000 });
  close(book, FEB);
  const before = book.statement({ personId: 'ann', month: FEB });
  assert.deepEqual([lines(book, FEB), lines(book, FEB, 'bob')], [['adjust 2026-01 300'], ['override 2026-01 ann 30']]);
  reopen(book, JAN);
  refused('STATE', () => lines(book, FEB));
  close(book, JAN, FEB);
  assert.deepEqual([lines(book, JAN), lines(book, FEB)], [['earned 2026-01 1500'], ['adjust 2026-01 -200']]);
  assert.deepEqual([lines(book, JAN, 'bob'), lines(book, FEB, 'bob')], [['override 2026-01 ann 150'], ['override 2026-01 ann -20']]);
  assert.deepEqual([lines(book, JAN, 'ann', 1), lines(book, FEB, 'ann', 1)], [['earned 2026-01 1000'], ['adjust 2026-01 300']]);
  same(book.statement({ personId: 'ann', month: FEB, version: 1 }), before);
  refused('NOT_FOUND', () => lines(book, JAN, 'ann', 3));
  same(book.overview().closings.map(({ version, status, reason }) => [version, status, reason]),
    [[1, 'reopened', 'again from 2026-01'], [1, 'reopened', 'again from 2026-01'], [2, 'closed', null], [2, 'closed', null]]);
  audit(book);
  stories(api, ['reopen', 'late', 'refunds', 'leads', 'caps']);
});

point('[1.4, 3.3, 3.4, 7.3] terms of a closed month wait for its reopening, the last day in service included', (api) => {
  const book = office(api, { rates: { USD: [2, '1'] } });
  book.leave({ personId: 'bob', date: '2026-02-10' });
  sell(book, 's1', '2026-02-05', 10000, 'ann bob');
  close(book, JAN, FEB);
  const one = { personId: 'ann', from: FEB }, changes = [
    () => book.setRate({ currency: 'USD', month: FEB, rate: '2' }), () => book.setCap({ ...one, monthly: 1, yearly: null }),
    () => book.setTarget({ personId: 'ann', month: FEB, amount: 1, bonus: 7 }), () => book.setLead({ ...one, leadId: 'bob', bps: 5 }),
    () => book.setGuarantee({ ...one, amount: 900 }), () => book.setHoldback({ ...one, bps: 1, months: 1 }),
    () => book.setPlan({ id: 'new', from: FEB, tiers: [{ upTo: null, bps: 1 }], clawbackDays: 0 }),
    () => book.setAgreement({ clientId: 'c', from: FEB, planId: 'ten', shares: [{ personId: 'ann', parts: 1 }] }),
    () => book.leave({ personId: 'bob', date: null }), () => book.leave({ personId: 'bob', date: '2026-05-01' }), () => book.leave({ personId: 'ann', date: '2026-02-28' })];
  refused('CLOSED', ...changes);
  refused('NOT_FOUND', () => book.setCap({ ...one, personId: 'nobody', monthly: 1, yearly: null }));
  book.addPerson({ id: 'new', name: 'n', start: '2026-03-05' });
  refused('CLOSED', () => book.leave({ personId: 'new', date: '2026-02-01' }));
  refused('EARLY', () => book.leave({ personId: 'new', date: '2026-03-04' }));
  reopen(book, FEB);
  changes.slice(0, -2).forEach((change) => change());
  refused('CLOSED', () => book.setGuarantee({ personId: 'ann', from: JAN, amount: 1 }));
  close(book, FEB);
  assert.deepEqual([lines(book, FEB), lines(book, FEB, 'bob')], [['earned 2026-02 1', 'guarantee 2026-02 899'], ['earned 2026-02 500']]);
  audit(book);
  stories(api, ['refusals', 'reopen', 'leaves', 'caps', 'holdbacks', 'guarantees']);
});

point('[6.11, 7.3, 8.2, 8.3, 8.4] the ledger writes each line down twice and takes back the latest month first', (api) => {
  const book = office(api, { people: ['ann'] });
  book.setHoldback({ personId: 'ann', from: JAN, bps: 1000, months: 1 });
  sell(book, 's1', '2026-01-10', 10000);
  close(book, JAN);
  pay(book, 'T1');
  book.addRefund({ saleId: 's1', date: '2026-02-02', amount: 10000 });
  book.leave({ personId: 'ann', date: '2026-02-03' });
  close(book, FEB);
  reopen(book, JAN);
  const pair = (month, version, kind, origin, ref, amount, account) => [[month, version, 'owed', kind, origin, ref, amount], [month, version, account, kind, origin, ref, -amount]];
  const first = [[JAN, 1, 'earned', JAN, null, 1000, 'expense'], [JAN, 1, 'hold', JAN, null, -100, 'held']];
  const second = [[FEB, 1, 'adjust', JAN, null, -1000, 'expense'], [FEB, 1, 'release', JAN, null, 100, 'held'], [FEB, 1, 'writeoff', FEB, null, 900, 'loss']];
  const back = ([month, version, , origin, ref, amount, account]) => [month, version, 'reversal', origin, ref, -amount, account];
  const expected = [...first, [JAN, 1, 'payment', JAN, 'T1', -900, 'cash'], ...second, ...second.map(back), ...first.map(back)].flatMap((row) => pair(...row));
  same(book.ledger().map(({ month, version, account, kind, origin, ref, amount }) => [month, version, account, kind, origin, ref, amount]), expected);
  close(book, JAN);
  same(book.ledger().slice(expected.length).map(({ seq, version, account, kind }) => [seq, version, account, kind]),
    [[23, 2, 'owed', 'earned'], [24, 2, 'expense', 'earned'], [25, 2, 'owed', 'hold'], [26, 2, 'held', 'hold']]);
  assert.deepEqual(totals(book, JAN), { opening: 0, paid: 900, total: 0, payable: 0, carry: 0 });
  audit(book);
  stories(api, ['reopen', 'pay', 'holdbacks', 'leaves', 'refunds']);
});

point('[6.8, 7.2, 8.5, 10.3] balances agree with statements, payouts and ledger at every step of a reopening', (api) => {
  const book = office(api), balance = (personId = 'ann') => { const { owed, due, carry } = book.balance({ personId }); return [owed, due, carry]; };
  book.updatePerson({ id: 'bob', minPayout: 1500 });
  for (const month of months(JAN, 2)) sell(book, month, `${month}-10`, 20000, 'ann bob');
  assert.deepEqual(balance(), [0, 0, 0]);
  close(book, JAN);
  assert.deepEqual([balance(), balance('bob')], [[1000, 1000, 0], [1000, 0, 1000]]);
  close(book, FEB);
  pay(book, 'T1', 'T3');
  assert.deepEqual([balance(), balance('bob')], [[1000, 1000, 0], [0, 0, 0]]);
  reopen(book, FEB);
  assert.deepEqual([balance(), balance('bob')], [[0, 0, 0], [-1000, 0, 1000]]);
  audit(book);
  reopen(book, JAN);
  assert.deepEqual([balance(), balance('bob')], [[-1000, 0, 0], [-2000, 0, 0]]);
  audit(book);
  close(book, JAN);
  assert.deepEqual([balance(), balance('bob'), totals(book, JAN, 'bob').carry], [[0, 0, 0], [-1000, 0, 1000], 1000]);
  same(book.payouts({ status: 'paid', month: FEB }).map(({ id, paidOn }) => [id, paidOn]), [['T3', '2026-06-01']]);
  assert.deepEqual([book.payouts({ status: 'dropped' }).length, book.ledger({ personId: 'bob', account: 'cash' }).length, book.ledger({ account: 'loss' }).length], [1, 1, 0]);
  close(book, FEB);
  assert.deepEqual([balance(), balance('bob')], [[1000, 1000, 0], [0, 0, 0]]);
  audit(book);
  stories(api, ['reopen', 'pay', 'payee', 'refunds', 'items']);
});
