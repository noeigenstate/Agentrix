export async function gcMigratedRange(host, groupId) {
  const node = host.getGroup(groupId);
  const migration = node.sm.migration;
  if (!node.isLeader() || !migration?.freezeEpoch) return false;
  const { epoch, shards } = host.getShardMap();
  if (epoch < migration.freezeEpoch) return false;
  const source = shards.find(shard => shard.shardId === migration.shardId && shard.groupId === groupId);
  if (!source || source.endKey !== migration.startKey) return false;
  return node.propose({
    type: 'SHARD_GC', epoch: migration.epoch, startKey: migration.startKey, endKey: migration.endKey
  });
}
