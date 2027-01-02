// Sales in several currencies, the terms they are worked out by, and their refunds and corrections (chapters 2 to 5).
import assert from 'node:assert/strict';
import { audit, close, FEB, JAN, lines, MAR, APR, office, parts, point, refusal, refused, same, sell, shared, stories, totals } from './kit.js';
import { sum } from './model.js';

point('[2.3, 2.6, 4.4, 6.3] a late correction is valued at the rate of the sale\'s month, not of its own', (api) => {
  const book = office(api, { rates: { USD: [2, '0.9'] } });
  book.setRate({ currency: 'USD', month: MAR, rate: '0.5' });
  sell(book, 's1', '2026-02-10', 10000, 'ann', { currency: 'USD' });
  close(book, JAN, FEB);
  book.correctSale({ id: 's1', date: '2026-03-05', amount: 20000 });
  book.addRefund({ saleId: 's1', date: '2026-03-06', amount: 5000 });
  assert.deepEqual([FEB, MAR].map((asOf) => book.sale({ id: 's1', asOf }).home), [9000, 13500]);
  close(book, MAR);
  assert.deepEqual(lines(book, MAR), ['adjust 2026-02 450']);
  book.reopen({ month: FEB, reason: 'rate' });
  book.setRate({ currency: 'USD', month: FEB, rate: '0.8' });
  close(book, FEB, MAR);
  assert.deepEqual([lines(book, FEB), lines(book, MAR)], [['earned 2026-02 800'], ['adjust 2026-02 400']]);
  audit(book);
  stories(api, ['fx', 'refunds', 'corrections', 'late']);
});

point('[1.11, 2.4, 5.2, 5.3] the net is changed into home money as a whole, its tiers are added up, and each is rounded once', (api) => {
  const book = office(api, { plans: { ten: 1000 }, rates: { KWD: [3, '3.12345678'], JPY: [0, '0.005'] } });
  const home = (id) => book.sale({ id, asOf: JAN }).home, paid = (id) => book.sale({ id, asOf: JAN }).commission;
  sell(book, 'k', '2026-01-03', 100000000, 'ann', { currency: 'KWD' });
  assert.equal(home('k'), 31234568);
  book.addRefund({ saleId: 'k', date: '2026-01-04', amount: 1 });
  assert.equal(home('k'), 31234567);
  book.addRefund({ saleId: 'k', date: '2026-01-04', amount: 99999998 });
  assert.deepEqual([home('k'), paid('k')], [0, 0]);
  sell(book, 'j', '2026-01-03', 1001, 'ann', { currency: 'JPY' });
  assert.equal(home('j'), 501);
  book.setPlan({ id: 'steps', from: JAN, tiers: [{ upTo: 5, bps: 1000 }, { upTo: 15, bps: 500 }, { upTo: null, bps: 1000 }], clawbackDays: null });
  for (const [amount, commission] of [[4, 0], [5, 1], [15, 1], [20, 2], [25, 2]]) {
    sell(book, `t${amount}`, '2026-01-05', amount, 'bob', { planId: 'steps' });
    assert.equal(paid(`t${amount}`), commission, `tiers of ${amount}`);
  }
  close(book, JAN);
  assert.deepEqual([lines(book, JAN), lines(book, JAN, 'bob')], [['earned 2026-01 50'], ['earned 2026-01 6']]);
  audit(book);
  stories(api, ['tiers', 'fx', 'refunds']);
});

point('[2.7, 2.8, 4.5, 4.9] closing wants the rate of every foreign sale and item there is, even of those taken back', (api) => {
  const book = office(api, { people: ['ann'], rates: { USD: [2], JPY: [0], CHF: [2], NOK: [2], SEK: [2] } });
  book.updatePerson({ id: 'ann', currency: 'SEK' });
  sell(book, 'void', '2026-01-10', 5000, 'ann', { currency: 'USD' });
  book.voidSale({ id: 'void', date: '2026-01-10' });
  sell(book, 'back', '2026-01-11', 700, 'ann', { currency: 'JPY' });
  book.addRefund({ saleId: 'back', date: '2026-01-12', amount: 700 });
  book.removeItem({ ...book.addItem({ personId: 'ann', date: '2026-01-13', currency: 'CHF', amount: 90 }), date: '2026-01-13' });
  sell(book, 'next', '2026-02-01', 5000, 'ann', { currency: 'NOK' });
  sell(book, 'home', '2026-01-20', 50000);
  const lacks = (month, missing) => {
    for (const error of [refusal(() => book.preview()), refusal(() => close(book, month))]) {
      assert.equal(error.code, 'NO_RATE');
      same(error.missing, missing);
    }
  };
  lacks(JAN, ['CHF', 'JPY', 'USD'].map((currency) => ({ currency, month: JAN })));
  for (const currency of ['CHF', 'JPY', 'USD']) book.setRate({ currency, month: JAN, rate: '2' });
  lacks(JAN, [{ currency: 'SEK', month: JAN }]);
  book.setRate({ currency: 'SEK', month: JAN, rate: '0.1' });
  same(close(book, JAN).payouts.map(({ id, payAmount }) => [id, payAmount]), [['T1', 50000]]);
  book.addCurrency({ code: 'AUD', digits: 2 });
  sell(book, 'late', '2026-01-31', 5000, 'ann', { currency: 'AUD' });
  lacks(FEB, [{ currency: 'AUD', month: JAN }, { currency: 'NOK', month: FEB }]);
  audit(book);
  stories(api, ['fx', 'gaps', 'voids', 'items', 'refunds']);
});

point('[2.8, 3.2, 6.10] a rate for paying out is wanted only when something is really paid out in that currency', (api) => {
  const book = office(api, { payUnit: 100, rates: { USD: [2], CHF: [2] } });
  book.updatePerson({ id: 'ann', currency: 'USD', minPayout: 5000 });
  book.updatePerson({ id: 'bob', currency: 'CHF' });
  book.addItem({ personId: 'ann', date: '2026-01-05', amount: 4000 });
  book.addItem({ personId: 'bob', date: '2026-01-05', amount: 60 });
  assert.equal(close(book, JAN).payouts.length, 0);
  book.addItem({ personId: 'ann', date: '2026-02-05', amount: 2000 });
  const error = refusal(() => close(book, FEB));
  assert.equal(error.code, 'NO_RATE');
  same(error.missing, [{ currency: 'USD', month: FEB }]);
  book.addItem({ personId: 'bob', date: '2026-02-06', amount: 50 });
  same(refusal(() => close(book, FEB)).missing, [{ currency: 'CHF', month: FEB }, { currency: 'USD', month: FEB }]);
  book.updatePerson({ id: 'bob', currency: 'EUR' });
  book.updatePerson({ id: 'ann', currency: 'EUR' });
  same(close(book, FEB).payouts.map(({ id, currency, payAmount }) => [id, currency, payAmount]), [['T1', 'EUR', 6000], ['T2', 'EUR', 100]]);
  audit(book);
  stories(api, ['payee', 'gaps', 'items']);
});

point('[3.5, 4.2, 6.3] a sale without its own plan or shares follows the client\'s terms of its month, looked up each time', (api) => {
  const book = office(api, { plans: { ten: 1000, twenty: 2000, five: 500 } }), deal = (from, planId, text) => book.setAgreement({ clientId: 'acme', from, planId, shares: parts(text) });
  const view = (id, asOf = JAN) => [book.sale({ id, asOf }).planId, ...shared(book, id, asOf)];
  deal(JAN, 'ten', 'ann');
  for (const [id, own] of [['s1', {}], ['s2', { shares: parts('bob') }], ['s3', { planId: 'five' }]]) book.addSale({ id, date: '2026-01-10', amount: 10000, clientId: 'acme', ...own });
  assert.deepEqual([view('s1'), view('s2'), view('s3')], [['ten', 'ann 1000'], ['ten', 'bob 1000'], ['five', 'ann 500']]);
  deal(JAN, 'twenty', 'ann bob');
  assert.deepEqual([view('s1'), view('s2'), view('s3')], [['twenty', 'ann 1000', 'bob 1000'], ['twenty', 'bob 2000'], ['five', 'ann 250', 'bob 250']]);
  deal(FEB, 'five', 'bob');
  book.setPlan({ id: 'twenty', from: FEB, tiers: [{ upTo: null, bps: 1 }], clawbackDays: 0 });
  close(book, JAN);
  book.addSale({ id: 's4', date: '2026-01-31', amount: 1000, clientId: 'acme' });
  book.addSale({ id: 's5', date: '2026-02-01', amount: 1000, clientId: 'acme' });
  refused('CLOSED', () => deal(JAN, 'ten', 'ann'));
  close(book, FEB);
  assert.deepEqual([lines(book, JAN), lines(book, JAN, 'bob')], [['earned 2026-01 1250'], ['earned 2026-01 3250']]);
  assert.deepEqual([lines(book, FEB), lines(book, FEB, 'bob')], [['adjust 2026-01 100'], ['earned 2026-02 50', 'adjust 2026-01 100']]);
  audit(book);
  stories(api, ['split', 'clients', 'late']);
});

point('[4.4, 4.6, 4.10, 6.3] corrections count by their dates, field by field, whatever the order they were recorded in', (api) => {
  const book = office(api, { plans: { ten: 1000, twenty: 2000 } });
  sell(book, 's1', '2026-01-10', 10000);
  book.correctSale({ id: 's1', date: '2026-02-20', amount: 30000 });
  book.correctSale({ id: 's1', date: '2026-02-10', amount: 20000, shares: parts('bob') });
  book.correctSale({ id: 's1', date: '2026-03-10', planId: 'twenty' });
  book.correctSale({ id: 's1', date: '2026-02-20', shares: parts('ann bob:2') });
  const view = (asOf) => { const { amount, planId } = book.sale({ id: 's1', asOf }); return [amount, planId, ...shared(book, 's1', asOf)]; };
  assert.deepEqual(view(JAN), [10000, 'ten', 'ann 1000']);
  assert.deepEqual(view(FEB), [30000, 'ten', 'ann 1000', 'bob 2000']);
  assert.deepEqual(view(MAR), [30000, 'twenty', 'ann 2000', 'bob 4000']);
  close(book, JAN, FEB, MAR);
  assert.deepEqual([JAN, FEB, MAR].map((month) => lines(book, month)), [['earned 2026-01 1000'], [], ['adjust 2026-01 1000']]);
  assert.deepEqual([JAN, FEB, MAR].map((month) => lines(book, month, 'bob')), [[], ['adjust 2026-01 2000'], ['adjust 2026-01 2000']]);
  audit(book);
  stories(api, ['split', 'corrections', 'clients', 'late']);
});

point('[4.4, 5.1, 6.3] a corrected plan brings its own clawback days, also for refunds that came before', (api) => {
  const book = office(api), plan = (id, clawbackDays) => book.setPlan({ id, from: JAN, tiers: [{ upTo: null, bps: 1000 }], clawbackDays });
  plan('short', 10);
  plan('long', 40);
  for (const [id, planId] of [['up', 'short'], ['down', 'long']]) sell(book, id, '2026-01-05', 10000, id === 'up' ? 'ann' : 'bob', { planId });
  for (const saleId of ['up', 'down']) book.addRefund({ saleId, date: '2026-02-01', amount: 4000 });
  book.correctSale({ id: 'up', date: '2026-03-20', planId: 'long' });
  book.correctSale({ id: 'down', date: '2026-03-20', planId: 'short' });
  const net = (id) => [JAN, FEB, MAR].map((asOf) => book.sale({ id, asOf })).map((sale) => [sale.refunded, sale.net]);
  assert.deepEqual(net('up'), [[0, 10000], [4000, 10000], [4000, 6000]]);
  assert.deepEqual(net('down'), [[0, 10000], [4000, 6000], [4000, 10000]]);
  close(book, JAN, FEB, MAR);
  assert.deepEqual([lines(book, FEB), lines(book, MAR)], [[], ['adjust 2026-01 -400']]);
  assert.deepEqual([lines(book, FEB, 'bob'), lines(book, MAR, 'bob')], [['adjust 2026-01 -400'], ['adjust 2026-01 400']]);
  audit(book);
  stories(api, ['clawback', 'corrections', 'refunds']);
});

point('[1.3, 1.4, 1.5, 4.5, 4.6] refunds may at no moment exceed the amount of that moment, and a refusal uses no number', (api) => {
  const book = office(api), refund = (saleId, date, amount) => book.addRefund({ saleId, date, amount }).id, amend = (date, amount) => book.correctSale({ id: 's1', date, amount });
  sell(book, 's1', '2026-01-10', 10000);
  assert.equal(refund('s1', '2026-02-10', 8000), 'R1');
  refused('EXCEEDS', () => amend('2026-02-05', 5000), () => amend('2026-02-20', 7999), () => refund('s1', '2026-01-10', 2001));
  amend('2026-02-01', 9000);
  refused('EXCEEDS', () => refund('s1', '2026-02-20', 1001));
  amend('2026-03-01', 20000);
  refused('EXCEEDS', () => refund('s1', '2026-02-28', 1001));
  assert.equal(refund('s1', '2026-03-01', 12000), 'R2');
  sell(book, 's2', '2026-01-10', 500);
  book.correctSale({ id: 's2', date: '2026-01-10', amount: 400 });
  refused('EXCEEDS', () => refund('s2', '2026-01-10', 401));
  refused('EARLY', () => refund('s2', '2026-01-09', 401));
  assert.equal(refund('s2', '2026-01-10', 400), 'R3');
  book.voidSale({ id: 's1', date: '2026-01-10' });
  refused('STATE', () => refund('s1', '2026-01-09', 1), () => amend('2026-01-09', 1), () => book.voidSale({ id: 's1', date: '2026-01-09' }));
  refused('NOT_FOUND', () => book.correctSale({ id: 's1', date: '2026-01-09', shares: parts('nobody') }));
  close(book, JAN);
  assert.deepEqual(lines(book, JAN), []);
  audit(book);
  stories(api, ['refusals', 'refunds', 'corrections', 'voids']);
});

point('[4.7, 4.10, 5.1, 6.3] a refund counts from its own month, and only within the clawback days of the plan of the sale\'s month', (api) => {
  const book = office(api), plan = (from, clawbackDays) => book.setPlan({ id: 'win', from, tiers: [{ upTo: null, bps: 1000 }], clawbackDays });
  plan(JAN, 30);
  plan(FEB, 60);
  for (const [id, date, who] of [['in', '2026-01-31', 'ann'], ['out', '2026-01-31', 'bob'], ['feb', '2026-02-01', 'bob']]) sell(book, id, date, 10000, who, { planId: 'win' });
  book.addRefund({ saleId: 'in', date: '2026-03-02', amount: 3000 });
  book.addRefund({ saleId: 'out', date: '2026-03-03', amount: 3000 });
  book.addRefund({ saleId: 'feb', date: '2026-04-02', amount: 2000 });
  book.addRefund({ saleId: 'feb', date: '2026-04-03', amount: 1000 });
  assert.deepEqual([FEB, MAR].map((asOf) => book.sale({ id: 'in', asOf })).map(({ refunded, net }) => [refunded, net]), [[0, 10000], [3000, 7000]]);
  assert.deepEqual([book.sale({ id: 'out', asOf: MAR }).net, book.sale({ id: 'feb', asOf: APR }).net, book.sale({ id: 'feb', asOf: APR }).refunded], [10000, 8000, 3000]);
  close(book, JAN, FEB, MAR, APR);
  assert.deepEqual([JAN, FEB, MAR, APR].map((month) => lines(book, month)), [['earned 2026-01 1000'], [], ['adjust 2026-01 -300'], []]);
  assert.deepEqual([JAN, FEB, MAR, APR].map((month) => lines(book, month, 'bob')), [['earned 2026-01 1000'], ['earned 2026-02 1000'], [], ['adjust 2026-02 -200']]);
  audit(book);
  stories(api, ['clawback', 'refunds', 'late']);
});

point('[3.3, 5.4, 5.5] whoever is not in service on the day of the sale is left out, and the others share it all', (api) => {
  const book = office(api, { plans: { ten: 1000 } });
  book.addPerson({ id: 'cid', name: 'c', start: '2026-01-10' });
  book.leave({ personId: 'ann', date: '2026-01-15' });
  for (const day of ['09', '10', '15', '16']) sell(book, `d${day}`, `2026-01-${day}`, 1000, 'cid ann:2 bob');
  const all = () => ['d09', 'd10', 'd15', 'd16'].map((id) => shared(book, id, JAN).join(', '));
  assert.deepEqual(all(), ['ann 67, bob 33', 'cid 25, ann 50, bob 25', 'cid 25, ann 50, bob 25', 'cid 50, bob 50']);
  sell(book, 'none', '2026-01-09', 1000, 'cid:3');
  assert.deepEqual([book.sale({ id: 'none', asOf: JAN }).commission, shared(book, 'none', JAN)], [100, []]);
  book.leave({ personId: 'ann', date: null });
  assert.equal(all()[3], 'cid 25, ann 50, bob 25');
  book.leave({ personId: 'ann', date: '2026-02-03' });
  close(book, JAN);
  assert.deepEqual(['ann', 'bob', 'cid'].map((id) => totals(book, JAN, id).total), [217, 108, 75]);
  sell(book, 'feb', '2026-02-03', 1000, 'ann bob');
  sell(book, 'feb4', '2026-02-04', 1000, 'ann bob');
  close(book, FEB);
  assert.deepEqual([lines(book, FEB), lines(book, FEB, 'bob')], [['earned 2026-02 50'], ['earned 2026-02 150']]);
  audit(book);
  stories(api, ['split', 'leaves', 'starts', 'late']);
});

point('[1.11, 4.4, 5.5, 10.1] left-over units go one each to the largest remainders, then by the order of the shares in force', (api) => {
  const book = office(api, { people: ['ann', 'bob', 'cid'], digits: 3, plans: { all: 10000 }, rates: { YEN: [0, '9999.99999999'] } });
  const put = (id, amount, text, more) => sell(book, id, '2026-01-10', amount, text, { planId: 'all', ...more });
  put('thirds', 100, 'bob ann cid');
  assert.deepEqual(shared(book, 'thirds', JAN), ['bob 34', 'ann 33', 'cid 33']);
  book.correctSale({ id: 'thirds', date: '2026-02-01', amount: 101, shares: parts('cid ann bob') });
  assert.deepEqual([shared(book, 'thirds', JAN)[0], ...shared(book, 'thirds', FEB)], ['bob 34', 'cid 34', 'ann 34', 'bob 33']);
  put('rest', 10, 'ann:3 bob:3 cid:1');
  assert.deepEqual(shared(book, 'rest', JAN), ['ann 4', 'bob 4', 'cid 2']);
  put('one', 1, 'ann bob:2 cid:2');
  assert.deepEqual(shared(book, 'one', JAN), ['ann 0', 'bob 1', 'cid 0']);
  put('huge', 100000000, 'ann:9999 bob:10000 cid:9998', { currency: 'YEN' });
  const { commission, shares } = book.sale({ id: 'huge', asOf: JAN }), exact = [9999n, 10000n, 9998n].map((count) => 999999999999000n * count);
  assert.equal(commission, 999999999999000);
  const floors = exact.map((share) => Number(share / 29997n)), extra = shares.map(({ amount }, index) => amount - floors[index]);
  const last = Math.max(...exact.map((share) => Number(share % 29997n)));
  assert.ok(extra.every((unit) => unit === 0 || unit === 1) && sum(extra) === commission - sum(floors), 'whole units');
  assert.equal(extra[exact.findIndex((share) => Number(share % 29997n) === last)], sum(extra) ? 1 : 0);
  close(book, JAN);
  assert.equal(sum(['ann', 'bob', 'cid'].map((id) => totals(book, JAN, id).total)), 999999999999111);
  audit(book);
  stories(api, ['split', 'tiers', 'fx', 'corrections']);
});
