import { ErrorCode, RaftKVError } from '../errors.js';
import { gcMigratedRange } from './gc.js';

const transient = new Set([
  ErrorCode.NOT_LEADER, ErrorCode.NOT_FOUND, ErrorCode.TIMEOUT, ErrorCode.STALE_EPOCH, ErrorCode.SHARD_MIGRATING, ErrorCode.TXN_LOCKED
]);

export class ShardSplitter {
  #pending = null;
  #cleaning = new Set();

  constructor({ host }) {
    this.host = host;
  }

  async splitShard(args) {
    const meta = this.host.getGroup('meta');
    if (!meta.isLeader()) throw this.host.leaderError('meta');
    const epoch = this.host.getShardMap().epoch + 1;
    const prepared = await meta.propose({ ...args, type: 'SPLIT_PREPARE', epoch });
    return this.#resume(meta, prepared);
  }

  tick() {
    const meta = this.host.groups.get('meta');
    if (meta?.isLeader() && !this.#pending && meta.sm.shardMap.shards.some(shard => shard.state === 'MIGRATING_OUT')) {
      this.#resume(meta, this.host.getShardMap()).catch(() => {});
    }
    for (const [groupId, node] of this.host.groups) {
      if (!node.isLeader() || !node.sm.migration?.freezeEpoch || this.#cleaning.has(groupId)) continue;
      this.#cleaning.add(groupId);
      gcMigratedRange(this.host, groupId).catch(() => {}).finally(() => this.#cleaning.delete(groupId));
    }
  }

  #resume(meta, map) {
    if (this.#pending?.epoch === map.epoch) return this.#pending.promise;
    const source = map.shards.find(shard => shard.state === 'MIGRATING_OUT');
    const promise = this.#migrate(meta, source, map.epoch).finally(() => {
      if (this.#pending?.epoch === map.epoch) this.#pending = null;
    });
    this.#pending = { epoch: map.epoch, promise };
    return promise;
  }

  async #migrate(meta, source, epoch) {
    const { groupId, shardId } = source;
    while (meta.isLeader()) {
      const current = this.host.getShardMap();
      if (current.epoch > epoch) return current;
      try {
        const reply = await this.host.rpc(groupId, 'MigrateChunkReq', { phase: 'START', epoch, shardId });
        if (reply.accepted) {
          return await meta.propose({ type: 'SPLIT_COMMIT', epoch: epoch + 1, shardId });
        }
      } catch (err) {
        if (!transient.has(err.code)) throw err;
      }
      await this.host.waitTicks();
    }
    throw this.host.leaderError('meta');
  }
}
