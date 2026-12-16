import { ConflictError, InsufficientFundsError, InvalidStateError, NotFoundError, ValidationError } from '../core/errors.js';
import {
  formatSeqId, parseSeqId, validateIdempotencyKey, validateIntInRange, validateMicros,
  validateNonEmptyString, validatePositiveMicros, validateTenantId,
} from '../core/validators.js';
import { appendEvent } from '../events/eventBus.js';
import { noChange } from '../storage/walEngine.js';
import {
  CLEARING_ACCOUNT, REVENUE_ACCOUNT, applyLines, availableAccount, heldAccount, normalBalance, trialBalance,
} from './accounts.js';

export const TX_KINDS = Object.freeze(['TOPUP', 'HOLD', 'SETTLE', 'REVERSAL']);

function invalid(field) {
  throw new ValidationError(`Invalid ${field}`, { details: { field } });
}

function trimId(id, field) {
  if (typeof id !== 'string') invalid(field);
  return id.trim();
}

function validateMemo(memo) {
  if (typeof memo !== 'string' || memo.length > 200) invalid('memo');
}

function requireTenant(state, tenantId) {
  if (!Object.hasOwn(state.tenants, tenantId)) throw new NotFoundError('Tenant not found');
  return state.tenants[tenantId];
}

function requireHold(billing, holdId) {
  if (!Object.hasOwn(billing.holds, holdId)) throw new NotFoundError('Hold not found');
  return billing.holds[holdId];
}

function requireTx(billing, txId, tenantId = null) {
  const tx = billing.txs.find(item => item.txId === txId);
  if (!tx || (tenantId !== null && tx.tenantId !== tenantId)) throw new NotFoundError('Transaction not found');
  return tx;
}

function requireFunds(accounts, tenantId, requiredMicros) {
  const accountId = availableAccount(tenantId);
  const availableMicros = normalBalance(accountId, accounts[accountId]);
  if (availableMicros < requiredMicros) {
    throw new InsufficientFundsError('Insufficient funds', { details: { tenantId, availableMicros, requiredMicros } });
  }
}

function debit(accountId, amount) {
  return { accountId, side: 'DEBIT', amount };
}

function credit(accountId, amount) {
  return { accountId, side: 'CREDIT', amount };
}

function post(draft, ctx, { tenantId, kind, lines, holdId = null, runId = null, refTxId = null, memo = '' }) {
  applyLines(draft.billing.accounts, lines);
  const txId = formatSeqId('tx', ++draft.counters.tx);
  const amountMicros = lines.reduce((sum, line) => line.side === 'DEBIT' ? sum + line.amount : sum, 0);
  const tx = {
    txId, tenantId, kind, lines, amountMicros, holdId, runId, refTxId, reversedBy: null, idempotencyKey: null, memo, at: ctx.at,
  };
  draft.billing.txs.push(tx);
  return tx;
}

export function holdOnDraft(draft, ctx, { tenantId, amountMicros, runId = null }) {
  requireFunds(draft.billing.accounts, tenantId, amountMicros);
  const holdId = formatSeqId('hld', ++draft.counters.hld);
  const lines = [debit(availableAccount(tenantId), amountMicros), credit(heldAccount(tenantId), amountMicros)];
  const tx = post(draft, ctx, { tenantId, kind: 'HOLD', lines, holdId, runId });
  const hold = {
    holdId, tenantId, runId, amountMicros, status: 'OPEN', actualMicros: null,
    holdTxId: tx.txId, settleTxId: null, createdAt: ctx.at, settledAt: null,
  };
  draft.billing.holds[holdId] = hold;
  appendEvent(draft, ctx, { tenantId, type: 'billing.hold', runId, data: { txId: tx.txId, holdId, amountMicros } });
  return structuredClone({ hold, tx });
}

export function settleOnDraft(draft, ctx, { holdId, actualMicros }) {
  const hold = requireHold(draft.billing, holdId);
  if (hold.status !== 'OPEN') throw new InvalidStateError('Hold is not open', { code: 'HOLD_NOT_OPEN' });
  const { tenantId, runId, amountMicros } = hold;
  const refundMicros = Math.max(0, amountMicros - actualMicros);
  const extraMicros = Math.max(0, actualMicros - amountMicros);
  const lines = [debit(heldAccount(tenantId), amountMicros)];
  if (extraMicros) {
    requireFunds(draft.billing.accounts, tenantId, extraMicros);
    lines.push(debit(availableAccount(tenantId), extraMicros));
  }
  if (actualMicros) lines.push(credit(REVENUE_ACCOUNT, actualMicros));
  if (refundMicros) lines.push(credit(availableAccount(tenantId), refundMicros));
  const tx = post(draft, ctx, { tenantId, kind: 'SETTLE', lines, holdId, runId });
  Object.assign(hold, { status: 'SETTLED', actualMicros, settleTxId: tx.txId, settledAt: ctx.at });
  appendEvent(draft, ctx, {
    tenantId, type: 'billing.settle', runId, data: { txId: tx.txId, holdId, actualMicros, refundMicros, extraMicros },
  });
  return structuredClone({ hold, tx });
}

function createTenant(draft, { tenantId, name, maxConcurrentLeases = 4 }, ctx) {
  tenantId = validateTenantId(tenantId);
  name = validateNonEmptyString(name, 'name', 100);
  validateIntInRange(maxConcurrentLeases, 'maxConcurrentLeases', 1, 64);
  if (Object.hasOwn(draft.tenants, tenantId)) throw new ConflictError('Tenant already exists', { code: 'TENANT_EXISTS' });
  const tenant = { tenantId, name, maxConcurrentLeases, createdAt: ctx.at };
  draft.tenants[tenantId] = tenant;
  draft.billing.accounts[availableAccount(tenantId)] = { debit: 0, credit: 0 };
  draft.billing.accounts[heldAccount(tenantId)] = { debit: 0, credit: 0 };
  appendEvent(draft, ctx, { tenantId, type: 'tenant.created', data: { name, maxConcurrentLeases } });
  return tenant;
}

function writeOnce(billing, tenantId, key, kind, fields, write) {
  if (key === null) return write();
  const index = `${tenantId}/${key}`;
  const fingerprint = JSON.stringify(fields);
  const saved = billing.idempotency[index];
  if (saved && (saved.kind !== kind || saved.fingerprint !== fingerprint)) {
    throw new ConflictError('Idempotency key already used', { code: 'IDEMPOTENCY_KEY_REUSED' });
  }

  // Each write posts exactly one transaction. Keep IDs so retries see subsequent settlements and reversals.
  let tx;
  if (saved) {
    tx = requireTx(billing, saved.txId);
  } else {
    write();
    tx = billing.txs.at(-1);
    tx.idempotencyKey = key;
    billing.idempotency[index] = { fingerprint, kind, txId: tx.txId, holdId: tx.holdId };
  }
  const result = tx.holdId === null ? tx : { hold: billing.holds[tx.holdId], tx };
  return saved ? noChange(result) : result;
}

function topUp(draft, { tenantId, amountMicros, idempotencyKey, memo = '' }, ctx) {
  tenantId = validateTenantId(tenantId);
  validatePositiveMicros(amountMicros, 'amountMicros');
  validateMemo(memo);
  const key = validateIdempotencyKey(idempotencyKey);
  requireTenant(draft, tenantId);
  return writeOnce(draft.billing, tenantId, key, 'TOPUP', { amountMicros, memo }, () => {
    const lines = [debit(CLEARING_ACCOUNT, amountMicros), credit(availableAccount(tenantId), amountMicros)];
    const tx = post(draft, ctx, { tenantId, kind: 'TOPUP', lines, memo });
    appendEvent(draft, ctx, { tenantId, type: 'billing.topup', data: { txId: tx.txId, amountMicros } });
    return tx;
  });
}

function createHold(draft, { tenantId, amountMicros, runId = null, idempotencyKey }, ctx) {
  tenantId = validateTenantId(tenantId);
  validatePositiveMicros(amountMicros, 'amountMicros');
  if (runId !== null) runId = trimId(runId, 'runId');
  const key = validateIdempotencyKey(idempotencyKey);
  requireTenant(draft, tenantId);
  return writeOnce(draft.billing, tenantId, key, 'HOLD', { amountMicros, runId },
    () => holdOnDraft(draft, ctx, { tenantId, amountMicros, runId }));
}

function settleHold(draft, { holdId, actualMicros, idempotencyKey }, ctx) {
  holdId = trimId(holdId, 'holdId');
  validateMicros(actualMicros, 'actualMicros');
  const key = validateIdempotencyKey(idempotencyKey);
  const { tenantId } = requireHold(draft.billing, holdId);
  return writeOnce(draft.billing, tenantId, key, 'SETTLE', { holdId, actualMicros },
    () => settleOnDraft(draft, ctx, { holdId, actualMicros }));
}

function reverseTx(draft, { txId, tenantId = null, idempotencyKey, memo = '' }, ctx) {
  txId = trimId(txId, 'txId');
  if (tenantId !== null) tenantId = validateTenantId(tenantId);
  validateMemo(memo);
  const key = validateIdempotencyKey(idempotencyKey);
  const original = requireTx(draft.billing, txId, tenantId);
  tenantId = original.tenantId;
  return writeOnce(draft.billing, tenantId, key, 'REVERSAL', { txId, memo }, () => {
    const topUp = original.kind === 'TOPUP';
    const actual = original.kind === 'SETTLE' ? draft.billing.holds[original.holdId].actualMicros : 0;
    if (!topUp && !actual) throw new InvalidStateError('Transaction cannot be reversed', { code: 'TX_NOT_REVERSIBLE' });
    if (original.reversedBy !== null) throw new ConflictError('Transaction already reversed', { code: 'TX_ALREADY_REVERSED' });
    if (topUp) requireFunds(draft.billing.accounts, tenantId, original.amountMicros);
    const available = availableAccount(tenantId);
    const lines = topUp
      ? [debit(available, original.amountMicros), credit(CLEARING_ACCOUNT, original.amountMicros)]
      : [debit(REVENUE_ACCOUNT, actual), credit(available, actual)];
    const tx = post(draft, ctx, { tenantId, kind: 'REVERSAL', lines, refTxId: txId, memo });
    original.reversedBy = tx.txId;
    appendEvent(draft, ctx, { tenantId, type: 'billing.reversal', data: { txId: tx.txId, refTxId: txId } });
    return tx;
  });
}

function listTransactions(txs, { tenantId = null, kind = null, limit = 50, cursor = null } = {}) {
  if (tenantId !== null) tenantId = validateTenantId(tenantId);
  if (kind !== null && !TX_KINDS.includes(kind)) invalid('kind');
  validateIntInRange(limit, 'limit', 1, 500);
  let after = 0;
  if (cursor !== null) {
    try {
      after = parseSeqId(trimId(cursor, 'cursor'), 'tx');
    } catch {
      invalid('cursor');
    }
  }
  const items = [];
  for (const tx of txs) {
    if (tenantId !== null && tx.tenantId !== tenantId) continue;
    if (kind !== null && tx.kind !== kind) continue;
    if (after && parseSeqId(tx.txId, 'tx') <= after) continue;
    if (items.length === limit) return { items, nextCursor: items.at(-1).txId };
    items.push(tx);
  }
  return { items, nextCursor: null };
}

export function createLedgerService({ engine }) {
  function writer(op, reducer) {
    engine.register(op, reducer);
    return async data => structuredClone((await engine.commit(op, data)).value);
  }

  function read(select) {
    return engine.read(state => structuredClone(select(state)));
  }

  return {
    createTenant: writer('tenant.create', createTenant),
    topUp: writer('billing.topup', topUp),
    createHold: writer('billing.hold', createHold),
    settleHold: writer('billing.settle', settleHold),
    reverseTx: writer('billing.reverse', reverseTx),
    getTenant: tenantId => read(state => requireTenant(state, validateTenantId(tenantId))),
    listTenants: () => read(({ tenants }) => Object.keys(tenants).sort().map(id => tenants[id])),
    getBalance(tenantId) {
      tenantId = validateTenantId(tenantId);
      return read(state => {
        requireTenant(state, tenantId);
        const available = availableAccount(tenantId);
        const held = heldAccount(tenantId);
        return {
          tenantId,
          availableMicros: normalBalance(available, state.billing.accounts[available]),
          heldMicros: normalBalance(held, state.billing.accounts[held]),
        };
      });
    },
    getTransaction: txId => read(({ billing }) => requireTx(billing, trimId(txId, 'txId'))),
    getHold: holdId => read(({ billing }) => requireHold(billing, trimId(holdId, 'holdId'))),
    listTransactions: options => read(({ billing }) => listTransactions(billing.txs, options)),
    listHolds({ tenantId = null, status = null } = {}) {
      if (tenantId !== null) tenantId = validateTenantId(tenantId);
      return read(({ billing }) => Object.values(billing.holds)
        .filter(hold => (tenantId === null || hold.tenantId === tenantId) && (status === null || hold.status === status))
        .sort((a, b) => parseSeqId(a.holdId, 'hld') - parseSeqId(b.holdId, 'hld')));
    },
    trialBalance: () => engine.read(({ billing }) => trialBalance(billing.accounts)),
  };
}
