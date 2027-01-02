// Adds the books up a second way: seeded offices, and every sum worked out again from the facts alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBook, loadBook } from '../src/index.js';

const MONTHS = ['2026-10', '2026-11', '2026-12', '2027-01', '2027-02'], DAYS = { '2026-10': 31, '2026-11': 30, '2026-12': 31, '2027-01': 31, '2027-02': 28 };
const PEOPLE = { ann: ['2026-01-01', null], bob: ['2026-11-11', null], cid: ['2026-01-01', '2026-12-20'] };
const PLANS = { slow: [[0, 1250], [30000, 800], [90000, 333]], fast: [[0, 975]] }, WINDOW = { slow: 40, fast: null };
const CAPS = { ann: { monthly: 9000, yearly: 15000 }, bob: { monthly: null, yearly: 12000 }, cid: { monthly: 7000, yearly: null } };
const LEADS = { ann: ['bob', 1500], bob: ['cid', 700] }, GUARANTEE = { ann: 0, bob: 3100, cid: 2000 };
const TARGET = { person: 'ann', month: '2026-11', amount: 5000, bonus: 777 };
const RATES = { EUR: ['1', 2], JPY: ['0.0061', 0], KWD: ['2.9173', 3] };
const total = (rows) => rows.reduce((sum, { amount }) => sum + amount, 0);

function random(seed) {
  let state = seed;
  return (count) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * count);
  };
}

function nearest(top, bottom) {
  const size = top < 0n ? -top : top, down = size / bottom, value = Number(2n * (size % bottom) >= bottom ? down + 1n : down);
  return top < 0n ? -value : value;
}

function inEuro(amount, currency) {
  const [rate, digits] = RATES[currency], decimals = (rate.split('.')[1] ?? '').length;
  return nearest(BigInt(amount) * BigInt(rate.replace('.', '')) * 100n, 10n ** BigInt(decimals + digits));
}

function sharesOf(sale, asOf) {
  const seen = sale.events.filter(({ date }) => date.slice(0, 7) <= asOf);
  if (seen.some(({ type }) => type === 'void')) return {};
  const now = { amount: sale.amount, planId: sale.planId, shares: sale.shares };
  for (const day of [...new Set(seen.map(({ date }) => date))].sort()) {
    for (const { type, change } of seen) if (type === 'correct' && change.date === day) Object.assign(now, change);
  }
  const age = (date) => (Date.parse(date) - Date.parse(sale.date)) / 864e5;
  const back = total(seen.filter(({ type, date }) => type === 'refund' && age(date) <= (WINDOW[now.planId] ?? 1e9)));
  const home = inEuro(now.amount - back, sale.currency);
  let raw = 0;
  PLANS[now.planId].forEach(([from, bps], index, tiers) => {
    raw += Math.max(0, home - from) * (bps - (index ? tiers[index - 1][1] : 0));
  });
  const commission = nearest(BigInt(raw), 10000n);
  const here = now.shares.filter(({ personId: id }) => PEOPLE[id][0] <= sale.date && sale.date <= (PEOPLE[id][1] ?? '9'));
  const parts = here.reduce((sum, share) => sum + share.parts, 0), got = {};
  for (const { personId, parts: own } of here) got[personId] = Math.floor((commission * own) / parts);
  const rest = commission - Object.values(got).reduce((sum, value) => sum + value, 0);
  [...here].sort((a, b) => ((commission * b.parts) % parts) - ((commission * a.parts) % parts)).slice(0, rest).forEach(({ personId }) => { got[personId] += 1; });
  return got;
}

// What one person's months up to `asOf` come to, by kind of line.
function worth(sales, id, asOf) {
  const months = MONTHS.filter((month) => month <= asOf), sums = { earned: 0, override: 0, guarantee: 0 };
  const allowed = (who, month) => {
    let gross = 0;
    for (const sale of sales) if (sale.date.startsWith(month)) gross += sharesOf(sale, asOf)[who] ?? 0;
    if (who === TARGET.person && month === TARGET.month && gross >= TARGET.amount) gross += TARGET.bonus;
    const before = MONTHS.filter((other) => other < month && other.slice(0, 4) === month.slice(0, 4)).reduce((sum, other) => sum + allowed(who, other), 0);
    return Math.min(gross, CAPS[who].monthly ?? gross, Math.max(0, (CAPS[who].yearly ?? Infinity) - before));
  };
  for (const month of months) {
    const last = `${month}-${DAYS[month]}`, [start, end] = PEOPLE[id];
    const own = allowed(id, month), leads = start <= last && last <= (end ?? '9');
    const extra = Object.entries(LEADS).filter(([, [lead]]) => lead === id && leads)
      .reduce((sum, [who, [, bps]]) => sum + nearest(BigInt(allowed(who, month) * bps), 10000n), 0);
    let days = 0;
    for (let day = 1; day <= DAYS[month]; day += 1) {
      const date = `${month}-${String(day).padStart(2, '0')}`;
      if (start <= date && date <= (end ?? '9')) days += 1;
    }
    sums.earned += own;
    sums.override += extra;
    sums.guarantee += Math.max(0, nearest(BigInt(GUARANTEE[id] * days), BigInt(DAYS[month])) - own - extra);
  }
  return sums;
}

function openOffice() {
  const book = createBook({ home: 'EUR', digits: 2, firstMonth: MONTHS[0], payUnit: 5 }), from = MONTHS[0];
  for (const [currency, [rate, digits]] of Object.entries(RATES).slice(1)) {
    book.addCurrency({ code: currency, digits });
    book.setRate({ currency, month: from, rate });
  }
  for (const [id, tiers] of Object.entries(PLANS)) {
    book.setPlan({ id, from, clawbackDays: WINDOW[id], tiers: tiers.map(([, bps], index) => ({ upTo: tiers[index + 1]?.[0] ?? null, bps })) });
  }
  for (const [id, [start, end]] of Object.entries(PEOPLE)) {
    book.addPerson({ id, name: id, start, minPayout: 1500, currency: id === 'bob' ? 'JPY' : 'EUR' });
    if (end) book.leave({ personId: id, date: end });
    book.setCap({ personId: id, from, ...CAPS[id] });
    book.setGuarantee({ personId: id, from, amount: GUARANTEE[id] });
    book.setHoldback({ personId: id, from, bps: 1000, months: 2 });
  }
  for (const [personId, [leadId, bps]] of Object.entries(LEADS)) book.setLead({ personId, from, leadId, bps });
  book.setTarget({ personId: TARGET.person, month: TARGET.month, amount: TARGET.amount, bonus: TARGET.bonus });
  return book;
}

// Makes one random change in the book and in the plain lists beside it.
function act(book, pick, { sales, items }) {
  const date = `${MONTHS[pick(5)]}-${String(pick(28) + 1).padStart(2, '0')}`, planId = ['slow', 'fast'][pick(2)], amount = pick(200000) + 1;
  const shares = Object.keys(PEOPLE).map((personId) => ({ personId, parts: pick(9) + 1 })).slice(pick(3)), sale = sales[pick(sales.length || 1)];
  const note = (type, change) => sale.events.push({ type, date, amount: change.amount, change });
  const doing = pick(12);
  if (doing < 4 || !sale) {
    const added = { id: `s${sales.length + 1}`, date, amount, currency: Object.keys(RATES)[pick(3)], planId, shares };
    book.addSale(added);
    sales.push({ ...added, events: [] });
  } else if (doing < 7) {
    const part = pick(sale.amount) + 1;
    book.addRefund({ saleId: sale.id, date, amount: part });
    note('refund', { amount: part });
  } else if (doing < 9) {
    const change = { date, ...[{ amount }, { planId }, { shares }][pick(3)] };
    book.correctSale({ id: sale.id, ...change });
    note('correct', change);
  } else if (doing === 9) {
    if (pick(3) === 0) book.voidSale({ id: sale.id, date }), note('void', {});
  } else {
    const item = { personId: ['ann', 'bob', 'cid'][pick(3)], date, amount: amount % 2 ? amount % 5000 : -(amount % 5000) - 1, currency: 'KWD' };
    book.addItem(item);
    items.push(item);
  }
}

function checkSums(book, { sales, items }, asOf) {
  assert.equal(total(book.ledger()), 0);
  const open = new Set(MONTHS.filter((month) => month > asOf));
  for (const personId of Object.keys(PEOPLE)) {
    const statements = MONTHS.filter((month) => month <= asOf).map((month) => book.statement({ personId, month })), lines = statements.flatMap((each) => each.lines);
    const of = (...kinds) => total(lines.filter(({ kind }) => kinds.includes(kind)));
    const due = items.filter((item) => item.personId === personId && item.date.slice(0, 7) <= asOf).reduce((sum, item) => sum + inEuro(item.amount, item.currency), 0);
    assert.deepEqual({ earned: of('earned', 'adjust'), override: of('override'), guarantee: of('guarantee'), item: of('item') }, { ...worth(sales, personId, asOf), item: due });
    assert.equal(total(book.ledger({ personId, account: 'held' })) + of('hold', 'release'), 0);
    const payouts = book.payouts({ personId }), { owed, due: waiting, carry } = book.balance({ personId });
    assert.equal(waiting, total(payouts.filter(({ status }) => status === 'due')));
    assert.equal(owed, carry + waiting - total(payouts.filter(({ status, month }) => status === 'paid' && open.has(month))));
    assert.equal(owed, total(lines) - total(payouts.filter(({ status }) => status === 'paid')));
    assert.equal(carry, statements.at(-1).carry);
  }
}

test('every seeded office adds up the second way too', () => {
  for (let seed = 1; seed <= 60; seed += 1) {
    const pick = random(seed), book = openOffice(), facts = { sales: [], items: [] };
    for (let step = 0, closed = 0; step < 90; step += 1) {
      try {
        act(book, pick, facts);
      } catch (error) {
        if (!['EARLY', 'EXCEEDS', 'STATE'].includes(error.code)) throw error;
      }
      const waiting = book.payouts({ status: 'due' });
      if (waiting.length && pick(6) === 0) book.markPaid({ id: waiting[pick(waiting.length)].id, date: '2027-03-01' });
      if (step % 9 === 8 && closed < MONTHS.length) {
        book.close({ month: MONTHS[closed] });
        checkSums(book, facts, MONTHS[closed]);
        closed += 1;
      } else if (closed > 0 && pick(25) === 0) {
        closed = pick(closed);
        book.reopen({ month: MONTHS[closed], reason: 'again' });
      }
    }
    assert.equal(loadBook(book.exportBook()).exportBook(), book.exportBook());
  }
});
