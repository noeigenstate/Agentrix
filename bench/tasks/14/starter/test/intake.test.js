import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createServer, openHub, RelayError } from '../src/index.js';

const SECRET = 'intake-secret';
const START = 1_700_000_000_000;
const CONFIG = {
  endpoints: ['billing', 'shipping'],
  routes: [{ type: 'order', to: 'billing' }, { type: 'parcel', to: 'shipping' }],
};

function manualClock() {
  return { now: () => START, setTimeout: () => ({}), clearTimeout() {} };
}

function signed(raw, nonce, secret = SECRET) {
  const digest = createHmac('sha256', secret).update(`${START}.${nonce}.`).update(raw).digest('hex');
  return { 'x-time': String(START), 'x-nonce': nonce, 'x-signature': `v1=${digest}` };
}

async function openTemp(t, config = CONFIG) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relayhub-intake-'));
  const hub = await openHub({ dir, secret: SECRET, config, send: async () => 200, clock: manualClock() });
  t.after(async () => {
    await hub.close(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return hub;
}

function post(hub, value, nonce) {
  const raw = Buffer.from(JSON.stringify(value));
  return hub.accept(raw, signed(raw, nonce));
}

async function rejectsWith(promise, code) {
  await assert.rejects(promise, (error) => error instanceof RelayError && error.code === code);
}

function order(id, key = 'k1') {
  return { id, type: 'order', key, payload: { total: 5 } };
}

async function listen(t, hub) {
  const server = createServer(hub);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server;
}

function request(server, method, urlPath, headers = {}, body = undefined) {
  return new Promise((resolve, reject) => {
    const options = { host: '127.0.0.1', port: server.address().port, method, path: urlPath, headers, agent: false };
    const req = http.request(options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        type: res.headers['content-type'],
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('accepts one signed event and queues one pending delivery', async (t) => {
  const hub = await openTemp(t);
  assert.deepEqual(await post(hub, order('e1'), 'n1'), { accepted: ['e1'], queued: 1 });
  assert.deepEqual(await hub.list(), [{
    id: 'e1:billing', eventId: 'e1', type: 'order', key: 'k1', endpoint: 'billing', body: { total: 5 },
    status: 'pending', attempts: 0, dueAt: START, reason: null, failedAt: null,
  }]);
});

test('accepts a batch of distinct events in input order', async (t) => {
  const hub = await openTemp(t);
  const batch = [order('a1'), { id: 'p1', type: 'parcel', key: 'k2', payload: [1, 2] }];
  assert.deepEqual(await post(hub, batch, 'n1'), { accepted: ['a1', 'p1'], queued: 2 });
  assert.deepEqual((await hub.list()).map((row) => row.id), ['a1:billing', 'p1:shipping']);
});

test('rejects a signature made with another secret', async (t) => {
  const hub = await openTemp(t);
  const raw = Buffer.from(JSON.stringify(order('e1')));
  await rejectsWith(hub.accept(raw, signed(raw, 'n1', 'other-secret')), 'AUTH');
  assert.equal((await hub.stats()).accepted, 0);
});

test('rejects signed text that is not JSON', async (t) => {
  const hub = await openTemp(t);
  const raw = Buffer.from('{"id":"e1",');
  await rejectsWith(hub.accept(raw, signed(raw, 'n1')), 'BAD_JSON');
});

test('rejects an event without a key', async (t) => {
  const hub = await openTemp(t);
  await rejectsWith(post(hub, { id: 'e1', type: 'order', payload: {} }, 'n1'), 'BAD_INPUT');
  assert.deepEqual(await hub.list(), []);
});

test('rejects an event type that no rule routes', async (t) => {
  const hub = await openTemp(t);
  await rejectsWith(post(hub, { id: 'e1', type: 'refund', key: 'k1', payload: {} }, 'n1'), 'NO_ROUTE');
  assert.deepEqual(await hub.list(), []);
});

test('rejects an event id accepted earlier', async (t) => {
  const hub = await openTemp(t);
  await post(hub, order('e1'), 'n1');
  await rejectsWith(post(hub, order('e1', 'k2'), 'n2'), 'DUPLICATE');
  assert.equal((await hub.list()).length, 1);
});

test('fans one event out to each matching endpoint once', async (t) => {
  const hub = await openTemp(t, {
    endpoints: ['billing', 'audit', 'shipping'],
    routes: [{ type: 'order', to: 'billing' }, { type: '*', to: 'audit' }, { type: 'parcel', to: 'shipping' }],
  });
  assert.deepEqual(await post(hub, order('e1'), 'n1'), { accepted: ['e1'], queued: 2 });
  const rows = await hub.list();
  assert.deepEqual(rows.map((row) => [row.id, row.body]), [['e1:billing', { total: 5 }], ['e1:audit', { total: 5 }]]);
});

test('POST /events answers 202 with the accept result', async (t) => {
  const hub = await openTemp(t);
  const server = await listen(t, hub);
  const raw = Buffer.from(JSON.stringify(order('e1')));
  const reply = await request(server, 'POST', '/events', signed(raw, 'n1'), raw);
  assert.deepEqual(reply, { status: 202, type: 'application/json', body: { accepted: ['e1'], queued: 1 } });
});

test('an unknown HTTP path answers 404 NOT_FOUND', async (t) => {
  const hub = await openTemp(t);
  const server = await listen(t, hub);
  assert.deepEqual(await request(server, 'GET', '/missing'), {
    status: 404, type: 'application/json', body: { error: 'NOT_FOUND' },
  });
});
