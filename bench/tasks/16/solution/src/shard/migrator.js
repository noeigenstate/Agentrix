import { ErrorCode, RaftKVError } from '../errors.js';
import { encodeJson } from '../util/encoding.js';

export class ShardMigrator {
  #transfers = new Map();

  constructor({ host }) {
    this.host = host;
  }

  async receive(groupId, payload) {
    const node = this.host.getGroup(groupId);
    if (!node.isLeader()) throw this.host.leaderError(groupId);
    const { phase, epoch, shardId } = payload ?? {};
    if (!['START', 'BASE', 'DELTA'].includes(phase) || !Number.isSafeInteger(epoch) || epoch < 1 || !Number.isSafeInteger(shardId) || shardId < 0) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid migration request');
    }
    const map = this.host.getShardMap();
    const source = map.shards.find(shard => shard.shardId === shardId && shard.state === 'MIGRATING_OUT');
    const target = map.shards.find(shard => shard.state === 'MIGRATING_IN' && shard.endKey === source?.endKey);
    if (map.epoch !== epoch || !source || !target || groupId !== (phase === 'START' ? source.groupId : target.groupId)) {
      return { accepted: false, nextOffset: 0 };
    }
    if (phase !== 'START') return node.propose({ ...payload, type: 'SHARD_APPLY_CHUNK' });

    if (!this.#transfers.has(epoch)) {
      const range = { epoch, shardId, startKey: target.startKey, endKey: target.endKey };
      const transfer = this.#start(node, target.groupId, range).finally(() => this.#transfers.delete(epoch));
      this.#transfers.set(epoch, transfer);
    }
    return this.#transfers.get(epoch);
  }

  async #start(node, target, range) {
    const { epoch, shardId } = range;
    if (node.sm.migration?.epoch !== epoch) {
      await node.propose({ type: 'SHARD_BEGIN_MIGRATION', ...range });
    }
    const migration = node.sm.migration;
    if (migration?.epoch !== epoch) return { accepted: false, nextOffset: 0 };
    if (!migration.freezeEpoch) {
      const copied = await this.#send(node, target, { epoch, shardId, phase: 'BASE' }, migration.base);
      if (!copied) return { accepted: false, nextOffset: 0 };
      await node.propose({ type: 'SHARD_FREEZE_RANGE', ...range, freezeEpoch: epoch + 1 });
    }
    if (node.sm.migration?.epoch !== epoch) return { accepted: false, nextOffset: 0 };
    const accepted = await this.#send(node, target, { epoch, shardId, phase: 'DELTA' }, node.sm.migration.delta);
    return { accepted, nextOffset: 0 };
  }

  async #send(node, groupId, header, view) {
    const bytes = encodeJson(view);
    const size = this.host.options.snapshotChunkBytes;
    const totalChunks = Math.ceil(bytes.length / size);
    let offset = 0;
    while (offset < bytes.length) {
      if (!node.isLeader()) throw this.host.leaderError(node.groupId);
      const chunkIndex = offset / size;
      const data = bytes.subarray(offset, offset + size).toString('base64');
      const reply = await this.host.rpc(groupId, 'MigrateChunkReq', {
        ...header, offset, chunkIndex, totalChunks, data, done: chunkIndex === totalChunks - 1
      });
      if (!reply.accepted) return false;
      const next = reply.nextOffset;
      if (!Number.isSafeInteger(next) || next <= offset || next > bytes.length || (next < bytes.length && next % size !== 0)) {
        throw new RaftKVError(ErrorCode.IO_ERROR, 'Invalid migration progress');
      }
      offset = next;
    }
    return true;
  }
}
