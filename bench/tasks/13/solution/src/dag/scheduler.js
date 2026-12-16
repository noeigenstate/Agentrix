import { isDeepStrictEqual } from 'node:util';
import { ConflictError, InvalidStateError, NotFoundError, ValidationError } from '../core/errors.js';
import {
  formatSeqId, isPlainObject, parseSeqId, validateIdempotencyKey, validateIntInRange,
  validateMicros, validateTenantId, validateWorkflowId,
} from '../core/validators.js';
import { noChange } from '../storage/walEngine.js';
import { appendEvent } from '../events/eventBus.js';
import { holdOnDraft, settleOnDraft } from '../billing/ledgerService.js';
import { ancestors, computeBackoffMs, computeNodeMaxCost, descendants, resolveParams, validateWorkflowSpec } from './graph.js';

export const RUN_STATUSES = ['RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED'];
export const NODE_STATUSES = ['WAITING', 'READY', 'LEASED', 'RETRY_WAIT', 'SUCCEEDED', 'DEAD_LETTERED', 'SKIPPED', 'CANCELLED'];
const terminal = new Set(['SUCCEEDED', 'DEAD_LETTERED', 'SKIPPED', 'CANCELLED']);

function invalid(field) {
  throw new ValidationError(`Invalid ${field}`, { details: { field } });
}

export function opaqueId(value, field) {
  if (typeof value !== 'string') invalid(field);
  return value.trim();
}

export function ownedRecord(records, id, tenantId) {
  if (!Object.hasOwn(records, id) || (tenantId !== null && records[id].tenantId !== tenantId)) {
    throw new NotFoundError('Record not found');
  }
  return records[id];
}

export function matchingRecords(records, tenantId, status, statuses) {
  if (tenantId !== null) tenantId = validateTenantId(tenantId);
  if (status !== null && !statuses.includes(status)) invalid('status');
  return Object.values(records).filter(record =>
    (tenantId === null || record.tenantId === tenantId) && (status === null || record.status === status));
}

export async function commitDag(engine, op, data) {
  const { value } = await engine.commit(op, data);
  return structuredClone(value);
}

export function runEvent(draft, ctx, { tenantId, runId }, type, nodeId = null, data = {}) {
  appendEvent(draft, ctx, { tenantId, runId, type, nodeId, data });
}

function reserve(draft, ctx, run, amountMicros) {
  if (!amountMicros) return;
  run.heldMicros = validateMicros(run.heldMicros + amountMicros, 'heldMicros');
  const { hold } = holdOnDraft(draft, ctx, { tenantId: run.tenantId, runId: run.runId, amountMicros });
  run.holdId = hold.holdId;
  run.holdIds.push(hold.holdId);
}

function finishRun(draft, ctx, run, status) {
  run.status = status;
  run.finishedAt = run.updatedAt = ctx.at;
  runEvent(draft, ctx, run, `run.${status.toLowerCase()}`, null, { costMicros: run.costMicros });
  if (run.holdId === null) return;
  settleOnDraft(draft, ctx, { holdId: run.holdId, actualMicros: run.unsettledMicros });
  run.unsettledMicros = 0;
  run.holdId = null;
}

function checkFinished(draft, ctx, run) {
  run.updatedAt = ctx.at;
  const nodes = Object.values(run.nodes);
  if (run.status !== 'RUNNING' || !nodes.every(node => terminal.has(node.status))) return;
  finishRun(draft, ctx, run, nodes.every(node => node.status === 'SUCCEEDED') ? 'SUCCEEDED' : 'FAILED');
}

export function endLease(lease, node, status, at) {
  lease.status = status;
  lease.endedAt = at;
  node.leaseId = node.workerId = node.leaseExpiresAt = null;
}

function deadLetter(draft, ctx, run, node, error, costMicros) {
  const { tenantId, runId, workflowId } = run;
  const { nodeId, attempts } = node;
  const dlqId = formatSeqId('dlq', ++draft.counters.dlq);
  draft.dag.dlq[dlqId] = { dlqId, tenantId, runId, nodeId, attempts, error, status: 'OPEN', createdAt: ctx.at, replayedAt: null };
  Object.assign(node, { status: 'DEAD_LETTERED', dlqId, lastError: error, finishedAt: ctx.at });
  runEvent(draft, ctx, run, 'node.dead_lettered', nodeId, { dlqId, attempts, error, costMicros });

  const skipped = run.onFailure === 'FAIL_RUN' ? run.topoOrder : descendants(draft.dag.workflows[`${tenantId}/${workflowId}`].nodes, nodeId);
  const targets = new Set(skipped);
  for (const id of run.topoOrder) {
    const other = run.nodes[id];
    if (!targets.has(id) || !['WAITING', 'READY', 'RETRY_WAIT'].includes(other.status)) continue;
    Object.assign(other, { status: 'SKIPPED', nextAttemptAt: null, finishedAt: ctx.at });
    runEvent(draft, ctx, run, 'node.skipped', id);
  }
}

export function failAttempt(draft, ctx, run, node, error, costMicros) {
  const failing = run.onFailure === 'FAIL_RUN' && Object.values(run.nodes).some(item => item.status === 'DEAD_LETTERED');
  if (error.retryable && node.attempts <= node.maxRetries && !failing) {
    const nextAttemptAt = ctx.at + computeBackoffMs(node, node.attempts);
    Object.assign(node, { status: 'RETRY_WAIT', nextAttemptAt, lastError: error });
    runEvent(draft, ctx, run, 'node.retry_scheduled', node.nodeId, { attempt: node.attempts, nextAttemptAt, error, costMicros });
  } else {
    deadLetter(draft, ctx, run, node, error, costMicros);
  }
  checkFinished(draft, ctx, run);
}

function makeReady(dag, run, node) {
  if (!node.deps.every(id => run.nodes[id].status === 'SUCCEEDED')) return false;
  const workflow = dag.workflows[`${run.tenantId}/${run.workflowId}`];
  const outputs = Object.fromEntries(ancestors(workflow.nodes, node.nodeId).map(id => [id, run.nodes[id].output]));
  node.resolvedParams = resolveParams(node.params, { input: run.input, outputs });
  node.status = 'READY';
  return true;
}

export function advanceRun(draft, ctx, run) {
  for (const id of run.topoOrder) {
    const node = run.nodes[id];
    if (node.status !== 'WAITING') continue;
    try {
      if (makeReady(draft.dag, run, node)) runEvent(draft, ctx, run, 'node.ready', id);
    } catch (err) {
      if (err.code !== 'TEMPLATE_UNRESOLVED') throw err;
      deadLetter(draft, ctx, run, node, { code: err.code, message: err.message, retryable: false }, 0);
    }
  }
  checkFinished(draft, ctx, run);
}

function createWorkflow(draft, { tenantId, spec }, ctx) {
  const { workflowId, nodes } = spec;
  const key = `${tenantId}/${workflowId}`;
  if (!Object.hasOwn(draft.tenants, tenantId)) throw new NotFoundError('Tenant not found');
  if (draft.dag.workflows[key]) throw new ConflictError('Workflow already exists', { code: 'WORKFLOW_EXISTS' });
  const workflow = { tenantId, ...spec, createdAt: ctx.at };
  draft.dag.workflows[key] = workflow;
  appendEvent(draft, ctx, { tenantId, type: 'workflow.created', data: { workflowId, nodeCount: nodes.length } });
  return workflow;
}

function newNode({ id, ...definition }) {
  return [id, {
    nodeId: id, ...definition, resolvedParams: null, status: 'WAITING', attempts: 0, leaseEpoch: 0,
    leaseId: null, workerId: null, leaseExpiresAt: null, nextAttemptAt: null, output: null, lastError: null,
    costMicros: 0, dlqId: null, startedAt: null, finishedAt: null,
  }];
}

function submitRun(draft, { tenantId, workflowId, input, idempotencyKey }, ctx) {
  const { dag } = draft;
  const workflow = ownedRecord(dag.workflows, `${tenantId}/${workflowId}`, tenantId);
  const key = `${tenantId}/${idempotencyKey}`;
  const fingerprint = { workflowId, input };
  const previous = idempotencyKey === null ? null : dag.runIdempotency[key];
  if (previous) {
    if (!isDeepStrictEqual(previous.fingerprint, fingerprint)) {
      throw new ConflictError('Run key reused', { code: 'IDEMPOTENCY_KEY_REUSED' });
    }
    return noChange(dag.runs[previous.runId]);
  }

  const runId = formatSeqId('run', ++draft.counters.run);
  const run = {
    runId, tenantId, workflowId, status: 'RUNNING', onFailure: workflow.onFailure, input, topoOrder: [...workflow.topoOrder],
    nodes: Object.fromEntries(structuredClone(workflow.nodes).map(newNode)), holdId: null, holdIds: [],
    heldMicros: 0, costMicros: 0, unsettledMicros: 0, idempotencyKey, cancelReason: null,
    createdAt: ctx.at, updatedAt: ctx.at, finishedAt: null,
  };
  dag.runs[runId] = run;
  if (idempotencyKey !== null) dag.runIdempotency[key] = { fingerprint, runId };
  const heldMicros = workflow.nodes.reduce((sum, node) => sum + computeNodeMaxCost(node), 0);
  runEvent(draft, ctx, run, 'run.created', null, { workflowId, heldMicros });
  reserve(draft, ctx, run, heldMicros);
  advanceRun(draft, ctx, run);
  return run;
}

function cancelRun(draft, { tenantId, runId, reason }, ctx) {
  const run = ownedRecord(draft.dag.runs, runId, tenantId);
  if (run.status !== 'RUNNING') throw new InvalidStateError('Run is not running', { code: 'RUN_NOT_RUNNING' });
  for (const id of run.topoOrder) {
    const node = run.nodes[id];
    if (terminal.has(node.status)) continue;
    if (node.status === 'LEASED') endLease(draft.dag.leases[node.leaseId], node, 'REVOKED', ctx.at);
    Object.assign(node, { status: 'CANCELLED', nextAttemptAt: null, finishedAt: ctx.at });
    runEvent(draft, ctx, run, 'node.cancelled', id);
  }
  run.cancelReason = reason;
  finishRun(draft, ctx, run, 'CANCELLED');
  return run;
}

function replayDlq(draft, { tenantId, dlqId, extraRetries, overrideParams }, ctx) {
  const { dag } = draft;
  const entry = ownedRecord(dag.dlq, dlqId, tenantId);
  if (entry.status !== 'OPEN') throw new InvalidStateError('Dead letter is not open', { code: 'DLQ_NOT_OPEN' });
  const run = dag.runs[entry.runId];
  if (run.status !== 'FAILED') throw new InvalidStateError('Run has not failed', { code: 'RUN_NOT_FAILED' });

  const target = run.nodes[entry.nodeId];
  target.params = overrideParams ?? target.params;
  target.maxRetries = extraRetries;
  const blocked = new Set();
  const ready = [];
  let heldMicros = 0;
  // In topological order a blocked dependency always precedes its descendants.
  for (const id of run.topoOrder) {
    const node = run.nodes[id];
    if (node !== target && (node.status === 'DEAD_LETTERED' || node.deps.some(dep => blocked.has(dep)))) {
      blocked.add(id);
      continue;
    }
    if (node !== target && node.status !== 'SKIPPED') continue;
    Object.assign(node, {
      status: 'WAITING', attempts: 0, output: null, resolvedParams: null, lastError: null, dlqId: null,
      nextAttemptAt: null, leaseId: null, workerId: null, leaseExpiresAt: null, finishedAt: null,
    });
    if (makeReady(dag, run, node)) ready.push(id);
    heldMicros += computeNodeMaxCost(node);
  }
  runEvent(draft, ctx, run, 'dlq.replayed', entry.nodeId, { dlqId, extraRetries, heldMicros });
  reserve(draft, ctx, run, heldMicros);
  Object.assign(entry, { status: 'REPLAYED', replayedAt: ctx.at });
  Object.assign(run, { status: 'RUNNING', updatedAt: ctx.at, finishedAt: null });
  for (const id of ready) runEvent(draft, ctx, run, 'node.ready', id);
  return run;
}

function listRuns(dag, { tenantId = null, status = null, workflowId = null, limit = 50, cursor = null }) {
  const matches = matchingRecords(dag.runs, tenantId, status, RUN_STATUSES);
  if (workflowId !== null) workflowId = validateWorkflowId(workflowId);
  validateIntInRange(limit, 'limit', 1, 500);
  const after = cursor === null ? 0 : parseSeqId(opaqueId(cursor, 'cursor'), 'run');
  const number = run => parseSeqId(run.runId, 'run');
  const sorted = matches.filter(run => (!workflowId || run.workflowId === workflowId) && number(run) > after)
    .sort((a, b) => number(a) - number(b));
  return { items: sorted.slice(0, limit), nextCursor: sorted.length > limit ? sorted[limit - 1].runId : null };
}

export function createScheduler({ engine }) {
  engine.register('workflow.create', createWorkflow);
  engine.register('run.submit', submitRun);
  engine.register('run.cancel', cancelRun);
  engine.register('dlq.replay', replayDlq);
  const read = fn => structuredClone(engine.read(state => fn(state.dag)));
  return {
    async createWorkflow(tenantId, spec) {
      return commitDag(engine, 'workflow.create', { tenantId: validateTenantId(tenantId), spec: validateWorkflowSpec(spec) });
    },
    getWorkflow(tenantId, workflowId) {
      tenantId = validateTenantId(tenantId);
      return read(dag => ownedRecord(dag.workflows, `${tenantId}/${validateWorkflowId(workflowId)}`, tenantId));
    },
    listWorkflows(tenantId) {
      tenantId = validateTenantId(tenantId);
      return read(dag => Object.values(dag.workflows).filter(item => item.tenantId === tenantId)
        .sort((a, b) => a.workflowId < b.workflowId ? -1 : 1));
    },
    async submitRun({ tenantId, workflowId, input = {}, idempotencyKey = null }) {
      tenantId = validateTenantId(tenantId);
      workflowId = validateWorkflowId(workflowId);
      if (!isPlainObject(input)) invalid('input');
      return commitDag(engine, 'run.submit', { tenantId, workflowId, input, idempotencyKey: validateIdempotencyKey(idempotencyKey) });
    },
    getRun(tenantId, runId) {
      if (tenantId !== null) tenantId = validateTenantId(tenantId);
      return read(dag => ownedRecord(dag.runs, opaqueId(runId, 'runId'), tenantId));
    },
    listRuns(options = {}) {
      return read(dag => listRuns(dag, options));
    },
    async cancelRun({ tenantId, runId, reason = '' }) {
      return commitDag(engine, 'run.cancel', { tenantId: validateTenantId(tenantId), runId: opaqueId(runId, 'runId'), reason });
    },
    listDlq({ tenantId = null, status = null } = {}) {
      return read(dag => matchingRecords(dag.dlq, tenantId, status, ['OPEN', 'REPLAYED'])
        .sort((a, b) => parseSeqId(a.dlqId, 'dlq') - parseSeqId(b.dlqId, 'dlq')));
    },
    async replayDlq({ tenantId, dlqId, extraRetries = 1, overrideParams = null }) {
      tenantId = validateTenantId(tenantId);
      dlqId = opaqueId(dlqId, 'dlqId');
      validateIntInRange(extraRetries, 'extraRetries', 0, 10);
      if (overrideParams !== null && !isPlainObject(overrideParams)) invalid('overrideParams');
      return commitDag(engine, 'dlq.replay', { tenantId, dlqId, extraRetries, overrideParams });
    },
  };
}
