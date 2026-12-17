import { ErrorCode, RaftKVError } from '../errors.js';
import { txnKey } from './wal-record.js';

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
  deliveries = new WeakMap();

  constructor({ host }) {
    this.host = host;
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
    await node.propose(init);
    let record = node.sm.coordinators.get(key);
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
      await node.propose(decision);
      record = node.sm.coordinators.get(key);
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
    const tx = { txnId, ts, attempt };
    const record = node.sm.coordinators.get(txnKey(tx));
    if (record && (record.status !== 'INIT' || this.host.now() < record.deadline)) {
      return { status: record.status };
    }
    const abort = { type: 'TXN_ABORT', ...tx, reason: 'PREPARE_FAILED' };
    return node.propose(abort);
  }

  async resend(groupId, record) {
    if (record.status === 'INIT' || !record.participants?.length) return;
    const active = this.deliveries.get(record);
    if (active) return active;
    const { txnId, ts, attempt = 0 } = record;
    const type = record.status === 'COMMITTED' ? 'TxnCommitReq' : 'TxnAbortReq';
    const requests = record.participants.map(async id => this.host.rpc(id, type, { txnId, ts, attempt }));
    // Delivery acknowledgments are local. A new leader can safely send the decision again.
    const delivery = Promise.allSettled(requests).then(results => {
      const done = results.every(r => r.status === 'fulfilled' && r.value?.status === record.status);
      if (done) this.deliveries.set(record, null);
      else this.deliveries.delete(record);
    });
    this.deliveries.set(record, delivery);
    return delivery;
  }
}
