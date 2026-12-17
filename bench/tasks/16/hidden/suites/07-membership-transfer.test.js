import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimCluster, RaftKVError } from '../../src/index.js';
import { createInvariantChecker } from '../lib/invariants.js';
import { waitLeader, runWithInvariants } from '../lib/chaos-runner.js';

const G = 'shard-0';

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

async function leaderNode(cluster, groupId = G) {
  await waitLeader(cluster, groupId);
  const leader = cluster.leader(groupId);
  assert.ok(leader, `no leader for ${groupId}`);
  return leader;
}

function committedInTerm(node) {
  return node.log.termAt(node.commitIndex) === node.currentTerm;
}

// A leader that has committed an entry of its own term, i.e. one that may accept configuration changes.
async function settledLeader(cluster) {
  const leader = await leaderNode(cluster);
  assert.ok(await cluster.runUntil(() => committedInTerm(leader), 500), 'leader never committed its own term');
  return leader;
}

function sorted(ids) {
  return [...ids].sort();
}

async function withCluster(seedValue, body, options = {}) {
  const cluster = createSimCluster({ seed: seedValue, ...options });
  try {
    await leaderNode(cluster, 'meta');
    await body(cluster);
  } finally {
    cluster.stop();
  }
}

async function writeKeys(cluster, prefix, count, clientId = `${prefix}-writer`) {
  const client = cluster.client({ clientId, maxRetries: 100 });
  await expectOk(cluster, async () => {
    for (let i = 0; i < count; i += 1) assert.equal(await client.put(`${prefix}-${i}`, `v${i}`), true);
  }, 6000);
}

async function readKey(cluster, key) {
  return expectOk(cluster, () => cluster.client({ maxRetries: 100 }).get(key), 3000);
}

test('a configuration change is refused while another one is still uncommitted', async () => {
  await withCluster(701, async (cluster) => {
    const leader = await settledLeader(cluster);
    const first = track(() => leader.proposeConfig({ type: 'ADD_LEARNER', nodeId: 'n4' }));
    const pending = leader.pendingConfigIndex;
    assert.ok(pending > leader.commitIndex, 'the first change did not reserve pendingConfigIndex');
    const err = await expectCode(cluster, () => leader.proposeConfig({ type: 'ADD_LEARNER', nodeId: 'n5' }), 'CONFIG_CHANGE_IN_PROGRESS');
    assert.equal(err.meta.groupId, G);
    assert.equal(err.meta.pendingIndex, pending);
    assert.ok(await cluster.runUntil(() => first.done, 500));
    if (!first.ok) throw first.error;
    assert.deepEqual(leader.config.learners, ['n4']);
    assert.equal(leader.config.voters.length, 3);
  });
});

test('a new leader refuses configuration changes until it commits an entry of its own term', async () => {
  await withCluster(702, async (cluster) => {
    const old = await settledLeader(cluster);
    const oldTerm = old.currentTerm;
    cluster.crash(old.nodeId);
    let fresh = null;
    const elected = () => {
      fresh = [...cluster.hosts.values()].map((h) => h.groups.get(G)).find((n) => n?.role === 'LEADER' && n.currentTerm > oldTerm) ?? null;
      return fresh !== null;
    };
    assert.ok(await cluster.runUntil(elected, 1000), 'no new leader');
    assert.equal(committedInTerm(fresh), false, 'precondition: the new leader already committed its term');
    const err = await expectCode(cluster, () => fresh.proposeConfig({ type: 'ADD_LEARNER', nodeId: 'n9' }), 'CONFIG_CHANGE_IN_PROGRESS');
    assert.equal(err.meta.pendingIndex, 0);
    assert.ok(await cluster.runUntil(() => committedInTerm(fresh), 500));
    const result = await expectOk(cluster, () => fresh.proposeConfig({ type: 'ADD_LEARNER', nodeId: 'n9' }));
    assert.deepEqual(result.learners, ['n9']);
  });
});

test('addNode first adds a learner that never counts toward quorum and then promotes it', async () => {
  await withCluster(703, async (cluster) => {
    await settledLeader(cluster);
    const add = track(() => cluster.addNode({ groupId: G, nodeId: 'n4' }));
    let learnerView = null;
    assert.ok(await cluster.runUntil(() => {
      const leader = cluster.leader(G);
      if (!learnerView && leader?.config.isLearner('n4')) {
        const { config } = leader;
        learnerView = { voters: config.voters.length, quorum: config.quorum(), counted: config.hasQuorum([leader.nodeId, 'n4']) };
      }
      return add.done;
    }, 3000), 'addNode did not finish');
    if (!add.ok) throw add.error;
    assert.deepEqual(learnerView, { voters: 3, quorum: 2, counted: false });
    assert.deepEqual(sorted(add.value.voters), ['n1', 'n2', 'n3', 'n4']);
    assert.deepEqual(add.value.learners, []);
    assert.equal((await leaderNode(cluster)).config.quorum(), 3);
  });
});

test('learners do not help a leader reach a commit quorum', async () => {
  await withCluster(704, async (cluster) => {
    await settledLeader(cluster);
    for (const nodeId of ['n4', 'n5']) await expectOk(cluster, () => cluster.addNode({ groupId: G, nodeId, asLearner: true }));
    const leader = await leaderNode(cluster);
    const others = leader.config.voters.filter((id) => id !== leader.nodeId);
    for (const id of others) cluster.crash(id);
    const before = leader.commitIndex;
    const put = track(() => cluster.request(G, { type: 'PUT', key: 'quorum', value: 'x', clientId: 'q-704', seqNo: 1 }));
    await cluster.runUntil(() => put.done, 150);
    assert.equal(put.ok, false, 'a write committed with one voter and two learners');
    assert.equal(leader.commitIndex, before);
    for (const id of ['n4', 'n5']) assert.ok(cluster.node(id, G).commitIndex <= before);
    cluster.restart(others[0]);
    assert.equal(await expectOk(cluster, () => cluster.client({ clientId: 'q-704' }).put('quorum', 'x'), 3000), true);
    assert.equal(await readKey(cluster, 'quorum'), 'x');
  });
});

test('asLearner keeps the new member a replicating learner', async () => {
  await withCluster(705, async (cluster) => {
    await settledLeader(cluster);
    const result = await expectOk(cluster, () => cluster.addNode({ groupId: G, nodeId: 'n4', asLearner: true }));
    assert.deepEqual(result.groupId, G);
    assert.deepEqual(sorted(result.voters), ['n1', 'n2', 'n3']);
    assert.deepEqual(result.learners, ['n4']);
    await writeKeys(cluster, 'learn', 6);
    const learner = cluster.node('n4', G);
    assert.ok(await cluster.runUntil(() => learner.sm.engine.get('learn-5') === 'v5', 500), 'learner did not replicate');
    await advance(cluster, 150);
    const leader = await leaderNode(cluster);
    assert.ok(leader.config.isLearner('n4'));
    assert.equal(leader.config.isVoter('n4'), false);
    assert.equal(learner.role, 'FOLLOWER');
  });
});

test('promoteLearner refuses a lagging learner and succeeds once it has caught up', async () => {
  await withCluster(706, async (cluster) => {
    await settledLeader(cluster);
    await expectOk(cluster, () => cluster.addNode({ groupId: G, nodeId: 'n4', asLearner: true }));
    cluster.net.isolate('n4');
    await writeKeys(cluster, 'lag', 12);
    const leader = await leaderNode(cluster);
    const err = await expectCode(cluster, () => cluster.promoteLearner({ groupId: G, nodeId: 'n4' }), 'LEARNER_NOT_CAUGHT_UP');
    assert.equal(err.meta.groupId, G);
    assert.equal(err.meta.nodeId, 'n4');
    assert.equal(err.meta.targetIndex, leader.commitIndex);
    assert.ok(err.meta.targetIndex - err.meta.matchIndex > 5, JSON.stringify(err.meta));
    cluster.net.heal();
    assert.ok(await cluster.runUntil(() => leader.commitIndex - (leader.matchIndex.get('n4') ?? 0) <= 5, 1000), 'learner never caught up');
    const result = await expectOk(cluster, () => cluster.promoteLearner({ groupId: G, nodeId: 'n4' }));
    assert.deepEqual(sorted(result.voters), ['n1', 'n2', 'n3', 'n4']);
    assert.deepEqual(result.learners, []);
  });
});

test('automatic promotion waits until the learner is within the catch-up threshold', async () => {
  await withCluster(707, async (cluster) => {
    await settledLeader(cluster);
    await writeKeys(cluster, 'pre', 10);
    const add = track(() => cluster.addNode({ groupId: G, nodeId: 'n4' }));
    cluster.net.isolate('n4');
    await cluster.runUntil(() => add.done, 40);
    assert.equal(add.done, false, 'addNode finished although the learner cannot catch up');
    const leader = await leaderNode(cluster);
    assert.ok(leader.config.isLearner('n4'));
    assert.equal(leader.config.isVoter('n4'), false);
    cluster.net.heal();
    assert.ok(await cluster.runUntil(() => add.done, 2000), 'addNode did not finish after healing');
    if (!add.ok) throw add.error;
    assert.deepEqual(sorted(add.value.voters), ['n1', 'n2', 'n3', 'n4']);
  });
});

test('removeNode refuses to remove the last voter', async () => {
  await withCluster(708, async (cluster) => {
    const leader = await settledLeader(cluster);
    const err = await expectCode(cluster, () => cluster.removeNode({ groupId: G, nodeId: 'n1' }), 'INVALID_ARGUMENT');
    assert.ok(err.meta && typeof err.meta === 'object');
    assert.deepEqual(leader.config.voters, ['n1']);
    assert.equal(leader.role, 'LEADER');
  }, { nodeIds: ['n1'] });
});

test('duplicate members are ALREADY_EXISTS and unknown members are NOT_FOUND', async () => {
  await withCluster(709, async (cluster) => {
    await settledLeader(cluster);
    await expectCode(cluster, () => cluster.addNode({ groupId: G, nodeId: 'n2' }), 'ALREADY_EXISTS');
    await expectOk(cluster, () => cluster.addNode({ groupId: G, nodeId: 'n4', asLearner: true }));
    await expectCode(cluster, () => cluster.addNode({ groupId: G, nodeId: 'n4', asLearner: true }), 'ALREADY_EXISTS');
    await expectCode(cluster, () => cluster.promoteLearner({ groupId: G, nodeId: 'n9' }), 'NOT_FOUND');
    await expectCode(cluster, () => cluster.removeNode({ groupId: G, nodeId: 'n9' }), 'NOT_FOUND');
    const leader = await leaderNode(cluster);
    assert.deepEqual(sorted(leader.config.voters), ['n1', 'n2', 'n3']);
    assert.deepEqual(leader.config.learners, ['n4']);
  });
});

test('a rolling 3 -> 4 -> 5 -> 3 replacement keeps serving writes', async () => {
  await withCluster(710, async (cluster) => {
    const checker = createInvariantChecker(cluster, [G]);
    await settledLeader(cluster);
    const client = cluster.client({ clientId: 'roller', maxRetries: 200 });
    const acked = new Map();
    const errors = [];
    let stop = false;
    const writer = track(async () => {
      for (let i = 0; !stop; i += 1) {
        const key = `roll-${i % 12}`;
        try {
          assert.equal(await client.put(key, `v${i}`), true);
          acked.set(key, `v${i}`);
        } catch (error) {
          errors.push(error);
        }
      }
    });
    const steps = [['addNode', 'n4'], ['addNode', 'n5'], ['removeNode', 'n1'], ['removeNode', 'n2']];
    for (const [method, nodeId] of steps) {
      const step = track(() => cluster[method]({ groupId: G, nodeId }));
      await runWithInvariants(cluster, checker, () => step.done, 3000);
      assert.ok(step.done, `${method} ${nodeId} did not finish`);
      if (!step.ok) throw step.error;
    }
    stop = true;
    await runWithInvariants(cluster, checker, () => writer.done, 2000);
    assert.ok(writer.done && writer.ok, 'writer did not stop cleanly');
    assert.deepEqual(errors.map((e) => e.code ?? String(e)), []);
    assert.ok(acked.size > 0);
    const leader = await leaderNode(cluster);
    assert.deepEqual(sorted(leader.config.voters), ['n3', 'n4', 'n5']);
    for (const [key, value] of acked) assert.equal(await readKey(cluster, key), value, key);
    checker.assertAll();
  });
});

test('a leader that removes itself keeps leading until the removal commits', async () => {
  await withCluster(711, async (cluster) => {
    const leader = await settledLeader(cluster);
    const remove = track(() => cluster.removeNode({ groupId: G, nodeId: leader.nodeId }));
    const configEntry = () => leader.log.entries.find((e) => e.type === 'CONFIG' && e.command?.type === 'REMOVE_NODE' && e.command.nodeId === leader.nodeId);
    assert.ok(await cluster.runUntil(() => configEntry() !== undefined, 200), 'removal was never appended');
    const configIndex = configEntry().index;
    assert.ok(await cluster.runUntil(() => leader.role !== 'LEADER', 1000), 'leader never stepped down');
    assert.ok(leader.commitIndex >= configIndex, `stepped down at commitIndex ${leader.commitIndex} < ${configIndex}`);
    assert.ok(await cluster.runUntil(() => remove.done, 500));
    if (!remove.ok) throw remove.error;
    assert.equal(remove.value.voters.includes(leader.nodeId), false);
    const next = await leaderNode(cluster);
    assert.notEqual(next.nodeId, leader.nodeId);
    await writeKeys(cluster, 'after-self', 2);
  });
});

function voteProbe(cluster, from) {
  const seen = [];
  cluster.net.setHook((msg) => {
    const vote = msg.type === 'PreVoteReq' || msg.type === 'RequestVoteReq';
    if (vote && msg.groupId === G && msg.from === from) seen.push(`${msg.type}:${Boolean(msg.payload.isLeadershipTransfer)}`);
    return undefined;
  });
  return seen;
}

test('transferLeadership hands leadership to the target through a transfer vote', async () => {
  await withCluster(712, async (cluster) => {
    const leader = await settledLeader(cluster);
    const target = leader.config.voters.find((id) => id !== leader.nodeId);
    const term = leader.currentTerm;
    const seen = voteProbe(cluster, target);
    const result = await expectOk(cluster, () => cluster.transferLeadership({ groupId: G, targetNodeId: target }), 500);
    assert.deepEqual(result, { groupId: G, leaderId: target });
    assert.equal(seen[0], 'RequestVoteReq:true');
    const next = await leaderNode(cluster);
    assert.equal(next.nodeId, target);
    assert.ok(next.currentTerm > term);
    assert.notEqual(leader.role, 'LEADER');
  });
});

test('a lagging transfer target is caught up before TimeoutNow is sent', async () => {
  await withCluster(713, async (cluster) => {
    const leader = await settledLeader(cluster);
    const target = leader.config.voters.find((id) => id !== leader.nodeId);
    cluster.net.isolate(target);
    await writeKeys(cluster, 'lagging', 10);
    const sent = [];
    cluster.net.setHook((msg) => {
      if (msg.type === 'TimeoutNowReq' && msg.groupId === G) sent.push({ match: leader.matchIndex.get(target), last: leader.log.lastIndex() });
      return undefined;
    });
    const transfer = track(() => cluster.transferLeadership({ groupId: G, targetNodeId: target }));
    await advance(cluster, 5);
    assert.deepEqual(sent, [], 'TimeoutNow was sent to a target that is behind');
    cluster.net.heal();
    assert.ok(await cluster.runUntil(() => transfer.done, 500), 'transfer did not finish');
    if (!transfer.ok) throw transfer.error;
    assert.equal(transfer.value.leaderId, target);
    assert.ok(sent.length > 0);
    assert.equal(sent[0].match, sent[0].last);
    const applied = () => cluster.node(target, G).sm.engine.get('lagging-9') === 'v9';
    assert.ok(await cluster.runUntil(applied, 300), 'new leader lacks the writes it missed');
  });
});

test('transferLeadership rejects learners, the leader itself and unknown nodes', async () => {
  await withCluster(714, async (cluster) => {
    await settledLeader(cluster);
    await expectOk(cluster, () => cluster.addNode({ groupId: G, nodeId: 'n4', asLearner: true }));
    const leader = await leaderNode(cluster);
    for (const targetNodeId of ['n4', leader.nodeId, 'n9']) {
      await expectCode(cluster, () => cluster.transferLeadership({ groupId: G, targetNodeId }), 'INVALID_ARGUMENT');
    }
    assert.equal((await leaderNode(cluster)).nodeId, leader.nodeId);
    await writeKeys(cluster, 'still', 1);
  });
});

test('proposals are refused with NOT_LEADER while a transfer is in progress', async () => {
  await withCluster(715, async (cluster) => {
    const leader = await settledLeader(cluster);
    const target = leader.config.voters.find((id) => id !== leader.nodeId);
    cluster.net.isolate(target);
    const transfer = track(() => cluster.transferLeadership({ groupId: G, targetNodeId: target }));
    await advance(cluster, 3);
    assert.equal(leader.role, 'LEADER');
    const put = { type: 'PUT', key: 'blocked', value: 'x', clientId: 'blocked-715', seqNo: 1 };
    const err = await expectCode(cluster, () => cluster.host(leader.nodeId).handleKv(G, put), 'NOT_LEADER', 50);
    assert.equal(err.meta.groupId, G);
    cluster.net.heal();
    assert.ok(await cluster.runUntil(() => transfer.done, 500), 'transfer did not finish');
    if (!transfer.ok) throw transfer.error;
    assert.equal(transfer.value.leaderId, target);
    assert.equal(await readKey(cluster, 'blocked'), null);
  });
});

test('a transfer to a partitioned target times out and the leader resumes proposals', async () => {
  await withCluster(716, async (cluster) => {
    const leader = await settledLeader(cluster);
    const target = leader.config.voters.find((id) => id !== leader.nodeId);
    cluster.net.isolate(target);
    await expectCode(cluster, () => cluster.transferLeadership({ groupId: G, targetNodeId: target }), 'TIMEOUT', 400);
    assert.equal(leader.role, 'LEADER');
    assert.equal(cluster.leader(G).nodeId, leader.nodeId);
    const put = { type: 'PUT', key: 'resumed', value: 'yes', clientId: 'resume-716', seqNo: 1 };
    assert.equal(await expectOk(cluster, () => cluster.request(G, put), 300), true);
    cluster.net.heal();
    assert.equal(await readKey(cluster, 'resumed'), 'yes');
  });
});
