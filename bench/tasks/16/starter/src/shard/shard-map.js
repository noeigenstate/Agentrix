import { ErrorCode, RaftKVError } from '../errors.js';
import { compareKeys, keyInRange } from '../util/encoding.js';

function validId(id) {
  return typeof id === 'string' && id.length > 0;
}

function validPeers(peers) {
  return Array.isArray(peers) && peers.length > 0 && peers.every(validId) && new Set(peers).size === peers.length;
}

function byStart(a, b) {
  return compareKeys(a.startKey, b.startKey);
}

export class ShardMap {
  constructor({ epoch, shards } = {}) {
    if (!Number.isSafeInteger(epoch) || epoch < 1 || !Array.isArray(shards) || !shards.length) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid shard map');
    }
    const ids = new Set();
    const groups = new Set(['meta']);
    for (const shard of shards) {
      if (!Number.isSafeInteger(shard?.shardId) || shard.shardId < 0 || ids.has(shard.shardId)
        || !validId(shard.groupId) || groups.has(shard.groupId) || !validPeers(shard.peers)
        || typeof shard.startKey !== 'string' || compareKeys(shard.startKey, shard.endKey) >= 0
        || !['ACTIVE', 'MIGRATING_OUT', 'MIGRATING_IN'].includes(shard.state)) {
        throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid shard definition');
      }
      ids.add(shard.shardId);
      groups.add(shard.groupId);
    }
    this.epoch = epoch;
    this.shards = structuredClone(shards).sort(byStart);
    if (this.shards.every(shard => shard.state === 'ACTIVE') && (this.shards.at(-1).endKey !== null
      || this.shards.some((shard, i) => shard.startKey !== (i === 0 ? '' : this.shards[i - 1].endKey)))) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Shard intervals must cover the key space exactly once');
    }
  }

  get(shardId) {
    return this.shards.find(shard => shard.shardId === shardId) ?? null;
  }

  find(key) {
    return this.shards.find(shard => shard.state !== 'MIGRATING_IN' && keyInRange(key, shard.startKey, shard.endKey)) ?? null;
  }

  toJSON() {
    return { epoch: this.epoch, shards: structuredClone(this.shards) };
  }

  #source(epoch, shardId) {
    if (!Number.isSafeInteger(epoch) || epoch < 1 || !Number.isSafeInteger(shardId) || shardId < 0) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid split version or shard ID');
    }
    if (epoch !== this.epoch + 1) {
      throw new RaftKVError(ErrorCode.STALE_EPOCH, 'Split version has changed', {
        currentEpoch: this.epoch, requestEpoch: epoch - 1, shardMap: this.toJSON()
      });
    }
    const source = this.get(shardId);
    if (!source) throw new RaftKVError(ErrorCode.NOT_FOUND, 'Unknown source shard');
    return source;
  }

  prepareSplit({ epoch, shardId, splitKey, targetGroupId, targetPeers }) {
    const source = this.#source(epoch, shardId);
    if (this.shards.some(shard => shard.state !== 'ACTIVE')) {
      throw new RaftKVError(ErrorCode.SHARD_MIGRATING, 'Split already in progress', { shardId, groupId: source.groupId, epoch: this.epoch });
    }
    if (!keyInRange(splitKey, source.startKey, source.endKey) || splitKey === source.startKey) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Split key must be inside the shard');
    }
    const id = this.shards.reduce((max, shard) => Math.max(max, shard.shardId), 0) + 1;
    const groupId = targetGroupId === undefined ? 'shard-' + id : targetGroupId;
    const peers = targetPeers === undefined ? source.peers : targetPeers;
    if (!Number.isSafeInteger(id) || !Number.isSafeInteger(epoch + 1) || !validId(groupId) || !validPeers(peers)) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid split target');
    }
    if (groupId === 'meta' || this.shards.some(shard => shard.groupId === groupId)) {
      throw new RaftKVError(ErrorCode.ALREADY_EXISTS, 'Target group already exists');
    }
    source.state = 'MIGRATING_OUT';
    this.shards.push({ shardId: id, groupId, startKey: splitKey, endKey: source.endKey, peers: [...peers], state: 'MIGRATING_IN' });
    this.shards.sort(byStart);
    this.epoch = epoch;
    return this.toJSON();
  }

  commitSplit({ epoch, shardId }) {
    const source = this.#source(epoch, shardId);
    const target = this.shards.find(shard => shard.state === 'MIGRATING_IN' && shard.endKey === source.endKey);
    if (source.state !== 'MIGRATING_OUT' || !target || !keyInRange(target.startKey, source.startKey, source.endKey) || target.startKey === source.startKey) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'No matching split to commit');
    }
    source.endKey = target.startKey;
    source.state = 'ACTIVE';
    target.state = 'ACTIVE';
    this.epoch = epoch;
    return this.toJSON();
  }
}
