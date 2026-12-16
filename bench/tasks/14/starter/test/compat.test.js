import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { createServer, openHub, RelayError, runCli } from '../src/index.js';

const SECRET = 'compat-secret';
const START = 1_700_000_000_000;
const CONFIG = { endpoints: ['billing'], routes: [{ type: 'order', to: 'billing' }] };
const EMPTY = { accepted: 0, pending: 0, sending: 0, delivered: 0, failed: 0 };

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relayhub-compat-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function open(dir, send = async () => 200) {
  const clock = { now: () => START, setTimeout: () => ({}), clearTimeout() {} };
  return openHub({ dir, secret: SECRET, config: CONFIG, send, clock });
}

function post(hub, id, nonce) {
  const raw = Buffer.from(JSON.stringify({ id, type: 'order', key: id, payload: { id } }));
  const digest = createHmac('sha256', SECRET).update(`${START}.${nonce}.`).update(raw).digest('hex');
  return hub.accept(raw, { 'x-time': String(START), 'x-nonce': nonce, 'x-signature': `v1=${digest}` });
}

async function rejectsWith(promise, code) {
  await assert.rejects(promise, (error) => error instanceof RelayError && error.code === code);
}

async function listen(t, hub) {
  const server = createServer(hub);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

function collector() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, encoding, done) {
      chunks.push(String(chunk));
      done();
    },
  });
  return { stream, text: () => chunks.join('') };
}

test('a new directory opens empty and writes state only on change', async (t) => {
  const dir = tempDir(t);
  const hub = await open(dir);
  assert.deepEqual([await hub.list(), await hub.stats()], [[], EMPTY]);
  assert.equal(fs.existsSync(path.join(dir, 'state.json')), false);
  await post(hub, 'e1', 'n1');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.deepEqual([saved.version, saved.jobs.length], [2, 1]);
  await hub.close();
});

test('a closed hub reopens with the same deliveries', async (t) => {
  const dir = tempDir(t);
  const statuses = [404];
  const first = await open(dir, async () => statuses.shift());
  await post(first, 'e1', 'n1');
  await first.runDue();
  await post(first, 'e2', 'n2');
  const before = await first.list();
  await first.close();
  const second = await open(dir);
  assert.deepEqual(await second.list(), before);
  assert.deepEqual(await second.stats(), { ...EMPTY, accepted: 2, pending: 1, failed: 1 });
  await second.close();
});

test('a version 1 queue keeps its positive due times', async (t) => {
  const dir = tempDir(t);
  const queue = [{ eventId: 'old1', type: 'order', key: 'k1', to: 'billing', payload: { n: 1 }, dueAt: START - 500 }];
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ version: 1, queue }));
  const hub = await open(dir);
  assert.deepEqual(await hub.list(), [{
    id: 'old1:billing', eventId: 'old1', type: 'order', key: 'k1', endpoint: 'billing', body: { n: 1 },
    status: 'pending', attempts: 0, dueAt: START - 500, reason: null, failedAt: null,
  }]);
  await hub.close();
});

test('a state file that is not JSON fails to open and stays untouched', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, '{"version":2,"jobs":[');
  await rejectsWith(open(dir), 'BAD_STATE');
  assert.equal(fs.readFileSync(file, 'utf8'), '{"version":2,"jobs":[');
});

test('an idle hub closes, refuses new work and still reads', async (t) => {
  const dir = tempDir(t);
  const hub = await open(dir);
  assert.equal(await hub.close(), undefined);
  await rejectsWith(post(hub, 'e1', 'n1'), 'CLOSED');
  await rejectsWith(hub.runDue(), 'CLOSED');
  assert.deepEqual(await hub.stats(), EMPTY);
  const again = await open(dir);
  await again.close();
});

test('GET /stats answers 200 with the stats', async (t) => {
  const hub = await open(tempDir(t));
  await post(hub, 'e1', 'n1');
  const baseUrl = await listen(t, hub);
  const reply = await new Promise((resolve, reject) => {
    http.get(`${baseUrl}/stats`, { agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve([res.statusCode, res.headers['content-type'], JSON.parse(Buffer.concat(chunks))]));
    }).on('error', reject);
  });
  assert.deepEqual(reply, [200, 'application/json', { ...EMPTY, accepted: 1, pending: 1 }]);
  await hub.close();
});

test('the stats command prints one JSON line', async (t) => {
  const hub = await open(tempDir(t));
  await post(hub, 'e1', 'n1');
  const baseUrl = await listen(t, hub);
  const out = collector();
  const err = collector();
  assert.equal(await runCli(['stats'], { baseUrl, stdout: out.stream, stderr: err.stream }), 0);
  assert.match(out.text(), /^[^\n]*\n$/);
  assert.deepEqual(JSON.parse(out.text()), { ...EMPTY, accepted: 1, pending: 1 });
  assert.equal(err.text(), '');
  await hub.close();
});

test('an unknown command prints USAGE and exits 2', async () => {
  for (const argv of [['bogus'], ['stats', 'extra'], []]) {
    const out = collector();
    const err = collector();
    const code = await runCli(argv, { baseUrl: 'http://127.0.0.1:9', stdout: out.stream, stderr: err.stream });
    assert.deepEqual([code, out.text(), err.text()], [2, '', 'USAGE\n']);
  }
});
