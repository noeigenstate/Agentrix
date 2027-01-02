// Closing a month, paying what it owes, and opening it again.
import * as check from './check.js';
import { addMonths, lastDay, monthOf } from './dates.js';
import { earningsTable, inHome, needRates, ratesUsed } from './earnings.js';
import { fromHome, portionDown } from './money.js';
import { byNumber, byText, closedClosings, hasLeft, rateIn, sum, termIn } from './state.js';

const { fail, invalid } = check;
const KINDS = ['earned', 'adjust', 'override', 'guarantee', 'item', 'hold', 'release', 'writeoff'];
const AGAINST = { hold: 'held', release: 'held', writeoff: 'loss' };

const byLine = (a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || byText(a.origin, b.origin)
  || (a.kind === 'item' ? byNumber(a.ref, b.ref) : byText(a.ref ?? '', b.ref ?? ''));

// Everything the facts up to `month` make due to one person, as lines without regard to what is booked.
function dueLines(state, person, month, table) {
  const lines = [];
  for (const [origin, rows] of table) {
    const row = rows.get(person.id);
    lines.push({ kind: origin === month ? 'earned' : 'adjust', origin, ref: null, amount: row.allowed });
    for (const { personId, amount } of row.overrides) lines.push({ kind: 'override', origin, ref: personId, amount });
    lines.push({ kind: 'guarantee', origin, ref: null, amount: row.guarantee });
  }
  for (const item of state.items) {
    if (item.personId !== person.id || item.date > lastDay(month)) continue;
    const gone = item.removed !== null && item.removed <= lastDay(month);
    lines.push({ kind: 'item', origin: monthOf(item.date), ref: item.id, amount: gone ? 0 : inHome(state, item, item.amount) });
  }
  return lines;
}

const lineKey = ({ kind, origin, ref }) => `${kind === 'adjust' ? 'earned' : kind} ${origin} ${ref}`;

// What is due minus what closed months already carry. An earlier month's own line comes back as an adjustment.
function newLines(due, booked) {
  const open = new Map(due.map((line) => [lineKey(line), line]));
  for (const line of booked) {
    const key = lineKey(line), current = open.get(key) ?? { ...line, amount: 0 };
    open.set(key, { ...current, amount: current.amount - line.amount });
  }
  return [...open.values()];
}

function holdLines(state, person, month, lines, booked) {
  const left = hasLeft(person, month), term = termIn(state.holdbacks, person.id, month);
  const base = sum(lines.filter(({ kind }) => kind === 'earned' || kind === 'adjust').map(({ amount }) => amount));
  const held = !left && term && base > 0 ? portionDown(base, term.bps) : 0;
  const released = new Set(booked.filter(({ kind }) => kind === 'release').map(({ origin }) => origin));
  const back = booked.filter(({ kind, origin }) => kind === 'hold' && !released.has(origin)
    && (left || addMonths(origin, termIn(state.holdbacks, person.id, origin).months) <= month));
  return [{ kind: 'hold', origin: month, ref: null, amount: held && -held },
    ...back.map(({ origin, amount }) => ({ kind: 'release', origin, ref: null, amount: -amount }))];
}

function payableFrom(state, person, month, total) {
  if (total <= 0) return 0;
  if (hasLeft(person, month)) return total;
  const rounded = total - (total % state.payUnit);
  return rounded < person.minPayout ? 0 : rounded;
}

function buildStatement(state, person, { month, version, table, closed }) {
  const mine = closed.map(({ statements }) => statements.find(({ personId }) => personId === person.id)).filter(Boolean);
  const booked = mine.flatMap(({ lines }) => lines), last = mine.at(-1);
  const lines = newLines(dueLines(state, person, month, table), booked.filter(({ kind }) => !AGAINST[kind]));
  lines.push(...holdLines(state, person, month, lines, booked));
  const opening = last?.carry ?? 0;
  const paid = sum(state.payouts.filter((payout) => payout.status === 'paid' && payout.month === month && payout.personId === person.id)
    .map(({ amount }) => amount));
  let total = opening + sum(lines.map(({ amount }) => amount)) - paid;
  if (total < 0 && hasLeft(person, month)) {
    lines.push({ kind: 'writeoff', origin: month, ref: null, amount: -total });
    total = 0;
  }
  const payable = payableFrom(state, person, month, total);
  return {
    month, version, personId: person.id, opening, lines: lines.filter(({ amount }) => amount !== 0).sort(byLine),
    paid, total, payable, payoutId: null, carry: total - payable,
  };
}

export function needClosable(month) {
  if (month === '2099-12') invalid('the last month stays open');
}

// The closing of the first open month as it would be now. Changes nothing.
export function buildClosing(state) {
  const month = state.firstOpen;
  const facts = [...state.sales.values(), ...state.items];
  needRates(state, ratesUsed(facts, month));
  const version = state.closings.filter((closing) => closing.month === month).length + 1;
  const context = { month, version, table: earningsTable(state, month), closed: closedClosings(state) };
  const people = [...state.people.values()].sort((a, b) => byText(a.id, b.id));
  const statements = people.map((person) => buildStatement(state, person, context));
  const paying = statements.filter(({ payable }) => payable > 0);
  const currencyOf = ({ personId }) => state.people.get(personId).currency;
  needRates(state, paying.map((statement) => ({ currency: currencyOf(statement), month })));
  const payouts = paying.map((statement, index) => {
    const currency = currencyOf(statement), amount = statement.payable;
    statement.payoutId = `T${state.payouts.length + index + 1}`;
    const payAmount = fromHome(amount, rateIn(state, currency, month), state.currencies.get(currency), state.currencies.get(state.home));
    return { id: statement.payoutId, month, version, personId: statement.personId, amount, currency, payAmount, status: 'due', paidOn: null };
  });
  return { month, version, statements, payouts };
}

function addRows(state, { amount, account, ...row }) {
  for (const [side, value] of [['owed', amount], [account, -amount]]) addRow(state, { ...row, account: side, amount: value });
}

function addRow(state, { month, version, personId, account, kind, origin, ref, amount }) {
  state.ledger.push({ seq: state.ledger.length + 1, month, version, personId, account, kind, origin, ref, amount });
}

function reverseClosing(state, closing, reason) {
  const rows = state.ledger.filter(({ month, version, kind }) => month === closing.month && version === closing.version && kind !== 'payment');
  for (const row of rows) addRow(state, { ...row, kind: 'reversal', amount: -row.amount });
  Object.assign(closing, { status: 'reopened', reason });
}

export const closing = {
  close: {
    spec: { month: check.month },
    run(state, { month }) {
      needClosable(month);
      if (month !== state.firstOpen) fail('ORDER', `${state.firstOpen} comes first`);
      const result = buildClosing(state), { version, statements, payouts } = result;
      for (const { personId, lines } of statements) {
        for (const line of lines) addRows(state, { ...line, month, version, personId, account: AGAINST[line.kind] ?? 'expense' });
      }
      state.payouts.push(...payouts);
      state.closings.push({ month, version, status: 'closed', reason: null, statements });
      state.firstOpen = addMonths(month, 1);
      return result;
    },
  },

  markPaid: {
    spec: { id: check.id, date: check.anyDate },
    run(state, { id, date }) {
      const payout = state.payouts.find((each) => each.id === id) ?? fail('NOT_FOUND', `${id} is not known`);
      if (payout.status !== 'due') fail('STATE', `the payout is ${payout.status}`);
      Object.assign(payout, { status: 'paid', paidOn: date });
      const { month, version, personId, amount } = payout;
      addRows(state, { month, version, personId, account: 'cash', kind: 'payment', origin: month, ref: id, amount: -amount });
      return payout;
    },
  },

  reopen: {
    spec: { month: check.month, reason: check.text },
    run(state, { month, reason }) {
      if (month >= state.firstOpen) fail('STATE', 'the month is open');
      const closings = closedClosings(state).filter((each) => each.month >= month).reverse();
      for (const each of closings) reverseClosing(state, each, reason);
      const dropped = state.payouts.filter((payout) => payout.status === 'due' && payout.month >= month);
      for (const payout of dropped) payout.status = 'dropped';
      state.firstOpen = month;
      return { reopened: closings.map((each) => each.month), dropped: dropped.map(({ id }) => id) };
    },
  },
};
