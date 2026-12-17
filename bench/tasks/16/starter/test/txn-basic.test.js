import test from 'node:test';
import assert from 'node:assert/strict';
import { RaftKVError } from '../src/errors.js';
import { KvEngine } from '../src/storage/kv-engine.js';
import { LockTable } from '../src/txn/lock-table.js';
import { applyTxnRecord, txnKey } from '../src/txn/wal-record.js';
import { TxnParticipant } from '../src/txn/participant.js';
import { TxnCoordinator } from '../src/txn/coordinator.js';

const left = 'shard-0';
const right = 'shard-1';
const tx = { txnId: 't', ts: 3, attempt: 0 };
const get = key => ({ type: 'GET', key });
const put = (key, value) => ({ type: 'PUT', key, value });
const del = key => ({ type: 'DEL', key });
const prepare = ops => ({ ...tx, coordinatorGroupId: left, epoch: 1, ops });

function group(groupId) {
  const sm = {
    groupId, engine: new KvEngine(), locks: new LockTable(), frozenRanges: [],
    participants: new Map(), coordinators: new Map()
  };
  let index = 0;
  return {
    groupId, sm, currentTerm: 1, isLeader: () => true,
    readIndex: async () => index,
    propose: async command => applyTxnRecord(sm, command, ++index)
  };
}

function fixture() {
  let now = 10;
  const stamps = new Map();
  const groups = new Map([[left, group(left)], [right, group(right)]]);
  const host = {
    groups, getGroup: id => groups.get(id),
    options: { txnTimeoutTicks: 100, txnWaitTimeoutTicks: 3 },
    now: () => now, waitTicks: async n => { now += n; },
    getShardMap: () => ({ epoch: 1 }),
    router: { route: key => ({ groupId: key < 'm' ? left : right }) },
    async rpc(id, type, payload) {
      if (id === 'meta' && type === 'TxnPrepareReq') {
        if (!stamps.has(payload.txnId)) stamps.set(payload.txnId, payload.ts ?? stamps.size + 1);
        return { ts: stamps.get(payload.txnId) };
      }
      if (type === 'TxnPrepareReq') return host.participant.prepare(id, payload);
      if (type === 'TxnCommitReq') return host.participant.commit(id, payload);
      if (type === 'TxnAbortReq') return host.participant.abort(id, payload);
      throw new Error('Unexpected request');
    }
  };
  host.participant = new TxnParticipant({ host });
  host.coordinator = new TxnCoordinator({ host });
  return { host, ...host, a: groups.get(left).sm, z: groups.get(right).sm };
}

test('one attempt can acquire the same lock repeatedly', () => {
  const locks = new LockTable();
  locks.acquire('a', tx);
  assert.equal(locks.acquire('a', { txnId: tx.txnId, ts: tx.ts }), 'ACQUIRED');
  assert.deepEqual(locks.snapshot(), [['a', tx]]);
});

test('snapshot restores each attempt and release only affects its own keys', () => {
  const locks = new LockTable();
  const next = { ...tx, attempt: 1 };
  locks.acquire('a', tx);
  locks.acquire('b', next);
  const saved = locks.snapshot();
  locks.release(next);
  locks.restore(saved);
  locks.release(tx);
  assert.deepEqual(locks.snapshot(), [['b', next]]);
  assert.equal(txnKey({ txnId: 't' }), '["t",0]');
});

test('transactions reject empty batches and non-string PUT values', async () => {
  const { coordinator } = fixture();
  await assert.rejects(coordinator.run([], tx), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(coordinator.run([put('a', null)], tx), { code: 'INVALID_ARGUMENT' });
});

test('single shard reads its own writes and deletes in order', async () => {
  const { coordinator, a } = fixture();
  a.engine.put('a', 'old');
  const ops = [get('a'), put('a', ''), get('a'), del('a'), get('a')];
  assert.deepEqual(await coordinator.run(ops, { txnId: 't' }), {
    txnId: 't', ts: 1, status: 'COMMITTED', reads: ['old', '', null]
  });
  assert.equal(a.engine.get('a'), null);
});

test('the smallest key selects the coordinator for a cross-shard commit', async () => {
  const { coordinator, a, z } = fixture();
  await coordinator.run([put('z', 'right'), put('a', 'left')], tx);
  assert.deepEqual([a.engine.get('a'), z.engine.get('z')], ['left', 'right']);
  assert.deepEqual(await coordinator.query(left, tx), { status: 'COMMITTED' });
});

test('only GET results are interleaved across the two shards', async () => {
  const { coordinator, a, z } = fixture();
  z.engine.put('z', 'old');
  const ops = [get('z'), get('a'), put('z', 'new'), put('a', 'x'), get('z'), get('a')];
  assert.deepEqual((await coordinator.run(ops, tx)).reads, ['old', null, 'new', 'x']);
  assert.deepEqual([a.participants.size, z.participants.size], [1, 1]);
});

test('repeating a committed attempt returns its original reads', async () => {
  const { coordinator, a } = fixture();
  const ops = [get('a'), put('a', 'first')];
  const result = await coordinator.run(ops, tx);
  a.engine.put('a', 'later');
  assert.deepEqual(await coordinator.run(ops, tx), result);
  assert.equal(a.engine.get('a'), 'later');
});

test('prepare is idempotent and changes stay staged until commit', async () => {
  const { participant, a } = fixture();
  const request = prepare([put('a', 'new'), get('a')]);
  await participant.prepare(left, request);
  assert.deepEqual(await participant.prepare(left, request), { status: 'PREPARED', reads: ['new'] });
  assert.deepEqual([a.engine.get('a'), a.participants.get(txnKey(tx)).stagedWrites], [null, [['a', 'new']]]);
});

test('explicit abort releases the locks and a late commit cannot reverse it', async () => {
  const { participant, a } = fixture();
  a.engine.put('a', 'old');
  await participant.prepare(left, prepare([del('a'), put('b', 'new')]));
  await participant.abort(left, tx);
  assert.deepEqual(await participant.commit(left, tx), { status: 'ABORTED' });
  assert.deepEqual([a.engine.get('a'), a.engine.get('b'), a.locks.snapshot()], ['old', null, []]);
});

test('a failed prepare rolls back the other shard', async () => {
  const { host, coordinator, a } = fixture();
  const send = host.rpc;
  host.rpc = async (id, type, payload) => {
    if (id === right && type === 'TxnPrepareReq') throw new RaftKVError('TIMEOUT', 'Prepare timed out');
    return send(id, type, payload);
  };
  await assert.rejects(coordinator.run([put('a', 'x'), put('z', 'y')], tx), {
    code: 'TXN_ABORTED', meta: { txnId: tx.txnId, reason: 'PREPARE_FAILED', retryable: false }
  });
  assert.deepEqual([a.engine.get('a'), a.locks.snapshot()], [null, []]);
});

test('a lock wait times out without keeping partial locks', async () => {
  const { participant, a, now } = fixture();
  const owner = { txnId: 'owner', ts: 4, attempt: 0 };
  a.locks.acquire('b', owner);
  await assert.rejects(participant.prepare(left, prepare([get('a'), get('b')])), {
    code: 'TXN_ABORTED', meta: { txnId: tx.txnId, reason: 'LOCK_CONFLICT', retryable: true }
  });
  assert.deepEqual([now(), a.locks.snapshot()], [13, [['b', owner]]]);
});
