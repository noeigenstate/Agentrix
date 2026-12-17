import { ErrorCode, RaftKVError } from '../errors.js';

export class TxnParticipant {
  constructor({ host }) {
    this.host = host;
  }

  async prepare(groupId, { txnId, ts, attempt = 0, coordinatorGroupId, epoch, ops }) {
    if (typeof coordinatorGroupId !== 'string' || !coordinatorGroupId || !Array.isArray(ops) || !ops.length) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid transaction prepare');
    }
    const { host } = this;
    const node = host.getGroup(groupId);
    const start = host.now();
    const deadline = start + host.options.txnTimeoutTicks;
    const waitUntil = start + host.options.txnWaitTimeoutTicks;
    const command = { type: 'TXN_PREPARE', txnId, ts, attempt, coordinatorGroupId, epoch, ops, deadline };
    for (;;) {
      for (const op of ops) host.router.route(op?.key, { epoch, groupId });
      const result = await node.propose(command);
      if (result.status !== 'WAIT') return result;
      if (host.now() >= waitUntil) {
        throw new RaftKVError(ErrorCode.TXN_ABORTED, 'Lock wait timed out', {
          txnId, reason: 'LOCK_CONFLICT', retryable: true
        });
      }
      await host.waitTicks(1);
    }
  }

  async commit(groupId, { txnId, ts, attempt = 0 }) {
    return this.host.getGroup(groupId).propose({ type: 'TXN_COMMIT_PARTICIPANT', txnId, ts, attempt });
  }

  async abort(groupId, { txnId, ts, attempt = 0 }) {
    return this.host.getGroup(groupId).propose({ type: 'TXN_ABORT_PARTICIPANT', txnId, ts, attempt });
  }
}
