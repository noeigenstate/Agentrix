import test from 'node:test';
import assert from 'node:assert/strict';
import { DedupTable } from '../src/sm/dedup-table.js';
import { MetaStateMachine } from '../src/sm/meta-state-machine.js';
import { ShardMap } from '../src/shard/shard-map.js';
import { ShardRouter } from '../src/shard/router.js';

function initialMap() {
  return {
    epoch: 1,
    shards: [{ shardId: 0, groupId: 'shard-0', startKey: '', endKey: null, peers: ['n1', 'n2'], state: 'ACTIVE' }]
  };
}

const prepare = { type: 'SPLIT_PREPARE', shardId: 0, splitKey: 'm', epoch: 2 };
const commit = { type: 'SPLIT_COMMIT', shardId: 0, epoch: 3 };

test('the initial shard covers all nonempty keys', () => {
  const map = new ShardMap(initialMap());
  assert.deepEqual(['0', 'z', '雪'].map(key => map.find(key).shardId), [0, 0, 0]);
  assert.equal(map.find(''), null);
});

test('exported shard maps do not share peer lists with the live map', () => {
  const map = new ShardMap(initialMap());
  map.toJSON().shards[0].peers.push('n3');
  assert.deepEqual(map.get(0).peers, ['n1', 'n2']);
  assert.equal(map.get(1), null);
});

test('preparing a split keeps the source interval and inherits its peers', () => {
  const map = new ShardMap(initialMap());
  const prepared = map.prepareSplit(prepare);
  assert.deepEqual(prepared.shards.map(s => [s.state, s.endKey]), [['MIGRATING_OUT', null], ['MIGRATING_IN', null]]);
  assert.deepEqual(map.get(1).peers, ['n1', 'n2']);
});

test('the source still serves the right interval while copying', () => {
  const map = new ShardMap(initialMap());
  map.prepareSplit(prepare);
  const router = new ShardRouter({ getShardMap: () => map.toJSON() });
  assert.equal(router.route('z', { epoch: 2, groupId: 'shard-0' }).shardId, 0);
});

test('the router picks up a committed split at the inclusive lower bound', () => {
  const map = new ShardMap(initialMap());
  const router = new ShardRouter({ getShardMap: () => map.toJSON() });
  map.prepareSplit(prepare);
  map.commitSplit(commit);
  assert.equal(router.route('l').groupId, 'shard-0');
  assert.equal(router.route('m').groupId, 'shard-1');
});

test('a second split allocates the next ID independently of interval order', () => {
  const map = new ShardMap(initialMap());
  map.prepareSplit(prepare);
  map.commitSplit(commit);
  map.prepareSplit({ epoch: 4, shardId: 0, splitKey: 'b' });
  const result = map.commitSplit({ epoch: 5, shardId: 0 });
  assert.deepEqual(result.shards.map(s => [s.shardId, s.startKey, s.endKey]), [[0, '', 'b'], [2, 'b', 'm'], [1, 'm', null]]);
});

test('metadata snapshots preserve the target group of a prepared split', () => {
  const meta = new MetaStateMachine({ shardMap: initialMap() });
  meta.apply({ ...prepare, targetGroupId: 'east', targetPeers: ['n2'] }, 1, 1);
  const restored = new MetaStateMachine({ shardMap: initialMap() });
  restored.restore(meta.snapshot());
  const result = restored.apply(commit, 2, 1);
  assert.equal(result.epoch, 3);
  assert.deepEqual(result.shards[1], { shardId: 1, groupId: 'east', startKey: 'm', endKey: null, peers: ['n2'], state: 'ACTIVE' });
});

test('timestamp allocation resumes after the highest assigned timestamp', () => {
  const meta = new MetaStateMachine({ shardMap: initialMap() });
  meta.apply({ type: 'TXN_TS', txnId: 'a', ts: 9 }, 1, 1);
  const restored = new MetaStateMachine({ shardMap: initialMap() });
  restored.restore(meta.snapshot());
  assert.deepEqual(restored.apply({ type: 'TXN_TS', txnId: 'a' }, 2, 1), { ts: 9 });
  assert.deepEqual(restored.apply({ type: 'TXN_TS', txnId: 'b' }, 3, 1), { ts: 10 });
});

test('equal and older sequence numbers leave the cached delete result intact', () => {
  const table = new DedupTable();
  table.record('c', 2, false);
  table.record('c', 2, true);
  table.record('c', 1, true);
  assert.deepEqual(table.get('c'), { lastSeqNo: 2, lastResult: false });
});

test('merging request histories keeps the latest result per client', () => {
  const table = new DedupTable();
  table.record('a', 3, true);
  table.record('b', 1, false);
  table.merge([['a', { lastSeqNo: 1, lastResult: false }], ['b', { lastSeqNo: 2, lastResult: true }]]);
  assert.deepEqual(table.get('a'), { lastSeqNo: 3, lastResult: true });
  assert.deepEqual(table.get('b'), { lastSeqNo: 2, lastResult: true });
});
