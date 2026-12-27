import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  G, H, NODES, advance, assertCode, call, decide, done, fill, follower, frame, frames, holdLock, locks, poll, powerCut, realNode, refused,
  replicas, run, settled, sim, stable, track, twoShards, until,
} from './harness.js';

// Stricter acceptance for raftkv. Every test names the section of docs/SPEC.md it is taken from.

const WAL = `${G}/wal.log`;
const FIVE = ['n1', 'n2', 'n3', 'n4', 'n5'];
const write = (key, value, clientId, seqNo, more) => ({ type: 'PUT', key, value, clientId, seqNo, ...more });
const byId = (cluster, id, group = G) => cluster.node(id, group);

// ---- Raft and recovery -----------------------------------------------------------------------------------------------

test('[Raft 共识与恢复] a log tail torn at any byte of the last frame is cut off on disk and every whole record stays', () => sim({ seed: 1601 }, async c => {
  await fill(c, 'k', 3);
  await stable(c);
  const id = follower(c), node = byId(c, id), last = node.log.lastIndex();
  const next = frame({ index: last + 1, term: node.currentTerm, type: 'COMMAND', command: write('k9', 'torn', 'x', 1, { proposalEpoch: 1 }) });
  const disk = c.disks.get(id), whole = disk.readFile(WAL), badCrc = Buffer.from(next);
  badCrc[badCrc.length - 1] ^= 1;
  c.crash(id);
  for (const tail of [...Array.from({ length: next.length - 1 }, (_, cut) => next.subarray(0, cut + 1)), badCrc]) {
    disk.writeFile(WAL, Buffer.concat([whole, tail]));
    c.restart(id);
    assert.equal(byId(c, id).log.lastIndex(), last, `${tail.length} torn bytes`);
    assert.ok(disk.readFile(WAL).equals(whole), `${tail.length} torn bytes are gone from the disk`);
    c.crash(id);
  }
  c.restart(id);
  await fill(c, 'after', 2);
  await stable(c);
  await powerCut(c, [id]);
  assert.equal(byId(c, id).log.lastIndex(), last + 2);
}));

test('[Raft 共识与恢复] one damaged byte in any frame but the last is IO_ERROR on restart and the file is left as it was', () => sim({ seed: 1602 }, async c => {
  await fill(c, 'k', 4);
  await stable(c);
  const id = follower(c), disk = c.disks.get(id), whole = disk.readFile(WAL), all = frames(whole);
  assert.ok(all.length >= 4, `${all.length} frames`);
  c.crash(id);
  for (const { at, end } of all.slice(0, -1)) {
    for (const spot of [at + 4, at + 8, end - 1]) {
      const damaged = Buffer.from(whole);
      damaged[spot] ^= 0x10;
      disk.writeFile(WAL, damaged);
      assert.throws(() => c.restart(id), error => Boolean(assertCode(error, 'IO_ERROR')), `byte ${spot}`);
      assert.ok(disk.readFile(WAL).equals(damaged), `byte ${spot}`);
    }
  }
  disk.writeFile(WAL, whole);
  c.restart(id);
  assert.equal(byId(c, id).log.lastIndex(), all.length);
}));

test('[RPC wire format] four copies of one vote or one acknowledgement still count as one', () => sim({ seed: 1603, nodeIds: FIVE }, async c => {
  const only = (types, voice) => msg => {
    if (!types.includes(msg.type)) return undefined;
    return msg.from === voice() ? { copies: 4 } : { drop: true };
  };
  c.net.setHook(only(['PreVoteResp', 'RequestVoteResp'], () => 'n2'));
  assert.equal(await c.runUntil(() => c.leader(G) !== null, 300), false, 'two of five voters elected a leader');
  c.net.setHook(null);
  const leader = await stable(c), commit = leader.commitIndex, voice = follower(c);
  c.net.setHook(only(['AppendEntriesResp'], () => voice));
  const put = track(() => leader.propose(write('a', '1', 'x', 1, { proposalEpoch: 1 }))), read = track(() => leader.readIndex());
  await advance(c, 40);
  assert.deepEqual([leader.commitIndex, put.ok, read.ok], [commit, false, false]);
}));

test('[PreVote 与选主] votes that answer an earlier round do not help the current one', () => sim({ seed: 1604 }, async c => {
  const rounds = [];
  c.net.setHook(msg => {
    if (msg.type === 'PreVoteReq' && msg.from === 'n1' && msg.to === 'n2' && msg.groupId === G && !rounds.includes(msg.id)) rounds.push(msg.id);
    return { drop: true };
  });
  await until(c, () => rounds.length >= 3, 200, 'three rounds');
  const node = byId(c, 'n1'), term = node.currentTerm;
  const grant = id => node.step({ id, from: 'n2', to: 'n1', groupId: G, type: 'PreVoteResp', payload: { term, voteGranted: true } });
  rounds.slice(0, -1).forEach(grant);
  assert.deepEqual([node.role, node.currentTerm], ['PRE_CANDIDATE', term]);
  grant(rounds.at(-1));
  assert.deepEqual([node.role, node.currentTerm, node.votedFor], ['CANDIDATE', term + 1, 'n1']);
}));

test('[Raft 共识与恢复] a refused AppendEntries names the first index to send or the first index of the conflicting term', () => sim({ seed: 1605 }, async c => {
  await fill(c, 'k', 3);
  await stable(c);
  c.crash(c.leader(G).nodeId);
  await stable(c);
  await fill(c, 'm', 3);
  const leader = await stable(c), id = follower(c), node = byId(c, id), last = node.log.lastIndex(), term = node.currentTerm;
  const replies = [];
  c.net.setHook(msg => { if (msg.type === 'AppendEntriesResp' && msg.from === id && msg.groupId === G) replies.push(msg); return { drop: true }; });
  const ask = (name, prevLogIndex, prevLogTerm) => {
    node.step({ id: name, from: leader.nodeId, to: id, groupId: G, type: 'AppendEntriesReq',
      payload: { term, leaderId: leader.nodeId, prevLogIndex, prevLogTerm, entries: [], leaderCommit: 0 } });
    const reply = replies.pop();
    assert.deepEqual([reply.id, reply.to, reply.payload.success], [name, leader.nodeId, false]);
    return [reply.payload.conflictTerm, reply.payload.conflictIndex];
  };
  assert.deepEqual(ask('gap', last + 5, term), [undefined, last + 1]);
  const first = node.log.entries.find(entry => entry.term === term).index;
  assert.ok(first > 1 && first < last);
  assert.deepEqual(ask('conflict', last, 0), [term, first]);
  assert.equal(node.log.lastIndex(), last);
}));

test('[线性读与重复请求] acknowledgements collected before a read never confirm it', () => sim({ seed: 1606 }, async c => {
  await fill(c, 'k', 1);
  const leader = await stable(c), old = [];
  let blocked = false;
  c.net.setHook(msg => {
    if (msg.type !== 'AppendEntriesResp' || msg.groupId !== G) return undefined;
    if (!blocked) old.push(msg);
    return blocked ? { drop: true } : undefined;
  });
  await done(c, () => leader.readIndex());
  await advance(c, 6);
  assert.ok(old.some(msg => msg.payload.readId !== undefined), 'the first read was confirmed by a readId');
  blocked = true;
  await advance(c, 3);
  const read = track(() => leader.readIndex());
  for (let i = 0; i < 30; i += 1) {
    c.tick();
    for (const msg of old) leader.step(structuredClone(msg));
    await new Promise(resolve => { setImmediate(resolve); });
  }
  assert.equal(read.ok, false);
  await until(c, () => read.done, 60, 'the read fails');
  assertCode(read.error, 'TIMEOUT', 'NOT_LEADER');
}));

// ---- Deadlines and shutdown ------------------------------------------------------------------------------------------

test('[JavaScript 与确定性模拟] on a cut-off leader writes, reads and transfers end by their 60 ticks, transactions and removals too', () => sim({ seed: 1607 }, async c => {
  await fill(c, 'k', 2);
  const leader = await stable(c), id = leader.nodeId, host = c.host(id), [other, third] = NODES.filter(node => node !== id);
  c.net.isolate(id);
  const quick = [track(() => host.handleKv(G, write('k0', 'new', 'x', 1, { epoch: 1 }))), track(() => host.handleKv(G, { type: 'GET', key: 'k0', epoch: 1 }))];
  const slow = [track(() => host.coordinator.run([{ type: 'PUT', key: 'k1', value: 't' }], { txnId: 'cut' })),
    track(() => leader.proposeConfig({ type: 'REMOVE_NODE', nodeId: third }))];
  await advance(c, 65);
  quick.push(track(() => leader.transferLeadership(other)));
  for (const box of quick.slice(0, 2)) assertCode(box.error, 'TIMEOUT', 'NOT_LEADER');
  await advance(c, 65);
  assertCode(quick[2].error, 'TIMEOUT', 'NOT_LEADER');
  await until(c, () => slow.every(box => box.done), 300, 'every request ends');
  for (const box of slow) assertCode(box.error, 'TIMEOUT', 'NOT_LEADER', 'TXN_ABORTED');
}));

test('[JavaScript 与确定性模拟] requests waiting on a node that goes down fail instead of hanging', () => sim({ seed: 1608, ...twoShards() }, async c => {
  await stable(c, G, H, 'meta');
  await holdLock(c);
  const leader = c.leader(H), host = c.host(leader.nodeId), other = follower(c, H);
  c.net.isolate(leader.nodeId);
  const waiting = [track(() => leader.propose(write('y', '1', 'x', 1, { proposalEpoch: 1 }))), track(() => leader.readIndex()),
    track(() => host.handleKv(H, write('x', '1', 'z', 1, { epoch: 1 }))), track(() => leader.transferLeadership(other)),
    track(() => host.rpc(c.leader(G).nodeId === leader.nodeId ? 'meta' : G, 'ReadIndexReq', {}))];
  await advance(c, 2);
  c.crash(leader.nodeId);
  c.net.heal();
  await advance(c, 80);
  waiting.forEach((box, i) => { assert.ok(box.done, `request ${i} still hangs`); if (i < 4) assertCode(box.error, 'TIMEOUT', 'NOT_LEADER', 'TXN_LOCKED'); });
}));

// ---- Snapshots -------------------------------------------------------------------------------------------------------

// The InstallSnapshotReq messages a leader sends to `id`, none of which arrives; the leader is told that each one did.
async function capturedSnapshot(c, id) {
  const chunks = new Map(), acks = [];
  c.net.setHook(msg => {
    if (msg.type !== 'InstallSnapshotReq' || msg.to !== id || msg.groupId !== G) return undefined;
    if (!chunks.has(msg.payload.chunkIndex)) chunks.set(msg.payload.chunkIndex, msg);
    if (!msg.payload.done) acks.push(msg);
    return { drop: true };
  });
  await until(c, () => {
    for (const { id: request, from, to, groupId, payload } of acks.splice(0)) {
      const nextOffset = payload.offset + Buffer.from(payload.data, 'base64').length;
      byId(c, from).step({ id: request, from: to, to: from, groupId, type: 'InstallSnapshotResp', payload: { term: payload.term, accepted: true, nextOffset } });
    }
    const total = [...chunks.values()][0]?.payload.totalChunks;
    return chunks.size === total;
  }, 800, 'the whole snapshot is sent');
  return [...chunks.values()].sort((a, b) => a.payload.chunkIndex - b.payload.chunkIndex);
}

test('[成员、快照与主权移交] chunks out of order, doubled or of another snapshot expose nothing until every byte is there', () => sim({ seed: 1609, snapshotChunkBytes: 256 }, async c => {
  const leader = await stable(c), id = follower(c), node = byId(c, id);
  c.net.isolate(id);
  const client = await fill(c, 'key-', 60, 'value-');
  const state = () => [node.commitIndex, node.lastApplied, node.log.lastIndex(), node.sm.engine.size(), node.sm.dedup.get(client.clientId)];
  const before = state();
  leader.takeSnapshot();
  c.net.heal();
  const chunks = await capturedSnapshot(c, id), answers = [];
  assert.ok(chunks.length >= 5, `${chunks.length} chunks`);
  c.net.setHook(msg => { if (msg.type === 'InstallSnapshotResp' && msg.from === id) answers.push(msg.payload); return { drop: true }; });
  const send = (chunk, more) => { node.step({ ...structuredClone(chunk), payload: { ...chunk.payload, term: node.currentTerm, ...more } }); return answers.pop(); };
  for (const chunk of [chunks.at(-1), chunks[2], chunks[1], chunks[1]]) {
    assert.equal(send(chunk).nextOffset, 0, 'the first byte is still missing');
    assert.deepEqual(state(), before);
  }
  // The start of an older snapshot that is still ahead of this node, as a message of its own.
  const olderIndex = chunks[0].payload.lastIncludedIndex - 1;
  assert.ok(olderIndex > node.commitIndex);
  send({ ...chunks[0], id: 'older-snapshot' }, { lastIncludedIndex: olderIndex, data: Buffer.alloc(256, 'x').toString('base64') });
  assert.deepEqual(state(), before);
  for (let offset = 0, tries = 0; node.commitIndex === before[0]; tries += 1) {
    assert.ok(tries < chunks.length * 2, 'the transfer makes no progress');
    const chunk = chunks.find(item => item.payload.offset === offset);
    assert.ok(chunk, `nextOffset ${offset} starts no chunk`);
    offset = send(chunk).nextOffset;
  }
  const after = state();
  assert.deepEqual(node.sm.engine.scan(), leader.sm.engine.scan());
  assert.deepEqual(after[4], leader.sm.dedup.get(client.clientId));
  for (const chunk of [chunks[0], chunks.at(-1)]) assert.equal(send(chunk).accepted, true);
  assert.deepEqual(state(), after);
}));

test('[成员、快照与主权移交, 在线分片分裂] big multi-byte values survive odd-sized snapshot and migration chunks', () => sim({ seed: 1610, snapshotChunkBytes: 257 }, async c => {
  const leader = await stable(c), id = follower(c), big = '\u6c49\u{1F642}'.repeat(4000);
  c.net.isolate(id);
  const client = c.client({ clientId: 'big' });
  assert.equal(await done(c, () => client.put('z\u6c49', big)), true);
  assert.equal(await done(c, () => client.put('a', '')), true);
  leader.takeSnapshot();
  c.net.heal();
  await until(c, () => byId(c, id).lastApplied === leader.lastApplied, 2000, 'the follower catches up by snapshot');
  assert.equal(byId(c, id).sm.engine.get('z\u6c49'), big);
  const map = await done(c, () => c.splitShard({ shardId: 0, splitKey: 'm' }), 4000);
  assert.deepEqual(map.shards.map(shard => [shard.startKey, shard.endKey, shard.state]), [['', 'm', 'ACTIVE'], ['m', null, 'ACTIVE']]);
  await stable(c, H);
  assert.equal(await done(c, () => client.get('z\u6c49')), big);
  assert.equal(await done(c, () => client.get('a')), '');
  assert.ok(replicas(c, H).every(node => node.sm.engine.get('z\u6c49') === big));
  await assert.rejects(sim({ snapshotChunkBytes: 255 }, () => {}), error => Boolean(assertCode(error, 'INVALID_ARGUMENT')));
}));

test('[成员、快照与主权移交] the voting set survives a power cut, from the log and from a snapshot alike', async () => {
  for (const snapshot of [false, true]) {
    await sim({ seed: 1611 }, async c => {
      await stable(c);
      await done(c, () => c.addNode({ groupId: G, nodeId: 'n4' }), 2000);
      await stable(c);
      if (snapshot) for (const node of replicas(c)) node.takeSnapshot();
      await powerCut(c);
      for (const node of replicas(c)) assert.deepEqual([...node.config.voters].sort(), ['n1', 'n2', 'n3', 'n4']);
      await stable(c);
      const down = [...c.hosts.keys()].filter(id => id !== c.leader(G).nodeId).slice(0, 2);
      for (const id of down) c.crash(id);
      const put = track(() => c.leader(G).propose(write('a', '1', 'x', 1, { proposalEpoch: 1 })));
      await advance(c, 50);
      assert.equal(put.ok, false, 'two of four voters are no majority');
      c.restart(down[0]);
      await fill(c, 'b', 1);
    });
  }
});

test('[成员、快照与主权移交] a learner grants no vote, never campaigns and confirms no read', () => sim({ seed: 1612 }, async c => {
  await stable(c);
  await done(c, () => c.addNode({ groupId: G, nodeId: 'n4', asLearner: true }));
  const leader = await stable(c), learner = byId(c, 'n4'), votes = [], voters = NODES.filter(id => id !== leader.nodeId);
  c.net.partition([leader.nodeId, 'n4'], voters);
  const read = track(() => leader.readIndex());
  await until(c, () => read.done, 100, 'the read ends');
  assertCode(read.error, 'TIMEOUT', 'NOT_LEADER');
  c.net.heal();
  c.net.setHook(msg => { if (msg.from === 'n4' && msg.groupId === G) votes.push(msg); return undefined; });
  for (const id of NODES) c.crash(id);
  await advance(c, 200);
  assert.deepEqual([votes.filter(msg => /Vote/.test(msg.type)).length, learner.role], [0, 'FOLLOWER']);
  const term = learner.currentTerm + 1, lastLogIndex = learner.log.lastIndex() + 9;
  for (const [type, more] of [['PreVoteReq', {}], ['RequestVoteReq', {}], ['RequestVoteReq', { isLeadershipTransfer: true }]]) {
    learner.step({ id: `ask-${type}`, from: 'n1', to: 'n4', groupId: G, type, payload: { term, candidateId: 'n1', lastLogIndex, lastLogTerm: term, ...more } });
  }
  assert.ok(votes.filter(msg => /VoteResp$/.test(msg.type)).every(msg => msg.payload.voteGranted === false));
  assert.equal(learner.votedFor, null);
}));

// ---- Routing and splitting -------------------------------------------------------------------------------------------

test('[集群与数据] keys are ordered as JS strings, not as code points, when they are routed and when a coordinator is chosen', () => sim({ seed: 1613, ...twoShards('\ue000') }, async c => {
  await stable(c, G, H, 'meta');
  const face = '\u{1F600}', priv = '\uf8ff', client = c.client();
  await done(c, async () => { await client.put(face, 'left'); await client.put(priv, 'right'); });
  assert.deepEqual([c.leader(G).sm.engine.get(face), c.leader(H).sm.engine.get(priv)], ['left', 'right']);
  const error = await refused(c, () => c.request(H, { type: 'GET', key: face, epoch: 1 }), 'WRONG_GROUP');
  assert.deepEqual([error.meta.key, error.meta.expectedGroupId, error.meta.expectedShardId, error.meta.epoch], [face, G, 0, 1]);
  const { reads } = await done(c, () => c.txnClient().runTransaction([{ type: 'GET', key: priv }, { type: 'GET', key: face }], { txnId: 'order' }));
  assert.deepEqual(reads, ['right', 'left']);
  const record = JSON.stringify(['order', 0]);
  assert.deepEqual([c.leader(G).sm.coordinators.has(record), c.leader(H).sm.coordinators.has(record)], [true, false]);
}));

test('[在线分片分裂] a split goes on after the whole cluster loses power in the middle, with snapshots taken half-way', async () => {
  for (const [round, ticks] of [2, 9, 24].entries()) {
    await sim({ seed: 1620 + round, snapshotChunkBytes: 256 }, async c => {
      await stable(c, G, 'meta');
      const left = await fill(c, 'b', 5), right = await fill(c, 't', 60, 'some longer value ');
      track(() => c.splitShard({ shardId: 0, splitKey: 'm' }));
      await until(c, () => c.getShardMap().epoch === 2, 200, 'the split is prepared');
      const live = track(() => c.client({ clientId: 'live' }).put('t-live', 'yes', { seqNo: 1 }));
      await advance(c, ticks);
      if (round) for (const host of c.hosts.values()) for (const node of host.groups.values()) node.takeSnapshot();
      await powerCut(c);
      await until(c, () => c.getShardMap().epoch === 3, 3000, `power cut after ${ticks} ticks: the split finishes`);
      await stable(c, G, H, 'meta');
      const row = i => right.get(`t${i}`);
      assert.deepEqual(await done(c, async () => [await left.get('b4'), await row(0), await row(59)]), ['v4', 'some longer value 0', 'some longer value 59']);
      assert.equal(await done(c, () => right.del('t59')), true);
      assert.equal(await done(c, () => right.put('t0', 'again', { seqNo: 1 }).then(result => result?.stale)), true);
      if (live.ok) assert.equal(await done(c, () => left.get('t-live')), 'yes');
      assert.equal(c.leader(H).sm.engine.size(), c.leader(H).sm.engine.get('t-live') === null ? 59 : 60);
    });
  }
});

test('[在线分片分裂, 既有模块] the freeze barrier outlives cleanup, snapshots and a restart: an old proposal still gets STALE_EPOCH', () => sim({ seed: 1614 }, async c => {
  await stable(c, G, 'meta');
  await fill(c, 't', 3);
  await fill(c, 'b', 1);
  await done(c, () => c.splitShard({ shardId: 0, splitKey: 'm' }), 3000);
  await until(c, () => replicas(c).every(node => node.sm.engine.size() === 1), 1000, 'the source is cleaned up');
  for (const node of replicas(c)) node.takeSnapshot();
  await powerCut(c);
  const leader = await stable(c);
  const error = await refused(c, () => leader.propose(write('t1', 'ghost', 'late', 5, { proposalEpoch: 1 })), 'STALE_EPOCH');
  assert.ok(error.meta.currentEpoch > error.meta.requestEpoch);
  await stable(c);
  assert.deepEqual([leader.sm.engine.get('t1'), leader.sm.dedup.get('late')], [null, null]);
  assert.equal(await done(c, () => c.client().get('t1')), 'v1');
}));

// ---- Transactions ----------------------------------------------------------------------------------------------------

test('[线性读与重复请求, 跨分片事务] a write refused at a lock uses up no sequence number', () => sim({ seed: 1615, ...twoShards() }, async c => {
  await stable(c, G, H, 'meta');
  const tx = await holdLock(c), put = () => c.request(H, write('x', 'mine', 'me', 7, { epoch: 1 }));
  const error = await refused(c, put, ['TXN_LOCKED', 'TIMEOUT'], 200);
  if (error.code === 'TXN_LOCKED') assert.deepEqual(error.meta, { key: 'x', holderTxnId: 'holder', holderTs: 50 });
  assert.ok(replicas(c, H).every(node => node.sm.dedup.get('me') === null && node.sm.engine.get('x') === null));
  await decide(c, tx);
  await until(c, () => locks(c) === 0, 400, 'the decision reaches the participant');
  assert.equal(c.leader(H).sm.engine.get('x'), 'staged');
  assert.equal(await done(c, put), true);
  assert.deepEqual([c.leader(H).sm.engine.get('x'), c.leader(H).sm.dedup.get('me').lastSeqNo], ['mine', 7]);
}));

test('[跨分片事务] a timestamp at or below the highest one given out is refused, also after the meta leader changed', () => sim({ seed: 1616, ...twoShards() }, async c => {
  await stable(c, G, H, 'meta');
  const txn = c.txnClient(), ops = [{ type: 'PUT', key: 'a', value: '1' }, { type: 'PUT', key: 'x', value: '1' }];
  assert.equal((await done(c, () => txn.runTransaction(ops, { txnId: 'high', ts: 100 }))).ts, 100);
  for (const ts of [100, 99]) await refused(c, () => txn.runTransaction(ops, { txnId: `low-${ts}`, ts }), 'INVALID_ARGUMENT');
  const old = c.leader('meta').nodeId;
  c.crash(old);
  await stable(c, 'meta', G, H);
  await refused(c, () => txn.runTransaction(ops, { txnId: 'late', ts: 100 }), 'INVALID_ARGUMENT');
  const results = await done(c, () => Promise.all([1, 2, 3, 4, 5].map(i => txn.runTransaction([{ type: 'PUT', key: `a${i}`, value: '1' }]))));
  const stamps = results.map(result => result.ts);
  assert.ok(new Set(stamps).size === 5 && Math.min(...stamps) > 100, String(stamps));
  await until(c, () => locks(c) === 0, 400, 'no lock is left');
}));

test('[跨分片事务] an undecided transaction keeps its locks past every timeout and a change of leader, then gets the late decision', () => sim({ seed: 1617, ...twoShards() }, async c => {
  await stable(c, G, H, 'meta');
  const tx = await holdLock(c);
  await advance(c, 300);
  assert.deepEqual(await done(c, () => c.host(c.leader(G).nodeId).coordinator.query(G, tx)), { status: 'INIT' });
  const old = c.leader(H).nodeId;
  c.crash(old);
  await stable(c, H, G);
  await advance(c, 250);
  assert.equal(c.leader(H).sm.locks.get('x')?.txnId, 'holder');
  assert.equal(c.leader(H).sm.engine.get('x'), null);
  c.restart(old);
  await decide(c, tx);
  await until(c, () => locks(c) === 0, 600, 'the locks are released');
  await stable(c, H);
  assert.ok(replicas(c, H).every(node => node.sm.engine.get('x') === 'staged'));
}));

test('[跨分片事务] a whole-cluster power cut in either phase leaves the transaction whole and no lock behind', async () => {
  for (const [round, trigger] of ['TxnPrepareResp', 'TxnCommitReq'].entries()) {
    await sim({ seed: 1630 + round, ...twoShards() }, async c => {
      await stable(c, G, H, 'meta');
      if (c.leader(G).nodeId === c.leader(H).nodeId) await done(c, () => c.transferLeadership({ groupId: H, targetNodeId: follower(c, G) }));
      await stable(c, H, G);
      let hit = false;
      c.net.setHook(msg => { hit ||= msg.type === trigger && msg.groupId === H; return undefined; });
      track(() => c.txnClient({ maxRetries: 0 }).runTransaction([{ type: 'PUT', key: 'a', value: 'new' }, { type: 'PUT', key: 'x', value: 'new' }]));
      await until(c, () => hit, 300, trigger);
      await powerCut(c);
      await stable(c, G, H, 'meta');
      await until(c, () => locks(c) === 0, 800, `${trigger}: no lock is left`);
      const both = await done(c, async () => { const client = c.client({ maxRetries: 100 }); return [await client.get('a'), await client.get('x')]; }, 2000);
      assert.equal(both[0], both[1], trigger);
      if (trigger === 'TxnCommitReq') assert.equal(both[0], 'new', 'the decision was made before phase two');
    });
  }
});

test('[跨分片事务, 成员、快照与主权移交] a prepared lock and its staged value are part of a snapshot', () => sim({ seed: 1618, ...twoShards() }, async c => {
  await stable(c, G, H, 'meta');
  assert.equal(await done(c, () => c.client().put('x', 'old')), true);
  const tx = await holdLock(c);
  for (const node of [...replicas(c, H), ...replicas(c, G)]) node.takeSnapshot();
  await powerCut(c);
  await stable(c, H, G, 'meta');
  assert.equal(c.leader(H).sm.locks.get('x')?.txnId, 'holder');
  await refused(c, () => c.request(H, { type: 'GET', key: 'x', epoch: 1, linearizable: false }), ['TXN_LOCKED', 'TIMEOUT'], 200);
  await decide(c, tx);
  await until(c, () => locks(c) === 0, 600, 'the decision is delivered');
  assert.equal(await done(c, () => c.client().get('x')), 'staged');
}));

test('[跨分片事务] messages of an aborted attempt neither take nor free the locks of the next attempt', () => sim({ seed: 1619, ...twoShards() }, async c => {
  await stable(c, G, H, 'meta');
  const host = c.host(c.leader(H).nodeId), { participant } = host;
  const tx = attempt => ({ txnId: 'again', ts: 9, attempt });
  const prepare = attempt => participant.prepare(H, { ...tx(attempt), coordinatorGroupId: G, epoch: 1, ops: [{ type: 'PUT', key: 'x', value: `try ${attempt}` }] });
  // Everything of attempt 0 was delayed and arrives after attempt 1 took the lock.
  assert.equal((await done(c, () => prepare(1))).status, 'PREPARED');
  assert.equal((await done(c, () => participant.abort(H, tx(0)))).status, 'ABORTED');
  await refused(c, () => prepare(0), 'TXN_ABORTED');
  assert.deepEqual([c.leader(H).sm.locks.get('x')?.attempt, locks(c, [H])], [1, 3]);
  assert.equal((await done(c, () => participant.commit(H, tx(1)))).status, 'COMMITTED');
  assert.equal((await done(c, () => participant.commit(H, tx(1)))).status, 'COMMITTED');
  assert.equal(c.leader(H).sm.engine.get('x'), 'try 1');
}));

// ---- Determinism -----------------------------------------------------------------------------------------------------

test('[JavaScript 与确定性模拟] writes, a transaction, a split and a crash on a lossy network replay byte for byte', async () => {
  const trace = seed => sim({ seed, network: { dropRate: 0.03, duplicateRate: 0.05, minDelay: 1, maxDelay: 4 } }, async c => {
    const hash = createHash('sha256');
    c.net.setHook(msg => { hash.update(`${c.clock.now()} ${JSON.stringify(msg)}\n`); return undefined; });
    await stable(c, G, 'meta');
    await fill(c, 't', 4);
    await done(c, () => c.splitShard({ shardId: 0, splitKey: 'm' }), 4000);
    const victim = c.leader(G).nodeId;
    c.crash(victim);
    const txn = await settled(c, () => c.txnClient({ maxRetries: 100 }).runTransaction([{ type: 'PUT', key: 'a', value: '1' }, { type: 'GET', key: 't1' }]), 4000);
    hash.update(JSON.stringify(txn.value ?? txn.error.code));
    c.restart(victim);
    await advance(c, 100);
    for (const id of NODES) for (const file of c.disks.get(id).list()) hash.update(`${id}/${file}`).update(c.disks.get(id).readFile(file));
    return hash.digest('hex');
  });
  const first = await trace(1640);
  assert.equal(await trace(1640), first);
  assert.notEqual(await trace(1641), first);
});

// ---- Real processes --------------------------------------------------------------------------------------------------

test('[HTTP Admin API, 失败与重试] every bad request gets its status and an error body, and the node stays healthy', async t => {
  const node = await realNode(t), put = body => JSON.stringify({ value: 'v', clientId: 'c', seqNo: 1, epoch: 1, ...body });
  const ask = async (status, code, method, target, body) => {
    const reply = await call(node.http, method, target, body), label = `${method} ${target} ${body ?? ''}`;
    assert.deepEqual([reply.status, reply.json.error?.code], [status, code], label);
    assert.ok(typeof reply.json.error.message === 'string' && reply.json.error.meta && typeof reply.json.error.meta === 'object', label);
    return reply.json.error.meta;
  };
  for (const body of ['{', '[]', '"x"', put({ value: 5 }), put({ clientId: undefined }), put({ seqNo: undefined }), put({ seqNo: 0 }), put({ seqNo: 1.5 }), put({ epoch: 'x' })]) {
    await ask(400, 'INVALID_ARGUMENT', 'PUT', '/kv/a', body);
  }
  for (const target of ['/kv/a?epoch=x', '/kv/a?linearizable=maybe', '/kv/%E0%A4%A']) await ask(400, 'INVALID_ARGUMENT', 'GET', target);
  await ask(400, 'INVALID_ARGUMENT', 'POST', '/txn', '{"ops":[]}');
  await ask(400, 'INVALID_ARGUMENT', 'POST', '/admin/split', '{"shardId":0,"splitKey":""}');
  await ask(400, 'INVALID_ARGUMENT', 'POST', '/admin/remove-node', `{"groupId":"${G}","nodeId":"n1"}`);
  for (const [method, target] of [['GET', '/nowhere'], ['GET', '/admin/status?group=shard-9']]) await ask(404, 'NOT_FOUND', method, target);
  const odd = 'a/b %?#\u6c49';
  assert.deepEqual(await call(node.http, 'PUT', `/kv/${encodeURIComponent(odd)}`, put({ value: '' })), { status: 200, json: { result: true } });
  assert.deepEqual(await call(node.http, 'GET', `/kv/${encodeURIComponent(odd)}?linearizable=false`), { status: 200, json: { value: '' } });
  assert.equal((await call(node.http, 'POST', '/admin/split', '{"shardId":0,"splitKey":"m","targetPeers":["n1"]}')).json.shardMap.epoch, 3);
  const meta = await ask(409, 'STALE_EPOCH', 'PUT', '/kv/a', put({}));
  assert.deepEqual([meta.currentEpoch, meta.requestEpoch, meta.shardMap.shards.length], [3, 1, 2]);
  assert.deepEqual((await call(node.http, 'GET', '/health')).json, { ok: true, nodeId: 'n1' });
});

test('[RPC wire format] garbage, bad checksums and cut frames on the TCP port do no harm; a request in single bytes is answered', async t => {
  const node = await realNode(t), [host, port] = node.tcp.split(':'), seen = [];
  const collect = socket => {
    let bytes = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.on('data', chunk => {
      bytes = Buffer.concat([bytes, chunk]);
      seen.push(...frames(bytes).map(item => item.message));
    });
  };
  const peer = net.createServer(collect), sockets = [];
  await new Promise((resolve, reject) => { peer.once('error', reject); peer.listen(Number(node.other.split(':')[1]), '127.0.0.1', resolve); });
  peer.on('connection', socket => sockets.push(socket));
  t.after(() => { for (const socket of sockets) socket.destroy(); peer.close(); });
  const connect = () => new Promise((resolve, reject) => {
    const socket = net.connect({ host, port: Number(port) }, () => resolve(socket));
    sockets.push(socket.setNoDelay(true));
    socket.once('error', reject);
    collect(socket);
  });
  const ask = id => frame({ id, from: 'n2', to: 'n1', groupId: G, type: 'ReadIndexReq', payload: {} });
  const bad = ask('bad-crc'), notJson = Buffer.from('00000003', 'hex');
  bad[4] ^= 1;
  for (const bytes of [Buffer.from('GET / HTTP/1.1\r\n\r\n'), bad, Buffer.concat([notJson, Buffer.from('no')]), Buffer.alloc(8, 0xff), ask('cut').subarray(0, 40)]) {
    const socket = await connect();
    await new Promise(resolve => { socket.write(bytes, resolve); });
    if (bytes.length === 40) socket.end();
  }
  const slow = await connect(), bytes = Buffer.concat([ask('first'), ask('second')]);
  for (const byte of bytes.subarray(0, 20)) { slow.write(Buffer.from([byte])); await new Promise(resolve => { setTimeout(resolve, 2); }); }
  slow.write(bytes.subarray(20));
  const answer = id => seen.find(msg => msg.id === id);
  await poll(() => answer('first') && answer('second'), 'both answers');
  for (const id of ['first', 'second']) {
    const { from, to, groupId, type, payload } = answer(id);
    assert.deepEqual([from, to, groupId, type], ['n1', 'n2', G, 'ReadIndexResp']);
    assert.ok(Number.isSafeInteger(payload.term) && payload.readIndex >= 1, JSON.stringify(payload));
  }
  assert.equal(answer('bad-crc'), undefined);
  assert.equal((await call(node.http, 'GET', '/health')).status, 200);
});

test('[Raft 共识与恢复, 既有模块] a killed process whose real log file ends in half a frame starts again with every acknowledged write', async t => {
  const node = await realNode(t), file = path.join(node.dir, G, 'wal.log');
  const put = (key, seqNo) => call(node.http, 'PUT', `/kv/${key}`, JSON.stringify({ value: `v-${key}`, clientId: 'c', seqNo, epoch: 1 }));
  for (const [i, key] of ['a', 'b', 'c'].entries()) assert.equal((await put(key, i + 1)).status, 200);
  await node.kill();
  const whole = fs.readFileSync(file), last = frames(whole).at(-1);
  assert.equal(last.end, whole.length);
  for (const cut of [5, 20]) {
    fs.appendFileSync(file, frame({ index: 99, term: 99, type: 'NOOP', command: null }).subarray(0, cut));
    await node.start();
    assert.deepEqual((await call(node.http, 'GET', '/kv/c')).json, { value: 'v-c' });
    await node.kill();
    assert.equal(frames(fs.readFileSync(file)).at(-1).end, fs.statSync(file).size, 'nothing of the torn frame is left');
  }
});

test('[CLI] one JSON line on the right stream for odd values, unreachable nodes and a taken port', async t => {
  const node = await realNode(t), http = ['--http', node.http];
  const line = async (...args) => {
    const { code, out, err } = await run(...args), text = code === 0 ? out : err;
    assert.match(text, /^[^\n]+\r?\n$/, args.join(' '));
    assert.equal(code === 0 ? err : out, '', args.join(' '));
    return [code === 0, JSON.parse(text)];
  };
  assert.deepEqual(await line('put', ...http, '--key', 'a b/\u6c49', '--value', 'line 1\nline 2'), [true, { result: true }]);
  assert.deepEqual(await line('get', ...http, '--key', 'a b/\u6c49'), [true, { value: 'line 1\nline 2' }]);
  assert.deepEqual(await line('put', ...http, '--key', 'e', '--value', ''), [true, { result: true }]);
  assert.deepEqual(await line('get', ...http, '--key', 'none', '--linearizable', 'false'), [true, { value: null }]);
  const failure = async (code, ...args) => {
    const [ok, { error }] = await line(...args);
    assert.deepEqual([ok, code ?? error.code, typeof error.message, typeof error.meta], [false, error.code, 'string', 'object'], args.join(' '));
  };
  await failure('INVALID_ARGUMENT', 'txn', ...http, '--ops', '[{');
  await failure('INVALID_ARGUMENT', 'put', ...http, '--key', 'k', '--value', 'v', '--client-id', 'me');
  await failure('INVALID_ARGUMENT', 'get', '--key', 'k');
  await failure('NOT_FOUND', 'status', ...http, '--group', 'shard-7');
  await failure(null, 'status', '--http', node.other);
  await failure(null, ...node.args.map(arg => (arg === node.dir ? `${node.dir}-2` : arg)));
});
