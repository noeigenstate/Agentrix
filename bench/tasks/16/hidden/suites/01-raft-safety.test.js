import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimCluster } from '../../src/index.js';
import { createInvariantChecker } from '../lib/invariants.js';
import { nodeIds, nodeOf, onlineNodes, runChaos, runWithInvariants, track, waitStable } from '../lib/chaos-runner.js';

const G = 'shard-0';
const GROUPS = ['meta', G];
const FIVE = ['n1', 'n2', 'n3', 'n4', 'n5'];
let probeSeq = 0;

const put = (key, value, seqNo = 1, clientId = `c-${key}`) => ({ type: 'PUT', key, value, clientId, seqNo, proposalEpoch: 1 });
const others = (cluster, id) => nodeIds(cluster).filter((x) => x !== id);
const live = (cluster, id) => nodeOf(cluster, id, G);
const clone = (value) => structuredClone(value);

function raftMsg(from, to, type, payload) {
  probeSeq += 1;
  return { id: `probe-${probeSeq}`, from, to, groupId: G, type, payload };
}

// Rewrites AppendEntriesReq entries in flight: the original is dropped and the trimmed copy is sent between ticks.
function createRewriter(cluster, keep) {
  const queue = [];
  let injecting = false;
  const hook = (msg) => {
    if (injecting || msg.groupId !== G || msg.type !== 'AppendEntriesReq') return undefined;
    const kept = msg.payload.entries.filter((entry) => keep(msg, entry));
    if (kept.length === msg.payload.entries.length) return undefined;
    const copy = clone(msg);
    copy.payload.entries = clone(kept);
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

async function phase(cluster, checker, pred, maxTicks, rewriter = null) {
  return runWithInvariants(cluster, checker, () => {
    rewriter?.flush();
    return pred();
  }, maxTicks);
}

async function fig8OldEntryOnTwo(cluster, checker, a, k) {
  const b = others(cluster, a.nodeId)[0];
  const rw = createRewriter(cluster, (msg, entry) => msg.from !== a.nodeId || msg.to === b || entry.index <= k);
  cluster.net.setHook(rw.hook);
  track(() => a.propose(put('fig8', 'old')));
  assert.ok(await phase(cluster, checker, () => live(cluster, b).log.lastIndex() === k + 1, 60, rw), 'old entry reaches only B');
  assert.ok(a.commitIndex <= k, 'two of five replicas cannot commit');
  return { b, termA: a.currentTerm };
}

async function fig8ShortLivedLeader(cluster, checker, aId, b, k) {
  cluster.crash(aId, { dropUnsynced: false });
  cluster.net.isolate(b);
  cluster.net.setHook((msg) => (msg.groupId === G && msg.type === 'AppendEntriesReq' && msg.payload.entries.length > 0 ? { drop: true } : undefined));
  const elected = () => {
    const l = cluster.leader(G);
    return l !== null && l.log.lastIndex() === k + 1;
  };
  assert.ok(await phase(cluster, checker, elected, 400), 'C/D/E elect a leader that appends its own NOOP');
  const l2 = cluster.leader(G);
  assert.equal(l2.log.termAt(k + 1), l2.currentTerm);
  cluster.crash(l2.nodeId, { dropUnsynced: false });
  return { l2Id: l2.nodeId, t2: l2.currentTerm };
}

async function figure8(seed) {
  const cluster = createSimCluster({ seed, nodeIds: FIVE });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const a = await waitStable(cluster, G, 800, checker);
    const aId = a.nodeId;
    const k = a.log.lastIndex();
    const { b, termA } = await fig8OldEntryOnTwo(cluster, checker, a, k);
    const { l2Id, t2 } = await fig8ShortLivedLeader(cluster, checker, aId, b, k);
    assert.ok(t2 > termA);
    const [p, q] = others(cluster, aId).filter((id) => id !== b && id !== l2Id);
    const strip = createRewriter(cluster, (msg, entry) => entry.term < msg.payload.term);
    cluster.net.setHook(strip.hook);
    cluster.net.heal();
    cluster.restart(aId);
    const spread = () => {
      const l = cluster.leader(G);
      return l !== null && [aId, b].includes(l.nodeId) && [p, q].every((id) => live(cluster, id).log.termAt(k + 1) === termA);
    };
    assert.ok(await phase(cluster, checker, spread, 800, strip), 'A or B leads and spreads the old entry to a majority');
    const l3 = cluster.leader(G);
    assert.ok(l3.currentTerm > t2);
    await phase(cluster, checker, () => false, 40, strip);
    for (const node of onlineNodes(cluster, G)) assert.ok(node.commitIndex <= k, `${node.nodeId} committed an old-term entry by count`);
    cluster.net.setHook(null);
    cluster.crash(l3.nodeId, { dropUnsynced: false });
    cluster.crash([aId, b].find((id) => id !== l3.nodeId), { dropUnsynced: false });
    cluster.restart(l2Id);
    const overwritten = () => cluster.leader(G)?.nodeId === l2Id && [p, q].every((id) => live(cluster, id).commitIndex >= k + 2);
    assert.ok(await phase(cluster, checker, overwritten, 1000), 'S5-style leader wins and replaces the uncommitted entry');
    for (const id of [p, q]) assert.equal(live(cluster, id).log.termAt(k + 1), t2);
    checker.assertAll();
  } finally {
    cluster.stop();
  }
}

async function jointCommit(seed) {
  const cluster = createSimCluster({ seed });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const a = await waitStable(cluster, G, 800, checker);
    const aId = a.nodeId;
    const k = a.log.lastIndex();
    const [b, c] = others(cluster, aId);
    const local = createRewriter(cluster, (msg, entry) => msg.from !== aId || entry.index <= k);
    cluster.net.setHook(local.hook);
    track(() => a.propose(put('joint', 'old')));
    assert.ok(await phase(cluster, checker, () => a.log.lastIndex() === k + 1, 30, local));
    const termA = a.currentTerm;
    cluster.crash(aId, { dropUnsynced: false });
    cluster.net.block(b, c);
    cluster.net.block(c, b);
    const strip = createRewriter(cluster, (msg, entry) => entry.term < msg.payload.term);
    cluster.net.setHook(strip.hook);
    cluster.restart(aId);
    const spread = () => {
      const l = cluster.leader(G);
      return l?.nodeId === aId && l.currentTerm > termA && [b, c].every((id) => live(cluster, id).log.termAt(k + 1) === termA);
    };
    assert.ok(await phase(cluster, checker, spread, 600, strip), 'A is re-elected and replicates its old entry everywhere');
    await phase(cluster, checker, () => false, 30, strip);
    for (const node of onlineNodes(cluster, G)) assert.ok(node.commitIndex <= k, `${node.nodeId} committed the old entry alone`);
    cluster.net.setHook(null);
    cluster.net.heal();
    const seen = new Set();
    const done = () => {
      const l = live(cluster, aId);
      seen.add(l.commitIndex);
      return [aId, b, c].every((id) => live(cluster, id).lastApplied >= k + 2);
    };
    assert.ok(await phase(cluster, checker, done, 300), 'current-term NOOP commits');
    assert.equal(seen.has(k + 1), false, 'old entry commits only together with the current-term entry');
    const l = live(cluster, aId);
    assert.equal(l.log.termAt(k + 1), termA);
    assert.equal(l.log.entryAt(k + 2).type, 'NOOP');
    assert.equal(l.log.termAt(k + 2), l.currentTerm);
    for (const id of [aId, b, c]) assert.equal(live(cluster, id).sm.get('joint'), 'old');
    checker.assertAll();
  } finally {
    cluster.stop();
  }
}

test('Figure 8 (5 nodes, seed 11): an old-term entry on a majority is not committed and is later safely overwritten', () => figure8(11));
test('Figure 8 (5 nodes, seed 12): an old-term entry on a majority is not committed and is later safely overwritten', () => figure8(12));
test('old-term entry commits only together with a current-term entry (seed 21)', () => jointCommit(21));
test('old-term entry commits only together with a current-term entry (seed 22)', () => jointCommit(22));

// Follower F holds nothing past k; the leader commits k+1..k+3 with the other follower. Probes are stepped into F directly.
async function suffixSetup(seed) {
  const cluster = createSimCluster({ seed });
  try {
    return await suffixPrepare(cluster, createInvariantChecker(cluster, GROUPS));
  } catch (error) {
    cluster.stop();
    throw error;
  }
}

async function suffixPrepare(cluster, checker) {
  const leader = await waitStable(cluster, G, 800, checker);
  const k = leader.log.lastIndex();
  const [f, g] = others(cluster, leader.nodeId);
  cluster.net.block(leader.nodeId, f);
  for (let i = 1; i <= 3; i += 1) track(() => leader.propose(put(`s${i}`, `v${i}`)));
  assert.ok(await runWithInvariants(cluster, checker, () => leader.commitIndex >= k + 3, 100));
  const replies = [];
  cluster.net.setHook((msg) => {
    if (msg.groupId === G && msg.from === f && msg.type === 'AppendEntriesResp') replies.push(clone(msg.payload));
    return undefined;
  });
  const base = { term: leader.currentTerm, leaderId: leader.nodeId, prevLogIndex: k, prevLogTerm: leader.log.termAt(k), leaderCommit: k };
  const entries = clone(leader.log.slice(k + 1, k + 4));
  const send = (payload) => live(cluster, f).step(raftMsg(payload.leaderId ?? leader.nodeId, f, 'AppendEntriesReq', { ...base, ...payload }));
  return { cluster, checker, leader, k, f, g, base, entries, replies, send };
}

function assertSuffix(ctx) {
  const node = live(ctx.cluster, ctx.f);
  assert.equal(node.log.lastIndex(), ctx.k + 3, 'matched suffix must be kept');
  for (const entry of ctx.entries) {
    assert.equal(node.log.termAt(entry.index), entry.term);
    assert.deepEqual(node.log.entryAt(entry.index).command, entry.command);
  }
}

async function finishSuffix(ctx) {
  ctx.cluster.net.setHook(null);
  ctx.cluster.net.heal();
  assert.ok(await runWithInvariants(ctx.cluster, ctx.checker, () => live(ctx.cluster, ctx.f).lastApplied >= ctx.k + 3, 200));
  ctx.checker.assertAll();
}

test('a stale shorter AppendEntries does not truncate a matched suffix and acknowledges only what it carries', async () => {
  const ctx = await suffixSetup(23);
  try {
    ctx.send({ entries: clone(ctx.entries) });
    ctx.send({ entries: clone(ctx.entries.slice(0, 1)) });
    assertSuffix(ctx);
    assert.equal(ctx.replies.length, 2);
    assert.deepEqual([ctx.replies[1].success, ctx.replies[1].matchIndex], [true, ctx.k + 1]);
    await finishSuffix(ctx);
  } finally {
    ctx.cluster.stop();
  }
});

test('an empty heartbeat with an older prevLogIndex keeps the suffix and confirms only prevLogIndex', async () => {
  const ctx = await suffixSetup(24);
  try {
    ctx.send({ entries: clone(ctx.entries) });
    ctx.send({ entries: [] });
    ctx.send({ entries: [], prevLogIndex: ctx.k + 1, prevLogTerm: ctx.entries[0].term });
    assertSuffix(ctx);
    assert.deepEqual(ctx.replies.slice(1).map((r) => [r.success, r.matchIndex]), [[true, ctx.k], [true, ctx.k + 1]]);
    await finishSuffix(ctx);
  } finally {
    ctx.cluster.stop();
  }
});

test('duplicated and reordered AppendEntries are idempotent', async () => {
  const ctx = await suffixSetup(25);
  try {
    ctx.send({ entries: clone(ctx.entries.slice(0, 2)) });
    ctx.send({ entries: clone(ctx.entries) });
    ctx.send({ entries: clone(ctx.entries) });
    ctx.send({ entries: clone(ctx.entries.slice(0, 2)) });
    ctx.send({ entries: clone(ctx.entries.slice(1)), prevLogIndex: ctx.k + 1, prevLogTerm: ctx.entries[0].term });
    assertSuffix(ctx);
    assert.equal(live(ctx.cluster, ctx.f).log.entries.filter((e) => e.index > ctx.k).length, 3);
    assert.ok(ctx.replies.every((r) => r.success));
    await finishSuffix(ctx);
  } finally {
    ctx.cluster.stop();
  }
});

test('a conflicting entry replaces the log only from the first index with a different term', async () => {
  const ctx = await suffixSetup(26);
  try {
    ctx.send({ entries: clone(ctx.entries) });
    const term = ctx.base.term + 1;
    const conflicting = [clone(ctx.entries[0]), { index: ctx.k + 2, term, type: 'NOOP', command: null }];
    ctx.send({ term, leaderId: ctx.g, entries: conflicting });
    const node = live(ctx.cluster, ctx.f);
    assert.equal(node.log.lastIndex(), ctx.k + 2);
    assert.equal(node.log.termAt(ctx.k + 1), ctx.entries[0].term);
    assert.equal(node.log.termAt(ctx.k + 2), term);
    assert.deepEqual([ctx.replies[1].success, ctx.replies[1].matchIndex], [true, ctx.k + 2]);
  } finally {
    ctx.cluster.stop();
  }
});

test('replication under duplication, reordering and loss loses no acknowledged write', async () => {
  const cluster = createSimCluster({ seed: 27, network: { dropRate: 0.1, duplicateRate: 0.3, minDelay: 1, maxDelay: 6 } });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    await waitStable(cluster, G, 1500, checker);
    const writes = [];
    const issue = () => {
      const leader = cluster.leader(G);
      if (leader && writes.length < 30) {
        const key = `r${writes.length}`;
        writes.push({ key, t: track(() => leader.propose(put(key, `v-${key}`))) });
      }
      return writes.length === 30 && writes.every((w) => w.t.done);
    };
    assert.ok(await runWithInvariants(cluster, checker, issue, 1500));
    await waitStable(cluster, G, 1500, checker);
    const acked = writes.filter((w) => w.t.ok);
    assert.ok(acked.length > 0);
    for (const node of onlineNodes(cluster, G)) for (const w of acked) assert.equal(node.sm.get(w.key), `v-${w.key}`);
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

// The old leader keeps 5 uncommitted entries of its term while the majority commits 30 more; optionally all compact.
async function divergentTail(seed, compact) {
  const cluster = createSimCluster({ seed });
  try {
    return await divergentRun(cluster, createInvariantChecker(cluster, GROUPS), compact);
  } catch (error) {
    cluster.stop();
    throw error;
  }
}

async function divergentRun(cluster, checker, compact) {
  const old = await waitStable(cluster, G, 800, checker);
  const oldId = old.nodeId;
  cluster.net.isolate(oldId);
  for (let i = 0; i < 5; i += 1) track(() => old.propose(put(`div${i}`, 'lost')));
  const newLeader = () => cluster.leader(G)?.nodeId !== oldId && isLeaderReady(cluster.leader(G));
  assert.ok(await runWithInvariants(cluster, checker, () => cluster.leader(G) && newLeader(), 400));
  const leader = cluster.leader(G);
  const writes = Array.from({ length: 30 }, (_, i) => track(() => leader.propose(put(`w${i}`, `v${i}`))));
  assert.ok(await runWithInvariants(cluster, checker, () => writes.every((w) => w.done), 300));
  assert.ok(writes.every((w) => w.ok), 'majority side commits every write');
  if (compact) for (const id of others(cluster, oldId)) live(cluster, id).takeSnapshot();
  const counts = { rejects: 0, snapshots: 0 };
  cluster.net.setHook((msg) => {
    if (msg.groupId !== G) return undefined;
    if (msg.from === oldId && msg.type === 'AppendEntriesResp' && !msg.payload.success) counts.rejects += 1;
    if (msg.to === oldId && msg.type === 'InstallSnapshotReq') counts.snapshots += 1;
    return undefined;
  });
  cluster.net.heal();
  const caughtUp = () => {
    const l = cluster.leader(G);
    const n = live(cluster, oldId);
    return l !== null && n.lastApplied >= l.commitIndex && n.log.lastIndex() === l.log.lastIndex();
  };
  const converged = await runWithInvariants(cluster, checker, caughtUp, 400);
  return { cluster, checker, oldId, counts, converged };
}

function isLeaderReady(leader) {
  return leader !== null && leader.log.termAt(leader.commitIndex) === leader.currentTerm;
}

test('conflictTerm/conflictIndex back-off repairs a divergent tail in a few round trips', async () => {
  const { cluster, checker, oldId, counts, converged } = await divergentTail(28, false);
  try {
    assert.ok(converged, 'old leader converges');
    assert.ok(counts.rejects <= 10, `expected fast back-off, saw ${counts.rejects} rejections`);
    const node = live(cluster, oldId);
    for (let i = 0; i < 5; i += 1) assert.equal(node.sm.get(`div${i}`), null);
    assert.equal(node.sm.get('w29'), 'v29');
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

test('back-off across a compaction boundary switches to InstallSnapshot instead of looping', async () => {
  const { cluster, checker, oldId, counts, converged } = await divergentTail(29, true);
  try {
    assert.ok(converged, 'old leader converges through a snapshot');
    assert.ok(counts.snapshots > 0);
    assert.ok(counts.rejects <= 10, `expected bounded rejections, saw ${counts.rejects}`);
    const node = live(cluster, oldId);
    assert.equal(node.sm.get('div0'), null);
    assert.equal(node.sm.get('w0'), 'v0');
    assert.ok(node.log.snapshotIndex > 0);
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

test('a restarted follower behind the compaction point catches up without livelock', async () => {
  const cluster = createSimCluster({ seed: 30 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const leader = await waitStable(cluster, G, 800, checker);
    const [f] = others(cluster, leader.nodeId);
    cluster.crash(f);
    const writes = Array.from({ length: 30 }, (_, i) => track(() => leader.propose(put(`c${i}`, `v${i}`))));
    assert.ok(await runWithInvariants(cluster, checker, () => writes.every((w) => w.done), 300));
    assert.ok(writes.every((w) => w.ok));
    for (const node of onlineNodes(cluster, G)) node.takeSnapshot();
    let rejects = 0;
    cluster.net.setHook((msg) => {
      if (msg.groupId === G && msg.from === f && msg.type === 'AppendEntriesResp' && !msg.payload.success) rejects += 1;
      return undefined;
    });
    cluster.restart(f);
    assert.ok(await runWithInvariants(cluster, checker, () => live(cluster, f).lastApplied >= leader.commitIndex, 300));
    assert.ok(rejects <= 10, `saw ${rejects} rejections`);
    assert.equal(live(cluster, f).sm.get('c29'), 'v29');
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

function assertNextIndexClamp(cluster) {
  const leader = cluster.leader(G);
  if (!leader) return;
  for (const [peer, match] of leader.matchIndex) {
    const next = leader.nextIndex.get(peer);
    if (peer === leader.nodeId || next === undefined) continue;
    assert.ok(next >= 1 && next > match, `nextIndex ${next} for ${peer} must exceed matchIndex ${match}`);
  }
}

test('nextIndex stays above matchIndex and at least 1 under stale and forged rejections', async () => {
  const cluster = createSimCluster({ seed: 31, network: { duplicateRate: 0.4, minDelay: 1, maxDelay: 5 } });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const leader = await waitStable(cluster, G, 1500, checker);
    const writes = Array.from({ length: 20 }, (_, i) => track(() => leader.propose(put(`n${i}`, 'v'))));
    const pred = () => {
      assertNextIndexClamp(cluster);
      return writes.every((w) => w.done);
    };
    assert.ok(await runWithInvariants(cluster, checker, pred, 1000));
    const l = await waitStable(cluster, G, 1000, checker);
    const [f] = others(cluster, l.nodeId);
    const forged = { term: l.currentTerm, success: false, matchIndex: 0, conflictIndex: 0 };
    l.step(raftMsg(f, l.nodeId, 'AppendEntriesResp', forged));
    assertNextIndexClamp(cluster);
    assert.ok(await runWithInvariants(cluster, checker, () => (assertNextIndexClamp(cluster), false), 40) === false);
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

function converged(cluster, pending) {
  const leader = cluster.leader(G);
  if (!isLeaderReady(leader) || leader.commitIndex !== leader.log.lastIndex()) return false;
  if (!pending.every((t) => t.done)) return false;
  return onlineNodes(cluster, G).every((n) => n.lastApplied >= leader.commitIndex && n.log.lastIndex() === leader.log.lastIndex());
}

async function chaosCase({ seed, nodes = ['n1', 'n2', 'n3'], network, ticks = 500, allowSnapshot = false, rates = {} }) {
  const cluster = createSimCluster({ seed, nodeIds: nodes, network });
  const checker = createInvariantChecker(cluster, GROUPS);
  const writes = [];
  try {
    await waitStable(cluster, G, 1500, checker);
    const onTick = (tick) => {
      if (tick % 5 !== 0) return;
      const key = `k${writes.length}`;
      const req = { type: 'PUT', key, value: `v${seed}-${key}`, clientId: `chaos-${seed}-${key}`, seqNo: 1 };
      writes.push({ key, value: req.value, t: track(() => cluster.request(G, req)) });
    };
    await runChaos(cluster, { seed, ticks, groupIds: GROUPS, checker, onTick, allowSnapshot, rates });
    const pending = writes.map((w) => w.t);
    assert.ok(await runWithInvariants(cluster, checker, () => converged(cluster, pending), 2000), 'cluster converges after chaos');
    const leader = cluster.leader(G);
    const acked = writes.filter((w) => w.t.ok && w.t.value === true);
    for (const w of acked) assert.equal(leader.sm.get(w.key), w.value, `acknowledged ${w.key} lost`);
    const stats = checker.assertAll();
    assert.ok(stats[G].committed > 0);
  } finally {
    cluster.stop();
  }
}

const LOSSY = { dropRate: 0.2, duplicateRate: 0.2, minDelay: 1, maxDelay: 5 };
for (const seed of [101, 102, 103, 104]) {
  test(`chaos 3 nodes seed ${seed}: loss, duplication, reordering, partitions and crashes keep all five invariants`, () => chaosCase({ seed, network: LOSSY }));
}
for (const seed of [201, 202, 203]) {
  test(`chaos 5 nodes seed ${seed}: loss, duplication, reordering, partitions and crashes keep all five invariants`, () => chaosCase({ seed, nodes: FIVE, network: LOSSY }));
}
test('chaos 5 nodes seed 301 with snapshots keeps all five invariants', () => chaosCase({ seed: 301, nodes: FIVE, network: LOSSY, allowSnapshot: true }));
test('chaos 3 nodes seed 401 with frequent one-way blocks, crashes and snapshots keeps all five invariants', () =>
  chaosCase({ seed: 401, network: { dropRate: 0.1, duplicateRate: 0.3, minDelay: 1, maxDelay: 4 }, allowSnapshot: true, rates: { net: 0.08, crash: 0.03 } }));
