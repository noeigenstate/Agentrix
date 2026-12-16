// The four account kinds, double-entry lines and the trial balance. Draft: nothing works yet.

export const CLEARING_ACCOUNT = 'SYS:CLEARING';
export const REVENUE_ACCOUNT = 'SYS:REVENUE';

export function availableAccount(tenantId) {
  throw new Error('not implemented');
}

export function heldAccount(tenantId) {
  throw new Error('not implemented');
}

export function accountType(accountId) {
  throw new Error('not implemented');
}

export function normalBalance(accountId, { debit, credit }) {
  throw new Error('not implemented');
}

export function assertBalancedLines(lines) {
  throw new Error('not implemented');
}

export function applyLines(accounts, lines) {
  throw new Error('not implemented');
}

export function trialBalance(accounts) {
  throw new Error('not implemented');
}
