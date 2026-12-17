import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createProcCluster } from '../lib/proc-cluster.js';

const VOTERS = ['n1', 'n2', 'n3'];
const FIVE = ['n1', 'n2', 'n3', 'n4', 'n5'];
const STATUS_FIELDS = ['groupId', 'role', 'term', 'leaderId', 'commitIndex', 'lastApplied', 'lastIndex', 'voters', 'learners'];

// Runs a CLI command against the current leader of groupId, retrying while leadership or routing settles.
async function leaderCli(pc, groupId, build, timeoutMs = 10000) {
  let last = null;
  await pc.waitFor(async () => {
    const leaderId = await pc.findLeader(groupId);
    if (!leaderId) throw new Error(`no ${groupId} leader`);
    last = await pc.runCli(build(pc.node(leaderId).httpAddr, leaderId));
    if (last.code !== 0) throw new Error(last.stderr.trim() || `exit code ${last.code}`);
    return true;
  }, timeoutMs);
  return jsonLine(last);
}

function jsonLine(res) {
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.stdout.trim().split(/\r?\n/).length, 1, `stdout is not one line: ${res.stdout}`);
  assert.ok(res.json && typeof res.json === 'object', res.stdout);
  return res.json;
}

function errorLine(res) {
  assert.equal(res.code, 1, `expected exit code 1, got ${res.code}: ${res.stdout}`);
  assert.equal(res.stdout.trim(), '');
  const lines = res.stderr.trim().split(/\r?\n/);
  assert.equal(lines.length, 1, `stderr is not one line: ${res.stderr}`);
  const { error } = JSON.parse(lines[0]);
  assert.equal(typeof error.code, 'string');
  assert.equal(typeof error.message, 'string');
  assert.ok(error.meta && typeof error.meta === 'object');
  assert.doesNotMatch(lines[0], /\bat \S+\.js:\d+:\d+/, 'error JSON leaks a stack trace');
  return error;
}

function putArgs(http, key, value, clientId, seqNo) {
  return ['put', '--http', http, '--key', key, '--value', value, '--client-id', clientId, '--seq-no', String(seqNo)];
}

function getArgs(http, key) {
  return ['get', '--http', http, '--key', key];
}

async function localValue(pc, id, key) {
  return jsonLine(await pc.runCli(['get', '--http', pc.node(id).httpAddr, '--key', key, '--linearizable', 'false'])).value;
}

async function caughtUp(pc, id, groupId = 'shard-0') {
  const leaderId = await pc.waitLeader(groupId);
  const target = (await pc.groupStatus(leaderId, groupId))?.commitIndex ?? Infinity;
  await pc.waitFor(async () => {
    const status = await pc.groupStatus(id, groupId);
    return status && status.role === 'FOLLOWER' && status.lastApplied >= target;
  });
}


const three = { pc: null, killed: null };

async function readyAndHealthy() {
  const { pc } = three;
  const infos = await pc.startAll();
  for (const [i, id] of VOTERS.entries()) {
    assert.equal(infos[i].nodeId, id);
    assert.equal(infos[i].tcpAddr, pc.node(id).tcpAddr);
    assert.equal(infos[i].httpAddr, pc.node(id).httpAddr);
    const res = await pc.http(id, 'GET', '/health');
    assert.equal(res?.status, 200);
    assert.deepEqual(res.json, { ok: true, nodeId: id });
  }
  await pc.waitLeader('meta');
  await pc.waitLeader('shard-0');
}

async function crudAndStatus() {
  const { pc } = three;
  assert.deepEqual(await leaderCli(pc, 'shard-0', (http) => putArgs(http, 'alpha', 'one', 'cli-crud', 1)), { result: true });
  assert.deepEqual(await leaderCli(pc, 'shard-0', (http) => getArgs(http, 'alpha')), { value: 'one' });
  const del = ['del', '--key', 'alpha', '--client-id', 'cli-crud', '--seq-no', '2'];
  assert.deepEqual(await leaderCli(pc, 'shard-0', (http) => [...del, '--http', http]), { result: true });
  assert.deepEqual(await leaderCli(pc, 'shard-0', (http) => getArgs(http, 'alpha')), { value: null });
  const status = jsonLine(await pc.runCli(['status', '--http', pc.node('n2').httpAddr, '--group', 'shard-0']));
  assert.equal(status.nodeId, 'n2');
  assert.equal(status.groups.length, 1);
  for (const field of STATUS_FIELDS) assert.ok(field in status.groups[0], `status lacks ${field}`);
  assert.equal(status.groups[0].groupId, 'shard-0');
  assert.equal(status.shardMap.epoch, 1);
}

async function invalidCommands() {
  const http = three.pc.node('n1').httpAddr;
  errorLine(await three.pc.runCli(['frobnicate', '--http', http]));
  assert.equal(errorLine(await three.pc.runCli(['get', '--http', http])).code, 'INVALID_ARGUMENT');
  assert.equal(errorLine(await three.pc.runCli(['put', '--http', http, '--key', 'k'])).code, 'INVALID_ARGUMENT');
}

async function killLeaderKeepsWrites() {
  const { pc } = three;
  const keys = Array.from({ length: 6 }, (_, i) => `durable-${i}`);
  for (const [i, key] of keys.entries()) {
    assert.deepEqual(await leaderCli(pc, 'shard-0', (http) => putArgs(http, key, `v${i}`, 'cli-durable', i + 1)), { result: true });
  }
  three.killed = await pc.waitLeader('shard-0');
  await pc.killNode(three.killed);
  const fresh = await pc.waitLeader('shard-0', { exclude: [three.killed] });
  assert.notEqual(fresh, three.killed);
  for (const [i, key] of keys.entries()) {
    assert.deepEqual(await leaderCli(pc, 'shard-0', (http) => getArgs(http, key)), { value: `v${i}` });
  }
}

async function restartCatchesUp() {
  const { pc, killed } = three;
  assert.ok(killed, 'previous test did not kill a leader');
  for (let i = 0; i < 3; i += 1) {
    assert.deepEqual(await leaderCli(pc, 'shard-0', (http) => putArgs(http, `restart-${i}`, `r${i}`, 'cli-restart', i + 1)), { result: true });
  }
  await pc.startNode(killed);
  await caughtUp(pc, killed);
  for (let i = 0; i < 3; i += 1) assert.equal(await localValue(pc, killed, `restart-${i}`), `r${i}`);
  assert.equal(await localValue(pc, killed, 'durable-5'), 'v5');
}

async function txnCommits() {
  const { pc } = three;
  const ops = [{ type: 'PUT', key: 'acct-a', value: '1' }, { type: 'PUT', key: 'zz-acct', value: '2' }, { type: 'GET', key: 'acct-a' }];
  const res = await leaderCli(pc, 'shard-0', (http) => ['txn', '--http', http, '--ops', JSON.stringify(ops), '--txn-id', 'cli-txn-1']);
  assert.equal(res.txnId, 'cli-txn-1');
  assert.equal(res.status, 'COMMITTED');
  assert.deepEqual(res.reads, ['1']);
  assert.ok(Number.isSafeInteger(res.ts) && res.ts > 0);
  assert.deepEqual(await leaderCli(pc, 'shard-0', (http) => getArgs(http, 'zz-acct')), { value: '2' });
}

async function addAndRemoveNode() {
  const { pc } = three;
  const n4 = pc.node('n4');
  await pc.startNode('n4');
  const addArgs = ['add-node', '--group', 'shard-0', '--node-id', 'n4', '--tcp-addr', n4.tcpAddr, '--http-addr', n4.httpAddr];
  const added = await leaderCli(pc, 'shard-0', (http) => [...addArgs, '--http', http]);
  assert.equal(added.groupId, 'shard-0');
  assert.deepEqual([...added.voters].sort(), ['n1', 'n2', 'n3', 'n4']);
  assert.deepEqual(added.learners, []);
  await pc.waitFor(async () => (await pc.groupStatus('n4', 'shard-0'))?.voters?.includes('n4'));
  const removed = await leaderCli(pc, 'shard-0', (http) => ['remove-node', '--http', http, '--group', 'shard-0', '--node-id', 'n4']);
  assert.deepEqual([...removed.voters].sort(), VOTERS);
  await pc.killNode('n4');
  assert.deepEqual(await leaderCli(pc, 'shard-0', (http) => putArgs(http, 'after-n4', 'ok', 'cli-member', 1)), { result: true });
}

async function splitOnline() {
  const { pc } = three;
  const res = await leaderCli(pc, 'meta', (http) => ['split', '--http', http, '--shard-id', '0', '--split-key', 'm']);
  assert.equal(res.shardMap.epoch, 3);
  assert.equal(res.shardMap.shards.length, 2);
  await pc.waitLeader('shard-1');
  assert.deepEqual(await leaderCli(pc, 'shard-1', (http) => putArgs(http, 'zeta', 'z', 'cli-split', 1)), { result: true });
  assert.deepEqual(await leaderCli(pc, 'shard-0', (http) => putArgs(http, 'beta', 'b', 'cli-split-left', 1)), { result: true });
  assert.deepEqual(await leaderCli(pc, 'shard-1', (http) => getArgs(http, 'zeta')), { value: 'z' });
  assert.deepEqual(await leaderCli(pc, 'shard-1', (http) => getArgs(http, 'zz-acct')), { value: '2' });
  assert.deepEqual(await leaderCli(pc, 'shard-0', (http) => getArgs(http, 'beta')), { value: 'b' });
}

async function transferLeader() {
  const { pc } = three;
  let target = null;
  const res = await leaderCli(pc, 'shard-0', (http, leaderId) => {
    target = VOTERS.find((id) => id !== leaderId);
    return ['transfer-leader', '--http', http, '--group', 'shard-0', '--target-node-id', target];
  });
  assert.deepEqual(res, { groupId: 'shard-0', leaderId: target });
  await pc.waitFor(async () => (await pc.groupStatus(target, 'shard-0'))?.role === 'LEADER');
}

describe('raftkv real processes: three-node cluster', () => {
  before(async () => {
    three.pc = await createProcCluster({ voters: VOTERS, spares: ['n4'] });
  });
  after(async () => {
    await three.pc?.cleanup();
  });
  test('three node processes print READY and answer GET /health', readyAndHealthy);
  test('CLI put, get, del and status print one JSON line each', crudAndStatus);
  test('invalid CLI commands exit 1 with one error JSON line on stderr', invalidCommands);
  test('SIGKILL of the leader elects a new leader and keeps every acknowledged write', killLeaderKeepsWrites);
  test('the restarted old leader recovers from its data dir and catches up on new writes', restartCatchesUp);
  test('CLI txn commits writes to several keys atomically', txnCommits);
  test('CLI add-node and remove-node change shard-0 membership', addAndRemoveNode);
  test('CLI split divides shard 0 online and both halves keep serving', splitOnline);
  test('CLI transfer-leader moves shard-0 leadership to the chosen voter', transferLeader);
});

const five = { pc: null };

async function fiveNodeKillsAndGhostWrite() {
  const { pc } = five;
  await pc.startAll();
  const first = await pc.waitLeader('shard-0');
  assert.deepEqual(await leaderCli(pc, 'shard-0', (http) => putArgs(http, 'five-a', 'a', 'five', 1)), { result: true });
  const follower = FIVE.find((id) => id !== first);
  await Promise.all([pc.killNode(first), pc.killNode(follower)]);
  assert.deepEqual(await leaderCli(pc, 'shard-0', (http) => putArgs(http, 'five-b', 'b', 'five', 2)), { result: true });
  assert.deepEqual(await leaderCli(pc, 'shard-0', (http) => getArgs(http, 'five-a')), { value: 'a' });
  const lonely = await pc.waitLeader('shard-0');
  const others = pc.aliveIds().filter((id) => id !== lonely);
  await Promise.all(others.map((id) => pc.killNode(id)));
  const before = (await pc.groupStatus(lonely, 'shard-0')).lastIndex;
  let ghostDone = false;
  const ghostArgs = [...putArgs(pc.node(lonely).httpAddr, 'ghost', 'boo', 'ghost', 1), '--epoch', '1'];
  const ghost = pc.runCli(ghostArgs).finally(() => { ghostDone = true; });
  await pc.waitFor(async () => ghostDone || (await pc.groupStatus(lonely, 'shard-0'))?.lastIndex > before);
  await pc.killNode(lonely);
  assert.notEqual((await ghost).code, 0, 'a leader without a majority acknowledged a write');
  await Promise.all([first, follower, ...others].map((id) => pc.startNode(id)));
  assert.deepEqual(await leaderCli(pc, 'shard-0', (http) => getArgs(http, 'ghost')), { value: null });
  assert.deepEqual(await leaderCli(pc, 'shard-0', (http) => getArgs(http, 'five-b')), { value: 'b' });
  await pc.startNode(lonely);
  await caughtUp(pc, lonely);
  assert.equal(await localValue(pc, lonely, 'ghost'), null);
  assert.equal(await localValue(pc, lonely, 'five-b'), 'b');
}

describe('raftkv real processes: five-node cluster', () => {
  before(async () => {
    five.pc = await createProcCluster({ voters: FIVE });
  });
  after(async () => {
    await five.pc?.cleanup();
  });
  test('five nodes survive two concurrent SIGKILLs and drop an uncommitted write on restart', fiveNodeKillsAndGhostWrite);
});
