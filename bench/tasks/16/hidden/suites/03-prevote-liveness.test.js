import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimCluster } from '../../src/index.js';
import { createInvariantChecker } from '../lib/invariants.js';
import { nodeIds, nodeOf, onlineNodes, runWithInvariants, settle, track, waitStable } from '../lib/chaos-runner.js';

const G = 'shard-0';
const GROUPS = ['meta', G];
let probeSeq = 0;
let writerSeq = 0;

const others = (cluster, id) => nodeIds(cluster).filter((x) => x !== id);
const live = (cluster, id) => nodeOf(cluster, id, G);
const clone = (value) => structuredClone(value);

function raftMsg(from, to, type, payload) {
  probeSeq += 1;
  return { id: `probe-${probeSeq}`, from, to, groupId: G, type, payload };
}

async function write(cluster, checker, key, maxTicks = 300) {
  writerSeq += 1;
  const req = { type: 'PUT', key, value: `v-${key}`, clientId: `writer-${writerSeq}`, seqNo: 1 };
  const t = await settle(cluster, () => cluster.request(G, req), { checker, maxTicks });
  assert.equal(t.value, true, `write ${key} commits`);
}

function captureFrom(cluster, nodeId, type) {
  const replies = [];
  cluster.net.setHook((msg) => {
    if (msg.groupId === G && msg.from === nodeId && msg.type === type) replies.push(clone(msg.payload));
    return undefined;
  });
  return replies;
}

const timerState = (node) => [node.currentTerm, node.votedFor, node.electionElapsed];

// Leader stable; follower F stops hearing the leader so its election timer runs, but stays below the minimum timeout.
async function frozenFollower(cluster, checker) {
  const leader = await waitStable(cluster, G, 800, checker);
  const [f, g] = others(cluster, leader.nodeId);
  cluster.net.block(leader.nodeId, f);
  assert.ok(await runWithInvariants(cluster, checker, () => live(cluster, f).electionElapsed >= 3, 10));
  return { leader, f, g, node: live(cluster, f) };
}

test('preVote is on by default and elections start with PreVoteReq', async () => {
  const cluster = createSimCluster({ seed: 61 });
  try {
    const kinds = [];
    cluster.net.setHook((msg) => {
      if (msg.groupId === G && (msg.type === 'PreVoteReq' || msg.type === 'RequestVoteReq')) kinds.push(msg.type);
      return undefined;
    });
    assert.equal(cluster.node('n1', G).options.preVote, true);
    await waitStable(cluster);
    assert.equal(kinds[0], 'PreVoteReq');
  } finally {
    cluster.stop();
  }
});

async function isolateAndRejoin(seed, nodes, isolatedCount) {
  const cluster = createSimCluster({ seed, nodeIds: nodes });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const leader = await waitStable(cluster, G, 800, checker);
    const { nodeId: leaderId, currentTerm: term } = leader;
    const cut = others(cluster, leaderId).slice(0, isolatedCount);
    cluster.net.partition(cut, nodeIds(cluster).filter((id) => !cut.includes(id)));
    const steady = () => {
      for (const id of cut) assert.equal(live(cluster, id).currentTerm, term, `${id} must not raise its term while cut off`);
      return false;
    };
    await runWithInvariants(cluster, checker, steady, 200);
    cluster.net.heal();
    await write(cluster, checker, 'after-heal');
    await runWithInvariants(cluster, checker, () => false, 60);
    const now = cluster.leader(G);
    assert.deepEqual([now.nodeId, now.currentTerm], [leaderId, term], 'healthy majority keeps its leader and term');
    for (const node of onlineNodes(cluster, G)) assert.equal(node.currentTerm, term);
    checker.assertAll();
  } finally {
    cluster.stop();
  }
}

test('an isolated follower rejoining never raises the healthy cluster term', () => isolateAndRejoin(62, ['n1', 'n2', 'n3'], 1));
test('a two-node minority of five rejoining never raises the healthy cluster term', () => isolateAndRejoin(63, ['n1', 'n2', 'n3', 'n4', 'n5'], 2));

test('pre-voting changes no term or vote, writes nothing to disk and never reaches CANDIDATE', async () => {
  const cluster = createSimCluster({ seed: 64 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const leader = await waitStable(cluster, G, 800, checker);
    const metaLeader = cluster.leader('meta')?.nodeId;
    const f = others(cluster, leader.nodeId).find((id) => id !== metaLeader);
    cluster.net.isolate(f);
    await runWithInvariants(cluster, checker, () => false, 2);
    const node = live(cluster, f);
    const before = { term: node.currentTerm, votedFor: node.votedFor, stats: cluster.disks.get(f).stats() };
    const roles = new Set();
    await runWithInvariants(cluster, checker, () => (roles.add(live(cluster, f).role), false), 150);
    assert.ok(roles.has('PRE_CANDIDATE'), 'the cut-off node pre-votes');
    assert.equal(roles.has('CANDIDATE'), false);
    assert.deepEqual([node.currentTerm, node.votedFor], [before.term, before.votedFor]);
    const after = cluster.disks.get(f).stats();
    assert.deepEqual([after.writes, after.appends], [before.stats.writes, before.stats.appends], 'pre-vote must not write to disk');
  } finally {
    cluster.stop();
  }
});

test('a rejected RequestVote does not reset the election timer', async () => {
  const cluster = createSimCluster({ seed: 65 });
  try {
    const { f, g, node } = await frozenFollower(cluster, null);
    const replies = captureFrom(cluster, f, 'RequestVoteResp');
    const before = timerState(node);
    node.step(raftMsg(g, f, 'RequestVoteReq', { term: node.currentTerm, candidateId: g, lastLogIndex: 0, lastLogTerm: 0 }));
    node.step(raftMsg(g, f, 'RequestVoteReq', { term: node.currentTerm - 1, candidateId: g, lastLogIndex: 0, lastLogTerm: 0 }));
    assert.deepEqual(replies.map((r) => r.voteGranted), [false, false]);
    assert.deepEqual(timerState(node), before);
  } finally {
    cluster.stop();
  }
});

test('an AppendEntries from a stale term is rejected and does not reset the election timer', async () => {
  const cluster = createSimCluster({ seed: 66 });
  try {
    const { f, g, node } = await frozenFollower(cluster, null);
    const replies = captureFrom(cluster, f, 'AppendEntriesResp');
    const before = timerState(node);
    const stale = { term: node.currentTerm - 1, leaderId: g, prevLogIndex: 0, prevLogTerm: 0, entries: [], leaderCommit: 0 };
    node.step(raftMsg(g, f, 'AppendEntriesReq', stale));
    assert.equal(replies[0]?.success, false);
    assert.equal(replies[0].term, before[0]);
    assert.deepEqual(timerState(node), before);
  } finally {
    cluster.stop();
  }
});

test('lease guard: a regular PreVoteReq inside the minimum election timeout is refused without side effects', async () => {
  const cluster = createSimCluster({ seed: 67 });
  try {
    const { f, g, node } = await frozenFollower(cluster, null);
    assert.ok(node.electionElapsed < node.options.electionTimeoutMin);
    const replies = captureFrom(cluster, f, 'PreVoteResp');
    const before = timerState(node);
    const req = { term: node.currentTerm + 1, candidateId: g, lastLogIndex: node.log.lastIndex() + 5, lastLogTerm: node.log.lastTerm() };
    node.step(raftMsg(g, f, 'PreVoteReq', req));
    assert.deepEqual([replies[0]?.voteGranted, replies[0]?.term], [false, before[0]]);
    assert.deepEqual(timerState(node), before);
  } finally {
    cluster.stop();
  }
});

test('a follower that cannot receive does not disturb the leader and writes keep committing', async () => {
  const cluster = createSimCluster({ seed: 68 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const leader = await waitStable(cluster, G, 800, checker);
    const { nodeId: leaderId, currentTerm: term } = leader;
    const [f] = others(cluster, leaderId);
    for (const id of others(cluster, f)) cluster.net.block(id, f);
    for (let i = 0; i < 3; i += 1) {
      await runWithInvariants(cluster, checker, () => false, 80);
      await write(cluster, checker, `deaf${i}`);
    }
    const now = cluster.leader(G);
    assert.deepEqual([now.nodeId, now.currentTerm], [leaderId, term]);
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

test('a leader that cannot send is replaced and the new leader commits writes', async () => {
  const cluster = createSimCluster({ seed: 69 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const leader = await waitStable(cluster, G, 800, checker);
    const { nodeId: oldId, currentTerm: term } = leader;
    for (const id of others(cluster, oldId)) cluster.net.block(oldId, id);
    const replaced = () => {
      const l = cluster.leader(G);
      return l !== null && l.nodeId !== oldId && l.log.termAt(l.commitIndex) === l.currentTerm;
    };
    assert.ok(await runWithInvariants(cluster, checker, replaced, 300), 'followers elect a new leader');
    const now = cluster.leader(G);
    assert.ok(now.currentTerm > term);
    await write(cluster, checker, 'mute');
    assert.ok(await runWithInvariants(cluster, checker, () => live(cluster, oldId).role === 'FOLLOWER', 100));
    assert.ok(live(cluster, oldId).currentTerm >= now.currentTerm);
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

test('once the lease has expired an up-to-date PreVoteReq is granted without changing term, vote or timer', async () => {
  const cluster = createSimCluster({ seed: 70, nodeIds: ['n1', 'n2', 'n3', 'n4', 'n5'] });
  try {
    const leader = await waitStable(cluster);
    cluster.crash(leader.nodeId);
    const expired = () => onlineNodes(cluster, G).find((n) => n.role !== 'LEADER' && n.electionElapsed >= n.options.electionTimeoutMin);
    assert.ok(await cluster.runUntil(() => expired() !== undefined, 40));
    const node = expired();
    const f = node.nodeId;
    const g = others(cluster, f).find((id) => id !== leader.nodeId);
    const replies = captureFrom(cluster, f, 'PreVoteResp');
    const before = timerState(node);
    const req = { term: node.currentTerm + 1, candidateId: g, lastLogIndex: node.log.lastIndex(), lastLogTerm: node.log.lastTerm() };
    node.step(raftMsg(g, f, 'PreVoteReq', req));
    assert.deepEqual([replies[0]?.voteGranted, replies[0]?.term], [true, before[0]]);
    assert.deepEqual(timerState(node), before);
  } finally {
    cluster.stop();
  }
});

test('PreVote compares the last log term first, then the last index, and ignores non-voters and stale terms', async () => {
  const cluster = createSimCluster({ seed: 71, nodeIds: ['n1', 'n2', 'n3', 'n4', 'n5'] });
  try {
    const leader = await waitStable(cluster);
    cluster.crash(leader.nodeId);
    const expired = () => onlineNodes(cluster, G).find((n) => n.role !== 'LEADER' && n.electionElapsed >= n.options.electionTimeoutMin);
    assert.ok(await cluster.runUntil(() => expired() !== undefined, 40));
    const node = expired();
    const f = node.nodeId;
    const g = others(cluster, f).find((id) => id !== leader.nodeId);
    const replies = [];
    cluster.net.setHook((msg) => {
      if (msg.groupId === G && msg.from === f && msg.type === 'PreVoteResp') replies.push(clone(msg));
      return undefined;
    });
    const before = timerState(node);
    const term = node.currentTerm + 1;
    const li = node.log.lastIndex();
    const lt = node.log.lastTerm();
    const cases = [
      [{ term, candidateId: g, lastLogIndex: li + 50, lastLogTerm: lt - 1 }, false],
      [{ term, candidateId: g, lastLogIndex: li - 1, lastLogTerm: lt }, false],
      [{ term: node.currentTerm - 1, candidateId: g, lastLogIndex: li, lastLogTerm: lt }, false],
      [{ term, candidateId: 'n9', lastLogIndex: li, lastLogTerm: lt }, false],
      [{ term, candidateId: g, lastLogIndex: li, lastLogTerm: lt }, true],
      [{ term, candidateId: g, lastLogIndex: Math.max(1, li - 1), lastLogTerm: lt + 1 }, true],
    ];
    const ids = cases.map(([req]) => {
      const msg = raftMsg(req.candidateId, f, 'PreVoteReq', req);
      node.step(msg);
      return msg.id;
    });
    const granted = ids.map((id) => replies.find((r) => r.id === id)?.payload.voteGranted ?? false);
    assert.deepEqual(granted, cases.map(([, expected]) => expected));
    assert.deepEqual(timerState(node), before);
  } finally {
    cluster.stop();
  }
});

test('leadership transfer: TimeoutNow skips PreVote and is exempt from the followers lease', async () => {
  const cluster = createSimCluster({ seed: 72 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const leader = await waitStable(cluster, G, 800, checker);
    const term = leader.currentTerm;
    const target = others(cluster, leader.nodeId)[1];
    const sent = [];
    cluster.net.setHook((msg) => {
      if (msg.groupId === G && msg.from === target && /^(PreVoteReq|RequestVoteReq)$/.test(msg.type)) sent.push(clone(msg));
      return undefined;
    });
    const t = await settle(cluster, () => cluster.transferLeadership({ groupId: G, targetNodeId: target }), { checker, maxTicks: 200 });
    assert.ok(t.ok, t.error?.message);
    assert.equal(t.value.leaderId, target);
    const now = cluster.leader(G);
    assert.deepEqual([now.nodeId, now.currentTerm], [target, term + 1]);
    assert.ok(sent.length > 0 && sent.every((m) => m.type === 'RequestVoteReq' && m.payload.isLeadershipTransfer === true));
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

test('after a leader crash a new leader is elected quickly with a small term increase (5 seeds)', async () => {
  for (const seed of [73, 74, 75, 76, 77]) {
    const cluster = createSimCluster({ seed });
    const checker = createInvariantChecker(cluster, GROUPS);
    try {
      const leader = await waitStable(cluster, G, 800, checker);
      const term = leader.currentTerm;
      cluster.crash(leader.nodeId);
      const elected = () => {
        const l = cluster.leader(G);
        return l !== null && l.log.termAt(l.commitIndex) === l.currentTerm;
      };
      assert.ok(await runWithInvariants(cluster, checker, elected, 200), `seed ${seed}: new leader within 200 ticks`);
      assert.ok(cluster.leader(G).currentTerm <= term + 3, `seed ${seed}: term grew too much`);
      await write(cluster, checker, `seed${seed}`);
      checker.assertAll();
    } finally {
      cluster.stop();
    }
  }
});

test('a follower flapping between isolated and connected never moves the leader or its term', async () => {
  const cluster = createSimCluster({ seed: 78 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const leader = await waitStable(cluster, G, 800, checker);
    const { nodeId: leaderId, currentTerm: term } = leader;
    const [f] = others(cluster, leaderId);
    const writes = [];
    let tick = 0;
    const flap = () => {
      if (tick % 50 === 0) cluster.net.isolate(f);
      else if (tick % 50 === 25) cluster.net.heal();
      if (tick % 40 === 0) writes.push(track(() => cluster.request(G, { type: 'PUT', key: `flap${tick}`, value: 'v', clientId: `flap-${tick}`, seqNo: 1 })));
      tick += 1;
      return false;
    };
    await runWithInvariants(cluster, checker, flap, 600);
    cluster.net.heal();
    assert.ok(await runWithInvariants(cluster, checker, () => writes.every((w) => w.done), 200));
    assert.ok(writes.every((w) => w.ok && w.value === true), 'writes commit while the follower flaps');
    const now = cluster.leader(G);
    assert.deepEqual([now.nodeId, now.currentTerm], [leaderId, term]);
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});
