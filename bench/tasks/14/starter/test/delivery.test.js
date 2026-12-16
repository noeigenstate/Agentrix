import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openHub } from '../src/index.js';

const SECRET = 'delivery-secret';
const START = 1_700_000_000_000;
const CONFIG = { endpoints: ['billing'], routes: [{ type: 'order', to: 'billing' }] };

function manualClock() {
  const clock = { time: START, now: () => clock.time, setTimeout: () => ({}), clearTimeout() {} };
  return clock;
}

// Answers each send with the next listed status, 200 once the list runs out.
function scripted(statuses = []) {
  const calls = [];
  const send = async (message) => {
    calls.push(message);
    return statuses.shift() ?? 200;
  };
  return { calls, send };
}

// Holds each send until the test settles it.
function held() {
  const calls = [];
  const send = (message) => new Promise((resolve) => calls.push({ message, resolve }));
  return { calls, send };
}

async function openTemp(t, send, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relayhub-delivery-'));
  const clock = manualClock();
  const hub = await openHub({ dir, secret: SECRET, config: CONFIG, send, clock, ...extra });
  t.after(async () => {
    await hub.close(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { hub, clock };
}

function post(hub, clock, events, nonce) {
  const raw = Buffer.from(JSON.stringify(events));
  const digest = createHmac('sha256', SECRET).update(`${clock.time}.${nonce}.`).update(raw).digest('hex');
  return hub.accept(raw, { 'x-time': String(clock.time), 'x-nonce': nonce, 'x-signature': `v1=${digest}` });
}

function order(id, key = 'k1') {
  return { id, type: 'order', key, payload: { sku: id } };
}

async function waitFor(check) {
  for (let turn = 0; turn < 100 && !check(); turn += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(check());
}

test('an empty queue runs an empty round', async (t) => {
  const { calls, send } = scripted();
  const { hub } = await openTemp(t, send);
  assert.deepEqual(await hub.runDue(), []);
  assert.equal(calls.length, 0);
});

test('a new delivery is due at its accept time', async (t) => {
  const { calls, send } = scripted();
  const { hub, clock } = await openTemp(t, send);
  await post(hub, clock, order('e1'), 'n1');
  assert.deepEqual(await hub.runDue(), ['e1:billing']);
  assert.deepEqual(calls, [{
    id: 'e1:billing', eventId: 'e1', type: 'order', key: 'k1', endpoint: 'billing', body: { sku: 'e1' }, attempt: 1,
  }]);
});

test('deliveries with different keys go out in the same round', async (t) => {
  const { calls, send } = held();
  const { hub, clock } = await openTemp(t, send);
  await post(hub, clock, [order('a', 'k1'), order('b', 'k2')], 'n1');
  const round = hub.runDue();
  await waitFor(() => calls.length === 2);
  assert.equal((await hub.stats()).sending, 2);
  for (const call of calls) call.resolve(200);
  assert.deepEqual(await round, ['a:billing', 'b:billing']);
});

test('a 2xx answer marks the delivery delivered', async (t) => {
  const { send } = scripted([204]);
  const { hub, clock } = await openTemp(t, send);
  await post(hub, clock, order('e1'), 'n1');
  await hub.runDue();
  const [row] = await hub.list();
  assert.deepEqual([row.status, row.attempts, row.dueAt, row.reason, row.failedAt], ['delivered', 1, null, null, null]);
  assert.deepEqual(await hub.stats(), { accepted: 1, pending: 0, sending: 0, delivered: 1, failed: 0 });
});

test('a permanent rejection fails the delivery at once', async (t) => {
  const { send } = scripted([404]);
  const { hub, clock } = await openTemp(t, send);
  await post(hub, clock, order('e1'), 'n1');
  clock.time = START + 5;
  await hub.runDue();
  const [row] = await hub.list();
  assert.deepEqual([row.status, row.attempts, row.dueAt, row.reason, row.failedAt], ['failed', 1, null, 'HTTP_404', START + 5]);
});

test('the first retry waits at most 100 ms', async (t) => {
  const { send } = scripted([503]);
  const { hub, clock } = await openTemp(t, send, { random: () => 0.999 });
  await post(hub, clock, order('e1'), 'n1');
  clock.time = START + 10;
  await hub.runDue();
  const [row] = await hub.list();
  assert.deepEqual([row.status, row.attempts, row.dueAt, row.reason, row.failedAt], ['pending', 1, START + 110, 'HTTP_503', null]);
});

test('a retry is not sent before it is due', async (t) => {
  const { calls, send } = scripted([503]);
  const { hub, clock } = await openTemp(t, send, { random: () => 0.999 });
  await post(hub, clock, order('e1'), 'n1');
  await hub.runDue();
  clock.time = START + 99;
  assert.deepEqual(await hub.runDue(), []);
  clock.time = START + 100;
  assert.deepEqual(await hub.runDue(), ['e1:billing']);
  assert.deepEqual(calls.map((call) => call.attempt), [1, 2]);
});

test('a delivered item is not sent again', async (t) => {
  const { calls, send } = scripted();
  const { hub, clock } = await openTemp(t, send);
  await post(hub, clock, order('e1'), 'n1');
  await hub.runDue();
  assert.deepEqual(await hub.runDue(), []);
  assert.equal(calls.length, 1);
});

test('returned rows and sent messages are copies', async (t) => {
  const send = async (message) => {
    message.body.sku = 'changed';
    return 503;
  };
  const { hub, clock } = await openTemp(t, send);
  await post(hub, clock, order('e1'), 'n1');
  await hub.runDue();
  const rows = await hub.list();
  rows[0].body.sku = 'edited';
  (await hub.stats()).pending = 9;
  assert.deepEqual((await hub.list())[0].body, { sku: 'e1' });
  assert.equal((await hub.stats()).pending, 1);
});

test('stats count a delivery in flight as sending', async (t) => {
  const { calls, send } = held();
  const { hub, clock } = await openTemp(t, send);
  await post(hub, clock, order('e1'), 'n1');
  const round = hub.runDue();
  await waitFor(() => calls.length === 1);
  assert.deepEqual(await hub.stats(), { accepted: 1, pending: 0, sending: 1, delivered: 0, failed: 0 });
  assert.equal((await hub.list())[0].status, 'sending');
  calls[0].resolve(200);
  await round;
});
