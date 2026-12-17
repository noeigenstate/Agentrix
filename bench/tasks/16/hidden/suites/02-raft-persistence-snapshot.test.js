import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimCluster } from '../../src/index.js';
import { createInvariantChecker } from '../lib/invariants.js';
import { nodeIds, nodeOf, onlineNodes, runWithInvariants, settle, waitStable } from '../lib/chaos-runner.js';

const G = 'shard-0';
const GROUPS = ['meta', G];
const WAL = `${G}/wal.log`;
let probeSeq = 0;
let writerSeq = 0;

const others = (cluster, id) => nodeIds(cluster).filter((x) => x !== id);
const live = (cluster, id) => nodeOf(cluster, id, G);
const clone = (value) => structuredClone(value);
const putReq = (key, value, clientId = `c-${key}`, seqNo = 1) => ({ type: 'PUT', key, value, clientId, seqNo });
const cmd = (key, value) => ({ ...putReq(key, value), proposalEpoch: 1 });

function raftMsg(from, to, type, payload) {
  probeSeq += 1;
  return { id: `probe-${probeSeq}`, from, to, groupId: G, type, payload };
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Frame layout from SPEC: uint32BE length, uint32BE CRC32 of the payload, payload.
function walkFrames(buf) {
  const frames = [];
  let offset = 0;
  while (offset < buf.length) {
    if (offset + 8 > buf.length) return { frames, complete: false };
    const end = offset + 8 + buf.readUInt32BE(offset);
    if (end > buf.length) return { frames, complete: false };
    frames.push({ start: offset, end, ok: crc32(buf.subarray(offset + 8, end)) === buf.readUInt32BE(offset + 4) });
    offset = end;
  }
  return { frames, complete: true };
}

function assertCleanWal(buf) {
  const { frames, complete } = walkFrames(buf);
  assert.ok(complete && frames.every((f) => f.ok), 'WAL must be persistently cut back to the last valid frame');
}

// Every write gets a fresh client identity, so rewriting a key is never answered from the dedup table.
async function writeKeys(cluster, checker, prefix, count, valueOf = (i) => `v${i}`) {
  for (let i = 0; i < count; i += 1) {
    writerSeq += 1;
    const req = putReq(`${prefix}${i}`, valueOf(i), `writer-${writerSeq}`);
    const t = await settle(cluster, () => cluster.request(G, req), { checker });
    assert.equal(t.value, true, `write ${req.key}`);
  }
}

function snapshotMsg(from, to, term, image, chunk = {}) {
  const { meta } = image;
  return raftMsg(from, to, 'InstallSnapshotReq', {
    term, leaderId: from, lastIncludedIndex: meta.lastIncludedIndex, lastIncludedTerm: meta.lastIncludedTerm,
    config: meta.config, dedupSnapshot: meta.dedupSnapshot,
    offset: 0, chunkIndex: 0, totalChunks: 1, data: Buffer.from(image.data).toString('base64'), done: true, ...chunk,
  });
}

function captureFrom(cluster, nodeId, type) {
  const replies = [];
  cluster.net.setHook((msg) => {
    if (msg.groupId === G && msg.from === nodeId && msg.type === type) replies.push(clone(msg.payload));
    return undefined;
  });
  return replies;
}

test('a granted vote is durable before RequestVoteResp leaves: no second vote in the same term after a crash', async () => {
  const cluster = createSimCluster({ seed: 31 });
  try {
    const leader = await waitStable(cluster);
    const voter = others(cluster, leader.nodeId)[0];
    const [c1, c2] = others(cluster, voter);
    const term = live(cluster, voter).currentTerm + 5;
    const replies = [];
    let crashed = false;
    cluster.net.setHook((msg) => {
      if (msg.groupId !== G || msg.from !== voter || msg.type !== 'RequestVoteResp') return undefined;
      replies.push(clone(msg.payload));
      if (msg.payload.voteGranted && !crashed) {
        crashed = true;
        cluster.crash(voter, { dropUnsynced: true });
      }
      return { drop: true };
    });
    const ask = (candidateId) => ({ term, candidateId, lastLogIndex: 10_000, lastLogTerm: term, isLeadershipTransfer: true });
    live(cluster, voter).step(raftMsg(c1, voter, 'RequestVoteReq', ask(c1)));
    assert.equal(crashed, true, 'the first request is granted');
    cluster.restart(voter);
    const restarted = live(cluster, voter);
    assert.equal(restarted.currentTerm, term);
    assert.equal(restarted.votedFor, c1);
    restarted.step(raftMsg(c2, voter, 'RequestVoteReq', ask(c2)));
    assert.equal(replies.length, 2);
    assert.equal(replies[1].voteGranted, false, 'one vote per term survives the crash');
  } finally {
    cluster.stop();
  }
});

async function voteCrashElections(seed) {
  const cluster = createSimCluster({ seed });
  const checker = createInvariantChecker(cluster, GROUPS);
  const pending = new Set();
  try {
    cluster.net.setHook((msg) => {
      if (msg.groupId !== G || msg.type !== 'RequestVoteResp' || !msg.payload.voteGranted || pending.has(msg.from)) return undefined;
      if (!cluster.hosts.has(msg.from)) return undefined;
      pending.add(msg.from);
      cluster.crash(msg.from, { dropUnsynced: true });
      return undefined;
    });
    const restartPending = () => {
      for (const id of [...pending].sort()) cluster.restart(id);
      pending.clear();
    };
    const terms = [];
    for (let round = 0; round < 4; round += 1) {
      const ready = () => {
        restartPending();
        const l = cluster.leader(G);
        return l !== null && l.log.termAt(l.commitIndex) === l.currentTerm && !terms.includes(l.currentTerm);
      };
      assert.ok(await runWithInvariants(cluster, checker, ready, 800), `round ${round} elects a leader`);
      cluster.net.heal();
      const leader = cluster.leader(G);
      terms.push(leader.currentTerm);
      cluster.net.isolate(leader.nodeId);
    }
    checker.assertAll();
  } finally {
    cluster.stop();
  }
}

test('voters crashing the instant they grant never yield two leaders in one term (seed 32)', () => voteCrashElections(32));
test('voters crashing the instant they grant never yield two leaders in one term (seed 33)', () => voteCrashElections(33));

test('AppendEntries success is durable before the reply: an acknowledged write survives follower crash and leader loss', async () => {
  const cluster = createSimCluster({ seed: 34 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const leader = await waitStable(cluster, G, 800, checker);
    const lid = leader.nodeId;
    const [f, g] = others(cluster, lid);
    const base = leader.log.lastIndex();
    cluster.net.isolate(g);
    let crashedAt = 0;
    cluster.net.setHook((msg) => {
      if (crashedAt || msg.groupId !== G || msg.from !== f || msg.type !== 'AppendEntriesResp') return undefined;
      if (msg.payload.success && msg.payload.matchIndex > base) {
        crashedAt = msg.payload.matchIndex;
        cluster.crash(f, { dropUnsynced: true });
      }
      return undefined;
    });
    const t = await settle(cluster, () => cluster.request(G, putReq('acked', 'yes')), { checker, maxTicks: 120 });
    assert.equal(t.value, true, 'leader acknowledged with the follower as the only other copy');
    assert.ok(crashedAt > base);
    cluster.net.setHook(null);
    cluster.restart(f);
    cluster.crash(lid, { dropUnsynced: false });
    cluster.net.heal();
    const ready = () => {
      const l = cluster.leader(G);
      return l !== null && l.lastApplied > base && l.log.termAt(l.commitIndex) === l.currentTerm;
    };
    assert.ok(await runWithInvariants(cluster, checker, ready, 600));
    const l = cluster.leader(G);
    assert.equal(l.nodeId, f, 'only the follower holding the acknowledged entry can win');
    assert.equal(l.sm.get('acked'), 'yes');
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

test('five nodes: followers crashing at every acknowledgement keep all five acknowledged writes', async () => {
  const cluster = createSimCluster({ seed: 35, nodeIds: ['n1', 'n2', 'n3', 'n4', 'n5'] });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const leader = await waitStable(cluster, G, 800, checker);
    const lid = leader.nodeId;
    const [f1, f2, h1, h2] = others(cluster, lid);
    cluster.net.isolate(h1);
    cluster.net.isolate(h2);
    for (let i = 0; i < 5; i += 1) {
      const base = leader.log.lastIndex();
      const armed = new Set([f1, f2]);
      cluster.net.setHook((msg) => {
        if (msg.groupId !== G || msg.type !== 'AppendEntriesResp' || !armed.has(msg.from)) return undefined;
        if (msg.payload.success && msg.payload.matchIndex > base) {
          armed.delete(msg.from);
          cluster.crash(msg.from, { dropUnsynced: true });
        }
        return undefined;
      });
      const t = await settle(cluster, () => cluster.request(G, putReq(`ack${i}`, `v${i}`)), { checker, maxTicks: 150 });
      assert.equal(t.value, true);
      cluster.net.setHook(null);
      for (const id of [f1, f2]) if (!cluster.hosts.has(id)) cluster.restart(id);
      const caught = () => [f1, f2].every((id) => live(cluster, id).log.lastIndex() >= leader.log.lastIndex());
      assert.ok(await runWithInvariants(cluster, checker, caught, 200));
    }
    cluster.crash(lid, { dropUnsynced: false });
    cluster.net.heal();
    const ready = () => {
      const l = cluster.leader(G);
      return l !== null && l.log.termAt(l.commitIndex) === l.currentTerm && l.lastApplied === l.commitIndex;
    };
    assert.ok(await runWithInvariants(cluster, checker, ready, 800));
    const l = cluster.leader(G);
    assert.ok([f1, f2].includes(l.nodeId));
    for (let i = 0; i < 5; i += 1) assert.equal(l.sm.get(`ack${i}`), `v${i}`);
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

async function walRecovery(seed, damage, { onLeader = false } = {}) {
  const cluster = createSimCluster({ seed });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    await waitStable(cluster, G, 800, checker);
    await writeKeys(cluster, checker, 'w', 5);
    const leader = await waitStable(cluster, G, 400, checker);
    const target = onLeader ? leader.nodeId : others(cluster, leader.nodeId)[0];
    const disk = cluster.disks.get(target);
    const damagedLength = damage(cluster, target, disk);
    cluster.restart(target);
    const after = disk.readFile(WAL);
    assert.ok(after.length < damagedLength, 'the damaged tail is cut off on disk');
    assertCleanWal(after);
    await waitStable(cluster, G, 800, checker);
    await writeKeys(cluster, checker, 'x', 1);
    await waitStable(cluster, G, 400, checker);
    for (const node of onlineNodes(cluster, G)) {
      for (let i = 0; i < 5; i += 1) assert.equal(node.sm.get(`w${i}`), `v${i}`);
      assert.equal(node.sm.get('x0'), 'v0');
    }
    checker.assertAll();
  } finally {
    cluster.stop();
  }
}

function encodeWalFrame(record) {
  const payload = Buffer.from(JSON.stringify(record), 'utf8');
  const header = Buffer.alloc(8);
  header.writeUInt32BE(payload.length, 0);
  header.writeUInt32BE(crc32(payload), 4);
  return Buffer.concat([header, payload]);
}

function appendAndTruncateTail(cluster, target, disk) {
  const extra = encodeWalFrame({ index: 9999, term: 999, type: 'NOOP', command: null });
  disk.appendFile(WAL, extra, { sync: true });
  cluster.crash(target, { dropUnsynced: true, corruptTail: { path: WAL, bytes: 3 } });
  return disk.readFile(WAL).length;
}

function appendAndFlipLastByte(cluster, target, disk) {
  cluster.crash(target, { dropUnsynced: true });
  const extra = encodeWalFrame({ index: 9999, term: 999, type: 'NOOP', command: null });
  extra[extra.length - 1] ^= 0xff;
  const buf = Buffer.concat([disk.readFile(WAL), extra]);
  disk.writeFile(WAL, buf, { sync: true });
  return buf.length;
}

test('a WAL ending in a torn frame is truncated to the last whole frame and the follower recovers', () => walRecovery(41, appendAndTruncateTail));
test('a WAL whose last frame fails its CRC is truncated and the follower recovers', () => walRecovery(42, appendAndFlipLastByte));
test('a leader restarted with a torn WAL tail rejoins without losing replicated writes', () => walRecovery(43, appendAndTruncateTail, { onLeader: true }));

test('a CRC error in a middle WAL frame fails the restart with IO_ERROR', async () => {
  const cluster = createSimCluster({ seed: 44 });
  try {
    await waitStable(cluster);
    await writeKeys(cluster, null, 'm', 4);
    const leader = await waitStable(cluster);
    const target = others(cluster, leader.nodeId)[0];
    cluster.crash(target, { dropUnsynced: true });
    const disk = cluster.disks.get(target);
    const buf = disk.readFile(WAL);
    const { frames } = walkFrames(buf);
    assert.ok(frames.length >= 2, 'several frames on disk');
    buf[frames[0].start + 8] ^= 0xff;
    disk.writeFile(WAL, buf, { sync: true });
    assert.throws(() => cluster.restart(target), (error) => error?.name === 'RaftKVError' && error.code === 'IO_ERROR');
  } finally {
    cluster.stop();
  }
});

test('compaction with an empty tail keeps index arithmetic: lastTerm is snapshotTerm and older terms read -1', async () => {
  const cluster = createSimCluster({ seed: 45 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    await waitStable(cluster, G, 800, checker);
    await writeKeys(cluster, checker, 'e', 3);
    const leader = await waitStable(cluster, G, 400, checker);
    const idx = leader.log.lastIndex();
    const term = leader.log.termAt(idx);
    for (const node of onlineNodes(cluster, G)) {
      const image = node.takeSnapshot();
      assert.equal(image.meta.lastIncludedIndex, idx);
      assert.equal(image.meta.lastIncludedTerm, term);
      const { log } = node;
      assert.deepEqual([log.snapshotIndex, log.snapshotTerm, log.entries.length], [idx, term, 0]);
      assert.deepEqual([log.lastIndex(), log.lastTerm(), log.termAt(idx)], [idx, term, term]);
      assert.deepEqual([log.termAt(idx - 1), log.termAt(1), log.entryAt(idx - 1)], [-1, -1, null]);
    }
    await writeKeys(cluster, checker, 'after', 1);
    await waitStable(cluster, G, 400, checker);
    for (const node of onlineNodes(cluster, G)) {
      assert.equal(node.log.entryAt(idx + 1)?.index, idx + 1);
      assert.equal(node.sm.get('after0'), 'v0');
      assert.equal(node.sm.get('e2'), 'v2');
    }
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

test('a restart restores the snapshot, the log suffix and the state machine', async () => {
  const cluster = createSimCluster({ seed: 46 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    await waitStable(cluster, G, 800, checker);
    await writeKeys(cluster, checker, 'a', 3);
    const leader = await waitStable(cluster, G, 400, checker);
    const target = others(cluster, leader.nodeId)[0];
    live(cluster, target).takeSnapshot();
    const snapIndex = live(cluster, target).log.snapshotIndex;
    await writeKeys(cluster, checker, 'b', 2);
    await waitStable(cluster, G, 400, checker);
    const lastIndex = live(cluster, target).log.lastIndex();
    cluster.crash(target, { dropUnsynced: true });
    cluster.restart(target);
    const node = live(cluster, target);
    assert.equal(node.log.snapshotIndex, snapIndex);
    assert.equal(node.log.lastIndex(), lastIndex);
    assert.ok(node.lastApplied >= snapIndex);
    assert.equal(node.sm.get('a2'), 'v2');
    assert.equal(node.log.termAt(snapIndex - 1), -1);
    await waitStable(cluster, G, 400, checker);
    assert.equal(live(cluster, target).sm.get('b1'), 'v1');
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

// Follower F is cut off from the leader while k+1..k+3 commit; the leader's image at k+3 is then stepped into F.
async function lagSetup(cluster, checker, { extra = 0 } = {}) {
  const leader = await waitStable(cluster, G, 800, checker);
  const k = leader.log.lastIndex();
  const [f] = others(cluster, leader.nodeId);
  const prevLogTerm = leader.log.termAt(k);
  cluster.net.block(leader.nodeId, f);
  await writeKeys(cluster, checker, 's', 3);
  assert.ok(await runWithInvariants(cluster, checker, () => leader.lastApplied >= k + 3, 50));
  const head = clone(leader.log.slice(k + 1, k + 4));
  const image = leader.takeSnapshot();
  assert.equal(image.meta.lastIncludedIndex, k + 3);
  await writeKeys(cluster, checker, 't', extra);
  const tail = clone(leader.log.slice(k + 4, k + 4 + extra));
  const appendTo = (entries) => live(cluster, f).step(raftMsg(leader.nodeId, f, 'AppendEntriesReq', {
    term: leader.currentTerm, leaderId: leader.nodeId, prevLogIndex: k, prevLogTerm, entries, leaderCommit: k,
  }));
  return { leader, k, f, image, head, tail, appendTo };
}

test('InstallSnapshot from a stale term is rejected and changes nothing', async () => {
  const cluster = createSimCluster({ seed: 47 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const { leader, k, f, image } = await lagSetup(cluster, checker);
    const replies = captureFrom(cluster, f, 'InstallSnapshotResp');
    const node = live(cluster, f);
    const term = node.currentTerm;
    node.step(snapshotMsg(leader.nodeId, f, term - 1, image));
    assert.equal(replies.length, 1);
    assert.deepEqual([replies[0].accepted, replies[0].term], [false, term]);
    assert.deepEqual([node.log.snapshotIndex, node.lastApplied, node.sm.get('s0')], [0, k, null]);
    node.step(snapshotMsg(leader.nodeId, f, term, image));
    assert.equal(replies[1].accepted, true);
    assert.deepEqual([node.log.snapshotIndex, node.sm.get('s2')], [k + 3, 'v2']);
    assert.ok(node.commitIndex >= k + 3 && node.lastApplied >= k + 3);
  } finally {
    cluster.stop();
  }
});

test('InstallSnapshot at or below commitIndex is acknowledged but ignored without rollback', async () => {
  const cluster = createSimCluster({ seed: 48 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    await waitStable(cluster, G, 800, checker);
    await writeKeys(cluster, checker, 'o', 2);
    let leader = await waitStable(cluster, G, 400, checker);
    const image = leader.takeSnapshot();
    await writeKeys(cluster, checker, 'o', 2, () => 'newer');
    leader = await waitStable(cluster, G, 400, checker);
    const f = others(cluster, leader.nodeId)[0];
    const node = live(cluster, f);
    const before = [node.commitIndex, node.lastApplied, node.log.lastIndex(), node.log.snapshotIndex];
    assert.ok(image.meta.lastIncludedIndex <= node.commitIndex);
    const replies = captureFrom(cluster, f, 'InstallSnapshotResp');
    node.step(snapshotMsg(leader.nodeId, f, leader.currentTerm, image));
    assert.equal(replies[0]?.accepted, true);
    assert.deepEqual([node.commitIndex, node.lastApplied, node.log.lastIndex(), node.log.snapshotIndex], before);
    assert.equal(node.sm.get('o0'), 'newer');
    cluster.net.setHook(null);
    await waitStable(cluster, G, 200, checker);
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

test('InstallSnapshot keeps a longer suffix whose entry matches the snapshot index and term', async () => {
  const cluster = createSimCluster({ seed: 49 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const { k, f, image, head, tail, appendTo, leader } = await lagSetup(cluster, checker, { extra: 2 });
    appendTo([...head, ...tail]);
    const node = live(cluster, f);
    assert.equal(node.log.lastIndex(), k + 5);
    node.step(snapshotMsg(leader.nodeId, f, leader.currentTerm, image));
    assert.equal(node.log.snapshotIndex, k + 3);
    assert.equal(node.log.lastIndex(), k + 5, 'matching suffix after the snapshot is kept');
    assert.deepEqual([node.log.termAt(k + 4), node.log.termAt(k + 5)], [tail[0].term, tail[1].term]);
    assert.equal(node.sm.get('s2'), 'v2');
    cluster.net.heal();
    assert.ok(await runWithInvariants(cluster, checker, () => live(cluster, f).sm.get('t1') === 'v1', 200));
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

test('InstallSnapshot without a matching entry discards the old tail', async () => {
  const cluster = createSimCluster({ seed: 50 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const { k, f, image, head, appendTo, leader } = await lagSetup(cluster, checker);
    appendTo(head.slice(0, 1));
    const node = live(cluster, f);
    assert.equal(node.log.lastIndex(), k + 1);
    node.step(snapshotMsg(leader.nodeId, f, leader.currentTerm, image));
    assert.deepEqual([node.log.snapshotIndex, node.log.lastIndex(), node.log.entries.length], [k + 3, k + 3, 0]);
    assert.equal(node.log.lastTerm(), image.meta.lastIncludedTerm);
    assert.deepEqual(['s0', 's1', 's2'].map((key) => node.sm.get(key)), ['v0', 'v1', 'v2']);
    cluster.net.heal();
    await waitStable(cluster, G, 300, checker);
    checker.assertAll();
  } finally {
    cluster.stop();
  }
});

const BIG = 30;
const bigValue = (i) => `${i}:${'x'.repeat(96)}`;

// F crashes, BIG keys commit, every live replica compacts, F restarts and must receive a multi-chunk snapshot.
async function chunkedRun(seed, { network = {}, hook = null, midTransfer = null } = {}) {
  const cluster = createSimCluster({ seed, snapshotChunkBytes: 256 });
  const checker = createInvariantChecker(cluster, GROUPS);
  try {
    const leader = await waitStable(cluster, G, 1500, checker);
    const f = others(cluster, leader.nodeId)[0];
    cluster.crash(f);
    await writeKeys(cluster, checker, 'big', BIG, bigValue);
    await waitStable(cluster, G, 600, checker);
    for (const node of onlineNodes(cluster, G)) node.takeSnapshot();
    const seen = { chunks: 0, maxTotal: 0 };
    cluster.net.setHook((msg) => {
      if (msg.groupId === G && msg.to === f && msg.type === 'InstallSnapshotReq') {
        seen.chunks += 1;
        seen.maxTotal = Math.max(seen.maxTotal, msg.payload.totalChunks);
      }
      return hook?.(msg);
    });
    cluster.net.configure(network);
    cluster.restart(f);
    const whole = () => {
      const node = live(cluster, f);
      const present = Array.from({ length: BIG }, (_, i) => node.sm.get(`big${i}`) === bigValue(i)).filter(Boolean).length;
      assert.ok(present === 0 || present === BIG, `partial snapshot state exposed (${present}/${BIG})`);
      midTransfer?.(cluster, seen);
      const l = cluster.leader(G);
      return present === BIG && l !== null && node.lastApplied >= l.commitIndex;
    };
    assert.ok(await runWithInvariants(cluster, checker, whole, 1500), 'chunked snapshot installs completely');
    assert.ok(seen.maxTotal > 1, 'the snapshot was split into several chunks');
    cluster.crash(f, { dropUnsynced: true });
    cluster.restart(f);
    assert.equal(live(cluster, f).sm.get(`big${BIG - 1}`), bigValue(BIG - 1), 'installed snapshot survives a restart');
    checker.assertAll();
  } finally {
    cluster.stop();
  }
}

test('256-byte snapshot chunks install completely under loss and reordering and survive a restart', () =>
  chunkedRun(51, { network: { dropRate: 0.15, minDelay: 1, maxDelay: 4 } }));

test('a chunked snapshot transfer finishes after the sending leader crashes mid-transfer', () => {
  let switched = false;
  const midTransfer = (cluster, seen) => {
    const l = cluster.leader(G);
    if (switched || seen.chunks < 3 || !l) return;
    switched = true;
    cluster.crash(l.nodeId, { dropUnsynced: false });
  };
  return chunkedRun(52, { network: { minDelay: 1, maxDelay: 3 }, midTransfer });
});

test('duplicated and reordered snapshot chunks are idempotent', () =>
  chunkedRun(53, { network: { minDelay: 1, maxDelay: 5 }, hook: (msg) => (msg.type === 'InstallSnapshotReq' ? { copies: 3 } : undefined) }));
