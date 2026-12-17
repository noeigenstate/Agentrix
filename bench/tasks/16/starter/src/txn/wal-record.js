import { ErrorCode, RaftKVError } from '../errors.js';
import { keyInRange } from '../util/encoding.js';

export function txnKey({ txnId, attempt = 0 } = {}) {
  if (typeof txnId !== 'string' || !txnId || !Number.isSafeInteger(attempt) || attempt < 0) {
    throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid transaction identity');
  }
  return JSON.stringify([txnId, attempt]);
}

function checkRange(sm, key, epoch) {
  for (const { startKey, endKey, freezeEpoch } of sm.frozenRanges ?? []) {
    if (!keyInRange(key, startKey, endKey)) continue;
    if (epoch < freezeEpoch) {
      throw new RaftKVError(ErrorCode.STALE_EPOCH, 'Transaction preceded the range freeze', {
        currentEpoch: freezeEpoch, requestEpoch: epoch
      });
    }
    throw new RaftKVError(ErrorCode.SHARD_MIGRATING, 'Transaction key is frozen', {
      shardId: sm.migration?.shardId, groupId: sm.groupId, epoch
    });
  }
}

function prepare(sm, command, id) {
  const prev = sm.participants.get(id);
  const { txnId, ops, epoch } = command;
  if (prev?.status === 'ABORTED') {
    throw new RaftKVError(ErrorCode.TXN_ABORTED, 'Transaction already aborted', {
      txnId, reason: 'EXPLICIT_ABORT', retryable: false
    });
  }
  if (prev) return { status: 'PREPARED', reads: [...prev.reads] };
  if (!Array.isArray(ops) || !ops.length || !Number.isSafeInteger(epoch) || epoch < 1) {
    throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid transaction prepare');
  }

  try {
    let waiting = false;
    for (const op of ops) {
      checkRange(sm, op?.key, epoch);
      if (sm.locks.acquire(op?.key, command) === 'WAIT') waiting = true;
    }
    if (waiting) return { status: 'WAIT' };

    const reads = [];
    const writes = new Map();
    for (const { type, key, value } of ops) {
      if (type === 'GET') reads.push(writes.has(key) ? writes.get(key) : sm.engine.get(key));
      else if (type === 'PUT' && typeof value === 'string') writes.set(key, value);
      else if (type === 'DEL') writes.set(key, null);
      else throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid transaction operation');
    }
    sm.participants.set(id, { ...command, status: 'PREPARED', reads, stagedWrites: [...writes] });
    return { status: 'PREPARED', reads: [...reads] };
  } finally {
    if (!sm.participants.has(id)) sm.locks.release(command);
  }
}

function decide(sm, command, id) {
  const prev = sm.coordinators.get(id);
  if (prev && (prev.status !== 'INIT' || command.type === 'TXN_INIT')) return { status: prev.status };
  let status = 'INIT';
  if (command.type === 'TXN_COMMIT') {
    if (!prev) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Cannot commit an unknown transaction');
    status = 'COMMITTED';
  }
  if (command.type === 'TXN_ABORT') status = 'ABORTED';
  sm.coordinators.set(id, { ...prev, ...command, status });
  return { status };
}

function finish(sm, command, id) {
  const prev = sm.participants.get(id);
  if (prev && prev.status !== 'PREPARED') return { status: prev.status };
  const commit = command.type === 'TXN_COMMIT_PARTICIPANT';
  if (commit) {
    if (!prev) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Cannot commit without prepare');
    for (const [key, value] of prev.stagedWrites) {
      if (value === null) sm.engine.del(key);
      else sm.engine.put(key, value);
    }
  }
  // An abort may arrive before its prepare. Keep the decision for late messages.
  const status = commit ? 'COMMITTED' : 'ABORTED';
  sm.participants.set(id, { ...prev, ...command, status, stagedWrites: [] });
  sm.locks.release(command);
  return { status };
}

export function applyTxnRecord(sm, command, index) {
  const id = txnKey(command);
  if (!Number.isSafeInteger(command.ts) || command.ts < 1) {
    throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid transaction timestamp');
  }
  if (command.type === 'TXN_INIT' || command.type === 'TXN_PREPARE') {
    if (!Number.isSafeInteger(command.deadline) || command.deadline < 0) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid transaction deadline');
    }
  }
  switch (command.type) {
    case 'TXN_INIT':
    case 'TXN_COMMIT':
    case 'TXN_ABORT':
      return decide(sm, command, id);
    case 'TXN_PREPARE':
      return prepare(sm, command, id);
    case 'TXN_COMMIT_PARTICIPANT':
    case 'TXN_ABORT_PARTICIPANT':
      return finish(sm, command, id);
    default:
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Unknown transaction record');
  }
}
