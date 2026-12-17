import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrng, createSimCluster } from '../../src/index.js';
import { createInvariantChecker } from '../lib/invariants.js';
import { checkLinearizability, INDETERMINATE } from '../lib/linearizability.js';
import { nodeIds, nodeOf, onlineNodes, runChaos, runWithInvariants, settle, track, waitStable } from '../lib/chaos-runner.js';

const G = 'shard-0';
const GROUPS = ['meta', G];
const STALE = { duplicate: true, stale: true, result: null };

const others = (cluster, id) => nodeIds(cluster).filter((x) => x !== id);
const live = (cluster, id) => nodeOf(cluster, id, G);
const putReq = (key, value, clientId, seqNo = 1) => ({ type: 'PUT', key, value, clientId, seqNo });
const delReq = (key, clientId, seqNo = 1) => ({ type: 'DEL', key, clientId, seqNo });
const getReq = (key) => ({ type: 'GET', key, linearizable: true });
const ready = (l) => l !== null && l.log.termAt(l.commitIndex) === l.currentTerm;

async function must(cluster, checker, req, maxTicks = 400) {
  const t = await settle(cluster, () => cluster.request(G, req), { checker, maxTicks });
  if (!t.ok) throw t.error;
  return t.value;
}

async function transferTo(cluster, checker, targetNodeId) {
  const t = await settle(cluster, () => cluster.transferLeadership({ groupId: G, targetNodeId }), { checker, maxTicks: 300 });
  assert.ok(t.ok, t.error?.message);
  return waitStable(cluster, G, 400, checker);
}

// v1 is committed, the old leader is cut off, and the majority elects a new leader and commits v2.
async function staleLeaderSetup(cluster, checker) {
  const old = await waitStable(cluster, G, 800, checker);
  const oldId = old.nodeId;
  assert.equal(await must(cluster, checker, putReq('k', 'v1', 'c-a')), true);
  cluster.net.isolate(oldId);
  const replaced = () => cluster.leader(G)?.nodeId !== oldId && ready(cluster.leader(G));
  assert.ok(await runWithInvariants(cluster, checker, replaced, 400), 'majority elects a new leader');
  assert.equal(await must(cluster, checker, putReq('k', 'v2', 'c-b')), true);
  return oldId;
}

test('an isolated old leader refuses a linearizable GET instead of returning the overwritten value', async () => {
  const cluster = createSimCluster({ seed: 81 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const oldId = await staleLeaderSetup(cluster, checker);
    const host = cluster.host(oldId);
    const read = await settle(cluster, () => host.handleKv(G, getReq('k')), { checker, maxTicks: 300 });
    assert.equal(read.ok, false, `stale leader answered ${JSON.stringify(read.value)}`);
    assert.equal(read.error?.name, 'RaftKVError');
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

test('a linearizable GET pending on the old leader across a heal never returns the stale value', async () => {
  const cluster = createSimCluster({ seed: 82 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const oldId = await staleLeaderSetup(cluster, checker);
    const read = track(() => cluster.host(oldId).handleKv(G, getReq('k')));
    await runWithInvariants(cluster, checker, () => false, 5);
    cluster.net.heal();
    assert.ok(await runWithInvariants(cluster, checker, () => read.done, 300));
    assert.notEqual(read.value, 'v1');
    if (read.ok) assert.equal(read.value, 'v2');
    else assert.ok(['TIMEOUT', 'NOT_LEADER'].includes(read.error?.code), String(read.error?.code));
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

test('a new leader appends a NOOP of its own term as soon as it is elected', async () => {
  const cluster = createSimCluster({ seed: 83 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const leader = await waitStable(cluster, G, 800, checker);
    cluster.crash(leader.nodeId);
    let first = null;
    const elected = () => {
      const l = cluster.leader(G);
      if (l && !first) first = { term: l.currentTerm, last: structuredClone(l.log.entryAt(l.log.lastIndex())) };
      return first !== null;
    };
    assert.ok(await runWithInvariants(cluster, checker, elected, 300));
    assert.deepEqual([first.last.type, first.last.term, first.last.command], ['NOOP', first.term, null]);
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

// Drops current-term entries from AppendEntriesReq in flight (re-sent trimmed between ticks) so the new NOOP cannot commit.
function stripCurrentTerm(cluster) {
  const queue = [];
  let injecting = false;
  const hook = (msg) => {
    if (injecting || msg.groupId !== G || msg.type !== 'AppendEntriesReq') return undefined;
    const kept = msg.payload.entries.filter((entry) => entry.term < msg.payload.term);
    if (kept.length === msg.payload.entries.length) return undefined;
    const copy = structuredClone(msg);
    copy.payload.entries = structuredClone(kept);
    queue.push(copy);
    return { drop: true };
  };
  const flush = () => {
    injecting = true;
    try {
      for (const msg of queue.splice(0)) cluster.net.send(msg);
    } finally {
      injecting = false;
    }
  };
  return { hook, flush };
}

test('ReadIndex is not served before the new leader commits an entry of its own term', async () => {
  const cluster = createSimCluster({ seed: 84 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const leader = await waitStable(cluster, G, 800, checker);
    const strip = stripCurrentTerm(cluster);
    cluster.net.setHook(strip.hook);
    cluster.crash(leader.nodeId);
    const elected = () => (strip.flush(), cluster.leader(G) !== null);
    assert.ok(await runWithInvariants(cluster, checker, elected, 300));
    const l2 = cluster.leader(G);
    const noop = l2.log.lastIndex();
    assert.equal(l2.log.termAt(noop), l2.currentTerm);
    const early = track(() => l2.readIndex({ timeoutTicks: 1000 }));
    await runWithInvariants(cluster, checker, () => (strip.flush(), early.done && early.ok), 40);
    assert.equal(early.done && early.ok, false, 'ReadIndex resolved before a current-term commit');
    assert.ok(l2.commitIndex < noop && l2.isLeader());
    cluster.net.setHook(null);
    const late = early.done ? track(() => l2.readIndex({ timeoutTicks: 200 })) : early;
    assert.ok(await runWithInvariants(cluster, checker, () => late.done, 300));
    assert.ok(late.ok, late.error?.message);
    assert.ok(late.value >= noop && l2.commitIndex >= noop);
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

test('ReadIndex on a leader that lost its majority fails instead of answering', async () => {
  const cluster = createSimCluster({ seed: 85 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const leader = await waitStable(cluster, G, 800, checker);
    cluster.net.isolate(leader.nodeId);
    const read = await settle(cluster, () => leader.readIndex({ timeoutTicks: 30 }), { checker, maxTicks: 120 });
    assert.equal(read.ok, false, `isolated leader served readIndex ${read.value}`);
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

test('after a leader change a retried (clientId, seqNo) returns the cached result without re-executing', async () => {
  const cluster = createSimCluster({ seed: 86 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const leader = await waitStable(cluster, G, 800, checker);
    assert.equal(await must(cluster, checker, putReq('d', 'x', 'c0')), true);
    assert.equal(await must(cluster, checker, delReq('d', 'c1')), true);
    await transferTo(cluster, checker, others(cluster, leader.nodeId)[0]);
    assert.equal(await must(cluster, checker, putReq('d', 'y', 'c2')), true);
    assert.equal(await must(cluster, checker, delReq('d', 'c1')), true, 'cached DEL result');
    assert.equal(await must(cluster, checker, getReq('d')), 'y', 'retried DEL must not run again');
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

test('a write whose reply was lost with the old leader executes exactly once when retried on the new leader', async () => {
  const cluster = createSimCluster({ seed: 87 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const leader = await waitStable(cluster, G, 800, checker);
    const lid = leader.nodeId;
    assert.equal(await must(cluster, checker, putReq('e', 'x', 'c0')), true);
    const base = leader.log.lastIndex();
    cluster.net.setHook((msg) => (msg.groupId === G && msg.to === lid && msg.type === 'AppendEntriesResp' ? { drop: true } : undefined));
    const first = track(() => cluster.host(lid).handleKv(G, delReq('e', 'c1')));
    const replicated = () => others(cluster, lid).every((id) => live(cluster, id).log.lastIndex() > base);
    assert.ok(await runWithInvariants(cluster, checker, replicated, 60));
    cluster.crash(lid, { dropUnsynced: false });
    cluster.net.setHook(null);
    await waitStable(cluster, G, 600, checker);
    assert.ok(await runWithInvariants(cluster, checker, () => first.done, 100));
    assert.equal(first.ok, false);
    assert.equal(await must(cluster, checker, delReq('e', 'c1')), true, 'retry returns the result of the single execution');
    assert.equal(await must(cluster, checker, getReq('e')), null);
    assert.equal(await must(cluster, checker, putReq('e', 'z', 'c2')), true);
    assert.equal(await must(cluster, checker, delReq('e', 'c1')), true);
    assert.equal(await must(cluster, checker, getReq('e')), 'z');
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

test('a replica that learned the dedup table from InstallSnapshot answers a retry exactly once', async () => {
  const cluster = createSimCluster({ seed: 88 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const leader = await waitStable(cluster, G, 800, checker);
    const f = others(cluster, leader.nodeId)[0];
    assert.equal(await must(cluster, checker, putReq('p', '1', 'c0')), true);
    cluster.crash(f);
    assert.equal(await must(cluster, checker, delReq('p', 'c1')), true);
    await waitStable(cluster, G, 400, checker);
    for (const node of onlineNodes(cluster, G)) node.takeSnapshot();
    const snapIndex = leader.log.snapshotIndex;
    cluster.restart(f);
    const installed = () => live(cluster, f).log.snapshotIndex >= snapIndex && live(cluster, f).lastApplied >= leader.commitIndex;
    assert.ok(await runWithInvariants(cluster, checker, installed, 400));
    const rec = live(cluster, f).sm.dedup.get('c1');
    assert.ok(rec !== null && rec.lastSeqNo === 1 && rec.lastResult === true);
    await transferTo(cluster, checker, f);
    assert.equal(cluster.leader(G).nodeId, f);
    assert.equal(await must(cluster, checker, putReq('p', '2', 'c2')), true);
    assert.equal(await must(cluster, checker, delReq('p', 'c1')), true);
    assert.equal(await must(cluster, checker, getReq('p')), '2');
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

test('a seqNo below lastSeqNo returns the stale marker and has no effect', async () => {
  const cluster = createSimCluster({ seed: 89 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    await waitStable(cluster, G, 800, checker);
    assert.equal(await must(cluster, checker, putReq('a', '1', 'c1', 1)), true);
    assert.equal(await must(cluster, checker, putReq('a', '2', 'c1', 2)), true);
    assert.deepEqual(await must(cluster, checker, putReq('a', '9', 'c1', 1)), STALE);
    assert.deepEqual(await must(cluster, checker, delReq('a', 'c1', 1)), STALE);
    assert.equal(await must(cluster, checker, getReq('a')), '2');
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

test('an equal seqNo returns the cached result even when re-running would answer differently', async () => {
  const cluster = createSimCluster({ seed: 90 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    await waitStable(cluster, G, 800, checker);
    assert.equal(await must(cluster, checker, delReq('m', 'c1')), false);
    assert.equal(await must(cluster, checker, putReq('m', 'v', 'c2')), true);
    assert.equal(await must(cluster, checker, delReq('m', 'c1')), false);
    assert.equal(await must(cluster, checker, getReq('m')), 'v');
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

test('a larger seqNo executes, clients are independent and every replica applies the same dedup table', async () => {
  const cluster = createSimCluster({ seed: 91 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    await waitStable(cluster, G, 800, checker);
    assert.equal(await must(cluster, checker, putReq('b', '1', 'c1', 1)), true);
    assert.equal(await must(cluster, checker, putReq('b', '5', 'c1', 5)), true);
    assert.equal(await must(cluster, checker, getReq('b')), '5');
    assert.equal(await must(cluster, checker, putReq('b', 'x', 'c2', 1)), true);
    await waitStable(cluster, G, 400, checker);
    for (const node of onlineNodes(cluster, G)) {
      const r1 = node.sm.dedup.get('c1');
      const r2 = node.sm.dedup.get('c2');
      assert.ok(r1 !== null && r1.lastSeqNo === 5 && r1.lastResult === true);
      assert.ok(r2 !== null && r2.lastSeqNo === 1 && r2.lastResult === true);
      assert.equal(node.sm.get('b'), 'x');
    }
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

test('KvClient retries across a leader crash keep the original seqNo and apply the write once', async () => {
  const cluster = createSimCluster({ seed: 92 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const leader = await waitStable(cluster, G, 800, checker);
    const client = cluster.client({ clientId: 'kc' });
    const first = track(() => client.put('w', '1'));
    await runWithInvariants(cluster, checker, () => false, 2);
    cluster.crash(leader.nodeId);
    assert.ok(await runWithInvariants(cluster, checker, () => first.done, 800));
    assert.ok(first.ok, first.error?.message);
    assert.equal(first.value, true);
    const second = await settle(cluster, () => client.put('w', '2'), { checker, maxTicks: 400 });
    assert.equal(second.value, true);
    const read = await settle(cluster, () => client.get('w'), { checker, maxTicks: 400 });
    assert.equal(read.value, '2');
    await waitStable(cluster, G, 400, checker);
    for (const node of onlineNodes(cluster, G)) {
      const r = node.sm.dedup.get('kc');
      assert.ok(r !== null && r.lastSeqNo === 2 && r.lastResult === true);
    }
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

const KEYS = ['x', 'y', 'z'];

function randomOp(prng, clientId, i) {
  const key = prng.pick(KEYS);
  const roll = prng.next();
  if (roll < 0.45) return { type: 'get', key };
  if (roll < 0.85) return { type: 'put', key, value: `${clientId}#${i}` };
  return { type: 'del', key };
}

function invoke(client, op) {
  if (op.type === 'get') return client.get(op.key);
  if (op.type === 'put') return client.put(op.key, op.value);
  return client.del(op.key);
}

// One outstanding operation per client; a failed write may or may not have taken effect, so it is INDETERMINATE.
async function runClient(cluster, clientId, seed, history, count) {
  const client = cluster.client({ clientId, maxRetries: 40 });
  const prng = createPrng(seed);
  for (let i = 0; i < count; i += 1) {
    const op = randomOp(prng, clientId, i);
    const call = cluster.clock.now();
    try {
      const output = await invoke(client, op);
      history.push({ id: `${clientId}-${i}`, op, call, ret: cluster.clock.now(), output });
    } catch (error) {
      history.push({ id: `${clientId}-${i}`, op, call, ok: false, output: INDETERMINATE, code: error?.code });
    }
  }
}

async function historyCase(seed) {
  const network = { dropRate: 0.05, duplicateRate: 0.05, minDelay: 1, maxDelay: 3 };
  const cluster = createSimCluster({ seed, network });
  const checker = createInvariantChecker(cluster, GROUPS);
  const history = [];
  try {
    await waitStable(cluster, G, 1500, checker);
    const clients = Array.from({ length: 4 }, (_, i) => track(() => runClient(cluster, `h${seed}-c${i}`, seed * 16 + i, history, 15)));
    const chaos = { seed, ticks: 300, groupIds: GROUPS, checker, allowCrash: seed % 2 === 0, allowSnapshot: seed % 3 === 0 };
    await runChaos(cluster, chaos);
    assert.ok(await runWithInvariants(cluster, checker, () => clients.every((c) => c.done), 5000), 'every client finishes');
    for (const c of clients) assert.ok(c.ok, c.error?.message);
    assert.equal(history.length, 60);
    assert.ok(history.some((h) => h.output !== INDETERMINATE), 'some operations completed');
    const result = checkLinearizability(history);
    assert.ok(result.ok, `history is not linearizable: ${JSON.stringify(result)}`);
    checker.assertAll();
  } finally {
    cluster.stop();
  }
}

for (const seed of [101, 102, 103, 104, 105, 106, 107, 108]) {
  test(`random concurrent client history is linearizable under faults (seed ${seed})`, () => historyCase(seed));
}
