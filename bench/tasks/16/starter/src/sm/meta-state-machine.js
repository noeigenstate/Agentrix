import { ErrorCode, RaftKVError } from '../errors.js';
import { ShardMap } from '../shard/shard-map.js';

export class MetaStateMachine {
  #timestamps = new Map();
  #maxTs = 0;

  constructor({ shardMap }) {
    this.shardMap = new ShardMap(shardMap);
  }

  apply(command, index, term) {
    switch (command?.type) {
      case 'SPLIT_PREPARE': return this.shardMap.prepareSplit(command);
      case 'SPLIT_COMMIT': return this.shardMap.commitSplit(command);
      case 'TXN_TS': return this.#timestamp(command);
      default: throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Unknown metadata command');
    }
  }

  #timestamp({ txnId, ts = this.#maxTs + 1 }) {
    if (typeof txnId !== 'string' || !txnId) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Expected a transaction ID');
    if (this.#timestamps.has(txnId)) return { ts: this.#timestamps.get(txnId) };
    if (!Number.isSafeInteger(ts) || ts <= this.#maxTs) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Timestamp must exceed all previous timestamps');
    }
    this.#timestamps.set(txnId, ts);
    this.#maxTs = ts;
    return { ts };
  }

  snapshot() {
    return { shardMap: this.shardMap.toJSON(), timestamps: [...this.#timestamps], maxTs: this.#maxTs };
  }

  restore(data) {
    this.shardMap = new ShardMap(data.shardMap);
    this.#timestamps = new Map(data.timestamps);
    this.#maxTs = data.maxTs;
  }
}
