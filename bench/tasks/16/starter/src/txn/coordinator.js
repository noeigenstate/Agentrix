import { ErrorCode, RaftKVError } from '../errors.js';
import { applyTxnRecord, txnKey } from './wal-record.js';

function groupOps(host, ops, epoch) {
  const groups = new Map();
  let minKey;
  let coordinatorGroupId;
  let readIndex = 0;
  for (const op of ops) {
    if (typeof op?.key !== 'string' || !op.key || !['GET', 'PUT', 'DEL'].includes(op.type)
        || (op.type === 'PUT' && typeof op.value !== 'string')) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid transaction operation');
    }
    const { groupId } = host.router.route(op.key, { epoch });
    if (minKey === undefined || op.key < minKey) {
      minKey = op.key;
      coordinatorGroupId = groupId;
    }
    if (!groups.has(groupId)) groups.set(groupId, { ops: [], positions: [] });
    const group = groups.get(groupId);
    group.ops.push(op);
    if (op.type === 'GET') group.positions.push(readIndex++);
  }
  return { groups, coordinatorGroupId };
}

async function prepareAll(host, tx, coordinatorGroupId, epoch, groups) {
  const reads = [];
  await Promise.all(Array.from(groups, async ([groupId, { ops, positions }]) => {
    const result = await host.rpc(groupId, 'TxnPrepareReq', { ...tx, coordinatorGroupId, epoch, ops });
    if (result?.status !== 'PREPARED' || !Array.isArray(result.reads) || result.reads.length !== positions.length) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid prepare response');
    }
    positions.forEach((position, i) => { reads[position] = result.reads[i]; });
  }));
  return reads;
}

export class TxnCoordinator {
  #local = new Map();

  constructor({ host }) {
    this.host = host;
  }

  #state(node) {
    let state = this.#local.get(node.groupId);
    if (!state || state.term !== node.currentTerm) {
      state = { term: node.currentTerm, coordinators: new Map() };
      this.#local.set(node.groupId, state);
    }
    return state;
  }

  async run(ops, { txnId, ts, attempt = 0 } = {}) {
    const key = txnKey({ txnId, attempt });
    if (!Array.isArray(ops) || !ops.length || (ts !== undefined && (!Number.isSafeInteger(ts) || ts < 1))) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid transaction');
    }
    const { host } = this;
    const { epoch } = host.getShardMap();
    const { groups, coordinatorGroupId } = groupOps(host, ops, epoch);
    const node = host.getGroup(coordinatorGroupId);
    if (!node.isLeader()) throw host.leaderError(coordinatorGroupId);

    const stamp = await host.rpc('meta', 'TxnPrepareReq', ts === undefined ? { txnId } : { txnId, ts });
    const tx = { txnId, ts: stamp.ts, attempt };
    const deadline = host.now() + host.options.txnTimeoutTicks;
    const init = { type: 'TXN_INIT', ...tx, ops, epoch, participants: [...groups.keys()], deadline };
    const state = this.#state(node);
    applyTxnRecord(state, init);
    let record = state.coordinators.get(key);
    if (record.status === 'INIT') {
      let decision = { type: 'TXN_ABORT', ...tx, reason: 'PREPARE_FAILED' };
      if (record.epoch === epoch && record.deadline > host.now()) {
        try {
          const reads = await prepareAll(host, tx, coordinatorGroupId, epoch, groups);
          decision = { type: 'TXN_COMMIT', ...tx, reads };
        } catch (error) {
          if (error?.code === ErrorCode.TXN_ABORTED) decision.reason = error.meta.reason;
        }
      }
      applyTxnRecord(state, decision);
      record = state.coordinators.get(key);
    }

    await this.resend(coordinatorGroupId, record);
    if (record.status === 'ABORTED') {
      const reason = record.reason ?? 'EXPLICIT_ABORT';
      const retryable = reason === 'WAIT_DIE_DIE' || reason === 'LOCK_CONFLICT';
      throw new RaftKVError(ErrorCode.TXN_ABORTED, 'Transaction aborted', { txnId, reason, retryable });
    }
    return { txnId, ts: record.ts, status: 'COMMITTED', reads: [...(record.reads ?? [])] };
  }

  async query(groupId, { txnId, ts, attempt = 0 }) {
    const node = this.host.getGroup(groupId);
    await node.readIndex();
    const state = this.#state(node);
    const tx = { txnId, ts, attempt };
    const record = state.coordinators.get(txnKey(tx));
    if (record && (record.status !== 'INIT' || this.host.now() < record.deadline)) {
      return { status: record.status };
    }
    const abort = { type: 'TXN_ABORT', ...tx, reason: 'PREPARE_FAILED' };
    return applyTxnRecord(state, abort);
  }

  async resend(groupId, record) {
    if (record.status === 'INIT' || !record.participants?.length) return;
    const { txnId, ts, attempt = 0 } = record;
    const type = record.status === 'COMMITTED' ? 'TxnCommitReq' : 'TxnAbortReq';
    const requests = record.participants.map(async id => this.host.rpc(id, type, { txnId, ts, attempt }));
    await Promise.allSettled(requests);
  }
}
