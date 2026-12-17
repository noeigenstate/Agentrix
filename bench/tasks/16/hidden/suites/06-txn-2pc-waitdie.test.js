import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimCluster, RaftKVError } from '../../src/index.js';
import { createInvariantChecker } from '../lib/invariants.js';
import { waitLeader, runWithInvariants, runChaos } from '../lib/chaos-runner.js';
import { checkLinearizability, kvModel, INDETERMINATE } from '../lib/linearizability.js';

const PEERS = ['n1', 'n2', 'n3'];
const DATA_GROUPS = ['shard-0', 'shard-1', 'shard-2'];
const ALL_GROUPS = ['meta', ...DATA_GROUPS];
// shard-0 = ['', 'h'), shard-1 = ['h', 'p'), shard-2 = ['p', +inf)
const A = 'a:acct';
const B = 'k:acct';
const C = 'x:acct';
const TRANSFER = [
  { type: 'GET', key: A }, { type: 'GET', key: B }, { type: 'PUT', key: A, value: '70' }, { type: 'PUT', key: B, value: '130' },
];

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

function advance(cluster, ticks) {
  return cluster.runUntil(() => false, ticks);
}

async function leaderNode(cluster, groupId) {
  await waitLeader(cluster, groupId);
  const leader = cluster.leader(groupId);
  assert.ok(leader, `no leader for ${groupId}`);
  return leader;
}

function replicas(cluster, groupId) {
  return [...cluster.hosts.values()].map((host) => host.groups.get(groupId)).filter(Boolean);
}

function shardMap() {
  const shard = (shardId, startKey, endKey) => ({ shardId, groupId: `shard-${shardId}`, startKey, endKey, peers: PEERS, state: 'ACTIVE' });
  return { epoch: 1, shards: [shard(0, '', 'h'), shard(1, 'h', 'p'), shard(2, 'p', null)] };
}

async function withCluster(seedValue, body, options = {}) {
  const cluster = createSimCluster({ seed: seedValue, nodeIds: PEERS, groups: { meta: PEERS, shardMap: shardMap() }, ...options });
  const checker = createInvariantChecker(cluster, ALL_GROUPS);
  try {
    for (const groupId of ALL_GROUPS) await leaderNode(cluster, groupId);
    await body(cluster, checker);
  } finally {
    cluster.stop();
  }
}

async function fund(cluster, entries) {
  const client = cluster.client({ maxRetries: 100 });
  await expectOk(cluster, async () => {
    for (const [key, value] of Object.entries(entries)) assert.equal(await client.put(key, value), true);
  }, 6000);
}

async function readAll(cluster, keys) {
  const client = cluster.client({ maxRetries: 100 });
  return expectOk(cluster, async () => {
    const out = {};
    for (const key of keys) out[key] = await client.get(key);
    return out;
  }, 6000);
}

function txnKey(txnId, attempt = 0) {
  return JSON.stringify([txnId, attempt]);
}

function leakCount(cluster) {
  let count = 0;
  for (const host of cluster.hosts.values()) {
    for (const groupId of DATA_GROUPS) {
      const sm = host.groups.get(groupId)?.sm;
      if (!sm) continue;
      count += sm.locks.snapshot().length + [...sm.participants.values()].filter((r) => r.status === 'PREPARED').length;
    }
  }
  return count;
}

async function waitQuiescent(cluster, checker, maxTicks = 5000) {
  await runWithInvariants(cluster, checker, () => leakCount(cluster) === 0, maxTicks);
  assert.equal(leakCount(cluster), 0, 'transaction locks or PREPARED records leaked');
  checker.assertAll();
}

// Holds `key` with a PREPARED participant whose coordinator record stays INIT until the test decides it.
async function holdLock(cluster, { txnId, ts, groupId = 'shard-1', key = B, value = 'staged' }) {
  const tx = { txnId, ts, attempt: 0 };
  const epoch = cluster.getShardMap().epoch;
  const ops = [{ type: 'PUT', key, value }];
  const coordinator = await leaderNode(cluster, 'shard-0');
  const deadline = cluster.host(coordinator.nodeId).now() + 1_000_000;
  const init = await expectOk(cluster, () => coordinator.propose({ type: 'TXN_INIT', ...tx, ops, epoch, participants: [groupId], deadline }));
  assert.equal(init.status, 'INIT');
  const host = cluster.host((await leaderNode(cluster, groupId)).nodeId);
  const prepared = await expectOk(cluster, () => host.participant.prepare(groupId, { ...tx, coordinatorGroupId: 'shard-0', epoch, ops }));
  assert.equal(prepared.status, 'PREPARED');
  const held = () => replicas(cluster, groupId).every((node) => node.sm.locks.get(key)?.txnId === txnId);
  assert.ok(await cluster.runUntil(held, 300), 'prepare lock did not replicate');
  return { tx, groupId, key };
}

async function decide(cluster, holder, verdict) {
  const coordinator = await leaderNode(cluster, 'shard-0');
  const record = verdict === 'COMMIT' ? { type: 'TXN_COMMIT', ...holder.tx } : { type: 'TXN_ABORT', ...holder.tx, reason: 'EXPLICIT_ABORT' };
  await coordinator.propose(record);
  const host = cluster.host((await leaderNode(cluster, holder.groupId)).nodeId);
  const part = host.participant;
  return verdict === 'COMMIT' ? part.commit(holder.groupId, holder.tx) : part.abort(holder.groupId, holder.tx);
}

function assertAborted(error, reason, txnId) {
  assert.ok(error instanceof RaftKVError, String(error?.stack ?? error));
  assert.equal(error.code, 'TXN_ABORTED', error.message);
  assert.equal(error.meta.reason, reason);
  assert.equal(error.meta.retryable, true);
  assert.equal(error.meta.txnId, txnId);
}

test('a cross-shard transfer over two shards commits atomically and conserves the total', async () => {
  await withCluster(601, async (cluster, checker) => {
    await fund(cluster, { [A]: '100', [B]: '100' });
    const result = await expectOk(cluster, () => cluster.txnClient().runTransaction(TRANSFER));
    assert.equal(result.status, 'COMMITTED');
    assert.deepEqual(result.reads, ['100', '100']);
    assert.ok(typeof result.txnId === 'string' && result.txnId.length > 0);
    assert.ok(Number.isSafeInteger(result.ts) && result.ts > 0);
    assert.deepEqual(await readAll(cluster, [A, B]), { [A]: '70', [B]: '130' });
    await waitQuiescent(cluster, checker);
  });
});

test('a cross-shard transfer over three shards commits atomically and conserves the total', async () => {
  await withCluster(602, async (cluster, checker) => {
    await fund(cluster, { [A]: '100', [B]: '100', [C]: '100' });
    const ops = [{ type: 'PUT', key: C, value: '130' }, { type: 'PUT', key: A, value: '50' }, { type: 'PUT', key: B, value: '120' }];
    const result = await expectOk(cluster, () => cluster.txnClient().runTransaction(ops));
    assert.equal(result.status, 'COMMITTED');
    assert.deepEqual(result.reads, []);
    const values = await readAll(cluster, [A, B, C]);
    assert.deepEqual(values, { [A]: '50', [B]: '120', [C]: '130' });
    assert.equal(Object.values(values).reduce((sum, v) => sum + Number(v), 0), 300);
    await waitQuiescent(cluster, checker);
  });
});

test('a transaction reads its own earlier writes and deletes', async () => {
  await withCluster(603, async (cluster) => {
    await fund(cluster, { [A]: '1', [B]: 'b0', [C]: 'c0' });
    const ops = [
      { type: 'PUT', key: A, value: 'x' }, { type: 'GET', key: A }, { type: 'DEL', key: B }, { type: 'GET', key: B },
      { type: 'PUT', key: C, value: 'c1' }, { type: 'GET', key: C }, { type: 'GET', key: 'z:missing' },
    ];
    const result = await expectOk(cluster, () => cluster.txnClient().runTransaction(ops));
    assert.deepEqual(result.reads, ['x', null, 'c1', null]);
    assert.deepEqual(await readAll(cluster, [A, B, C]), { [A]: 'x', [B]: null, [C]: 'c1' });
  });
});

test('reads hold only GET results in the original operation order across shards', async () => {
  await withCluster(604, async (cluster) => {
    await fund(cluster, { [A]: 'a', [B]: 'b', [C]: 'c' });
    const ops = [{ type: 'GET', key: C }, { type: 'PUT', key: 'm:note', value: 'n' }, { type: 'GET', key: A }, { type: 'GET', key: B }];
    const result = await expectOk(cluster, () => cluster.txnClient().runTransaction(ops));
    assert.deepEqual(result.reads, ['c', 'a', 'b']);
    assert.deepEqual(await readAll(cluster, [A, B, C, 'm:note']), { [A]: 'a', [B]: 'b', [C]: 'c', 'm:note': 'n' });
  });
});

test('an empty or non-array operation list is rejected with INVALID_ARGUMENT', async () => {
  await withCluster(605, async (cluster) => {
    const txn = cluster.txnClient();
    await expectCode(cluster, () => txn.runTransaction([]), 'INVALID_ARGUMENT');
    await expectCode(cluster, () => txn.runTransaction('not-an-array'), 'INVALID_ARGUMENT');
    await expectCode(cluster, () => cluster.runTransaction([], { txnId: 'empty-605' }), 'INVALID_ARGUMENT');
    assert.equal(leakCount(cluster), 0);
  });
});

test('malformed operations are rejected without leaving locks behind', async () => {
  await withCluster(606, async (cluster, checker) => {
    const txn = cluster.txnClient();
    const bad = [
      [{ type: 'UPSERT', key: A, value: '1' }], [{ type: 'PUT', key: A }], [{ type: 'PUT', key: '', value: '1' }],
      [{ type: 'GET', key: 5 }], [{ type: 'PUT', key: A, value: 5 }], [{ type: 'PUT', key: B, value: 'ok' }, null],
    ];
    for (const ops of bad) await expectCode(cluster, () => txn.runTransaction(ops), 'INVALID_ARGUMENT');
    await waitQuiescent(cluster, checker, 500);
    const result = await expectOk(cluster, () => txn.runTransaction([{ type: 'PUT', key: B, value: 'ok' }]));
    assert.equal(result.status, 'COMMITTED');
    assert.equal((await readAll(cluster, [A, B]))[A], null);
  });
});

test('timestamps grow strictly and an explicit txnId and ts are kept', async () => {
  await withCluster(607, async (cluster) => {
    const txn = cluster.txnClient();
    const first = await expectOk(cluster, () => txn.runTransaction([{ type: 'PUT', key: A, value: '1' }]));
    const second = await expectOk(cluster, () => txn.runTransaction([{ type: 'PUT', key: B, value: '2' }]));
    assert.ok(second.ts > first.ts);
    assert.notEqual(second.txnId, first.txnId);
    const ts = second.ts + 1000;
    const explicit = await expectOk(cluster, () => txn.runTransaction([{ type: 'GET', key: A }], { txnId: 'explicit-607', ts }));
    assert.equal(explicit.txnId, 'explicit-607');
    assert.equal(explicit.ts, ts);
    const after = await expectOk(cluster, () => txn.runTransaction([{ type: 'GET', key: B }]));
    assert.ok(after.ts > ts);
  });
});

test('a PREPARED key blocks linearizable reads instead of exposing staged or old values', async () => {
  await withCluster(608, async (cluster, checker) => {
    await fund(cluster, { [B]: 'old' });
    const holder = await holdLock(cluster, { txnId: 'holder-608', ts: 1_000_000 });
    const err = await expectCode(cluster, () => cluster.request('shard-1', { type: 'GET', key: B, linearizable: true }), 'TXN_LOCKED', 600);
    assert.equal(err.meta.key, B);
    assert.equal(err.meta.holderTxnId, 'holder-608');
    assert.equal(err.meta.holderTs, 1_000_000);
    await expectOk(cluster, () => decide(cluster, holder, 'ABORT'));
    assert.equal((await readAll(cluster, [B]))[B], 'old');
    await waitQuiescent(cluster, checker);
  });
});

test('a PREPARED key blocks non-linearizable reads and plain writes', async () => {
  await withCluster(609, async (cluster, checker) => {
    await fund(cluster, { [B]: 'old' });
    const holder = await holdLock(cluster, { txnId: 'holder-609', ts: 1_000_000 });
    await expectCode(cluster, () => cluster.request('shard-1', { type: 'GET', key: B, linearizable: false }), 'TXN_LOCKED', 600);
    const put = { type: 'PUT', key: B, value: 'overwrite', clientId: 'plain-609', seqNo: 1 };
    await expectCode(cluster, () => cluster.request('shard-1', put), 'TXN_LOCKED', 600);
    const del = { type: 'DEL', key: B, clientId: 'plain-609b', seqNo: 1 };
    await expectCode(cluster, () => cluster.request('shard-1', del), 'TXN_LOCKED', 600);
    for (const node of replicas(cluster, 'shard-1')) assert.equal(node.sm.engine.get(B), 'old');
    await expectOk(cluster, () => decide(cluster, holder, 'COMMIT'));
    assert.equal((await readAll(cluster, [B]))[B], 'staged');
    await waitQuiescent(cluster, checker);
  });
});

test('a read waiting on a PREPARED key never returns the pre-commit value', async () => {
  await withCluster(610, async (cluster, checker) => {
    await fund(cluster, { [B]: 'old' });
    const holder = await holdLock(cluster, { txnId: 'holder-610', ts: 1_000_000 });
    const read = track(() => cluster.request('shard-1', { type: 'GET', key: B, linearizable: true }));
    await cluster.runUntil(() => read.done, 3);
    const commit = track(() => decide(cluster, holder, 'COMMIT'));
    assert.ok(await cluster.runUntil(() => read.done && commit.done, 800), 'read or commit did not finish');
    if (!commit.ok) throw commit.error;
    if (read.ok) assert.equal(read.value, 'staged');
    else assert.equal(read.error?.code, 'TXN_LOCKED', String(read.error?.stack ?? read.error));
    assert.equal((await readAll(cluster, [B]))[B], 'staged');
    await waitQuiescent(cluster, checker);
  });
});

test('Wait-Die: a younger transaction dies at once with a retryable WAIT_DIE_DIE', async () => {
  await withCluster(611, async (cluster, checker) => {
    await fund(cluster, { [B]: 'old' });
    const holder = await holdLock(cluster, { txnId: 'holder-611', ts: 1 });
    const write = await settle(cluster, () => cluster.runTransaction([{ type: 'PUT', key: B, value: 'young' }], { txnId: 'young-611', ts: 500 }));
    assertAborted(write.error, 'WAIT_DIE_DIE', 'young-611');
    const read = await settle(cluster, () => cluster.runTransaction([{ type: 'GET', key: B }], { txnId: 'young-611b', ts: 501 }));
    assertAborted(read.error, 'WAIT_DIE_DIE', 'young-611b');
    for (const node of replicas(cluster, 'shard-1')) assert.equal(node.sm.locks.get(B)?.txnId, 'holder-611');
    await expectOk(cluster, () => decide(cluster, holder, 'ABORT'));
    assert.equal((await readAll(cluster, [B]))[B], 'old');
    await waitQuiescent(cluster, checker);
  });
});

test('Wait-Die: an older transaction waits for the holder and then proceeds', async () => {
  await withCluster(612, async (cluster, checker) => {
    await fund(cluster, { [B]: 'old' });
    const holder = await holdLock(cluster, { txnId: 'holder-612', ts: 1_000_000 });
    const ops = [{ type: 'GET', key: B }, { type: 'PUT', key: B, value: 'older' }];
    const older = track(() => cluster.runTransaction(ops, { txnId: 'older-612', attempt: 0 }));
    await cluster.runUntil(() => older.done, 12);
    assert.equal(older.done, false, `older transaction did not wait: ${older.error?.message ?? JSON.stringify(older.value)}`);
    await expectOk(cluster, () => decide(cluster, holder, 'ABORT'));
    assert.ok(await cluster.runUntil(() => older.done, 600), 'older transaction did not finish');
    if (!older.ok) throw older.error;
    assert.equal(older.value.status, 'COMMITTED');
    assert.deepEqual(older.value.reads, ['old']);
    assert.equal((await readAll(cluster, [B]))[B], 'older');
    await waitQuiescent(cluster, checker);
  });
});

test('Wait-Die: an older transaction that waits too long aborts with LOCK_CONFLICT', async () => {
  await withCluster(613, async (cluster, checker) => {
    await fund(cluster, { [B]: 'old' });
    const holder = await holdLock(cluster, { txnId: 'holder-613', ts: 1_000_000 });
    const older = await settle(cluster, () => cluster.runTransaction([{ type: 'PUT', key: B, value: 'older' }], { txnId: 'older-613' }), 1000);
    assertAborted(older.error, 'LOCK_CONFLICT', 'older-613');
    for (const node of replicas(cluster, 'shard-1')) assert.equal(node.sm.locks.get(B)?.txnId, 'holder-613');
    await expectOk(cluster, () => decide(cluster, holder, 'ABORT'));
    assert.equal((await readAll(cluster, [B]))[B], 'old');
    await waitQuiescent(cluster, checker);
  });
});

function coordinatorAttempts(cluster, groupId, txnId) {
  const leader = cluster.leader(groupId);
  return [...leader.sm.coordinators.entries()]
    .map(([key, record]) => ({ id: JSON.parse(key), status: record.status }))
    .filter(({ id }) => id[0] === txnId)
    .map(({ id, status }) => ({ attempt: id[1] ?? 0, status }));
}

test('TxnClient retries a WAIT_DIE_DIE abort with the original txnId and ts', async () => {
  await withCluster(614, async (cluster, checker) => {
    await fund(cluster, { [B]: 'old' });
    const holder = await holdLock(cluster, { txnId: 'holder-614', ts: 1 });
    const txn = cluster.txnClient({ maxRetries: 200 });
    const run = track(() => txn.runTransaction([{ type: 'PUT', key: B, value: 'retried' }], { txnId: 'retry-614', ts: 700 }));
    await cluster.runUntil(() => run.done, 40);
    assert.equal(run.done, false, 'client gave up instead of retrying');
    await expectOk(cluster, () => decide(cluster, holder, 'ABORT'));
    assert.ok(await cluster.runUntil(() => run.done, 3000), 'retried transaction did not finish');
    if (!run.ok) throw run.error;
    assert.equal(run.value.txnId, 'retry-614');
    assert.equal(run.value.ts, 700);
    assert.equal(run.value.status, 'COMMITTED');
    const attempts = coordinatorAttempts(cluster, 'shard-1', 'retry-614');
    assert.ok(attempts.some(({ attempt, status }) => attempt > 0 && status === 'COMMITTED'), JSON.stringify(attempts));
    for (const { attempt, status } of attempts) if (attempt === 0) assert.equal(status, 'ABORTED');
    assert.equal((await readAll(cluster, [B]))[B], 'retried');
    await waitQuiescent(cluster, checker);
  });
});

function lockedBy(cluster, groupId, key, txnId) {
  return cluster.leader(groupId)?.sm.locks.get(key)?.txnId === txnId;
}

async function crashCoordinator(cluster, checker, txnId, trigger) {
  await fund(cluster, { [A]: '100', [B]: '100' });
  const coordinator = await leaderNode(cluster, 'shard-0');
  const run = track(() => cluster.runTransaction(TRANSFER, { txnId, attempt: 0 }));
  if (trigger) assert.ok(await cluster.runUntil(() => trigger(coordinator), 600), 'crash point was never reached');
  cluster.crash(coordinator.nodeId);
  const failover = () => cluster.leader('shard-0') && cluster.leader('shard-0').nodeId !== coordinator.nodeId;
  assert.ok(await cluster.runUntil(failover, 1000), 'no new coordinator leader');
  cluster.restart(coordinator.nodeId);
  await waitQuiescent(cluster, checker, 6000);
  const values = await readAll(cluster, [A, B]);
  assert.equal(Number(values[A]) + Number(values[B]), 200);
  assert.ok([['100', '100'], ['70', '130']].some(([a, b]) => values[A] === a && values[B] === b), JSON.stringify(values));
  if (run.ok) assert.deepEqual(values, { [A]: '70', [B]: '130' });
  return values;
}

test('a coordinator crash before INIT leaves no locks and an atomic outcome', async () => {
  await withCluster(615, async (cluster, checker) => {
    await crashCoordinator(cluster, checker, 'crash-init-615', null);
    const next = await expectOk(cluster, () => cluster.txnClient().runTransaction([{ type: 'PUT', key: A, value: '1' }, { type: 'PUT', key: B, value: '2' }]));
    assert.equal(next.status, 'COMMITTED');
  });
});

test('a coordinator crash after PREPARED is recovered without leaking locks', async () => {
  await withCluster(616, async (cluster, checker) => {
    const txnId = 'crash-prepared-616';
    await crashCoordinator(cluster, checker, txnId, () => lockedBy(cluster, 'shard-0', A, txnId) && lockedBy(cluster, 'shard-1', B, txnId));
  });
});

test('a coordinator crash after COMMIT still applies the committed transaction everywhere', async () => {
  await withCluster(617, async (cluster, checker) => {
    const txnId = 'crash-commit-617';
    const committed = (coordinator) => coordinator.sm.coordinators.get(txnKey(txnId))?.status === 'COMMITTED';
    const values = await crashCoordinator(cluster, checker, txnId, committed);
    assert.deepEqual(values, { [A]: '70', [B]: '130' });
  });
});

test('a coordinator leader change after PREPARED resolves the transaction without leaks', async () => {
  await withCluster(618, async (cluster, checker) => {
    await fund(cluster, { [A]: '100', [B]: '100' });
    const txnId = 'failover-618';
    const coordinator = await leaderNode(cluster, 'shard-0');
    const run = track(() => cluster.runTransaction(TRANSFER, { txnId, attempt: 0 }));
    const prepared = () => lockedBy(cluster, 'shard-0', A, txnId) && lockedBy(cluster, 'shard-1', B, txnId);
    assert.ok(await cluster.runUntil(prepared, 600), 'transaction never prepared');
    cluster.net.isolate(coordinator.nodeId);
    const moved = () => replicas(cluster, 'shard-0').some((n) => n.nodeId !== coordinator.nodeId && n.role === 'LEADER');
    assert.ok(await cluster.runUntil(moved, 1000), 'coordinator group did not elect a new leader');
    cluster.net.heal();
    await waitQuiescent(cluster, checker, 6000);
    const values = await readAll(cluster, [A, B]);
    assert.equal(Number(values[A]) + Number(values[B]), 200);
    if (run.ok) assert.deepEqual(values, { [A]: '70', [B]: '130' });
  });
});

test('an unknown transaction query writes an ABORT tombstone that a late Prepare cannot reverse', async () => {
  await withCluster(619, async (cluster, checker) => {
    await fund(cluster, { [A]: '100', [B]: '100' });
    const tx = { txnId: 'ghost-619', ts: 5000, attempt: 0 };
    const coordHost = cluster.host((await leaderNode(cluster, 'shard-0')).nodeId);
    assert.equal((await expectOk(cluster, () => coordHost.coordinator.query('shard-0', tx))).status, 'ABORTED');
    const tombstoned = () => replicas(cluster, 'shard-0').every((n) => n.sm.coordinators.get(txnKey(tx.txnId))?.status === 'ABORTED');
    assert.ok(await cluster.runUntil(tombstoned, 300), 'ABORT tombstone was not replicated');
    const partHost = cluster.host((await leaderNode(cluster, 'shard-1')).nodeId);
    const ops = [{ type: 'PUT', key: B, value: 'ghost' }];
    await settle(cluster, () => partHost.participant.prepare('shard-1', { ...tx, coordinatorGroupId: 'shard-0', epoch: 1, ops }), 600);
    await waitQuiescent(cluster, checker, 3000);
    assert.equal((await readAll(cluster, [B]))[B], '100');
    const replay = await settle(cluster, () => cluster.runTransaction([{ type: 'GET', key: A }, { ...ops[0], value: 'ghost2' }], tx), 1500);
    assert.equal(replay.ok, false, 'an aborted attempt committed on replay');
    await waitQuiescent(cluster, checker, 3000);
    assert.equal((await readAll(cluster, [B]))[B], '100');
    assert.equal(cluster.leader('shard-0').sm.coordinators.get(txnKey(tx.txnId)).status, 'ABORTED');
  });
});

async function separateLeaders(cluster, groupId, otherGroupId) {
  const other = await leaderNode(cluster, otherGroupId);
  if ((await leaderNode(cluster, groupId)).nodeId !== other.nodeId) return;
  const targetNodeId = PEERS.find((id) => id !== other.nodeId);
  await expectOk(cluster, () => cluster.transferLeadership({ groupId, targetNodeId }), 1000);
  assert.notEqual((await leaderNode(cluster, groupId)).nodeId, other.nodeId);
}

test('a phase-two timeout never reverses a committed decision', async () => {
  await withCluster(620, async (cluster, checker) => {
    await fund(cluster, { [A]: '100', [B]: '100' });
    await separateLeaders(cluster, 'shard-1', 'shard-0');
    const txnId = 'phase2-620';
    cluster.net.setHook((msg) => (msg.type === 'TxnCommitReq' ? { drop: true } : undefined));
    const run = track(() => cluster.runTransaction(TRANSFER, { txnId, attempt: 0 }));
    const committed = () => cluster.leader('shard-0')?.sm.coordinators.get(txnKey(txnId))?.status === 'COMMITTED';
    assert.ok(await cluster.runUntil(committed, 800), 'coordinator never committed');
    await advance(cluster, 250);
    for (const node of replicas(cluster, 'shard-0')) assert.notEqual(node.sm.coordinators.get(txnKey(txnId))?.status, 'ABORTED');
    for (const node of replicas(cluster, 'shard-1')) assert.notEqual(node.sm.participants.get(txnKey(txnId))?.status, 'ABORTED');
    cluster.net.setHook(null);
    await waitQuiescent(cluster, checker, 4000);
    assert.deepEqual(await readAll(cluster, [A, B]), { [A]: '70', [B]: '130' });
    await cluster.runUntil(() => run.done, 500);
    if (run.done && !run.ok) assert.notEqual(run.error?.code, 'TXN_ABORTED', run.error?.message);
  });
});

function tokenOps(i) {
  const extra = i % 2 === 0 ? 'b:hot' : 'r:hot';
  return [
    { type: 'GET', key: 'k:hot' }, { type: 'DEL', key: `a:tok:${i}` }, { type: 'PUT', key: `x:tok:${i}`, value: '1' },
    { type: 'PUT', key: 'k:hot', value: `${i}` }, { type: 'PUT', key: extra, value: `${i}` },
  ];
}

test('overlapping concurrent cross-shard transactions conserve every token and never deadlock', async () => {
  await withCluster(621, async (cluster, checker) => {
    const count = 10;
    await fund(cluster, Object.fromEntries(Array.from({ length: count }, (_, i) => [`a:tok:${i}`, '1'])));
    const runs = Array.from({ length: count }, (_, i) => track(() => cluster.txnClient({ maxRetries: 60 }).runTransaction(tokenOps(i))));
    await runChaos(cluster, {
      seed: 621, ticks: 300, groupIds: ALL_GROUPS, checker,
      allowCrash: false, allowPartition: true, allowRestart: false, allowSnapshot: true,
    });
    cluster.net.heal();
    cluster.net.setHook(null);
    cluster.net.configure({ dropRate: 0, duplicateRate: 0, minDelay: 1, maxDelay: 1 });
    await runWithInvariants(cluster, checker, () => runs.every((run) => run.done), 8000);
    assert.ok(runs.every((run) => run.done), 'some transactions never finished (deadlock)');
    await waitQuiescent(cluster, checker, 6000);
    const keys = Array.from({ length: count }, (_, i) => [`a:tok:${i}`, `x:tok:${i}`]).flat();
    const values = await readAll(cluster, keys);
    runs.forEach((run, i) => {
      const moved = values[`x:tok:${i}`] === '1';
      assert.notEqual(moved, values[`a:tok:${i}`] === '1', `token ${i} is duplicated or lost`);
      if (run.ok) assert.ok(moved, `committed transaction ${i} did not move its token`);
      if (run.error?.code === 'TXN_ABORTED') assert.ok(!moved, `aborted transaction ${i} moved its token`);
    });
    assert.ok(runs.some((run) => run.ok), 'no transaction committed');
  });
});

async function txnWorker(cluster, w, count, history) {
  const txn = cluster.txnClient({ maxRetries: 100 });
  const keys = ['c:lin', 'j:lin', 'q:lin'];
  for (let i = 0; i < count; i += 1) {
    const write = (i + w) % 2 === 0;
    const value = `w${w}-${i}`;
    const ops = keys.map((key) => (write ? { type: 'PUT', key, value } : { type: 'GET', key }));
    const op = { type: 'txn', ops: ops.map((o) => ({ type: o.type.toLowerCase(), key: o.key, value: o.value })) };
    const call = cluster.clock.now();
    try {
      const result = await txn.runTransaction(ops);
      const output = write ? ops.map(() => true) : result.reads;
      history.push({ id: `${w}-${i}`, op, call, ret: cluster.clock.now(), output });
    } catch (error) {
      history.push({ id: `${w}-${i}`, op, call, ok: false, output: INDETERMINATE, error });
    }
  }
}

test('concurrent read and write transactions over three shards are atomic and linearizable', async () => {
  await withCluster(622, async (cluster, checker) => {
    const history = [];
    const workers = track(() => Promise.all([0, 1, 2, 3].map((w) => txnWorker(cluster, w, 6, history))));
    await runWithInvariants(cluster, checker, () => workers.done, 12000);
    assert.ok(workers.done, 'transaction workers did not finish');
    if (!workers.ok) throw workers.error;
    for (const entry of history) {
      if (entry.ok === false || entry.op.ops[0].type !== 'get') continue;
      assert.ok(entry.output.every((value) => value === entry.output[0]), `torn read ${JSON.stringify(entry.output)}`);
    }
    assert.ok(history.some((entry) => entry.ok !== false), 'no transaction committed');
    const result = checkLinearizability(history, kvModel);
    assert.ok(result.ok, JSON.stringify(result));
    await waitQuiescent(cluster, checker);
  });
});
