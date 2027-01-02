// What one month is worth to one person, and how later facts change it (chapters 3, 5 and 6).
import assert from 'node:assert/strict';
import { audit, close, FEB, JAN, lines, MAR, APR, months, office, point, sell, stories, totals } from './kit.js';

const allowed = (book, personId, month, asOf = month) => book.earnings({ personId, month, asOf }).allowed;

point('[3.9, 5.6, 5.7] the bonus comes at exactly the target, goes under the monthly cap, and goes again with a refund', (api) => {
  const book = office(api);
  book.setTarget({ personId: 'ann', month: JAN, amount: 1000, bonus: 300 });
  book.setTarget({ personId: 'bob', month: JAN, amount: 1001, bonus: 300 });
  book.setCap({ personId: 'ann', from: JAN, monthly: 1200, yearly: null });
  for (const [id, who] of [['a', 'ann'], ['b', 'bob']]) {
    sell(book, `${id}1`, '2026-01-10', 10000, who);
    sell(book, `${id}2`, '2026-02-10', 10000, who);
  }
  const view = (personId, month, asOf) => { const { gross, bonus, allowed: most } = book.earnings({ personId, month, asOf }); return [gross, bonus, most]; };
  assert.deepEqual([view('ann', JAN, JAN), view('bob', JAN, JAN), view('ann', FEB, FEB)], [[1000, 300, 1200], [1000, 0, 1000], [1000, 0, 1000]]);
  close(book, JAN);
  book.addRefund({ saleId: 'a1', date: '2026-02-11', amount: 10 });
  book.correctSale({ id: 'b1', date: '2026-02-11', amount: 10010 });
  assert.deepEqual([view('ann', JAN, FEB), view('bob', JAN, FEB)], [[999, 0, 999], [1001, 300, 1301]]);
  close(book, FEB);
  assert.deepEqual([lines(book, FEB), lines(book, FEB, 'bob')], [['earned 2026-02 1000', 'adjust 2026-01 -201'], ['earned 2026-02 1000', 'adjust 2026-01 301']]);
  audit(book);
  stories(api, ['targets', 'caps', 'refunds']);
});

point('[4.7, 5.7, 6.3] a refund in an early month gives room under the yearly cap to the later ones', (api) => {
  const book = office(api, { firstMonth: '2025-12' });
  book.setCap({ personId: 'ann', from: '2025-12', monthly: null, yearly: 1500 });
  for (const [index, month] of months('2025-12', 4).entries()) sell(book, `s${index}`, `${month}-05`, 10000);
  close(book, ...months('2025-12', 4));
  assert.deepEqual(months('2025-12', 4).map((month) => lines(book, month)), [['earned 2025-12 1000'], ['earned 2026-01 1000'], ['earned 2026-02 500'], []]);
  book.addRefund({ saleId: 's1', date: '2026-02-20', amount: 7000 });
  close(book, APR);
  assert.deepEqual(lines(book, APR), ['adjust 2026-01 -700', 'adjust 2026-02 500', 'adjust 2026-03 200']);
  book.setCap({ personId: 'ann', from: '2026-05', monthly: null, yearly: 1400 });
  sell(book, 's5', '2026-05-05', 10000);
  assert.equal(allowed(book, 'ann', '2026-05'), 0);
  close(book, '2026-05');
  assert.deepEqual(lines(book, '2026-05'), []);
  audit(book);
  stories(api, ['yearly', 'refunds', 'year', 'late']);
});

point('[3.5, 5.10, 6.3, 6.4] an old month is worked out again by its own terms, from the facts known by now', (api) => {
  const book = office(api), ann = 'ann';
  book.setCap({ personId: ann, from: JAN, monthly: 500, yearly: null });
  book.setCap({ personId: ann, from: FEB, monthly: null, yearly: null });
  book.setLead({ personId: ann, from: JAN, leadId: 'bob', bps: 1000 });
  book.setLead({ personId: ann, from: FEB, leadId: 'bob', bps: 2000 });
  book.setLead({ personId: ann, from: MAR, leadId: null, bps: 0 });
  sell(book, 's1', '2026-01-10', 10000);
  close(book, JAN);
  sell(book, 's2', '2026-01-20', 10000);
  sell(book, 's3', '2026-02-10', 10000);
  close(book, FEB);
  assert.deepEqual([lines(book, FEB), lines(book, FEB, 'bob')], [['earned 2026-02 1000'], ['override 2026-02 ann 200']]);
  book.voidSale({ id: 's1', date: '2026-03-01' });
  book.correctSale({ id: 's2', date: '2026-03-02', amount: 4000 });
  book.addRefund({ saleId: 's3', date: '2026-03-03', amount: 5000 });
  sell(book, 's4', '2026-03-04', 9000);
  close(book, MAR);
  assert.deepEqual(lines(book, MAR), ['earned 2026-03 900', 'adjust 2026-01 -100', 'adjust 2026-02 -500']);
  assert.deepEqual(lines(book, MAR, 'bob'), ['override 2026-01 ann -10', 'override 2026-02 ann -100']);
  audit(book);
  stories(api, ['caps', 'leads', 'refunds', 'corrections', 'late']);
});

point('[3.3, 3.10, 5.8, 6.4] a lead gets a share of each one\'s allowed, rounded apart, if in service on the last day', (api) => {
  const book = office(api, { people: ['ann', 'bob', 'eva', 'dan'] }), lead = (personId, leadId, bps) => book.setLead({ personId, from: JAN, leadId, bps });
  lead('ann', 'eva', 1000);
  lead('bob', 'eva', 1000);
  lead('eva', 'ann', 5000);
  lead('dan', 'bob', 10000);
  sell(book, 's1', '2026-01-10', 100, 'ann bob');
  sell(book, 's2', '2026-02-10', 100, 'ann bob');
  sell(book, 's3', '2026-02-10', 5000, 'dan');
  book.setCap({ personId: 'dan', from: FEB, monthly: 120, yearly: null });
  book.leave({ personId: 'bob', date: '2026-02-27' });
  book.leave({ personId: 'eva', date: '2026-02-28' });
  close(book, JAN, FEB);
  assert.deepEqual(lines(book, JAN, 'eva'), ['override 2026-01 ann 1', 'override 2026-01 bob 1']);
  assert.deepEqual([lines(book, JAN), lines(book, FEB, 'eva')], [['earned 2026-01 5'], ['override 2026-02 ann 1', 'override 2026-02 bob 1']]);
  assert.deepEqual([lines(book, FEB, 'bob'), lines(book, FEB, 'dan')], [['earned 2026-02 5'], ['earned 2026-02 120']]);
  sell(book, 's4', '2026-01-11', 110, 'ann');
  sell(book, 's5', '2026-03-11', 1000, 'ann');
  close(book, MAR);
  assert.deepEqual(lines(book, MAR, 'eva'), ['override 2026-01 ann 1']);
  audit(book);
  stories(api, ['split', 'leads', 'leaves', 'caps', 'refunds']);
});

point('[3.3, 5.9, 6.4] the guarantee shrinks with the days in service, counts what a lead gets, and follows late facts', (api) => {
  const book = office(api);
  for (const [id, start] of [['new', '2026-01-17'], ['off', '2025-01-01']]) {
    book.addPerson({ id, name: id, start });
    book.setGuarantee({ personId: id, from: JAN, amount: 3000 });
  }
  book.setGuarantee({ personId: 'bob', from: JAN, amount: 1500 });
  book.setLead({ personId: 'ann', from: JAN, leadId: 'bob', bps: 1000 });
  book.leave({ personId: 'off', date: '2026-02-10' });
  sell(book, 's1', '2026-01-10', 50000, 'ann:4 bob');
  sell(book, 's2', '2026-02-11', 50000, 'ann bob');
  close(book, JAN, FEB, MAR);
  assert.deepEqual([JAN, FEB, MAR].map((month) => lines(book, month, 'new')), [['guarantee 2026-01 1452'], ['guarantee 2026-02 3000'], ['guarantee 2026-03 3000']]);
  assert.deepEqual([JAN, FEB, MAR].map((month) => lines(book, month, 'off')), [['guarantee 2026-01 3000'], ['guarantee 2026-02 1071'], []]);
  assert.deepEqual(lines(book, JAN, 'bob'), ['earned 2026-01 1000', 'override 2026-01 ann 400', 'guarantee 2026-01 100']);
  book.voidSale({ id: 's1', date: '2026-04-01' });
  book.addRefund({ saleId: 's2', date: '2026-04-01', amount: 30000 });
  close(book, APR);
  assert.deepEqual(lines(book, APR, 'bob'), ['adjust 2026-01 -1000', 'adjust 2026-02 -1500', 'override 2026-01 ann -400', 'override 2026-02 ann -150',
    'guarantee 2026-01 1400', 'guarantee 2026-02 400', 'guarantee 2026-04 1500']);
  audit(book);
  stories(api, ['guarantees', 'leads', 'starts', 'leaves', 'refunds']);
});

point('[4.8, 5.6, 5.9, 6.6] an item is no commission: no cap, target, lead, guarantee or holdback looks at it', (api) => {
  const book = office(api, { people: ['ann', 'bob', 'gone'] });
  book.leave({ personId: 'gone', date: '2026-01-05' });
  book.setCap({ personId: 'ann', from: JAN, monthly: 700, yearly: 900 });
  book.setTarget({ personId: 'ann', month: JAN, amount: 501, bonus: 5000 });
  book.setLead({ personId: 'ann', from: JAN, leadId: 'bob', bps: 1000 });
  book.setGuarantee({ personId: 'ann', from: JAN, amount: 800 });
  book.setHoldback({ personId: 'ann', from: JAN, bps: 1000, months: 1 });
  sell(book, 's1', '2026-01-10', 5000);
  for (const personId of ['ann', 'gone']) book.addItem({ personId, date: '2026-01-11', amount: 20000 });
  close(book, JAN);
  assert.deepEqual(lines(book, JAN), ['earned 2026-01 500', 'guarantee 2026-01 300', 'item 2026-01 I1 20000', 'hold 2026-01 -50']);
  assert.deepEqual([lines(book, JAN, 'bob'), lines(book, JAN, 'gone')], [['override 2026-01 ann 50'], ['item 2026-01 I2 20000']]);
  book.addItem({ personId: 'ann', date: '2026-02-11', amount: -30000 });
  close(book, FEB);
  assert.deepEqual(lines(book, FEB), ['guarantee 2026-02 800', 'item 2026-02 I3 -30000', 'release 2026-01 50']);
  assert.equal(totals(book, FEB).carry, -29150);
  audit(book);
  stories(api, ['items', 'caps', 'targets', 'guarantees', 'holdbacks']);
});

point('[2.6, 4.9, 6.5] an item taken back leaves again under its own month, at the rate it came in with', (api) => {
  const book = office(api, { rates: { USD: [2, '0.9'] } }), item = (date, amount = 1005) => book.addItem({ personId: 'ann', date, currency: 'USD', amount }).id;
  const [first, second, third, fourth] = ['2026-01-31', '2026-01-15', '2026-01-20', '2026-02-10'].map((date) => item(date));
  book.setRate({ currency: 'USD', month: FEB, rate: '0.5' });
  book.removeItem({ id: third, date: '2026-01-31' });
  book.removeItem({ id: second, date: '2026-03-01' });
  close(book, JAN);
  assert.deepEqual(lines(book, JAN), ['item 2026-01 I1 905', 'item 2026-01 I2 905']);
  book.removeItem({ id: first, date: '2026-01-31' });
  item('2026-01-02', -1005);
  close(book, FEB);
  assert.deepEqual(lines(book, FEB), ['item 2026-01 I1 -905', 'item 2026-01 I5 -905', `item 2026-02 ${fourth} 503`]);
  close(book, MAR);
  assert.deepEqual([lines(book, MAR), totals(book, MAR).carry], [['item 2026-01 I2 -905'], -905 - 1307]);
  audit(book);
  stories(api, ['items', 'fx', 'reopen']);
});
