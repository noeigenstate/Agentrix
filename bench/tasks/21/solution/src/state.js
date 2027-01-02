// The data of one book and the lookups every part shares.
import { BookError } from './errors.js';

export function emptyState(options) {
  return {
    home: options.home,
    payUnit: options.payUnit ?? 1,
    firstMonth: options.firstMonth,
    firstOpen: options.firstMonth,
    currencies: new Map([[options.home, options.digits]]),
    rates: new Map(),
    people: new Map(),
    plans: new Map(),
    agreements: new Map(),
    caps: new Map(),
    leads: new Map(),
    guarantees: new Map(),
    holdbacks: new Map(),
    targets: new Map(),
    sales: new Map(),
    refunds: 0,
    items: [],
    closings: [],
    payouts: [],
    ledger: [],
  };
}

export const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
export const byNumber = (a, b) => Number(a.slice(1)) - Number(b.slice(1));
export const sum = (values) => values.reduce((total, value) => total + value, 0);

export function need(table, id) {
  if (!table.has(id)) throw new BookError('NOT_FOUND', `${id} is not known`);
  return table.get(id);
}

export function needNew(table, id) {
  if (table.has(id)) throw new BookError('EXISTS', `${id} is taken`);
}

// Terms of one owner are a list sorted by the month they start in.
export function setTerm(table, owner, term) {
  const others = (table.get(owner) ?? []).filter(({ from }) => from !== term.from);
  table.set(owner, [...others, term].sort((a, b) => byText(a.from, b.from)));
}

export const termIn = (table, owner, month) => table.get(owner)?.findLast(({ from }) => from <= month);

export const rateIn = (state, currency, month) => (currency === state.home ? '1' : termIn(state.rates, currency, month)?.rate);

export const closedClosings = (state) => state.closings.filter(({ status }) => status === 'closed');
export const hasLeft = ({ end }, month) => end !== null && end.slice(0, 7) <= month;
