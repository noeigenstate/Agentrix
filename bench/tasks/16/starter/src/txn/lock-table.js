import { ErrorCode, RaftKVError } from '../errors.js';
import { txnKey } from './wal-record.js';

export class LockTable {
  #held = new Map();

  get(key) {
    return null;
  }

  acquire(key, { txnId, ts, attempt = 0 }) {
    if (typeof key !== 'string' || !key || !Number.isSafeInteger(ts) || ts < 1) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid lock request');
    }
    const tx = { txnId, ts, attempt };
    const id = txnKey(tx);
    const owner = this.#held.get(key);
    if (!owner) {
      this.#held.set(key, tx);
      return 'ACQUIRED';
    }
    if (txnKey(owner) === id) return 'ACQUIRED';
    return 'WAIT';
  }

  release(tx) {
    const id = txnKey(tx);
    for (const [key, owner] of this.#held) {
      if (txnKey(owner) === id) this.#held.delete(key);
    }
  }

  snapshot() {
    return Array.from(this.#held, ([key, tx]) => [key, { ...tx }]);
  }

  restore(data) {
    this.#held = new Map(data.map(([key, tx]) => [key, { ...tx }]));
  }
}
