import { LeaseConflictError, NotFoundError, ValidationError } from '../core/errors.js';
import { formatSeqId, isPlainObject, parseSeqId, validateIntInRange, validateTenantId, validateWorkerId } from '../core/validators.js';
import { noChange } from '../storage/walEngine.js';
import { computeAttemptCost } from './graph.js';
import { advanceRun, commitDag, endLease, failAttempt, matchingRecords, opaqueId, ownedRecord, runEvent } from './scheduler.js';

export const LEASE_STATUSES = ['ACTIVE', 'COMPLETED', 'FAILED', 'EXPIRED', 'REVOKED'];

function byLeaseId(a, b) {
  return parseSeqId(a.leaseId, 'lse') - parseSeqId(b.leaseId, 'lse');
}

function finishAttempt(draft, ctx, lease, status, { output, error }) {
  const { runId, nodeId, leaseId, attempt } = lease;
  const run = draft.dag.runs[runId];
  const node = run.nodes[nodeId];
  endLease(lease, node, status, ctx.at);
  const end = status === 'EXPIRED' ? lease.expiresAt : ctx.at;
  const billedMs = Math.min(node.timeoutMs, Math.max(0, end - lease.claimedAt));
  const costMicros = computeAttemptCost(node, attempt, billedMs);
  node.costMicros += costMicros;
  run.costMicros += costMicros;
  run.unsettledMicros += costMicros;
  if (status === 'COMPLETED') {
    Object.assign(node, { status: 'SUCCEEDED', output: output ?? null, finishedAt: ctx.at });
    runEvent(draft, ctx, run, 'node.succeeded', nodeId, { leaseId, attempt, costMicros });
    advanceRun(draft, ctx, run);
  } else {
    failAttempt(draft, ctx, run, node, error, costMicros);
  }
}

function reclaim(draft, ctx) {
  const expired = Object.values(draft.dag.leases)
    .filter(lease => lease.status === 'ACTIVE' && lease.expiresAt <= ctx.at)
    .sort(byLeaseId);
  for (const lease of expired) {
    const { leaseId, epoch, nodeId } = lease;
    runEvent(draft, ctx, lease, 'node.lease_expired', nodeId, { leaseId, epoch });
    finishAttempt(draft, ctx, lease, 'EXPIRED', {
      error: { code: 'LEASE_EXPIRED', message: 'Lease expired', retryable: true },
    });
  }
  return expired.map(lease => lease.leaseId);
}

function nextCandidate(dag, tenantId, at) {
  const runs = Object.values(dag.runs).filter(run => run.tenantId === tenantId && run.status === 'RUNNING')
    .sort((a, b) => a.createdAt - b.createdAt || parseSeqId(a.runId, 'run') - parseSeqId(b.runId, 'run'));
  for (const run of runs) {
    for (const id of Object.keys(run.nodes).sort()) {
      const node = run.nodes[id];
      if (node.status === 'READY' || (node.status === 'RETRY_WAIT' && node.nextAttemptAt <= at)) return { run, node };
    }
  }
  return null;
}

function claim(draft, { tenantId, workerId, leaseTtlMs, maxConcurrentWorkers }, ctx) {
  if (!Object.hasOwn(draft.tenants, tenantId)) throw new NotFoundError('Tenant not found');
  const reclaimed = reclaim(draft, ctx);
  const active = Object.values(draft.dag.leases).filter(lease => lease.status === 'ACTIVE');
  const available = active.length < maxConcurrentWorkers
    && active.filter(lease => lease.tenantId === tenantId).length < draft.tenants[tenantId].maxConcurrentLeases;
  const candidate = available && nextCandidate(draft.dag, tenantId, ctx.at);
  if (!candidate) return reclaimed.length ? null : noChange(null);

  const { run, node } = candidate;
  const { runId } = run;
  const { nodeId, handler, resolvedParams, timeoutMs } = node;
  const attempt = ++node.attempts;
  const epoch = ++node.leaseEpoch;
  const leaseId = formatSeqId('lse', ++draft.counters.lse);
  const lease = {
    leaseId, tenantId, runId, nodeId, workerId, epoch, attempt, status: 'ACTIVE', ttlMs: leaseTtlMs,
    claimedAt: ctx.at, expiresAt: ctx.at + leaseTtlMs, endedAt: null,
  };
  draft.dag.leases[leaseId] = lease;
  Object.assign(node, { status: 'LEASED', leaseId, workerId, leaseExpiresAt: lease.expiresAt, nextAttemptAt: null });
  node.startedAt ??= ctx.at;
  run.updatedAt = ctx.at;
  runEvent(draft, ctx, run, 'node.leased', nodeId, { leaseId, workerId, epoch, attempt });
  return { lease, task: { leaseId, runId, nodeId, handler, params: resolvedParams, attempt, epoch, timeoutMs } };
}

function updateLease(draft, data, ctx) {
  const { tenantId, leaseId, workerId, epoch } = data;
  const lease = ownedRecord(draft.dag.leases, leaseId, tenantId);
  const run = draft.dag.runs[lease.runId];
  const node = run.nodes[lease.nodeId];
  let reason;
  if (lease.status !== 'ACTIVE') reason = 'STATUS';
  else if (lease.workerId !== workerId) reason = 'WORKER';
  else if (lease.epoch !== epoch || node.leaseEpoch !== epoch) reason = 'EPOCH';
  else if (lease.expiresAt <= ctx.at) reason = 'EXPIRED';
  if (reason) {
    throw new LeaseConflictError('Lease rejected', { code: 'LEASE_FENCING_MISMATCH', details: { leaseId, reason } });
  }

  if (ctx.op === 'lease.heartbeat') {
    lease.expiresAt = ctx.at + lease.ttlMs;
    node.leaseExpiresAt = lease.expiresAt;
    run.updatedAt = ctx.at;
  } else {
    finishAttempt(draft, ctx, lease, ctx.op === 'lease.complete' ? 'COMPLETED' : 'FAILED', data);
  }
  return lease;
}

function credentials({ tenantId, leaseId, workerId, epoch }) {
  workerId = validateWorkerId(workerId);
  validateIntInRange(epoch, 'epoch', 1, Number.MAX_SAFE_INTEGER);
  return { tenantId: validateTenantId(tenantId), leaseId: opaqueId(leaseId, 'leaseId'), workerId, epoch };
}

function validateError(error) {
  const { code, message = '', retryable = true } = error ?? {};
  if (!isPlainObject(error) || typeof code !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(code)
      || typeof message !== 'string' || message.length > 500 || typeof retryable !== 'boolean') {
    throw new ValidationError('Invalid failure report', { details: { field: 'error' } });
  }
  return { code, message, retryable };
}

export function createLeaseManager({ engine, maxConcurrentWorkers = 16, defaultLeaseTtlMs = 10000 }) {
  validateIntInRange(maxConcurrentWorkers, 'maxConcurrentWorkers', 1, 1024);
  validateIntInRange(defaultLeaseTtlMs, 'defaultLeaseTtlMs', 1000, 600000);
  engine.register('lease.claim', claim);
  engine.register('lease.heartbeat', updateLease);
  engine.register('lease.complete', updateLease);
  engine.register('lease.fail', updateLease);
  engine.register('lease.reclaim', (draft, data, ctx) => {
    const ids = reclaim(draft, ctx);
    return ids.length ? ids : noChange(ids);
  });
  return {
    async claim({ tenantId, workerId, leaseTtlMs = defaultLeaseTtlMs }) {
      tenantId = validateTenantId(tenantId);
      workerId = validateWorkerId(workerId);
      validateIntInRange(leaseTtlMs, 'leaseTtlMs', 1000, 600000);
      // Persist the limit so replay is independent of the next process's configuration.
      return commitDag(engine, 'lease.claim', { tenantId, workerId, leaseTtlMs, maxConcurrentWorkers });
    },
    async heartbeat(args) {
      return commitDag(engine, 'lease.heartbeat', credentials(args));
    },
    async complete(args) {
      return commitDag(engine, 'lease.complete', { ...credentials(args), output: args.output ?? null });
    },
    async fail(args) {
      return commitDag(engine, 'lease.fail', { ...credentials(args), error: validateError(args.error) });
    },
    async reclaimExpired() {
      return commitDag(engine, 'lease.reclaim', null);
    },
    getLease(tenantId, leaseId) {
      if (tenantId !== null) tenantId = validateTenantId(tenantId);
      return structuredClone(engine.read(({ dag }) => ownedRecord(dag.leases, opaqueId(leaseId, 'leaseId'), tenantId)));
    },
    listLeases({ tenantId = null, status = null } = {}) {
      return structuredClone(engine.read(({ dag }) => matchingRecords(dag.leases, tenantId, status, LEASE_STATUSES).sort(byLeaseId)));
    },
  };
}
