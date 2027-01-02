// What a month is worth to everyone, seen from the end of a given month. The month picks the terms, `asOf` the facts.
import { addMonths, daysBetween, firstDay, lastDay, monthOf } from './dates.js';
import { BookError } from './errors.js';
import { termsOf } from './facts.js';
import { divideRounded, portion, split, toHome } from './money.js';
import { byText, rateIn, sum, termIn } from './state.js';

// Throws NO_RATE for the foreign entries, sales or items or payouts, whose month has no rate.
export function needRates(state, entries) {
  const missing = new Map();
  for (const { currency, month } of entries) {
    if (!rateIn(state, currency, month)) missing.set(`${month} ${currency}`, { currency, month });
  }
  if (missing.size === 0) return;
  const sorted = [...missing].sort(([a], [b]) => byText(a, b)).map(([, entry]) => entry);
  throw new BookError('NO_RATE', 'a rate is missing', { missing: sorted });
}

const datedBy = (asOf) => ({ date }) => date <= lastDay(asOf);
export const ratesUsed = (facts, asOf) => [...facts].filter(datedBy(asOf))
  .map(({ currency, date }) => ({ currency, month: monthOf(date) }));

export const inHome = (state, { currency, date }, amount) =>
  toHome(amount, rateIn(state, currency, monthOf(date)), state.currencies.get(currency), state.currencies.get(state.home));

function commissionOn(home, tiers) {
  let total = 0n, below = 0;
  for (const { upTo, bps } of tiers) {
    const top = Math.min(home, upTo ?? home);
    if (top > below) total += BigInt(top - below) * BigInt(bps);
    below = upTo;
  }
  return divideRounded(total, 10000n);
}

const atWork = ({ start, end }, day) => start <= day && (end === null || day <= end);

export function valueSale(state, sale, asOf) {
  const own = { amount: sale.amount, planId: sale.planId, shares: sale.shares }, refunds = [];
  for (const { type, date, ...change } of sale.events.filter(datedBy(asOf))) {
    if (type === 'refund') refunds.push({ date, amount: change.amount });
    else Object.assign(own, change);
  }
  const { planId, plan, shares } = termsOf(state, sale, own);
  const voided = sale.voided !== null && sale.voided <= lastDay(asOf);
  const counted = refunds.filter(({ date }) => daysBetween(sale.date, date) <= (plan.clawbackDays ?? Infinity));
  const net = voided ? 0 : own.amount - sum(counted.map(({ amount }) => amount));
  const home = inHome(state, sale, net), commission = commissionOn(home, plan.tiers);
  const present = shares.filter(({ personId }) => atWork(state.people.get(personId), sale.date));
  const amounts = present.length ? split(commission, present.map(({ parts }) => parts)) : [];
  return {
    id: sale.id, date: sale.date, currency: sale.currency, amount: own.amount,
    refunded: sum(refunds.map(({ amount }) => amount)), net, home, planId,
    commission, shares: present.map(({ personId }, index) => ({ personId, amount: amounts[index] })), voided,
  };
}

function grossByMonth(state, asOf) {
  const gross = new Map();
  for (const sale of [...state.sales.values()].filter(datedBy(asOf))) {
    for (const { personId, amount } of valueSale(state, sale, asOf).shares) {
      const key = `${personId} ${monthOf(sale.date)}`;
      gross.set(key, (gross.get(key) ?? 0) + amount);
    }
  }
  return gross;
}

function guaranteeFor(state, person, month) {
  const amount = termIn(state.guarantees, person.id, month)?.amount ?? 0, last = lastDay(month);
  const from = person.start > firstDay(month) ? person.start : firstDay(month);
  const to = person.end !== null && person.end < last ? person.end : last;
  if (from > to) return 0;
  return divideRounded(BigInt(amount) * BigInt(daysBetween(from, to) + 1), BigInt(Number(last.slice(8))));
}

// Every month from the first to `asOf`, each as a Map of person id to that month's figures.
export function earningsTable(state, asOf) {
  needRates(state, ratesUsed(state.sales.values(), asOf));
  const gross = grossByMonth(state, asOf), people = [...state.people.values()].sort((a, b) => byText(a.id, b.id));
  const table = new Map(), usedInYear = new Map();
  for (let month = state.firstMonth; month <= asOf; month = addMonths(month, 1)) {
    const rows = new Map();
    for (const { id } of people) {
      const own = gross.get(`${id} ${month}`) ?? 0, target = state.targets.get(`${id} ${month}`);
      const bonus = target && own >= target.amount ? target.bonus : 0;
      const cap = termIn(state.caps, id, month), yearKey = `${id} ${month.slice(0, 4)}`, used = usedInYear.get(yearKey) ?? 0;
      const allowed = Math.min(own + bonus, cap?.monthly ?? Infinity, Math.max(0, (cap?.yearly ?? Infinity) - used));
      usedInYear.set(yearKey, used + allowed);
      rows.set(id, { gross: own, bonus, allowed, overrides: [], guarantee: 0 });
    }
    for (const { id } of people) {
      const lead = termIn(state.leads, id, month);
      if (!lead?.leadId || !atWork(state.people.get(lead.leadId), lastDay(month))) continue;
      const amount = portion(rows.get(id).allowed, lead.bps);
      if (amount !== 0) rows.get(lead.leadId).overrides.push({ personId: id, amount });
    }
    for (const person of people) {
      const row = rows.get(person.id), reached = row.allowed + sum(row.overrides.map(({ amount }) => amount));
      row.guarantee = Math.max(0, guaranteeFor(state, person, month) - reached);
    }
    table.set(month, rows);
  }
  return table;
}
