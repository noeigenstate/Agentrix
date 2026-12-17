import { ErrorCode } from '../errors.js';

const RETRYABLE = new Set([
  ErrorCode.NOT_LEADER,
  ErrorCode.WRONG_GROUP,
  ErrorCode.STALE_EPOCH,
  ErrorCode.SHARD_MIGRATING,
  ErrorCode.TXN_LOCKED,
  ErrorCode.TIMEOUT
]);
const RETRY_WAIT_TICKS = 5;

function isRetryable(error) {
  if (error?.meta?.retryable === false || error?.code === ErrorCode.INVALID_ARGUMENT) return false;
  if (error?.code === ErrorCode.TXN_ABORTED) return error.meta?.retryable === true || error.meta?.reason === 'WAIT_DIE_DIE';
  return RETRYABLE.has(error?.code);
}

export class TxnClient {
  constructor({ cluster, maxRetries = 20 }) {
    this.cluster = cluster;
    this.maxRetries = maxRetries;
  }

  async runTransaction(ops, { txnId, ts, maxRetries = this.maxRetries } = {}) {
    const id = txnId ?? this.cluster.nextId('txn');
    for (let attempt = 0; ; attempt += 1) {
      try {
        const options = ts === undefined ? { txnId: id, attempt } : { txnId: id, ts, attempt };
        return await this.cluster.runTransaction(ops, options);
      } catch (error) {
        if (!isRetryable(error) || attempt >= maxRetries) throw error;
        await this.cluster.waitTicks(RETRY_WAIT_TICKS);
      }
    }
  }
}
