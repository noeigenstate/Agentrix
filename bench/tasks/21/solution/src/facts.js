// What happened: sales with their refunds, corrections and voids, and single items. Facts may arrive late.
import * as check from './check.js';
import { monthOf } from './dates.js';
import { need, needNew, termIn } from './state.js';
import { shareList } from './terms.js';

const { date, fail, id, int, invalid, optional } = check;
const AMOUNT = 100_000_000;

// The plan and the shares a sale follows: its own where it has them, its client's otherwise.
export function termsOf(state, { date: sold, clientId }, { planId, shares }) {
  const month = monthOf(sold);
  const agreement = clientId === undefined ? undefined : termIn(state.agreements, clientId, month);
  const followed = planId ?? agreement?.planId;
  return { planId: followed, plan: termIn(state.plans, followed, month), shares: shares ?? agreement?.shares };
}

function needNamed(state, { planId, shares = [] }) {
  if (planId !== undefined) need(state.plans, planId);
  for (const { personId } of shares) need(state.people, personId);
}

function needTerms(state, sale, own) {
  const { plan, shares } = termsOf(state, sale, own);
  if (!plan || !shares) fail('NO_TERMS', 'no plan or no shares in that month');
}

// Goes through events in order; the sale's amount must cover every refund so far.
function needCovered(sale, events) {
  let { amount } = sale, refunded = 0;
  for (const event of events) {
    if (event.type === 'refund') refunded += event.amount;
    else amount = event.amount ?? amount;
    if (refunded > amount) fail('EXCEEDS', 'more refunded than sold');
  }
}

function needLive(sale, day) {
  if (sale.voided !== null) fail('STATE', 'the sale is void');
  if (day < sale.date) fail('EARLY', 'before the sale');
}

// Keeps events by day, and by arrival within a day.
function withEvent(sale, event) {
  const at = sale.events.findLastIndex((other) => other.date <= event.date) + 1;
  const events = sale.events.toSpliced(at, 0, event);
  needCovered(sale, events);
  return events;
}

export const facts = {
  addSale: {
    spec: {
      id, date, currency: optional(check.currency), amount: int(1, AMOUNT),
      clientId: optional(id), planId: optional(id), shares: optional(shareList),
    },
    run(state, { currency = state.home, ...sale }) {
      if (!sale.clientId && !(sale.planId && sale.shares)) invalid('without a client a sale needs a plan and shares');
      needNew(state.sales, sale.id);
      need(state.currencies, currency);
      needNamed(state, sale);
      needTerms(state, sale, sale);
      state.sales.set(sale.id, { ...sale, currency, events: [], voided: null });
      return { id: sale.id };
    },
  },

  addRefund: {
    spec: { saleId: id, date, amount: int(1, AMOUNT) },
    run(state, { saleId, date: day, amount }) {
      const sale = need(state.sales, saleId);
      needLive(sale, day);
      sale.events = withEvent(sale, { type: 'refund', date: day, amount });
      state.refunds += 1;
      return { id: `R${state.refunds}` };
    },
  },

  correctSale: {
    spec: { id, date, amount: optional(int(1, AMOUNT)), planId: optional(id), shares: optional(shareList) },
    run(state, { id: saleId, date: day, ...changes }) {
      if (Object.keys(changes).length === 0) invalid('nothing to correct');
      const sale = need(state.sales, saleId);
      needNamed(state, changes);
      needLive(sale, day);
      if (changes.planId) needTerms(state, sale, { planId: changes.planId, shares: [] });
      sale.events = withEvent(sale, { type: 'correct', date: day, ...changes });
    },
  },

  voidSale: {
    spec: { id, date },
    run(state, { id: saleId, date: day }) {
      const sale = need(state.sales, saleId);
      needLive(sale, day);
      sale.voided = day;
    },
  },

  addItem: {
    spec: {
      personId: id, date, currency: optional(check.currency),
      amount: (value) => int(-AMOUNT, AMOUNT)(value) || invalid('an item is not 0'),
    },
    run(state, { currency = state.home, ...item }) {
      need(state.people, item.personId);
      need(state.currencies, currency);
      const added = { id: `I${state.items.length + 1}`, ...item, currency, removed: null };
      state.items.push(added);
      return { id: added.id };
    },
  },

  removeItem: {
    spec: { id, date },
    run(state, { id: itemId, date: day }) {
      const item = state.items.find((each) => each.id === itemId) ?? fail('NOT_FOUND', `${itemId} is not known`);
      if (item.removed !== null) fail('STATE', 'already removed');
      if (day < item.date) fail('EARLY', 'before the item');
      item.removed = day;
    },
  },
};
