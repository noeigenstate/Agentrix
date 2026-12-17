import { ErrorCode, RaftKVError } from '../errors.js';
import { ShardRouter } from '../shard/router.js';

const RETRYABLE = new Set([
  ErrorCode.NOT_LEADER,
  ErrorCode.WRONG_GROUP,
  ErrorCode.STALE_EPOCH,
  ErrorCode.SHARD_MIGRATING,
  ErrorCode.TIMEOUT
]);
const RETRY_WAIT_TICKS = 5;

export class KvClient {
  #seqNo = 0;
  #shardMap = null;
  #router;

  constructor({ cluster, clientId, maxRetries = 20 }) {
    this.cluster = cluster;
    this.clientId = clientId ?? cluster.nextId('client');
    this.maxRetries = maxRetries;
    this.#router = new ShardRouter({ getShardMap: () => this.#shardMap });
  }

  refresh() {
    this.#shardMap = this.cluster.getShardMap();
    return this.#shardMap;
  }

  get(key, { linearizable = true, epoch } = {}) {
    return this.#send({ type: 'GET', key, linearizable }, epoch);
  }

  put(key, value, { seqNo, epoch } = {}) {
    return this.#send({ type: 'PUT', key, value, clientId: this.clientId, seqNo: this.#nextSeqNo(seqNo) }, epoch);
  }

  del(key, { seqNo, epoch } = {}) {
    return this.#send({ type: 'DEL', key, clientId: this.clientId, seqNo: this.#nextSeqNo(seqNo) }, epoch);
  }

  #nextSeqNo(seqNo) {
    if (seqNo === undefined) return ++this.#seqNo;
    if (!Number.isSafeInteger(seqNo) || seqNo < 1) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid seqNo');
    this.#seqNo = Math.max(this.#seqNo, seqNo);
    return seqNo;
  }

  async #send(request, epoch) {
    let stale = this.#shardMap === null;
    for (let attempt = 0; ; attempt += 1) {
      try {
        if (stale) this.refresh();
        const shard = this.#router.route(request.key);
        return await this.cluster.request(shard.groupId, { ...request, epoch: epoch ?? this.#shardMap.epoch });
      } catch (error) {
        if (!RETRYABLE.has(error?.code) || attempt >= this.maxRetries) throw error;
        stale = true;
        await this.cluster.waitTicks(RETRY_WAIT_TICKS);
      }
    }
  }
}
