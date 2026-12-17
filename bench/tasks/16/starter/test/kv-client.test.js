import test from 'node:test';
import assert from 'node:assert/strict';
import { ErrorCode, RaftKVError } from '../src/errors.js';
import { KvClient } from '../src/client/kv-client.js';
import { TxnClient } from '../src/client/txn-client.js';

const shard = (shardId, groupId, startKey, endKey) => ({ shardId, groupId, startKey, endKey, peers: ['n1'], state: 'ACTIVE' });
const ONE_SHARD = { epoch: 1, shards: [shard(0, 'shard-0', '', null)] };
const SPLIT = { epoch: 3, shards: [shard(0, 'shard-0', '', 'm'), shard(1, 'shard-1', 'm', null)] };

function fakeCluster({ maps = [ONE_SHARD], replies = [] } = {}) {
  const counters = new Map();
  const cluster = {
    calls: [], txnCalls: [], waits: [], mapReads: 0,
    nextId(kind) {
      counters.set(kind, (counters.get(kind) ?? 0) + 1);
      return `${kind}-${counters.get(kind)}`;
    },
    getShardMap() {
      cluster.mapReads += 1;
      return maps[Math.min(cluster.mapReads, maps.length) - 1];
    },
    async waitTicks(n) {
      cluster.waits.push(n);
    },
    async request(groupId, req) {
      cluster.calls.push({ groupId, req });
      const reply = replies.length ? replies.shift() : true;
      if (reply instanceof Error) throw reply;
      return reply;
    },
    async runTransaction(ops, options) {
      cluster.txnCalls.push(options);
      const reply = replies.shift() ?? { txnId: options.txnId, ts: 7, status: 'COMMITTED', reads: [] };
      if (reply instanceof Error) throw reply;
      return reply;
    }
  };
  return cluster;
}

const fail = (code, meta = {}) => new RaftKVError(code, code, meta);

test('default client and txn ids come from each cluster independently', async () => {
  const first = fakeCluster();
  const second = fakeCluster();
  assert.deepEqual([new KvClient({ cluster: first }).clientId, new KvClient({ cluster: first }).clientId], ['client-1', 'client-2']);
  assert.equal(new KvClient({ cluster: second }).clientId, 'client-1');
  assert.equal(new KvClient({ cluster: second, clientId: 'mine' }).clientId, 'mine');
  await new TxnClient({ cluster: second }).runTransaction([{ type: 'GET', key: 'a' }]);
  assert.deepEqual(second.txnCalls, [{ txnId: 'txn-1', attempt: 0 }]);
});

test('writes number seqNo from 1 and continue after an explicit seqNo', async () => {
  const cluster = fakeCluster();
  const client = new KvClient({ cluster, clientId: 'c' });
  await client.put('a', '1');
  await client.del('a');
  await client.put('b', '2', { seqNo: 10 });
  await client.put('b', '3');
  assert.deepEqual(cluster.calls.map((call) => [call.req.type, call.req.clientId, call.req.seqNo]),
    [['PUT', 'c', 1], ['DEL', 'c', 2], ['PUT', 'c', 10], ['PUT', 'c', 11]]);
});

test('NOT_LEADER and TIMEOUT retries reuse the same seqNo and wait ticks', async () => {
  const cluster = fakeCluster({ replies: [fail(ErrorCode.NOT_LEADER), fail(ErrorCode.TIMEOUT), true] });
  const client = new KvClient({ cluster, clientId: 'c' });
  assert.equal(await client.put('k', 'v'), true);
  assert.deepEqual(cluster.calls.map((call) => call.req.seqNo), [1, 1, 1]);
  assert.equal(cluster.waits.length, 2);
  assert.ok(cluster.waits.every((n) => n > 0));
});

test('WRONG_GROUP refreshes the shard map and reroutes the request', async () => {
  const cluster = fakeCluster({ maps: [ONE_SHARD, SPLIT], replies: [fail(ErrorCode.WRONG_GROUP), true] });
  const client = new KvClient({ cluster });
  await client.put('x', 'v');
  assert.deepEqual(cluster.calls.map((call) => [call.groupId, call.req.epoch, call.req.seqNo]), [['shard-0', 1, 1], ['shard-1', 3, 1]]);
  assert.deepEqual(client.refresh(), SPLIT);
});

test('STALE_EPOCH and SHARD_MIGRATING retry with the refreshed epoch', async () => {
  const cluster = fakeCluster({ maps: [ONE_SHARD, SPLIT], replies: [fail(ErrorCode.STALE_EPOCH), fail(ErrorCode.SHARD_MIGRATING), 'v'] });
  const value = await new KvClient({ cluster }).get('a');
  assert.equal(value, 'v');
  assert.deepEqual(cluster.calls.map((call) => [call.groupId, call.req.epoch]), [['shard-0', 1], ['shard-0', 3], ['shard-0', 3]]);
});

test('non-retryable errors propagate without retry', async () => {
  const cluster = fakeCluster({ replies: [fail(ErrorCode.TXN_LOCKED, { key: 'k' }), fail(ErrorCode.INVALID_ARGUMENT)] });
  const client = new KvClient({ cluster });
  await assert.rejects(client.get('k'), { code: ErrorCode.TXN_LOCKED, meta: { key: 'k' } });
  await assert.rejects(client.put('k', 'v'), { code: ErrorCode.INVALID_ARGUMENT });
  assert.equal(cluster.calls.length, 2);
  assert.deepEqual(cluster.waits, []);
});

test('exhausted retries throw the last error after maxRetries + 1 attempts', async () => {
  const errors = [fail(ErrorCode.NOT_LEADER), fail(ErrorCode.NOT_LEADER), fail(ErrorCode.TIMEOUT)];
  const cluster = fakeCluster({ replies: [...errors] });
  await assert.rejects(new KvClient({ cluster, maxRetries: 2 }).del('k'), (error) => error === errors[2]);
  assert.equal(cluster.calls.length, 3);
});

test('get passes linearizable and explicit epoch options', async () => {
  const cluster = fakeCluster({ replies: [null, 'x'] });
  const client = new KvClient({ cluster });
  assert.equal(await client.get('a'), null);
  assert.equal(await client.get('a', { linearizable: false, epoch: 5 }), 'x');
  assert.deepEqual(cluster.calls.map((call) => call.req), [
    { type: 'GET', key: 'a', linearizable: true, epoch: 1 },
    { type: 'GET', key: 'a', linearizable: false, epoch: 5 }
  ]);
});

test('transaction retries keep txnId and ts and only bump attempt', async () => {
  const die = fail(ErrorCode.TXN_ABORTED, { txnId: 't', reason: 'WAIT_DIE_DIE', retryable: true });
  const cluster = fakeCluster({ replies: [die, fail(ErrorCode.NOT_LEADER)] });
  const result = await new TxnClient({ cluster }).runTransaction([{ type: 'PUT', key: 'a', value: '1' }], { txnId: 't', ts: 9 });
  assert.equal(result.status, 'COMMITTED');
  assert.deepEqual(cluster.txnCalls, [{ txnId: 't', ts: 9, attempt: 0 }, { txnId: 't', ts: 9, attempt: 1 }, { txnId: 't', ts: 9, attempt: 2 }]);
});

test('transaction failures marked non-retryable propagate at once', async () => {
  const explicit = fail(ErrorCode.TXN_ABORTED, { txnId: 't', reason: 'EXPLICIT_ABORT', retryable: false });
  const cluster = fakeCluster({ replies: [explicit, fail(ErrorCode.INVALID_ARGUMENT)] });
  const client = new TxnClient({ cluster });
  await assert.rejects(client.runTransaction([{ type: 'GET', key: 'a' }]), (error) => error === explicit);
  await assert.rejects(client.runTransaction([]), { code: ErrorCode.INVALID_ARGUMENT });
  assert.equal(cluster.txnCalls.length, 2);
});

test('transaction retries stop at maxRetries with the last error', async () => {
  const locked = () => fail(ErrorCode.TXN_LOCKED);
  const cluster = fakeCluster({ replies: [locked(), locked(), locked(), locked()] });
  const client = new TxnClient({ cluster, maxRetries: 5 });
  await assert.rejects(client.runTransaction([{ type: 'GET', key: 'a' }], { maxRetries: 2 }), { code: ErrorCode.TXN_LOCKED });
  assert.deepEqual(cluster.txnCalls.map((call) => call.attempt), [0, 1, 2]);
});
