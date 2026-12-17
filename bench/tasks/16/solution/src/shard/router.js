import { ErrorCode, RaftKVError } from '../errors.js';
import { keyInRange } from '../util/encoding.js';
import { ShardMap } from './shard-map.js';

export class ShardRouter {
  constructor({ getShardMap }) {
    this.getShardMap = getShardMap;
  }

  route(key, { epoch, groupId } = {}) {
    const map = new ShardMap(this.getShardMap());
    if (typeof key !== 'string' || !key) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Expected a non-empty key');
    if (epoch !== undefined && (!Number.isSafeInteger(epoch) || epoch < 0)) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid route epoch');
    }
    if (epoch < map.epoch) {
      throw new RaftKVError(ErrorCode.STALE_EPOCH, 'Outdated shard map', {
        currentEpoch: map.epoch, requestEpoch: epoch, shardMap: map.toJSON()
      });
    }
    const shard = map.find(key);
    if (!shard || epoch > map.epoch) {
      const local = shard ?? map.shards.find(s => keyInRange(key, s.startKey, s.endKey));
      throw new RaftKVError(ErrorCode.SHARD_MIGRATING, 'Shard is unavailable', {
        shardId: local?.shardId ?? null, groupId: local?.groupId ?? groupId ?? null, epoch: map.epoch
      });
    }
    if (groupId !== undefined && groupId !== shard.groupId) {
      throw new RaftKVError(ErrorCode.WRONG_GROUP, 'Key belongs to another group', {
        key, expectedGroupId: shard.groupId, expectedShardId: shard.shardId, epoch: map.epoch, shardMap: map.toJSON()
      });
    }
    return shard;
  }
}
