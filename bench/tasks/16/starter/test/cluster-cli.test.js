import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { ErrorCode, RaftKVError } from '../src/errors.js';
import { AdminHttpServer } from '../src/admin/http-server.js';
import { AdminHttpClient } from '../src/admin/http-client.js';
import { runCli } from '../src/cli/commands.js';

const SHARD_MAP = { epoch: 4, shards: [{ shardId: 0, groupId: 'shard-0', startKey: '', endKey: null, peers: ['n1'], state: 'ACTIVE' }] };

function fakeHost() {
  const calls = [];
  const record = (name, result) => async (...args) => {
    calls.push([name, ...args]);
    if (result instanceof Error) throw result;
    return typeof result === 'function' ? result(...args) : result;
  };
  const config = { groupId: 'shard-0', voters: ['n1', 'n2'], learners: [] };
  return {
    calls, nodeId: 'n1',
    router: { route: (key, options) => (calls.push(['route', key, options]), { groupId: 'shard-0' }) },
    handleKv: record('handleKv', (groupId, req) => (req.type === 'GET' ? `v:${req.key}` : true)),
    status: (group) => ({ nodeId: 'n1', groups: group ? [{ groupId: group }] : [], shardMap: SHARD_MAP }),
    coordinator: { run: record('run', (ops, opts) => ({ txnId: opts.txnId, ts: opts.ts ?? 1, status: 'COMMITTED', reads: [] })) },
    splitter: { splitShard: record('split', SHARD_MAP) },
    membership: { addNode: record('addNode', config), promoteLearner: record('promote', config), removeNode: record('remove', config) },
    transferLeadership: record('transfer', { groupId: 'shard-0', leaderId: 'n2' })
  };
}

async function serve(t, host = fakeHost()) {
  const server = new AdminHttpServer({ host, httpAddr: '127.0.0.1:0' });
  const addr = await server.listen();
  t.after(() => server.close());
  return { host, addr, client: new AdminHttpClient({ httpAddr: addr }) };
}

async function cli(argv) {
  const out = [];
  const err = [];
  const code = await runCli(argv, { stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => err.push(s) } });
  return { code, out: out.join(''), err: err.join('') };
}

function rawRequest(addr, method, path, body) {
  const [hostname, port] = addr.split(':');
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname, port, method, path, agent: false }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('listen binds an ephemeral port and serves /health', async (t) => {
  const { addr, client } = await serve(t);
  assert.match(addr, /^127\.0\.0\.1:[1-9]\d*$/);
  assert.deepEqual(await client.request('GET', '/health'), { ok: true, nodeId: 'n1' });
});

test('PUT and DELETE route the decoded key to handleKv', async (t) => {
  const { host, client } = await serve(t);
  const body = { value: 'x', clientId: 'c', seqNo: 2, epoch: 4 };
  assert.deepEqual(await client.request('PUT', `/kv/${encodeURIComponent('a/b c')}`, body), { result: true });
  assert.deepEqual(await client.request('DELETE', '/kv/k', { clientId: 'c', seqNo: 3 }), { result: true });
  const kv = host.calls.filter((call) => call[0] === 'handleKv').map((call) => call.slice(1));
  assert.deepEqual(kv, [
    ['shard-0', { type: 'PUT', key: 'a/b c', value: 'x', clientId: 'c', seqNo: 2, epoch: 4 }],
    ['shard-0', { type: 'DEL', key: 'k', clientId: 'c', seqNo: 3 }]
  ]);
});

test('GET /kv parses linearizable and epoch query parameters', async (t) => {
  const { host, client } = await serve(t);
  assert.deepEqual(await client.request('GET', '/kv/a?linearizable=false&epoch=2'), { value: 'v:a' });
  await client.request('GET', '/kv/b');
  const kv = host.calls.filter((call) => call[0] === 'handleKv').map((call) => call[2]);
  assert.deepEqual(kv, [{ type: 'GET', key: 'a', linearizable: false, epoch: 2 }, { type: 'GET', key: 'b', linearizable: true }]);
});

test('business errors map to HTTP status and are restored without stacks', async (t) => {
  const host = fakeHost();
  const meta = { groupId: 'shard-0', leaderId: 'n2', leaderAddr: '127.0.0.1:9', term: 3 };
  host.handleKv = async () => { throw new RaftKVError(ErrorCode.NOT_LEADER, 'not leader', meta); };
  const { addr, client } = await serve(t, host);
  const raw = await rawRequest(addr, 'GET', '/kv/a');
  assert.equal(raw.status, 409);
  assert.deepEqual(JSON.parse(raw.text), { error: { code: 'NOT_LEADER', message: 'not leader', meta } });
  await assert.rejects(client.request('GET', '/kv/a'), (error) => error instanceof RaftKVError && error.code === 'NOT_LEADER' && error.meta.term === 3);
});

test('bad JSON, bad parameters and unknown routes return 400 and 404', async (t) => {
  const { addr, client } = await serve(t);
  const bad = await rawRequest(addr, 'POST', '/txn', '{oops');
  assert.equal(bad.status, 400);
  assert.equal(JSON.parse(bad.text).error.code, ErrorCode.INVALID_ARGUMENT);
  await assert.rejects(client.request('GET', '/kv/a?linearizable=yes'), { code: ErrorCode.INVALID_ARGUMENT });
  await assert.rejects(client.request('PUT', '/kv/a', { value: 'x', clientId: 'c' }), { code: ErrorCode.INVALID_ARGUMENT });
  const missing = await rawRequest(addr, 'GET', '/nope');
  assert.equal(missing.status, 404);
  assert.equal(JSON.parse(missing.text).error.code, ErrorCode.NOT_FOUND);
});

test('POST /txn assigns distinct txn ids when omitted and keeps given ones', async (t) => {
  const { host, client } = await serve(t);
  const ops = [{ type: 'PUT', key: 'a', value: '1' }];
  const first = await client.request('POST', '/txn', { ops });
  const second = await client.request('POST', '/txn', { ops });
  assert.notEqual(first.txnId, second.txnId);
  assert.deepEqual(await client.request('POST', '/txn', { ops, txnId: 'mine', ts: 9 }), { txnId: 'mine', ts: 9, status: 'COMMITTED', reads: [] });
  assert.deepEqual(host.calls.filter((call) => call[0] === 'run').at(-1)[2], { txnId: 'mine', attempt: 0, ts: 9 });
});

test('admin routes call host services with SPEC field names', async (t) => {
  const { host, client } = await serve(t);
  assert.deepEqual(await client.request('POST', '/admin/split', { shardId: 0, splitKey: 'm' }), { shardMap: SHARD_MAP });
  await client.request('POST', '/admin/add-node', { groupId: 'shard-0', nodeId: 'n3', tcpAddr: '127.0.0.1:7003', asLearner: true });
  assert.deepEqual(await client.request('POST', '/admin/transfer-leader', { groupId: 'shard-0', targetNodeId: 'n2' }), { groupId: 'shard-0', leaderId: 'n2' });
  assert.deepEqual((await client.request('GET', '/admin/status?group=meta')).groups, [{ groupId: 'meta' }]);
  const add = host.calls.find((call) => call[0] === 'addNode')[1];
  assert.deepEqual(add, { groupId: 'shard-0', nodeId: 'n3', addr: '127.0.0.1:7003', httpAddr: undefined, asLearner: true });
});

test('client reports IO_ERROR for refused connections and TIMEOUT for silent servers', async (t) => {
  const silent = http.createServer(() => {});
  await new Promise((resolve) => silent.listen(0, '127.0.0.1', resolve));
  const port = silent.address().port;
  t.after(() => { silent.closeAllConnections(); silent.close(); });
  await assert.rejects(new AdminHttpClient({ httpAddr: `127.0.0.1:${port}`, timeoutMs: 50 }).request('GET', '/health'), { code: ErrorCode.TIMEOUT });
  const closed = new AdminHttpServer({ host: fakeHost(), httpAddr: '127.0.0.1:0' });
  const addr = await closed.listen();
  await closed.close();
  await assert.rejects(new AdminHttpClient({ httpAddr: addr }).request('GET', '/health'), { code: ErrorCode.IO_ERROR });
});

test('cli put without identity reads the epoch and sends a one-off client with seqNo 1', async (t) => {
  const { host, addr } = await serve(t);
  const result = await cli(['put', '--http', addr, '--key', 'k', '--value', 'v']);
  assert.deepEqual(result, { code: 0, out: '{"result":true}\n', err: '' });
  const req = host.calls.find((call) => call[0] === 'handleKv')[2];
  assert.equal(req.seqNo, 1);
  assert.equal(req.epoch, SHARD_MAP.epoch);
  assert.match(req.clientId, /\S/);
});

test('cli maps get, txn, del and add-node arguments to the HTTP API', async (t) => {
  const { host, addr } = await serve(t);
  assert.equal((await cli(['get', '--http', addr, '--key', 'a', '--linearizable', 'false', '--epoch', '3'])).out, '{"value":"v:a"}\n');
  const txn = await cli(['txn', '--http', addr, '--ops', '[{"type":"GET","key":"a"}]', '--txn-id', 't1', '--ts', '5']);
  assert.deepEqual(JSON.parse(txn.out), { txnId: 't1', ts: 5, status: 'COMMITTED', reads: [] });
  assert.equal((await cli(['del', '--http', addr, '--key', 'a', '--client-id', 'c', '--seq-no', '4', '--epoch', '4'])).code, 0);
  assert.equal((await cli(['add-node', '--http', addr, '--group', 'g', '--node-id', 'n4', '--tcp-addr', 'h:1', '--as-learner'])).code, 0);
  const kv = host.calls.filter((call) => call[0] === 'handleKv').map((call) => call[2]);
  assert.deepEqual(kv[1], { type: 'DEL', key: 'a', clientId: 'c', seqNo: 4, epoch: 4 });
  assert.equal(host.calls.find((call) => call[0] === 'addNode')[1].asLearner, true);
});

test('cli failures exit 1 with a single error JSON line on stderr', async (t) => {
  const host = fakeHost();
  host.transferLeadership = async () => { throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'not a voter'); };
  const { addr } = await serve(t, host);
  const failed = await cli(['transfer-leader', '--http', addr, '--group', 'shard-0', '--target-node-id', 'zz']);
  assert.deepEqual(failed, { code: 1, out: '', err: '{"error":{"code":"INVALID_ARGUMENT","message":"not a voter","meta":{}}}\n' });
  for (const argv of [['bogus'], ['status'], ['get', '--http', addr], ['put', '--http', addr, '--key', 'k', '--value', 'v', '--seq-no', '1']]) {
    const result = await cli(argv);
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.err).error.code, ErrorCode.INVALID_ARGUMENT);
  }
});
