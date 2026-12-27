// The six system integrity checks.
import { heldAccount, normalBalance, trialBalance } from '../billing/accounts.js';

export const INTEGRITY_CODES = [
  'LEDGER_UNBALANCED',
  'NEGATIVE_BALANCE',
  'HOLD_MISMATCH',
  'LEASE_INCONSISTENT',
  'EVENT_SEQUENCE_GAP',
  'WAL_LSN_MISMATCH',
];

const ZERO = { debit: 0, credit: 0 };
const HELD_PATTERN = /^TENANT:(.+):HELD$/;

// Sequence ids (`run-000012`) compare by their number, then by text.
function bySeq(a, b) {
  const diff = Number(a.slice(a.indexOf('-') + 1)) - Number(b.slice(b.indexOf('-') + 1));
  if (diff !== 0 && !Number.isNaN(diff)) return diff;
  return a < b ? -1 : a > b ? 1 : 0;
}

function byText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function checkLedger(billing, tb, issue) {
  const recomputed = {};
  for (const tx of [...billing.txs].sort((a, b) => bySeq(a.txId, b.txId))) {
    let debit = 0;
    let credit = 0;
    for (const line of tx.lines) {
      const totals = (recomputed[line.accountId] ??= { debit: 0, credit: 0 });
      if (line.side === 'DEBIT') {
        debit += line.amount;
        totals.debit += line.amount;
      } else {
        credit += line.amount;
        totals.credit += line.amount;
      }
    }
    if (debit !== credit) issue('LEDGER_UNBALANCED', `transaction ${tx.txId} debits ${debit} but credits ${credit}`, { txId: tx.txId });
  }
  const ids = [...new Set([...Object.keys(billing.accounts), ...Object.keys(recomputed)])].sort(byText);
  for (const accountId of ids) {
    const stored = billing.accounts[accountId] ?? ZERO;
    const expected = recomputed[accountId] ?? ZERO;
    if (stored.debit !== expected.debit || stored.credit !== expected.credit) {
      issue('LEDGER_UNBALANCED', `account ${accountId} totals differ from its transactions`, { accountId });
    }
  }
  const { clearingMicros, availableMicros, heldMicros, revenueMicros } = tb;
  if (clearingMicros !== availableMicros + heldMicros + revenueMicros) {
    issue('LEDGER_UNBALANCED', 'clearing does not equal available plus held plus revenue',
      { clearingMicros, availableMicros, heldMicros, revenueMicros });
  }
}

function checkNegative(accounts, issue) {
  for (const accountId of Object.keys(accounts).sort(byText)) {
    const balance = normalBalance(accountId, accounts[accountId]);
    if (balance < 0) issue('NEGATIVE_BALANCE', `account ${accountId} has a negative balance`, { accountId, balance });
  }
}

function checkHolds(state, issue) {
  const { accounts, holds } = state.billing;
  const tenants = new Set(Object.keys(state.tenants));
  for (const accountId of Object.keys(accounts)) {
    const match = HELD_PATTERN.exec(accountId);
    if (match) tenants.add(match[1]);
  }
  const openByTenant = Object.create(null); // a tenant may be named like an object member, e.g. constructor
  for (const hold of Object.values(holds)) {
    tenants.add(hold.tenantId);
    if (hold.status === 'OPEN') openByTenant[hold.tenantId] = (openByTenant[hold.tenantId] ?? 0) + hold.amountMicros;
  }
  for (const tenantId of [...tenants].sort(byText)) {
    const heldId = heldAccount(tenantId);
    const heldMicros = normalBalance(heldId, accounts[heldId] ?? ZERO);
    const openHoldsMicros = openByTenant[tenantId] ?? 0;
    if (heldMicros !== openHoldsMicros) {
      issue('HOLD_MISMATCH', `tenant ${tenantId} holds ${heldMicros} but open holds total ${openHoldsMicros}`,
        { tenantId, heldMicros, openHoldsMicros });
    }
  }
}

function checkLeases(dag, issue) {
  for (const leaseId of Object.keys(dag.leases).sort(bySeq)) {
    const lease = dag.leases[leaseId];
    if (lease.status !== 'ACTIVE') continue;
    const node = dag.runs[lease.runId]?.nodes?.[lease.nodeId];
    if (!node || node.status !== 'LEASED' || node.leaseId !== leaseId || node.leaseEpoch !== lease.epoch) {
      issue('LEASE_INCONSISTENT', `active lease ${leaseId} does not hold its node`, { leaseId, runId: lease.runId, nodeId: lease.nodeId });
    }
  }
  for (const runId of Object.keys(dag.runs).sort(bySeq)) {
    const nodes = dag.runs[runId].nodes ?? {};
    for (const nodeId of Object.keys(nodes).sort(byText)) {
      const node = nodes[nodeId];
      if (node.status !== 'LEASED') continue;
      if (dag.leases[node.leaseId]?.status !== 'ACTIVE') {
        issue('LEASE_INCONSISTENT', `leased node ${runId}/${nodeId} has no active lease`, { leaseId: node.leaseId, runId, nodeId });
      }
    }
  }
}

function checkEvents(events, issue) {
  const { items, lastEventId } = events;
  const index = items.findIndex((event, i) => event.eventId !== i + 1);
  if (index !== -1) {
    issue('EVENT_SEQUENCE_GAP', `event ${index} has id ${items[index].eventId}`, { index, expected: index + 1, actual: items[index].eventId });
  } else if (lastEventId !== items.length) {
    issue('EVENT_SEQUENCE_GAP', `lastEventId ${lastEventId} differs from ${items.length} events`,
      { index: null, expected: items.length, actual: lastEventId });
  }
}

function checkLsn(items, lastLsn, issue) {
  let previous = null;
  for (const event of items) {
    if (event.lsn > lastLsn || (previous !== null && event.lsn < previous)) {
      issue('WAL_LSN_MISMATCH', `event ${event.eventId} has lsn ${event.lsn}`, { eventId: event.eventId, lsn: event.lsn, lastLsn });
      return;
    }
    previous = event.lsn;
  }
}

export function verifySystemIntegrity(state, { lastLsn = null, now = null } = {}) {
  const issues = [];
  const issue = (code, message, details) => issues.push({ code, message, details });
  const tb = trialBalance(state.billing.accounts);
  checkLedger(state.billing, tb, issue);
  checkNegative(state.billing.accounts, issue);
  checkHolds(state, issue);
  checkLeases(state.dag, issue);
  checkEvents(state.events, issue);
  if (lastLsn !== null) checkLsn(state.events.items, lastLsn, issue);
  return { ok: issues.length === 0, checkedAt: now, issues, trialBalance: tb };
}
