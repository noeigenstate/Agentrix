// Tables out, and sales in.
import * as check from './check.js';
import { formatCsv, parseCsv } from './csv.js';
import { BookError } from './errors.js';
import { facts } from './facts.js';
import { majorText, minorUnits } from './money.js';
import { closedClosings } from './state.js';

const HEADER = ['type', 'id', 'date', 'client', 'currency', 'amount', 'plan', 'shares'];

const payoutRows = (state, home, month) => [
  ['id', 'month', 'version', 'person', 'amount', 'currency', 'payAmount', 'status', 'paidOn'],
  ...state.payouts.filter((payout) => !month || payout.month === month).map((payout) => [
    payout.id, payout.month, payout.version, payout.personId, home(payout.amount), payout.currency,
    majorText(payout.payAmount, state.currencies.get(payout.currency)), payout.status, payout.paidOn]),
];

const ledgerRows = (state, home, month) => [
  ['seq', 'month', 'version', 'person', 'account', 'kind', 'origin', 'ref', 'amount'],
  ...state.ledger.filter((row) => !month || row.month === month).map((row) => [
    row.seq, row.month, row.version, row.personId, row.account, row.kind, row.origin, row.ref, home(row.amount)]),
];

function statementRows(state, home, month) {
  if (!month) check.invalid('a statement table needs its month');
  const closing = closedClosings(state).find((each) => each.month === month) ?? check.fail('STATE', 'the month is open');
  const rows = closing.statements.flatMap(({ personId, opening, lines, paid, payable, payoutId, carry }) => [
    [personId, 'opening', null, null, home(opening)],
    ...lines.map(({ kind, origin, ref, amount }) => [personId, kind, origin, ref, home(amount)]),
    ...(paid ? [[personId, 'paid', null, null, home(-paid)]] : []),
    ...(payable ? [[personId, 'payout', null, payoutId, home(-payable)]] : []),
    [personId, 'carry', null, null, home(carry)],
  ]);
  return [['person', 'kind', 'origin', 'ref', 'amount'], ...rows];
}

const WRITERS = { payouts: payoutRows, statement: statementRows, ledger: ledgerRows };
export const TABLES = Object.keys(WRITERS);

export function exportTable(state, { kind, month }) {
  const digits = state.currencies.get(state.home);
  return formatCsv(WRITERS[kind](state, (amount) => majorText(amount, digits), month));
}

function readShares(text) {
  return text.split(';').map((share) => {
    const [, personId, parts] = /^([^:]+):([1-9]\d{0,4})$/.exec(share) ?? check.invalid('not a share');
    return { personId, parts: Number(parts) };
  });
}

// One table row as the call it stands for.
function readRow(cells) {
  if (cells.length !== HEADER.length) check.invalid('wrong number of cells');
  const row = Object.fromEntries(HEADER.map((name, index) => [name, cells[index] || undefined]));
  if (!/^(0|[1-9]\d*)(\.\d+)?$/.test(row.amount ?? '')) check.invalid('not an amount');
  if (row.type === 'refund') {
    if (row.client || row.currency || row.plan || row.shares) check.invalid('a refund names only its sale');
    return { op: 'addRefund', input: { saleId: row.id, date: row.date }, amount: row.amount };
  }
  if (row.type !== 'sale') check.invalid('not a sale or a refund');
  const shares = row.shares && readShares(row.shares);
  const input = { id: row.id, date: row.date, currency: row.currency, clientId: row.client, planId: row.plan, shares };
  return { op: 'addSale', input, amount: row.amount };
}

// An amount can only be read with its currency at hand. Until then 1 stands in, so other faults keep their order.
function runRow(state, cells) {
  const { op, input, amount } = readRow(cells), { spec, run } = facts[op];
  const read = check.object(spec)({ ...input, amount: 1 }, state.firstMonth);
  const currency = op === 'addSale' ? read.currency ?? state.home : state.sales.get(read.saleId)?.currency;
  const digits = state.currencies.get(currency);
  if (digits !== undefined) read.amount = spec.amount(minorUnits(amount, digits));
  run(state, read);
  return op;
}

// Enters every row it can into `state` and throws the problems when there are any.
export function enterRows(state, text) {
  const [header, ...records] = parseCsv(text), problems = [], counts = { addSale: 0, addRefund: 0 };
  const refuse = () => {
    throw new BookError('IMPORT', 'the table has problems', { problems });
  };
  if (!header || header.bad || header.cells.join() !== HEADER.join() || header.cells.length !== HEADER.length) {
    problems.push({ line: header?.line ?? 1, code: 'INVALID' });
    refuse();
  }
  for (const { line, cells, bad } of records) {
    try {
      if (bad) check.invalid('wrong quoting');
      counts[runRow(state, cells)] += 1;
    } catch (error) {
      if (!(error instanceof BookError)) throw error;
      problems.push({ line, code: error.code });
    }
  }
  if (problems.length > 0) refuse();
  return { sales: counts.addSale, refunds: counts.addRefund };
}
