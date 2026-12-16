import { ValidationError } from '../core/errors.js';
import { validateMicros, validateTenantId } from '../core/validators.js';

export const CLEARING_ACCOUNT = 'SYS:CLEARING';
export const REVENUE_ACCOUNT = 'SYS:REVENUE';

export function availableAccount(tenantId) {
  return `TENANT:${validateTenantId(tenantId)}:AVAILABLE`;
}

export function heldAccount(tenantId) {
  return `TENANT:${validateTenantId(tenantId)}:HELD`;
}

function classify(accountId) {
  if (accountId === CLEARING_ACCOUNT) return 'asset';
  if (accountId === REVENUE_ACCOUNT) return 'revenue';
  if (typeof accountId === 'string' && /^TENANT:[a-z0-9][a-z0-9_-]{1,31}:(AVAILABLE|HELD)$/.test(accountId)) return 'liability';
  return null;
}

export function accountType(accountId) {
  const type = classify(accountId);
  if (!type) throw new ValidationError('Invalid account', { details: { field: 'accountId' } });
  return type;
}

export function normalBalance(accountId, { debit, credit }) {
  return accountType(accountId) === 'asset' ? debit - credit : credit - debit;
}

function unbalanced() {
  throw new ValidationError('Invalid or unbalanced entries', { code: 'LEDGER_UNBALANCED', details: { field: 'lines' } });
}

export function assertBalancedLines(lines) {
  if (!Array.isArray(lines) || lines.length < 2) unbalanced();
  let debit = 0;
  let credit = 0;
  for (const line of lines) {
    if (!classify(line?.accountId) || !Number.isSafeInteger(line.amount) || line.amount <= 0) unbalanced();
    if (line.side === 'DEBIT') debit += line.amount;
    else if (line.side === 'CREDIT') credit += line.amount;
    else unbalanced();
  }
  if (debit !== credit || !Number.isSafeInteger(debit)) unbalanced();
}

export function applyLines(accounts, lines) {
  assertBalancedLines(lines);
  for (const { accountId, side, amount } of lines) {
    const account = accounts[accountId] ??= { debit: 0, credit: 0 };
    const field = side === 'DEBIT' ? 'debit' : 'credit';
    account[field] = validateMicros(account[field] + amount, 'lines');
  }
  return accounts;
}

export function trialBalance(accounts) {
  let totalDebit = 0, totalCredit = 0;
  let clearingMicros = 0, availableMicros = 0, heldMicros = 0, revenueMicros = 0;
  for (const [accountId, account] of Object.entries(accounts)) {
    totalDebit += account.debit;
    totalCredit += account.credit;
    const balance = normalBalance(accountId, account);
    if (accountId === CLEARING_ACCOUNT) clearingMicros = balance;
    else if (accountId === REVENUE_ACCOUNT) revenueMicros = balance;
    else if (accountId.endsWith(':HELD')) heldMicros += balance;
    else availableMicros += balance;
  }
  const balanced = totalDebit === totalCredit && clearingMicros === availableMicros + heldMicros + revenueMicros;
  return { totalDebit, totalCredit, clearingMicros, availableMicros, heldMicros, revenueMicros, balanced };
}
