// What the points share: one test per point, a small office, short texts for lines, and the ledger sum checked from outside.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { addMonths, sum } from './model.js';
import { isWrite, story } from './story.js';

export const JAN = '2026-01', FEB = '2026-02', MAR = '2026-03', APR = '2026-04';
const SEED = Number(process.env.SPLITBOOK_SEED ?? process.env.BENCH_SEED ?? randomInt(2 ** 31));
const STORIES = Number(process.env.SPLITBOOK_STORIES ?? 12);

// Results are compared as the JSON a caller would save.
export const plain = (value) => JSON.parse(JSON.stringify(value));
export const same = (actual, expected, message) => assert.deepEqual(plain(actual), plain(expected), message);

export function refusal(work) {
  try {
    work();
  } catch (error) {
    if (typeof error.code !== 'string') throw error;
    return error;
  }
  return assert.fail('the call should have been refused');
}
export const refused = (code, ...works) => works.forEach((work) => assert.equal(refusal(work).code, code, String(work)));

// A point imports its module itself, so a missing module costs only the points that need it.
export function point(title, run, module = '../src/book.js') {
  test(title, { timeout: 60_000 }, async (t) => {
    const api = await import(module), seed = (SEED + [...title].reduce((hash, letter) => (hash * 31 + letter.charCodeAt(0)) >>> 0, 7)) >>> 0;
    t.diagnostic(`SPLITBOOK_SEED=${SEED}`);
    await run({ ...api, t, seed });
  });
}

// 'ann:2 bob' is ann with 2 parts and bob with 1.
export const parts = (text) => text.split(' ').map((one) => one.split(':')).map(([personId, count = 1]) => ({ personId, parts: Number(count) }));

// People from 2025 on and plans named after their per cent, from the first month.
export function office({ createBook }, { people = ['ann', 'bob'], plans = { ten: 1000 }, rates = {}, ...options } = {}) {
  const book = createBook({ home: 'EUR', digits: 2, firstMonth: JAN, ...options }), from = options.firstMonth ?? JAN;
  for (const id of people) book.addPerson({ id, name: id, start: '2025-01-01' });
  for (const [id, bps] of Object.entries(plans)) book.setPlan({ id, from, tiers: [{ upTo: null, bps }], clawbackDays: null });
  for (const [code, [digits, rate]] of Object.entries(rates)) {
    book.addCurrency({ code, digits });
    if (rate) book.setRate({ currency: code, month: from, rate });
  }
  return book;
}

export const sell = (book, id, date, amount, shares = 'ann', more = {}) => book.addSale({ id, date, amount, planId: 'ten', shares: parts(shares), ...more });
export const close = (book, ...months) => months.map((month) => book.close({ month })).at(-1);
export const lines = (book, month, personId = 'ann', version = undefined) => book.statement({ personId, month, version }).lines
  .map(({ kind, origin, ref, amount }) => [kind, origin, ...(ref === null ? [] : [ref]), amount].join(' '));
export const totals = (book, month, personId = 'ann') => {
  const { opening, paid, total, payable, carry } = book.statement({ personId, month });
  return { opening, paid, total, payable, carry };
};
export const shared = (book, id, asOf) => book.sale({ id, asOf }).shares.map(({ personId, amount }) => `${personId} ${amount}`);

// Rules 8.1 to 8.5 and 6.8 added up from what the book answers, without working out any commission.
export function audit(book) {
  const rows = book.ledger(), { firstOpen, closings } = book.overview(), payouts = book.payouts();
  const total = (list) => sum(list.map(({ amount }) => amount)), people = [...new Set([...rows, ...payouts].map(({ personId }) => personId))];
  assert.deepEqual(rows.map(({ seq }) => seq), rows.map((_, index) => index + 1), 'seq runs from 1');
  rows.forEach((row, index) => {
    if (index % 2) assert.deepEqual([rows[index - 1].account, rows[index - 1].amount, rows[index - 1].personId], ['owed', -row.amount, row.personId], 'a pair');
  });
  for (const personId of people) {
    const mine = payouts.filter((one) => one.personId === personId), own = rows.filter((row) => row.personId === personId);
    const standing = closings.filter(({ status }) => status === 'closed').flatMap(({ month, version }) => {
      try { return [book.statement({ personId, month, version })]; } catch { return []; }
    });
    const due = total(mine.filter(({ status }) => status === 'due')), early = total(mine.filter(({ status, month }) => status === 'paid' && month >= firstOpen));
    const carry = standing.at(-1)?.carry ?? 0, owed = total(own.filter(({ account }) => account === 'owed'));
    assert.equal(owed, carry + due - early, `owed to ${personId}`);
    same(book.balance({ personId }), { owed, due, carry });
    const paid = total(own.filter(({ account }) => account === 'cash')), earned = total(standing.flatMap((one) => one.lines));
    assert.equal(paid, total(mine.filter(({ status }) => status === 'paid')), `paid to ${personId}`);
    assert.equal(owed, earned - paid, `every line of ${personId} is in the ledger`);
    standing.reduce((opening, one) => {
      assert.deepEqual([one.opening, one.total, one.carry], [opening, opening + total(one.lines) - one.paid, one.total - one.payable], `${one.month} adds up`);
      return one.carry;
    }, 0);
  }
}

// One call of a story, compared with what the model answered.
export function replay(book, calls, note) {
  calls.forEach(({ op, input, result, code, missing }, index) => {
    const where = `${note}, call ${index}: ${op} ${JSON.stringify(input)}`;
    let answer, error = null;
    try { answer = book[op](input); } catch (caught) { error = caught; }
    if (error && typeof error.code !== 'string') throw error;
    assert.equal(error?.code, code, where);
    if (code) same(error.missing ?? null, missing ?? null, where);
    else same(answer, result, where);
  });
}

// The questions a story ends with, after its last change.
export const ending = (calls) => calls.slice(calls.findLastIndex(isWrite) + 1);

// Seeded stories with the named features; `check` gets each one, by default it is played on a new book.
export function stories({ createBook, seed }, features, check = null) {
  for (let nth = 0; nth < STORIES; nth += 1) {
    const { options, calls } = story(seed + nth, features), note = `story ${nth}`;
    if (check) {
      check({ options, calls, note, nth });
      continue;
    }
    const book = createBook(options);
    replay(book, calls, note);
    audit(book);
  }
}

export const months = (from, count) => Array.from({ length: count }, (_, index) => addMonths(from, index));
