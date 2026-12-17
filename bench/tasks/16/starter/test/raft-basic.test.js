import test from 'node:test';
import assert from 'node:assert/strict';
import { ErrorCode, RaftKVError } from '../src/errors.js';
import { Role } from '../src/raft/constants.js';
import { RaftNode } from '../src/raft/node.js';
import { SimDisk } from '../src/storage/sim-disk.js';
import { SimClock } from '../src/util/clock.js';
import { createPrng } from '../src/util/prng.js';

function machine() {
  return {
    values: [],
    apply(command, index, term) {
      if (command.type === 'REJECT') throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Rejected command');
      this.values.push({ value: command.value, index, term });
      return command.value;
    },
    snapshot() { return this.values; },
    restore(values) { this.values = values; },
  };
}

function group(count) {
  const clock = new SimClock();
  const voters = Array.from({ length: count }, (_, i) => 'n' + (i + 1));
  const nodes = new Map();
  const queue = [];
  function start(nodeId, disk = new SimDisk()) {
    const node = new RaftNode({
      nodeId, groupId: 'shard-0', voters, disk, sm: machine(), prng: createPrng(nodes.size + 1),
      send: msg => queue.push(structuredClone(msg)),
    });
    nodes.set(nodeId, node);
    return node;
  }
  function advance(ticks) {
    const end = clock.now() + ticks;
    while (clock.now() < end) {
      clock.advance();
      for (const msg of queue.splice(0)) nodes.get(msg.to)?.step(msg);
      for (const node of nodes.values()) node.tick();
    }
  }
  for (const id of voters) start(id);
  advance(60);
  const leaders = [...nodes.values()].filter(node => node.isLeader());
  assert.equal(leaders.length, 1);
  return { leader: leaders[0], nodes, advance, start };
}

test('one voter elects itself and applies a proposal locally', async () => {
  const { leader } = group(1);
  assert.equal(await leader.propose({ type: 'SET', value: 'alpha' }), 'alpha');
  assert.equal(leader.lastApplied, leader.log.lastIndex());
});

test('three voters agree on a leader and term', () => {
  const { leader, nodes } = group(3);
  for (const node of nodes.values()) {
    assert.equal(node.leaderId, leader.nodeId);
    assert.equal(node.currentTerm, leader.currentTerm);
  }
});

test('heartbeats maintain a stable leader across five voters', () => {
  const { leader, nodes, advance } = group(5);
  const term = leader.currentTerm;
  advance(50);
  assert.equal(leader.status().role, Role.LEADER);
  assert.ok([...nodes.values()].every(node => node.currentTerm === term && node.leaderId === leader.nodeId));
});

test('replicas apply successive commands in log order', async () => {
  const { leader, nodes, advance } = group(3);
  const writes = [4, 7].map(value => leader.propose({ type: 'SET', value }));
  advance(8);
  assert.deepEqual(await Promise.all(writes), [4, 7]);
  for (const node of nodes.values()) assert.deepEqual(node.sm.values.map(item => item.value), [4, 7]);
});

test('a read index covers the last acknowledged write', async () => {
  const { leader, advance } = group(5);
  const write = leader.propose({ type: 'SET', value: 'v' });
  advance(5);
  await write;
  const read = leader.readIndex();
  advance(5);
  assert.equal(await read, leader.log.lastIndex());
  assert.equal(leader.lastApplied, leader.commitIndex);
});

test('followers redirect proposals and reads to the group leader', async () => {
  const { leader, nodes } = group(3);
  const follower = [...nodes.values()].find(node => !node.isLeader());
  const meta = { groupId: leader.groupId, leaderId: leader.nodeId, leaderAddr: null, term: leader.currentTerm };
  await assert.rejects(follower.propose({ type: 'SET', value: 1 }), { code: ErrorCode.NOT_LEADER, meta });
  await assert.rejects(follower.readIndex(), { code: ErrorCode.NOT_LEADER, meta });
});

test('a rejected command advances application and does not block the next write', async () => {
  const { leader } = group(1);
  const before = leader.lastApplied;
  await assert.rejects(leader.propose({ type: 'REJECT' }), { code: ErrorCode.INVALID_ARGUMENT });
  assert.equal(leader.lastApplied, before + 1);
  assert.equal(await leader.propose({ type: 'SET', value: 9 }), 9);
});

test('restart replays the committed prefix and restores the vote', async () => {
  const { leader, start } = group(1);
  await leader.propose({ type: 'SET', value: 'saved' });
  leader.stop();
  leader.disk.crash();
  const restored = start(leader.nodeId, leader.disk);
  assert.deepEqual(restored.sm.values, leader.sm.values);
  assert.deepEqual([restored.currentTerm, restored.votedFor], [leader.currentTerm, leader.votedFor]);
});

test('a compacted snapshot and its newer log entries recover together', async () => {
  const { leader, start } = group(1);
  await leader.propose({ type: 'SET', value: 1 });
  const { meta } = leader.takeSnapshot();
  assert.equal(leader.log.entryAt(meta.lastIncludedIndex), null);
  await leader.propose({ type: 'SET', value: 2 });
  leader.stop();
  const restored = start(leader.nodeId, leader.disk);
  assert.deepEqual(restored.sm.values, leader.sm.values);
  assert.equal(restored.log.snapshotIndex, meta.lastIncludedIndex);
});

test('adding a learner replicates the group configuration', async () => {
  const { leader, start, advance } = group(3);
  const learner = start('observer');
  const adding = leader.proposeConfig({ type: 'ADD_LEARNER', nodeId: learner.nodeId });
  assert.equal(leader.pendingConfigIndex, leader.log.lastIndex());
  advance(8);
  assert.deepEqual((await adding).learners, ['observer']);
  assert.deepEqual(learner.status().learners, ['observer']);
});

test('a caught-up learner can be promoted and later removed', async () => {
  const { leader, start, advance } = group(3);
  start('extra');
  async function change(type) {
    const result = leader.proposeConfig({ type, nodeId: 'extra' });
    advance(8);
    return result;
  }
  await change('ADD_LEARNER');
  assert.ok((await change('PROMOTE_VOTER')).voters.includes('extra'));
  assert.deepEqual((await change('REMOVE_NODE')).voters, ['n1', 'n2', 'n3']);
});

test('configuration changes reject duplicates, unknown members and removal of the last voter', async () => {
  const { leader } = group(1);
  const nodeId = leader.nodeId;
  await assert.rejects(leader.proposeConfig({ type: 'ADD_LEARNER', nodeId }), { code: ErrorCode.ALREADY_EXISTS });
  await assert.rejects(leader.proposeConfig({ type: 'PROMOTE_VOTER', nodeId: 'absent' }), { code: ErrorCode.NOT_FOUND });
  await assert.rejects(leader.proposeConfig({ type: 'REMOVE_NODE', nodeId }), { code: ErrorCode.INVALID_ARGUMENT });
});
