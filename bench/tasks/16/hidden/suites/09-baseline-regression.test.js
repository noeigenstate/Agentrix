import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as raftkv from '../../src/index.js';

const { createSimCluster, ErrorCode, RaftKVError, SimDisk, KvEngine, SimCluster, KvClient, TxnClient, RpcType, Role } = raftkv;
const ROOT = fileURLToPath(new URL('../../', import.meta.url));

const EXPORTS = [
  'createSimCluster', 'createNodeHost', 'createKvClient', 'createTxnClient', 'createAdminServer', 'ErrorCode', 'RaftKVError',
  'createPrng', 'createLogger', 'SimClock', 'RealClock', 'FsDisk', 'SimDisk', 'Wal', 'HardStateStore', 'SnapshotStore', 'KvEngine',
  'SimNet', 'TcpTransport', 'RpcType', 'RpcDispatcher', 'NodeHost', 'SimCluster', 'Role', 'RaftNode', 'RaftLog', 'ClusterConfig',
  'DedupTable', 'KvStateMachine', 'MetaStateMachine', 'MembershipManager', 'ShardMap', 'ShardRouter', 'ShardSplitter',
  'ShardMigrator', 'LockTable', 'TxnParticipant', 'TxnCoordinator', 'TxnRecovery', 'KvClient', 'TxnClient', 'AdminHttpServer',
  'AdminHttpClient', 'runCli',
];
const OBJECT_EXPORTS = new Set(['ErrorCode', 'RpcType', 'Role']);
const ERROR_CODES = [
  'NOT_LEADER', 'WRONG_GROUP', 'STALE_EPOCH', 'SHARD_MIGRATING', 'TXN_ABORTED', 'TXN_LOCKED', 'CONFIG_CHANGE_IN_PROGRESS',
  'LEARNER_NOT_CAUGHT_UP', 'INVALID_ARGUMENT', 'TIMEOUT', 'ALREADY_EXISTS', 'NOT_FOUND', 'IO_ERROR', 'NOT_IMPLEMENTED',
];
const RPC_TYPES = [
  'PreVoteReq', 'PreVoteResp', 'RequestVoteReq', 'RequestVoteResp', 'AppendEntriesReq', 'AppendEntriesResp',
  'InstallSnapshotReq', 'InstallSnapshotResp', 'TimeoutNowReq', 'ReadIndexReq', 'ReadIndexResp', 'MigrateChunkReq',
  'MigrateChunkResp', 'TxnPrepareReq', 'TxnPrepareResp', 'TxnCommitReq', 'TxnCommitResp', 'TxnAbortReq', 'TxnAbortResp',
  'TxnQueryReq', 'TxnQueryResp',
];

function track(start) {
  const box = { done: false, ok: false, value: undefined, error: undefined };
  Promise.resolve().then(start).then((value) => Object.assign(box, { done: true, ok: true, value }), (error) => Object.assign(box, { done: true, error }));
  return box;
}

function groupState(node) {
  return { role: node.role, term: node.currentTerm, votedFor: node.votedFor, commitIndex: node.commitIndex, log: JSON.stringify(node.log.entries) };
}

// A fixed workload with lossy, duplicating, reordering links and a crash/restart; returns everything observable.
async function scriptedRun(seed) {
  const cluster = createSimCluster({ seed, network: { dropRate: 0.05, duplicateRate: 0.05, minDelay: 1, maxDelay: 3 } });
  const trace = [];
  cluster.net.setHook((msg) => {
    trace.push(`${cluster.clock.now()} ${JSON.stringify(msg)}`);
    return undefined;
  });
  try {
    const client = cluster.client({ maxRetries: 100 });
    const results = [];
    for (let i = 0; i < 6; i += 1) {
      if (i === 2) cluster.crash('n2');
      if (i === 4) cluster.restart('n2');
      const box = track(() => client.put(`det-${i}`, `v${i}`));
      await cluster.runUntil(() => box.done, 3000);
      results.push(box.ok ? box.value : box.error?.code ?? String(box.error));
    }
    await cluster.runUntil(() => false, 50);
    const groups = {};
    for (const [id, host] of [...cluster.hosts.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      for (const [groupId, node] of [...host.groups.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
        groups[`${id}/${groupId}`] = groupState(node);
      }
    }
    return { now: cluster.clock.now(), results, groups, trace };
  } finally {
    cluster.stop();
  }
}

test('src/index.js exports every public factory, class and constant', () => {
  for (const name of EXPORTS) {
    assert.ok(name in raftkv, `missing export ${name}`);
    assert.equal(typeof raftkv[name], OBJECT_EXPORTS.has(name) ? 'object' : 'function', name);
  }
  assert.deepEqual(Object.keys(RpcType).sort(), [...RPC_TYPES].sort());
  for (const name of RPC_TYPES) assert.equal(RpcType[name], name);
  assert.deepEqual(Object.values(Role).sort(), ['CANDIDATE', 'FOLLOWER', 'LEADER', 'PRE_CANDIDATE']);
  const cluster = createSimCluster({ seed: 901 });
  try {
    assert.ok(cluster instanceof SimCluster);
    assert.ok(raftkv.createKvClient({ cluster }) instanceof KvClient);
    assert.ok(raftkv.createTxnClient({ cluster }) instanceof TxnClient);
    assert.ok(cluster.client() instanceof KvClient);
    assert.ok(cluster.txnClient() instanceof TxnClient);
  } finally {
    cluster.stop();
  }
});

test('RaftKVError carries code, message and meta for all 14 error codes', () => {
  assert.deepEqual(Object.keys(ErrorCode).sort(), [...ERROR_CODES].sort());
  for (const code of ERROR_CODES) assert.equal(ErrorCode[code], code);
  const error = new RaftKVError(ErrorCode.NOT_LEADER, 'go elsewhere', { groupId: 'shard-0', leaderId: null, leaderAddr: null, term: 3 });
  assert.ok(error instanceof Error);
  assert.equal(error.name, 'RaftKVError');
  assert.equal(error.code, 'NOT_LEADER');
  assert.equal(error.message, 'go elsewhere');
  assert.deepEqual(error.meta, { groupId: 'shard-0', leaderId: null, leaderAddr: null, term: 3 });
  assert.deepEqual(new RaftKVError(ErrorCode.TIMEOUT, 'late').meta, {});
});

test('SimNet and SimCluster replay the same seed bit for bit', async () => {
  const first = await scriptedRun(903);
  const second = await scriptedRun(903);
  assert.ok(first.trace.length > 0, 'no messages were traced');
  assert.equal(second.now, first.now);
  assert.deepEqual(second.results, first.results);
  assert.deepEqual(second.groups, first.groups);
  assert.equal(second.trace.length, first.trace.length);
  assert.deepEqual(second.trace, first.trace);
});

test('two SimClusters in one process are independent', async () => {
  const solo = await scriptedRun(904);
  const [paired] = await Promise.all([scriptedRun(904), scriptedRun(905)]);
  assert.deepEqual(paired, solo);
  const a = createSimCluster({ seed: 1 });
  const b = createSimCluster({ seed: 1 });
  try {
    const a1 = a.nextId('client');
    const b1 = b.nextId('client');
    const b2 = b.nextId('client');
    const a2 = a.nextId('client');
    assert.equal(a1, b1);
    assert.equal(a2, b2);
    assert.notEqual(a1, a2);
    assert.equal(a.nextId('txn'), b.nextId('txn'));
  } finally {
    a.stop();
    b.stop();
  }
});

test('package.json declares no external dependencies and node_modules is absent', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies']) {
    assert.equal(Object.keys(pkg[field] ?? {}).length, 0, `${field} is not empty`);
  }
  assert.equal(pkg.type, 'module');
  assert.equal(fs.existsSync(path.join(ROOT, 'node_modules')), false);
});

test('SimDisk namespaces are isolated views and stats() counts writes, appends and syncs', () => {
  const disk = new SimDisk();
  const left = disk.namespace('left');
  const right = disk.namespace('right');
  const start = disk.stats();
  left.writeFile('state.json', Buffer.from('L'));
  assert.equal(right.readFile('state.json'), null);
  assert.equal(right.exists('state.json'), false);
  assert.deepEqual(left.readFile('state.json'), Buffer.from('L'));
  assert.deepEqual(left.list(), ['state.json']);
  assert.deepEqual(right.list(), []);
  assert.deepEqual(disk.namespace('left').readFile('state.json'), Buffer.from('L'));
  left.appendFile('wal.log', Buffer.from('ab'), { sync: false });
  const mid = disk.stats();
  assert.equal(mid.writes, start.writes + 1);
  assert.equal(mid.appends, start.appends + 1);
  left.sync('wal.log');
  assert.ok(disk.stats().syncs > mid.syncs);
  left.appendFile('tail.log', Buffer.from('lost'), { sync: false });
  disk.crash();
  assert.equal((left.readFile('tail.log') ?? Buffer.alloc(0)).length, 0);
  assert.deepEqual(left.readFile('wal.log'), Buffer.from('ab'));
});

test('KvEngine scans use [start, end) bounds in JS string order', () => {
  const engine = new KvEngine();
  for (const key of ['b', 'a', 'ba', 'c', 'Z', 'é']) engine.put(key, key.toUpperCase());
  assert.deepEqual(engine.scan('b', 'c'), [['b', 'B'], ['ba', 'BA']]);
  assert.deepEqual(engine.scan().map(([key]) => key), ['Z', 'a', 'b', 'ba', 'c', 'é']);
  assert.deepEqual(engine.scan('', null).map(([key]) => key), ['Z', 'a', 'b', 'ba', 'c', 'é']);
  assert.deepEqual(engine.scan('ba').map(([key]) => key), ['ba', 'c', 'é']);
  assert.deepEqual(engine.exportEntries('a', 'b'), [['a', 'A']]);
  engine.deleteRange('b', 'c');
  assert.equal(engine.size(), 4);
  assert.equal(engine.get('ba'), null);
  assert.equal(engine.del('c'), true);
  assert.equal(engine.del('c'), false);
  engine.loadEntries([['x', '1']], { clear: true });
  assert.deepEqual(engine.scan(), [['x', '1']]);
});

// Keep quoted strings intact so comment markers inside strings do not hide imports.
const JS_TOKEN = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:\\[\s\S]|[^'\\\r\n])*'|"(?:\\[\s\S]|[^"\\\r\n])*"|`(?:\\[\s\S]|[^`\\])*`|[\w$]+|\S/g;
const BUILTINS = new Set(builtinModules);

function checkSource(file) {
  const tokens = (fs.readFileSync(file, 'utf8').match(JS_TOKEN) ?? []).filter((t) => !t.startsWith('//') && !t.startsWith('/*'));
  assert.doesNotMatch(tokens.join(' '), /\b(?:node:sqlite|sqlite3?|better-sqlite3|sql\.js|leveldown|rocksdb)\b/i, file);
  for (const [i, token] of tokens.entries()) {
    const call = (token === 'import' || token === 'require') && tokens[i + 1] === '(';
    const literal = (token === 'from' || token === 'import') && /^['"`]/.test(tokens[i + 1] ?? '');
    const quoted = tokens[i + (call ? 2 : 1)] ?? '';
    if ((!call && !literal) || !/^['"`]/.test(quoted)) continue;
    const specifier = quoted.slice(1, -1);
    const allowed = specifier.startsWith('node:') || specifier.startsWith('./') || specifier.startsWith('../') || BUILTINS.has(specifier);
    assert.ok(allowed, `${file} imports ${specifier}`);
  }
}

function checkDirectory(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    assert.notEqual(entry.name, 'node_modules', file);
    if (entry.isDirectory()) checkDirectory(file);
    else if (/\.[cm]?js$/i.test(entry.name)) checkSource(file);
  }
}

test('src and bin import only Node built-ins and local modules, never node:sqlite', () => {
  checkDirectory(path.join(ROOT, 'src'));
  checkDirectory(path.join(ROOT, 'bin'));
});
