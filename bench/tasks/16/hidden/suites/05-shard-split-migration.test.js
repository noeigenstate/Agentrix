import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimCluster, RaftKVError } from '../../src/index.js';
import { createInvariantChecker } from '../lib/invariants.js';
import { waitLeader, runWithInvariants } from '../lib/chaos-runner.js';
import { checkLinearizability, kvModel, INDETERMINATE } from '../lib/linearizability.js';

const LEFT = ['cat', 'dog', 'eel'];
const RIGHT = ['pig', 'rat', 'yak'];
const STALE = { duplicate: true, stale: true, result: null };

function track(start) {
  const box = { done: false, ok: false, value: undefined, error: undefined };
  let promise;
  try {
    promise = Promise.resolve(start());
  } catch (error) {
    promise = Promise.reject(error);
  }
  promise.then((value) => Object.assign(box, { done: true, ok: true, value }), (error) => Object.assign(box, { done: true, error }));
  return box;
}

async function settle(cluster, start, maxTicks = 2000) {
  const box = track(start);
  assert.ok(await cluster.runUntil(() => box.done, maxTicks), 'operation did not settle in time');
  return box;
}

async function expectOk(cluster, start, maxTicks) {
  const box = await settle(cluster, start, maxTicks);
  if (!box.ok) throw box.error;
  return box.value;
}

async function expectCode(cluster, start, code, maxTicks) {
  const box = await settle(cluster, start, maxTicks);
  assert.equal(box.ok, false, `expected ${code}, got ${JSON.stringify(box.value)}`);
  assert.ok(box.error instanceof RaftKVError, String(box.error?.stack ?? box.error));
  assert.equal(box.error.code, code, box.error.message);
  return box.error;
}

async function leaderNode(cluster, groupId) {
  await waitLeader(cluster, groupId);
  const leader = cluster.leader(groupId);
  assert.ok(leader, `no leader for ${groupId}`);
  return leader;
}

async function ready(cluster, groups = ['meta', 'shard-0']) {
  for (const groupId of groups) await leaderNode(cluster, groupId);
}

function replicas(cluster, groupId) {
  return [...cluster.hosts.values()].map((host) => host.groups.get(groupId)).filter(Boolean);
}

async function waitEpoch(cluster, epoch, maxTicks = 2000) {
  const reached = await cluster.runUntil(() => [...cluster.hosts.values()].every((host) => host.getShardMap().epoch >= epoch), maxTicks);
  assert.ok(reached, `not every host reached shard map epoch ${epoch}`);
}

async function split(cluster, args, epoch) {
  const map = await expectOk(cluster, () => cluster.splitShard(args), 4000);
  assert.equal(map.epoch, epoch);
  await waitEpoch(cluster, epoch);
  await leaderNode(cluster, `shard-${map.shards.reduce((max, shard) => Math.max(max, shard.shardId), 0)}`);
  return map;
}

function shardOf(map, shardId) {
  return map.shards.find((shard) => shard.shardId === shardId);
}

function splitDone(cluster, epoch = 3) {
  const map = cluster.getShardMap();
  return map.epoch === epoch && map.shards.every((shard) => shard.state === 'ACTIVE');
}

async function seed(cluster, entries, clientId = 'seeder') {
  const client = cluster.client({ clientId, maxRetries: 100 });
  await expectOk(cluster, async () => {
    for (const [key, value] of entries) assert.equal(await client.put(key, value), true);
  }, 8000);
  return client;
}

async function readAll(cluster, keys) {
  const client = cluster.client({ maxRetries: 100 });
  return expectOk(cluster, async () => {
    const out = {};
    for (const key of keys) out[key] = await client.get(key);
    return out;
  }, 8000);
}

async function withCluster(seedValue, body, options = {}) {
  const cluster = createSimCluster({ seed: seedValue, ...options });
  try {
    await ready(cluster);
    await body(cluster);
  } finally {
    cluster.stop();
  }
}

test('split rejects a splitKey outside the source range and leaves the map unchanged', async () => {
  await withCluster(501, async (cluster) => {
    await split(cluster, { shardId: 0, splitKey: 'm' }, 3);
    await expectCode(cluster, () => cluster.splitShard({ shardId: 0, splitKey: 'x' }), 'INVALID_ARGUMENT');
    await expectCode(cluster, () => cluster.splitShard({ shardId: 1, splitKey: 'c' }), 'INVALID_ARGUMENT');
    const map = cluster.getShardMap();
    assert.equal(map.epoch, 3);
    assert.deepEqual(map.shards.map((shard) => shard.state), ['ACTIVE', 'ACTIVE']);
  });
});

test('split rejects an empty or non-string splitKey', async () => {
  await withCluster(502, async (cluster) => {
    await expectCode(cluster, () => cluster.splitShard({ shardId: 0, splitKey: '' }), 'INVALID_ARGUMENT');
    await expectCode(cluster, () => cluster.splitShard({ shardId: 0, splitKey: null }), 'INVALID_ARGUMENT');
    await expectCode(cluster, () => cluster.splitShard({ shardId: 0, splitKey: 7 }), 'INVALID_ARGUMENT');
    assert.equal(cluster.getShardMap().epoch, 1);
    assert.equal(cluster.getShardMap().shards.length, 1);
  });
});

test('split rejects a splitKey equal to either boundary of the source shard', async () => {
  await withCluster(503, async (cluster) => {
    await split(cluster, { shardId: 0, splitKey: 'm' }, 3);
    await expectCode(cluster, () => cluster.splitShard({ shardId: 0, splitKey: 'm' }), 'INVALID_ARGUMENT');
    await expectCode(cluster, () => cluster.splitShard({ shardId: 1, splitKey: 'm' }), 'INVALID_ARGUMENT');
    assert.equal(cluster.getShardMap().epoch, 3);
  });
});

test('split rejects an unknown shard and a target group that is already in use', async () => {
  await withCluster(504, async (cluster) => {
    await expectCode(cluster, () => cluster.splitShard({ shardId: 9, splitKey: 'q' }), 'NOT_FOUND');
    await expectCode(cluster, () => cluster.splitShard({ shardId: 0, splitKey: 'f', targetGroupId: 'shard-0' }), 'ALREADY_EXISTS');
    assert.equal(cluster.getShardMap().epoch, 1);
  });
});

test('a stale request epoch returns STALE_EPOCH with the latest shard map and changes nothing', async () => {
  await withCluster(505, async (cluster) => {
    await seed(cluster, [['cat', 'c0']]);
    await split(cluster, { shardId: 0, splitKey: 'm' }, 3);
    const read = await expectCode(cluster, () => cluster.request('shard-0', { type: 'GET', key: 'cat', epoch: 1, linearizable: true }), 'STALE_EPOCH');
    assert.equal(read.meta.currentEpoch, 3);
    assert.equal(read.meta.requestEpoch, 1);
    assert.equal(read.meta.shardMap.epoch, 3);
    assert.equal(read.meta.shardMap.shards.length, 2);
    const write = { type: 'PUT', key: 'cat', value: 'stale', clientId: 'stale-5', seqNo: 1, epoch: 2 };
    const err = await expectCode(cluster, () => cluster.request('shard-0', write), 'STALE_EPOCH');
    assert.equal(err.meta.requestEpoch, 2);
    assert.equal((await readAll(cluster, ['cat'])).cat, 'c0');
  });
});

test('a write rejected for a stale epoch does not consume its sequence number', async () => {
  await withCluster(506, async (cluster) => {
    await split(cluster, { shardId: 0, splitKey: 'm' }, 3);
    const req = { type: 'PUT', key: 'cat', value: 'c1', clientId: 'stale-6', seqNo: 1 };
    await expectCode(cluster, () => cluster.request('shard-0', { ...req, epoch: 1 }), 'STALE_EPOCH');
    assert.equal(await expectOk(cluster, () => cluster.request('shard-0', { ...req, epoch: 3 })), true);
    assert.equal(await expectOk(cluster, () => cluster.request('shard-0', { ...req, epoch: 3 })), true);
    assert.equal((await readAll(cluster, ['cat'])).cat, 'c1');
  });
});

test('a key routed to the wrong group returns WRONG_GROUP and a stale client refreshes its map', async () => {
  await withCluster(507, async (cluster) => {
    const early = await seed(cluster, [['dog', 'd0']], 'early-7');
    await split(cluster, { shardId: 0, splitKey: 'm' }, 3);
    const req = { type: 'PUT', key: 'yak', value: 'w', clientId: 'wg-7', seqNo: 1, epoch: 3 };
    const err = await expectCode(cluster, () => cluster.request('shard-0', req), 'WRONG_GROUP');
    assert.equal(err.meta.key, 'yak');
    assert.equal(err.meta.expectedGroupId, 'shard-1');
    assert.equal(err.meta.expectedShardId, 1);
    assert.equal(err.meta.epoch, 3);
    assert.equal(err.meta.shardMap.epoch, 3);
    const noEpoch = await expectCode(cluster, () => cluster.request('shard-1', { type: 'GET', key: 'cat' }), 'WRONG_GROUP');
    assert.equal(noEpoch.meta.expectedGroupId, 'shard-0');
    assert.equal(await expectOk(cluster, () => early.put('yak', 'w')), true);
    assert.equal((await readAll(cluster, ['yak'])).yak, 'w');
  });
});

test('the split key itself belongs to the new right-hand shard', async () => {
  await withCluster(508, async (cluster) => {
    await split(cluster, { shardId: 0, splitKey: 'm' }, 3);
    const err = await expectCode(cluster, () => cluster.request('shard-0', { type: 'GET', key: 'm', epoch: 3 }), 'WRONG_GROUP');
    assert.equal(err.meta.expectedGroupId, 'shard-1');
    const put = { type: 'PUT', key: 'm', value: 'edge', clientId: 'edge-8', seqNo: 1, epoch: 3 };
    assert.equal(await expectOk(cluster, () => cluster.request('shard-1', put)), true);
    const below = await expectCode(cluster, () => cluster.request('shard-1', { type: 'GET', key: 'lzz', epoch: 3 }), 'WRONG_GROUP');
    assert.equal(below.meta.expectedGroupId, 'shard-0');
    assert.equal(await expectOk(cluster, () => cluster.request('shard-0', { type: 'GET', key: 'lzz', epoch: 3 })), null);
    const map = cluster.getShardMap();
    assert.equal(shardOf(map, 0).endKey, 'm');
    assert.equal(shardOf(map, 1).startKey, 'm');
    assert.equal(shardOf(map, 1).endKey, null);
  });
});

test('an in-flight proposal applied after the freeze barrier with an older epoch is rejected', async () => {
  await withCluster(509, async (cluster) => {
    await seed(cluster, [['pig', 'p0']]);
    await split(cluster, { shardId: 0, splitKey: 'm' }, 3);
    const source = await leaderNode(cluster, 'shard-0');
    const late = { type: 'PUT', key: 'pig', value: 'late', clientId: 'inflight-9', seqNo: 1, proposalEpoch: 2 };
    await expectCode(cluster, () => source.propose(late), 'STALE_EPOCH');
    const lateDel = { type: 'DEL', key: 'pig', clientId: 'inflight-9b', seqNo: 1, proposalEpoch: 1 };
    await expectCode(cluster, () => source.propose(lateDel), 'STALE_EPOCH');
    assert.equal(source.sm.dedup.get('inflight-9'), null);
    assert.equal((await readAll(cluster, ['pig'])).pig, 'p0');
  });
});

test('the freeze barrier only covers the migrated right-hand range', async () => {
  await withCluster(510, async (cluster) => {
    await split(cluster, { shardId: 0, splitKey: 'm' }, 3);
    const source = await leaderNode(cluster, 'shard-0');
    const left = { type: 'PUT', key: 'cat', value: 'old-epoch-left', clientId: 'inflight-10', seqNo: 1, proposalEpoch: 1 };
    assert.equal(await expectOk(cluster, () => source.propose(left)), true);
    assert.equal((await readAll(cluster, ['cat'])).cat, 'old-epoch-left');
    assert.ok(source.sm.frozenRanges.some((range) => range.startKey === 'm' && range.freezeEpoch === 3));
  });
});

async function kvWorker(cluster, w, count, history) {
  const client = cluster.client({ clientId: `lin-${w}`, maxRetries: 200 });
  const keys = [...LEFT, ...RIGHT];
  for (let i = 0; i < count; i += 1) {
    const key = keys[(i + w * 2) % keys.length];
    const kind = ['put', 'get', 'put', 'del'][(i + w) % 4];
    const op = kind === 'put' ? { type: 'put', key, value: `w${w}-${i}` } : { type: kind, key };
    const call = cluster.clock.now();
    try {
      const output = kind === 'put' ? await client.put(key, op.value) : kind === 'get' ? await client.get(key) : await client.del(key);
      history.push({ id: `${w}-${i}`, op, call, ret: cluster.clock.now(), output });
    } catch (error) {
      history.push({ id: `${w}-${i}`, op, call, ok: false, output: INDETERMINATE, error });
    }
  }
}

test('an online split under concurrent reads and writes loses and duplicates nothing', async () => {
  await withCluster(511, async (cluster) => {
    await seed(cluster, [...LEFT, ...RIGHT].map((key) => [key, `${key}-0`]));
    const history = [...LEFT, ...RIGHT].map((key, i) => ({ id: `seed-${i}`, op: { type: 'put', key, value: `${key}-0` }, call: 0, ret: 0, output: true }));
    const workers = track(() => Promise.all([0, 1, 2].map((w) => kvWorker(cluster, w, 24, history))));
    await cluster.runUntil(() => history.length >= 12, 500);
    const splitBox = track(() => cluster.splitShard({ shardId: 0, splitKey: 'm' }));
    assert.ok(await cluster.runUntil(() => workers.done && splitBox.done, 10000), 'workload or split did not finish');
    if (!splitBox.ok) throw splitBox.error;
    if (!workers.ok) throw workers.error;
    const failed = history.filter((entry) => entry.ok === false);
    assert.deepEqual(failed.map((entry) => entry.error?.code ?? String(entry.error)), []);
    for (const entry of history) {
      if (entry.op.type === 'put') assert.equal(entry.output, true, `put ${entry.id} returned ${JSON.stringify(entry.output)}`);
      if (entry.op.type === 'del') assert.equal(typeof entry.output, 'boolean', `del ${entry.id}`);
    }
    const result = checkLinearizability(history, kvModel);
    assert.ok(result.ok, JSON.stringify(result));
  });
});

test('the dedup table migrates with the data so an old retry on the new shard stays exactly-once', async () => {
  await withCluster(512, async (cluster) => {
    const mover = cluster.client({ clientId: 'mover', maxRetries: 100 });
    await expectOk(cluster, async () => {
      for (const value of ['p1', 'p2', 'p3']) assert.equal(await mover.put('pig', value), true);
    });
    await split(cluster, { shardId: 0, splitKey: 'm' }, 3);
    const synced = () => replicas(cluster, 'shard-1').every((node) => node.sm.dedup.get('mover')?.lastSeqNo === 3);
    assert.ok(await cluster.runUntil(synced, 1000), 'target replicas did not receive the migrated dedup table');
    await seed(cluster, [['pig', 'other']], 'other-12');
    const retry = { type: 'PUT', key: 'pig', value: 'p3', clientId: 'mover', seqNo: 3, epoch: 3 };
    assert.equal(await expectOk(cluster, () => cluster.request('shard-1', retry)), true);
    const older = { type: 'PUT', key: 'pig', value: 'p2', clientId: 'mover', seqNo: 2, epoch: 3 };
    assert.deepEqual(await expectOk(cluster, () => cluster.request('shard-1', older)), STALE);
    assert.equal((await readAll(cluster, ['pig'])).pig, 'other');
  });
});

test('a delete acknowledged before the split is not executed again by a retry after it', async () => {
  await withCluster(513, async (cluster) => {
    const deleter = cluster.client({ clientId: 'deleter', maxRetries: 100 });
    assert.equal(await expectOk(cluster, () => deleter.put('rat', 'r1')), true);
    assert.equal(await expectOk(cluster, () => deleter.del('rat')), true);
    await split(cluster, { shardId: 0, splitKey: 'm' }, 3);
    await seed(cluster, [['rat', 'r2']], 'other-13');
    const retry = { type: 'DEL', key: 'rat', clientId: 'deleter', seqNo: 2, epoch: 3 };
    assert.equal(await expectOk(cluster, () => cluster.request('shard-1', retry)), true);
    assert.equal((await readAll(cluster, ['rat'])).rat, 'r2');
    const fresh = { type: 'DEL', key: 'rat', clientId: 'deleter', seqNo: 3, epoch: 3 };
    assert.equal(await expectOk(cluster, () => cluster.request('shard-1', fresh)), true);
    assert.equal((await readAll(cluster, ['rat'])).rat, null);
  });
});

test('deletes and overwrites issued while the range migrates reach the target shard', async () => {
  await withCluster(514, async (cluster) => {
    const keys = Array.from({ length: 16 }, (_, i) => `r:${String(i).padStart(2, '0')}`);
    await seed(cluster, keys.map((key) => [key, 'base']));
    const mutator = cluster.client({ clientId: 'mutator', maxRetries: 200 });
    const splitBox = track(() => cluster.splitShard({ shardId: 0, splitKey: 'm' }));
    const mutate = track(async () => {
      for (const [i, key] of keys.entries()) {
        if (i % 2 === 0) assert.equal(await mutator.del(key), true);
        else assert.equal(await mutator.put(key, `new-${i}`), true);
      }
    });
    assert.ok(await cluster.runUntil(() => splitBox.done && mutate.done, 10000), 'split or mutations did not finish');
    if (!splitBox.ok) throw splitBox.error;
    if (!mutate.ok) throw mutate.error;
    const values = await readAll(cluster, keys);
    keys.forEach((key, i) => assert.equal(values[key], i % 2 === 0 ? null : `new-${i}`, key));
  });
});

test('shards split again on both sides grow from one to two to four', async () => {
  await withCluster(515, async (cluster) => {
    const data = [['apple', 'a'], ['fig', 'f'], ['kiwi', 'k'], ['tomato', 't']];
    await seed(cluster, data);
    await split(cluster, { shardId: 0, splitKey: 'h' }, 3);
    await split(cluster, { shardId: 0, splitKey: 'd' }, 5);
    await split(cluster, { shardId: 1, splitKey: 'p' }, 7);
    const map = cluster.getShardMap();
    const byStart = (a, b) => (a.startKey < b.startKey ? -1 : a.startKey > b.startKey ? 1 : 0);
    const layout = [...map.shards].sort(byStart).map((s) => [s.startKey, s.endKey, s.groupId, s.state]);
    assert.deepEqual(layout, [
      ['', 'd', 'shard-0', 'ACTIVE'], ['d', 'h', 'shard-2', 'ACTIVE'], ['h', 'p', 'shard-1', 'ACTIVE'], ['p', null, 'shard-3', 'ACTIVE'],
    ]);
    assert.deepEqual(await readAll(cluster, data.map(([key]) => key)), Object.fromEntries(data));
    const owners = { apple: 'shard-0', fig: 'shard-2', kiwi: 'shard-1', tomato: 'shard-3' };
    for (const [key, value] of data) assert.equal((await leaderNode(cluster, owners[key])).sm.engine.get(key), value, key);
    await seed(cluster, data.map(([key, value]) => [key, `${value}2`]), 'after-15');
    assert.deepEqual(await readAll(cluster, data.map(([key]) => key)), Object.fromEntries(data.map(([k, v]) => [k, `${v}2`])));
  });
});

async function crashDuringMigration(seedValue, pickVictim) {
  const cluster = createSimCluster({ seed: seedValue });
  const checker = createInvariantChecker(cluster, ['meta', 'shard-0']);
  try {
    await ready(cluster);
    const data = Array.from({ length: 24 }, (_, i) => [`${i % 2 ? 's' : 'c'}:${String(i).padStart(2, '0')}`, `v${i}`]);
    await seed(cluster, data);
    track(() => cluster.splitShard({ shardId: 0, splitKey: 'm' }));
    const victim = await pickVictim(cluster);
    cluster.crash(victim);
    await runWithInvariants(cluster, checker, () => splitDone(cluster), 8000);
    assert.ok(splitDone(cluster), `split did not complete after ${victim} crashed`);
    cluster.restart(victim);
    await waitEpoch(cluster, 3, 3000);
    assert.deepEqual(await readAll(cluster, data.map(([key]) => key)), Object.fromEntries(data));
    await seed(cluster, [['c:new', 'left'], ['s:new', 'right']], 'after-crash');
    assert.deepEqual(await readAll(cluster, ['c:new', 's:new']), { 'c:new': 'left', 's:new': 'right' });
    checker.assertAll();
  } finally {
    cluster.stop();
  }
}

test('a split survives the source leader crashing mid-migration', async () => {
  await crashDuringMigration(516, async (cluster) => {
    assert.ok(await cluster.runUntil(() => cluster.getShardMap().epoch >= 2, 1000), 'split never prepared');
    const source = cluster.leader('shard-0');
    assert.ok(source, 'no source leader');
    return source.nodeId;
  });
});

test('a split survives the target leader crashing mid-migration', async () => {
  await crashDuringMigration(517, async (cluster) => {
    const prepared = () => cluster.getShardMap().epoch >= 2 && cluster.leader('shard-1');
    assert.ok(await cluster.runUntil(prepared, 1500), 'target group never elected a leader');
    return cluster.leader('shard-1').nodeId;
  });
});

test('source garbage collection removes the migrated range and keeps the left range', async () => {
  await withCluster(518, async (cluster) => {
    await seed(cluster, [['cat', 'c'], ['dog', 'd'], ['pig', 'p'], ['yak', 'y']]);
    await split(cluster, { shardId: 0, splitKey: 'm' }, 3);
    const collected = () => replicas(cluster, 'shard-0').every((node) => node.sm.engine.scan('m', null).length === 0);
    assert.ok(await cluster.runUntil(collected, 3000), 'source replicas still hold migrated keys');
    for (const node of replicas(cluster, 'shard-0')) {
      assert.deepEqual(node.sm.engine.scan('', 'm'), [['cat', 'c'], ['dog', 'd']]);
      assert.ok(node.sm.frozenRanges.some((range) => range.startKey === 'm' && range.freezeEpoch === 3));
    }
    assert.deepEqual(await readAll(cluster, ['cat', 'pig', 'yak']), { cat: 'c', pig: 'p', yak: 'y' });
  });
});

test('source garbage collection keeps the left-range dedup records', async () => {
  await withCluster(519, async (cluster) => {
    const lefty = cluster.client({ clientId: 'lefty', maxRetries: 100 });
    assert.equal(await expectOk(cluster, () => lefty.put('cat', 'l1')), true);
    assert.equal(await expectOk(cluster, () => lefty.put('dog', 'l2')), true);
    await seed(cluster, [['pig', 'r1']], 'righty');
    await split(cluster, { shardId: 0, splitKey: 'm' }, 3);
    const collected = () => replicas(cluster, 'shard-0').every((node) => node.sm.engine.scan('m', null).length === 0);
    assert.ok(await cluster.runUntil(collected, 3000), 'source garbage collection did not run');
    for (const node of replicas(cluster, 'shard-0')) assert.equal(node.sm.dedup.get('lefty')?.lastSeqNo, 2);
    await seed(cluster, [['dog', 'x']], 'other-19');
    const retry = { type: 'PUT', key: 'dog', value: 'l2', clientId: 'lefty', seqNo: 2, epoch: 3 };
    assert.equal(await expectOk(cluster, () => cluster.request('shard-0', retry)), true);
    const older = { type: 'PUT', key: 'cat', value: 'l1', clientId: 'lefty', seqNo: 1, epoch: 3 };
    assert.deepEqual(await expectOk(cluster, () => cluster.request('shard-0', older)), STALE);
    assert.equal((await readAll(cluster, ['dog'])).dog, 'x');
  });
});

test('a request newer than the local shard map returns SHARD_MIGRATING', async () => {
  await withCluster(520, async (cluster) => {
    const err = await expectCode(cluster, () => cluster.request('shard-0', { type: 'GET', key: 'cat', epoch: 99 }), 'SHARD_MIGRATING');
    assert.equal(err.meta.groupId, 'shard-0');
    assert.equal(err.meta.shardId, 0);
    assert.equal(typeof err.meta.epoch, 'number');
  });
});
