// Tenants, top-ups, holds, settlements and reversals in integer micros. Draft: nothing works yet.

export const TX_KINDS = [];

export function holdOnDraft(draft, ctx, { tenantId, amountMicros, runId = null }) {
  throw new Error('not implemented');
}

export function settleOnDraft(draft, ctx, { holdId, actualMicros }) {
  throw new Error('not implemented');
}

export function createLedgerService({ engine }) {
  throw new Error('not implemented');
}
