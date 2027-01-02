// Questions about a book. None of them changes it.
import * as check from './check.js';
import { monthOf } from './dates.js';
import { buildClosing, needClosable } from './closing.js';
import { earningsTable, needRates, valueSale } from './earnings.js';
import { closedClosings, need, sum } from './state.js';
import { exportTable, TABLES } from './tables.js';

const { fail, id, int, month, optional } = check;
const matches = (filter) => (row) => Object.entries(filter).every(([name, value]) => row[name] === value);

function findStatement(state, { personId, month: wanted, version }) {
  need(state.people, personId);
  const closing = state.closings.findLast((each) => each.month === wanted
    && (version === undefined ? each.status === 'closed' : each.version === version));
  if (!closing) fail(version === undefined ? 'STATE' : 'NOT_FOUND', 'no such closing');
  return closing.statements.find((each) => each.personId === personId) ?? fail('NOT_FOUND', 'added after that closing');
}

export const queries = {
  preview: {
    spec: {},
    run(state) {
      needClosable(state.firstOpen);
      return buildClosing(state);
    },
  },

  sale: {
    spec: { id, asOf: month },
    run(state, { id: saleId, asOf }) {
      const sale = need(state.sales, saleId), sold = monthOf(sale.date);
      if (asOf < sold) fail('EARLY', 'before the sale');
      needRates(state, [{ currency: sale.currency, month: sold }]);
      return valueSale(state, sale, asOf);
    },
  },

  earnings: {
    spec: { personId: id, month, asOf: month },
    run(state, { personId, month: wanted, asOf }) {
      need(state.people, personId);
      if (asOf < wanted) fail('EARLY', 'asOf is before the month');
      return { personId, month: wanted, ...earningsTable(state, asOf).get(wanted).get(personId) };
    },
  },

  statement: { spec: { personId: id, month, version: optional(int(1, Number.MAX_SAFE_INTEGER)) }, run: findStatement },

  payouts: {
    spec: { month: optional(month), personId: optional(id), status: optional(check.oneOf('due', 'paid', 'dropped')) },
    run(state, filter) {
      if (filter.personId) need(state.people, filter.personId);
      return state.payouts.filter(matches(filter));
    },
  },

  ledger: {
    spec: { personId: optional(id), account: optional(check.oneOf('owed', 'expense', 'held', 'loss', 'cash')) },
    run(state, filter) {
      if (filter.personId) need(state.people, filter.personId);
      return state.ledger.filter(matches(filter));
    },
  },

  balance: {
    spec: { personId: id },
    run(state, { personId }) {
      need(state.people, personId);
      const last = closedClosings(state).at(-1)?.statements.find((each) => each.personId === personId);
      const total = (rows) => sum(rows.filter((row) => row.personId === personId).map(({ amount }) => amount));
      return {
        owed: total(state.ledger.filter(({ account }) => account === 'owed')),
        due: total(state.payouts.filter(({ status }) => status === 'due')),
        carry: last?.carry ?? 0,
      };
    },
  },

  person: { spec: { personId: id }, run: (state, { personId }) => need(state.people, personId) },

  overview: {
    spec: {},
    run: ({ home, firstOpen, closings }) => ({ home, firstOpen, closings: closings.map(({ statements, ...rest }) => rest) }),
  },

  exportCsv: { spec: { kind: check.oneOf(...TABLES), month: optional(month) }, run: exportTable },
};
