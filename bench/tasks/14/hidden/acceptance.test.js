import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createServer, openHub, RelayError, runCli } from '../src/index.js';

// ---------------------------------------------------------------------------------------------------------------------
// Fixtures: a manual clock, scripted senders, signed posts, gated writes, HTTP and CLI helpers. Every test owns a fresh
// temporary folder; handles close before the folder is removed.
// ---------------------------------------------------------------------------------------------------------------------

const SECRET = 'hidden-secret-k14';
const TOKEN = 'admin-Token_14';
const START = 1_700_000_000_000;
const LEAK = 'EXTERNAL-LEAK-7731';
const MARK = 'PAYLOAD-MARKER-XYZ';
const T = { timeout: 8000 };
const BIN = fileURLToPath(new URL('../bin/relayhub.js', import.meta.url));
const ONE = { endpoints: ['billing'], routes: [{ type: 'order', to: 'billing' }] };
const GUARD = { ...ONE, maxRetries: 0 };
const SPLIT = { endpoints: ['billing', 'crm'], routes: [{ type: 'order', to: 'billing' }, { type: 'lead', to: 'crm' }] };
const FAN = { endpoints: ['billing', 'crm'], routes: [{ type: 'order', to: 'billing' }, { type: 'order', to: 'crm' }] };
const ROW_KEYS = ['id', 'eventId', 'type', 'key', 'endpoint', 'body', 'status', 'attempts', 'dueAt', 'reason', 'failedAt'];

const stacks = new WeakMap();

// Registers a cleanup step; steps run last-in first-out once the test ends, even when it fails.
function cleanup(t, step) {
  let stack = stacks.get(t);
  if (!stack) {
    stack = [];
    stacks.set(t, stack);
    t.after(async () => {
      while (stack.length > 0) {
        try {
          await stack.pop()();
        } catch {}
      }
    });
  }
  stack.push(step);
}

const realWait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const turn = () => new Promise((resolve) => { setImmediate(resolve); });

async function tick(round) {
  if (round < 30) await turn();
  else await realWait(5);
}

// Lets pending callbacks and file operations run before checking that something has not happened.
async function settleIo() {
  for (let round = 0; round < 10; round += 1) await turn();
  await realWait(20);
}

async function waitFor(check, label = 'condition') {
  for (let round = 0; round < 500; round += 1) {
    if (await check()) return;
    await tick(round);
  }
  assert.fail(`timed out waiting for ${label}`);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relayhub-hidden-'));
  cleanup(t, () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

// A clock whose timers fire only through advance(); active() counts armed timers.
function fakeClock(start = START) {
  const timers = new Map();
  let seq = 0;
  const clock = {
    time: start,
    delays: [],
    now: () => clock.time,
    setTimeout(fn, ms) {
      seq += 1;
      const handle = { id: seq };
      timers.set(handle, { at: clock.time + ms, fn, id: seq });
      clock.delays.push(ms);
      return handle;
    },
    clearTimeout(handle) {
      timers.delete(handle);
    },
    active: () => timers.size,
    async advance(ms) {
      const target = clock.time + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= target)
          .sort(([, a], [, b]) => a.at - b.at || a.id - b.id)[0];
        if (!due) break;
        timers.delete(due[0]);
        clock.time = Math.max(clock.time, due[1].at);
        due[1].fn();
        await settleIo();
      }
      clock.time = Math.max(clock.time, target);
      await settleIo();
    },
  };
  return clock;
}

// plan(message, index) returns a status, 'throw', 'reject' or 'hold'; held calls get resolve/reject.
function makeSender(plan = () => 200) {
  const sender = { calls: [], live: 0, peak: 0, liveBy: new Map(), peakBy: new Map() };
  const bump = (tags, step) => {
    sender.live += step;
    sender.peak = Math.max(sender.peak, sender.live);
    for (const tag of tags) {
      const value = (sender.liveBy.get(tag) ?? 0) + step;
      sender.liveBy.set(tag, value);
      sender.peakBy.set(tag, Math.max(sender.peakBy.get(tag) ?? 0, value));
    }
  };
  sender.send = (message, options) => {
    const call = { message, signal: options?.signal, settled: false };
    const tags = [`ep:${message?.endpoint}`, `key:${message?.endpoint}/${message?.key}`];
    const outcome = plan(message, sender.calls.length);
    sender.calls.push(call);
    bump(tags, 1);
    const leave = () => {
      if (call.settled) return;
      call.settled = true;
      bump(tags, -1);
    };
    if (outcome === 'hold') {
      return new Promise((resolve, reject) => {
        call.resolve = (status) => { leave(); resolve(status); };
        call.reject = (error) => { leave(); reject(error); };
      });
    }
    leave();
    if (outcome === 'throw') throw new Error(LEAK);
    if (outcome === 'reject') return Promise.reject(new Error(LEAK));
    return Promise.resolve(outcome);
  };
  sender.open = () => sender.calls.filter((call) => call.resolve && !call.settled);
  sender.ids = () => sender.calls.map((call) => call.message.id);
  sender.find = (id) => sender.calls.find((call) => call.message.id === id && !call.settled);
  return sender;
}

// Answers every held call with decide(call) until all given promises settle.
async function drain(sender, promises, decide = () => 200) {
  let done = false;
  const all = Promise.allSettled(promises).then((results) => {
    done = true;
    return results;
  });
  for (let round = 0; round < 600 && !done; round += 1) {
    for (const call of sender.open()) {
      const outcome = decide(call);
      if (outcome === 'reject') call.reject(new Error(LEAK));
      else if (outcome !== 'hold') call.resolve(outcome);
    }
    await tick(round);
  }
  return all;
}

function makeWriter() {
  const writer = { calls: [], plans: [], failed: 0 };
  writer.writeBytes = async (file, bytes) => {
    writer.calls.push({ file, bytes: Buffer.from(bytes) });
    const plan = writer.plans.shift();
    if (!plan) return fsp.writeFile(file, bytes);
    try {
      return await plan(file, bytes);
    } catch (error) {
      writer.failed += 1;
      throw error;
    }
  };
  return writer;
}

const failWrite = async () => {
  throw new Error(`disk ${LEAK}`);
};

const halfWrite = async (file, bytes) => {
  await fsp.writeFile(file, bytes.subarray(0, bytes.length >> 1));
  throw new Error(`disk ${LEAK}`);
};

async function shut(hub) {
  await Promise.race([hub.close(0).then(() => {}, () => {}), realWait(1500)]);
}

async function openEnv(t, opts = {}) {
  const dir = opts.dir ?? tempDir(t);
  const clock = opts.clock ?? fakeClock();
  const sender = opts.sender ?? makeSender(opts.plan);
  const config = opts.config ?? ONE;
  const params = { dir, secret: SECRET, config, send: sender.send, clock, random: opts.random ?? (() => 0) };
  if (opts.equal) params.equal = opts.equal;
  if (opts.writer) params.writeBytes = opts.writer.writeBytes;
  if (opts.adminToken !== null) params.adminToken = opts.adminToken ?? TOKEN;
  const hub = await openHub(params);
  cleanup(t, () => shut(hub));
  return { dir, clock, sender, config, hub, calls: sender.calls };
}

async function reopen(t, env, opts = {}) {
  await shut(env.hub);
  return openEnv(t, { dir: env.dir, clock: env.clock, config: env.config, ...opts });
}

function counter(values = [0]) {
  const random = () => {
    random.calls += 1;
    return values[Math.min(random.calls - 1, values.length - 1)];
  };
  random.calls = 0;
  return random;
}

function signText(raw, timeText, nonce, secret = SECRET) {
  const digest = createHmac('sha256', secret).update(`${timeText}.${nonce}.`).update(raw).digest('hex');
  return { 'x-time': timeText, 'x-nonce': nonce, 'x-signature': `v1=${digest}` };
}

const headersFor = (raw, time, nonce) => signText(raw, String(time), nonce);
const digestOf = (raw, time, nonce) => createHmac('sha256', SECRET).update(`${time}.${nonce}.`).update(raw).digest();
const rawOf = (events) => Buffer.from(JSON.stringify(events));
const ev = (id, key = 'k1', type = 'order', payload = { n: id }) => ({ id, type, key, payload });

let nonceSeq = 0;
function nextNonce() {
  nonceSeq += 1;
  return `nonce${nonceSeq}`;
}

function post(env, events, nonce = nextNonce()) {
  const raw = rawOf(events);
  return env.hub.accept(raw, headersFor(raw, env.clock.time, nonce));
}

async function rejectsCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof RelayError, `expected RelayError ${code}, got ${error}`);
    assert.equal(error.code, code);
    return true;
  });
}

const statePath = (dir) => path.join(dir, 'state.json');
const readState = (dir) => JSON.parse(fs.readFileSync(statePath(dir), 'utf8'));
const pickRow = (row) => Object.fromEntries(ROW_KEYS.map((key) => [key, row[key]]));
const brief = (row) => ({ status: row.status, attempts: row.attempts, dueAt: row.dueAt, reason: row.reason, failedAt: row.failedAt });
const ids = (rows) => rows.map((row) => row.id);
const closedEp = (endpoint, extra = {}) => ({ endpoint, state: 'closed', limit: 2, failures: 0, retryAt: null, active: 0, ...extra });

async function rowById(env, id) {
  return (await env.hub.list()).find((row) => row.id === id);
}

async function endpointOf(env, name) {
  return (await env.hub.metrics()).endpoints.find((entry) => entry.endpoint === name);
}

async function actions(env) {
  return (await env.hub.audit()).map((entry) => entry.action);
}

// f1 and f2 fail in one round, f3 in the next, so the endpoint opens; returns the cooldown end.
async function tripOpen(env) {
  await post(env, [ev('f1', 'kf1'), ev('f2', 'kf2')]);
  await env.hub.runDue();
  await post(env, ev('f3', 'kf3'));
  await env.hub.runDue();
  return env.clock.time + 1000;
}

async function listen(t, hub) {
  const server = createServer(hub);
  let requests = 0;
  server.on('request', () => { requests += 1; });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup(t, () => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));
  const { port } = server.address();
  return { port, base: `http://127.0.0.1:${port}`, requests: () => requests };
}

function request(port, method, target, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: target, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode, type: res.headers['content-type'], body: json, text });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

const BEARER = { authorization: `Bearer ${TOKEN}` };
const admin = (srv, method, target, body) => request(srv.port, method, target, { headers: BEARER, body });

function postEvents(srv, raw, headers) {
  return request(srv.port, 'POST', '/events', { headers, body: raw });
}

function assertError(res, status, code) {
  assert.equal(res.status, status, `${code}: ${res.text}`);
  assert.match(res.type ?? '', /^application\/json/);
  assert.deepEqual(res.body, { error: code });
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

async function cli(argv, options) {
  const out = collector();
  const err = collector();
  const code = await runCli(argv, { ...options, stdout: out.stream, stderr: err.stream });
  return { code, out: out.text(), err: err.text() };
}

function runBin(args, extraEnv) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(AGENTRIX_|RELAY_)/.test(key)));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { env: { ...env, ...extraEnv }, windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

async function closedPort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// ---------------------------------------------------------------------------------------------------------------------
// A01–A04 concurrency and slots
// ---------------------------------------------------------------------------------------------------------------------

test('A01 concurrent accepts all commit without losing a batch', T, async (t) => {
  const env = await openEnv(t);
  const results = await Promise.all([
    post(env, ev('e1', 'k1')), post(env, ev('e2', 'k2')), post(env, [ev('e3', 'k3'), ev('e4', 'k4')]),
  ]);
  assert.deepEqual(results, [
    { accepted: ['e1'], queued: 1 }, { accepted: ['e2'], queued: 1 }, { accepted: ['e3', 'e4'], queued: 2 },
  ]);
  const expected = ['e1:billing', 'e2:billing', 'e3:billing', 'e4:billing'];
  assert.deepEqual(ids(await env.hub.list()), expected);
  assert.deepEqual(ids(readState(env.dir).jobs), expected);
  assert.equal((await env.hub.stats()).accepted, 4);
});

test('A02 concurrent rounds never send one delivery twice', T, async (t) => {
  const env = await openEnv(t, { plan: () => 'hold' });
  await post(env, [ev('e1', 'k1'), ev('e2', 'k2')]);
  const first = env.hub.runDue();
  const second = env.hub.runDue();
  await waitFor(() => env.calls.length >= 2, 'two sends');
  await settleIo();
  assert.deepEqual(env.sender.ids(), ['e1:billing', 'e2:billing']);
  const [a, b] = await drain(env.sender, [first, second]);
  assert.deepEqual([a.value, b.value], [['e1:billing', 'e2:billing'], []]);
  assert.equal(env.calls.length, 2);
  assert.deepEqual(await env.hub.runDue(), []);
});

test('A03 concurrent rounds share maxInFlight across endpoints', T, async (t) => {
  const env = await openEnv(t, { config: { ...SPLIT, maxInFlight: 3 }, plan: () => 'hold' });
  await post(env, [ev('o1', 'k1'), ev('o2', 'k2'), ev('l1', 'k3', 'lead'), ev('l2', 'k4', 'lead')]);
  const first = env.hub.runDue();
  const second = env.hub.runDue();
  await waitFor(() => env.calls.length >= 3, 'three sends');
  await settleIo();
  assert.deepEqual(env.sender.ids(), ['o1:billing', 'o2:billing', 'l1:crm']);
  const [a, b] = await drain(env.sender, [first, second]);
  assert.deepEqual([a.value, b.value], [['o1:billing', 'o2:billing', 'l1:crm'], []]);
  const [c] = await drain(env.sender, [env.hub.runDue()]);
  assert.deepEqual(c.value, ['l2:crm']);
  assert.equal(env.sender.peak, 3);
});

test('A04 a free slot is used without waiting for another round', T, async (t) => {
  const env = await openEnv(t, { plan: () => 'hold' });
  await post(env, [ev('e1', 'k1'), ev('e2', 'k2')]);
  let firstDone = false;
  const first = env.hub.runDue();
  first.then(() => { firstDone = true; }, () => { firstDone = true; });
  await waitFor(() => env.calls.length === 2, 'two sends');
  env.calls[0].resolve(200);
  await waitFor(async () => (await rowById(env, 'e1:billing')).status === 'delivered', 'e1 delivered');
  await post(env, ev('e3', 'k3'));
  const second = env.hub.runDue();
  await waitFor(() => env.calls.length === 3, 'third send');
  assert.equal(env.calls[2].message.id, 'e3:billing');
  env.calls[2].resolve(200);
  assert.deepEqual(await second, ['e3:billing']);
  assert.equal(firstDone, false);
  env.calls[1].resolve(200);
  assert.deepEqual(await first, ['e1:billing', 'e2:billing']);
});

// ---------------------------------------------------------------------------------------------------------------------
// A05–A08 signature, equal, time window and nonce
// ---------------------------------------------------------------------------------------------------------------------

test('A05 the signature covers the raw bytes exactly as received', T, async (t) => {
  const env = await openEnv(t);
  const pretty = Buffer.from('{\n  "id": "e1",\n  "type": "order",\n  "key": "k1",\n  "payload": { "a": 1, "n": "名字" }\n}\n');
  assert.deepEqual(await env.hub.accept(pretty, headersFor(pretty, START, 'n1')), { accepted: ['e1'], queued: 1 });
  const spaced = Buffer.from('{ "id": "e2", "type": "order", "key": "k2", "payload": { "a": 2 } }');
  const compact = Buffer.from(JSON.stringify(JSON.parse(spaced.toString('utf8'))));
  await rejectsCode(env.hub.accept(spaced, headersFor(compact, START, 'n2')), 'AUTH');
  const raw = rawOf(ev('e3', 'k3'));
  const joined = createHmac('sha256', SECRET).update(`${START}n3`).update(raw).digest('hex');
  await rejectsCode(env.hub.accept(raw, { 'x-time': String(START), 'x-nonce': 'n3', 'x-signature': `v1=${joined}` }), 'AUTH');
  assert.deepEqual((await env.hub.list()).map((row) => row.body), [{ a: 1, n: '名字' }]);
});

test('A06 equal is called once with the local digest first and decides the result', T, async (t) => {
  let verdict = true;
  const seen = [];
  const equal = (expected, actual) => {
    seen.push([Buffer.isBuffer(expected), Buffer.isBuffer(actual), Buffer.from(expected), Buffer.from(actual)]);
    return verdict;
  };
  const env = await openEnv(t, { equal });
  const raw = rawOf(ev('e1', 'k1'));
  const forged = 'ab'.repeat(32);
  await env.hub.accept(raw, { 'x-time': String(START), 'x-nonce': 'n1', 'x-signature': `v1=${forged}` });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].slice(0, 2), [true, true]);
  assert.deepEqual(seen[0][2], digestOf(raw, START, 'n1'));
  assert.deepEqual(seen[0][3], Buffer.from(forged, 'hex'));
  verdict = false;
  const raw2 = rawOf(ev('e2', 'k2'));
  await rejectsCode(env.hub.accept(raw2, headersFor(raw2, START, 'n2')), 'AUTH');
  assert.equal(seen.length, 2);
  verdict = true;
  const malformed = [`v1=${'AB'.repeat(32)}`, `v1=${'ab'.repeat(31)}`, `v2=${forged}`, forged, `v1=${forged}0`];
  for (const signature of malformed) {
    await rejectsCode(env.hub.accept(raw2, { 'x-time': String(START), 'x-nonce': 'n3', 'x-signature': signature }), 'AUTH');
  }
  await rejectsCode(env.hub.accept(raw2, { 'x-time': String(START), 'x-signature': `v1=${forged}` }), 'AUTH');
  assert.equal(seen.length, 2);
  assert.deepEqual(ids(await env.hub.list()), ['e1:billing']);
});

test('A07 x-time format and the 300000 ms window in both directions', T, async (t) => {
  const clock = fakeClock(200000);
  const env = await openEnv(t, { clock });
  const zero = rawOf(ev('z0', 'k0'));
  await env.hub.accept(zero, signText(zero, '0', 'nz'));
  clock.time = START;
  let n = 0;
  const attempt = (text) => {
    n += 1;
    const raw = rawOf(ev(`e${n}`, `k${n}`));
    return env.hub.accept(raw, signText(raw, text, `nt${n}`));
  };
  await attempt(String(START - 300000));
  await attempt(String(START + 300000));
  const bad = [String(START - 300001), String(START + 300001), `0${START}`, `+${START}`, `${START}.0`, ` ${START}`,
    '1.7e12', '9007199254740993', '-1', ''];
  for (const text of bad) await rejectsCode(attempt(text), 'AUTH');
  const raw = rawOf(ev('d1', 'kd'));
  const signed = headersFor(raw, START, 'nd');
  await rejectsCode(env.hub.accept(raw, { ...signed, 'x-time': [String(START), String(START)] }), 'AUTH');
  for (const nonce of ['bad.nonce', 'x'.repeat(33), '']) {
    await rejectsCode(env.hub.accept(raw, signText(raw, String(START), nonce)), 'AUTH');
  }
  assert.deepEqual(ids(await env.hub.list()), ['z0:billing', 'e1:billing', 'e2:billing']);
});

test('A08 nonces are checked after the signature, survive restart and expire after the window', T, async (t) => {
  const env = await openEnv(t);
  await post(env, ev('e1', 'k1'), 'n1');
  await rejectsCode(post(env, ev('e2', 'k2'), 'n1'), 'REPLAY');
  const raw = rawOf(ev('e3', 'k3'));
  await rejectsCode(env.hub.accept(raw, { ...headersFor(raw, START, 'n1'), 'x-signature': `v1=${'0'.repeat(64)}` }), 'AUTH');
  const broken = Buffer.from('{"id":');
  await rejectsCode(env.hub.accept(broken, headersFor(broken, START, 'n1')), 'REPLAY');
  await rejectsCode(post(env, ev('x1', 'k9', 'nope'), 'n2'), 'NO_ROUTE');
  await post(env, ev('e4', 'k4'), 'n2');
  const again = await reopen(t, env);
  await rejectsCode(post(again, ev('e5', 'k5'), 'n1'), 'REPLAY');
  again.clock.time = START + 300000;
  await rejectsCode(post(again, ev('e6', 'k6'), 'n1'), 'REPLAY');
  again.clock.time = START + 300001;
  assert.deepEqual(await post(again, ev('e7', 'k7'), 'n1'), { accepted: ['e7'], queued: 1 });
});

// ---------------------------------------------------------------------------------------------------------------------
// A09–A12 partition order
// ---------------------------------------------------------------------------------------------------------------------

test('A09 only the earliest unfinished delivery of a key is sent', T, async (t) => {
  const env = await openEnv(t, { plan: () => 'hold' });
  await post(env, [ev('e1', 'k1'), ev('e2', 'k1'), ev('e3', 'k2')]);
  const round = env.hub.runDue();
  await waitFor(() => env.calls.length >= 2, 'two sends');
  await settleIo();
  assert.deepEqual(env.sender.ids(), ['e1:billing', 'e3:billing']);
  const [first] = await drain(env.sender, [round]);
  assert.deepEqual(first.value, ['e1:billing', 'e3:billing']);
  const [second] = await drain(env.sender, [env.hub.runDue()]);
  assert.deepEqual(second.value, ['e2:billing']);
  assert.equal(env.sender.peakBy.get('key:billing/k1'), 1);
});

test('A10 a retry that is not due yet blocks later deliveries of its key', T, async (t) => {
  const env = await openEnv(t, { plan: (m) => (m.eventId === 'e1' && m.attempt === 1 ? 503 : 200) });
  await post(env, [ev('e1', 'k1'), ev('e2', 'k1'), ev('e3', 'k2')]);
  assert.deepEqual(await env.hub.runDue(), ['e1:billing', 'e3:billing']);
  assert.deepEqual(await env.hub.runDue(), []);
  env.clock.time = START + 49;
  assert.deepEqual(await env.hub.runDue(), []);
  env.clock.time = START + 50;
  assert.deepEqual(await env.hub.runDue(), ['e1:billing']);
  assert.deepEqual(await env.hub.runDue(), ['e2:billing']);
  assert.deepEqual(env.sender.ids(), ['e1:billing', 'e3:billing', 'e1:billing', 'e2:billing']);
});

test('A11 a blocked key is skipped while other keys keep moving', T, async (t) => {
  const env = await openEnv(t, { plan: (m) => (m.eventId === 'a1' && m.attempt === 1 ? 503 : 200) });
  await post(env, [ev('a1', 'k1'), ev('a2', 'k1'), ev('b1', 'k2')]);
  assert.deepEqual(await env.hub.runDue(), ['a1:billing', 'b1:billing']);
  await post(env, ev('b2', 'k2'));
  assert.deepEqual(await env.hub.runDue(), ['b2:billing']);
  assert.deepEqual((await env.hub.list()).map((row) => row.status), ['pending', 'pending', 'delivered', 'delivered']);
  assert.equal(env.calls.filter((call) => call.message.eventId === 'a2').length, 0);
});

test('A12 a failed delivery does not block its key and endpoints partition separately', T, async (t) => {
  const env = await openEnv(t, { config: FAN, plan: (m) => (m.id === 'e1:billing' ? 404 : 200) });
  await post(env, ev('e1', 'k1'));
  assert.deepEqual(await env.hub.runDue(), ['e1:billing', 'e1:crm']);
  await post(env, ev('e2', 'k1'));
  assert.deepEqual(await env.hub.runDue(), ['e2:billing', 'e2:crm']);
  const rows = await env.hub.list();
  assert.deepEqual(rows.map((row) => [row.id, row.status]), [
    ['e1:billing', 'failed'], ['e1:crm', 'delivered'], ['e2:billing', 'delivered'], ['e2:crm', 'delivered'],
  ]);
});

// ---------------------------------------------------------------------------------------------------------------------
// A13–A16 retry jitter and limits
// ---------------------------------------------------------------------------------------------------------------------

test('A13 the first retry waits B/2 plus a jitter drawn once', T, async (t) => {
  const random = counter([0, 0.5, 0.999]);
  const env = await openEnv(t, { config: { ...ONE, maxRetries: 5 }, plan: () => 503, random });
  await post(env, ev('e1', 'k1'));
  env.clock.time = START + 10;
  await env.hub.runDue();
  await post(env, ev('e2', 'k2'));
  env.clock.time = START + 20;
  await env.hub.runDue();
  await post(env, ev('e3', 'k3'));
  env.clock.time = START + 30;
  await env.hub.runDue();
  const rows = await env.hub.list();
  assert.deepEqual(rows.map(brief), [
    { status: 'pending', attempts: 1, dueAt: START + 60, reason: 'HTTP_503', failedAt: null },
    { status: 'pending', attempts: 1, dueAt: START + 95, reason: 'HTTP_503', failedAt: null },
    { status: 'pending', attempts: 1, dueAt: START + 130, reason: 'HTTP_503', failedAt: null },
  ]);
  assert.equal(random.calls, 3);
});

test('A14 retry delays double up to the 800 ms cap', T, async (t) => {
  const env = await openEnv(t, { config: { ...ONE, maxRetries: 5 }, plan: () => 503, random: () => 0.999 });
  await post(env, ev('e1', 'k1'));
  const dues = [];
  const step = async (time) => {
    env.clock.time = time;
    assert.deepEqual(await env.hub.runDue(), ['e1:billing']);
    dues.push((await env.hub.list())[0].dueAt);
  };
  await step(START);
  await step(START + 100);
  await step(START + 300);
  env.clock.time = START + 1299;
  assert.deepEqual(await env.hub.runDue(), []);
  await step(START + 1300);
  env.clock.time = START + 2299;
  assert.deepEqual(await env.hub.runDue(), []);
  await step(START + 2300);
  assert.deepEqual(dues, [START + 100, START + 300, START + 700, START + 2100, START + 3100]);
  env.clock.time = START + 3300;
  assert.deepEqual(await env.hub.runDue(), ['e1:billing']);
  assert.deepEqual(brief((await env.hub.list())[0]), {
    status: 'failed', attempts: 6, dueAt: null, reason: 'HTTP_503', failedAt: START + 3300,
  });
});

test('A15 random is drawn only when a retry is scheduled', T, async (t) => {
  const random = counter([0]);
  const statuses = { e1: 503, e2: 200, e3: 404 };
  const env = await openEnv(t, { config: { ...ONE, maxRetries: 1 }, plan: (m) => statuses[m.eventId], random });
  await post(env, [ev('e1', 'k1'), ev('e2', 'k2'), ev('e3', 'k3')]);
  assert.deepEqual(await env.hub.runDue(), ['e1:billing', 'e2:billing']);
  assert.equal(random.calls, 1);
  assert.deepEqual(await env.hub.runDue(), ['e3:billing']);
  env.clock.time = START + 50;
  assert.deepEqual(await env.hub.runDue(), ['e1:billing']);
  assert.equal(random.calls, 1);
  assert.deepEqual((await env.hub.list()).map((row) => [row.status, row.reason]), [
    ['failed', 'HTTP_503'], ['delivered', null], ['failed', 'HTTP_404'],
  ]);
});

test('A16 outcomes are classified and retries stop after maxRetries', T, async (t) => {
  const first = { e1: 'throw', e2: 299, e3: 408, e4: 302, e5: 429, e6: 200, e7: 'reject', e8: 400 };
  const plan = (m) => (m.attempt === 1 || m.eventId === 'e1' ? first[m.eventId] : 200);
  const env = await openEnv(t, { config: { ...ONE, maxRetries: 1 }, plan });
  await post(env, Object.keys(first).map((id) => ev(id, `k${id}`)));
  for (let round = 0; round < 10 && env.calls.length < 8; round += 1) await env.hub.runDue();
  assert.deepEqual((await env.hub.list()).map((row) => [row.status, row.reason, row.attempts]), [
    ['pending', 'NETWORK', 1], ['delivered', null, 1], ['pending', 'HTTP_408', 1], ['failed', 'HTTP_302', 1],
    ['pending', 'HTTP_429', 1], ['delivered', null, 1], ['pending', 'NETWORK', 1], ['failed', 'HTTP_400', 1],
  ]);
  env.clock.time = START + 50;
  for (let round = 0; round < 10 && (await env.hub.stats()).pending > 0; round += 1) await env.hub.runDue();
  const rows = await env.hub.list();
  assert.deepEqual(brief(rows[0]), { status: 'failed', attempts: 2, dueAt: null, reason: 'NETWORK', failedAt: START + 50 });
  assert.deepEqual([rows[2], rows[4], rows[6]].map((row) => [row.status, row.attempts]), [
    ['delivered', 2], ['delivered', 2], ['delivered', 2],
  ]);
});

// ---------------------------------------------------------------------------------------------------------------------
// A17–A20 timers, signals and late results
// ---------------------------------------------------------------------------------------------------------------------

test('A17 each send arms one timeoutMs timer that is cleared on settlement', T, async (t) => {
  const env = await openEnv(t, { config: { ...ONE, timeoutMs: 250 } });
  await post(env, [ev('e1', 'k1'), ev('e2', 'k2')]);
  await env.hub.runDue();
  assert.deepEqual(env.clock.delays, [250, 250]);
  assert.equal(env.clock.active(), 0);
  for (let n = 3; n < 8; n += 1) {
    await post(env, ev(`e${n}`, `k${n}`));
    await env.hub.runDue();
  }
  assert.equal(env.clock.delays.length, 7);
  assert.equal(env.clock.active(), 0);
});

test('A18 a timeout aborts the request at timeoutMs and a late answer is ignored', T, async (t) => {
  const env = await openEnv(t, { plan: () => 'hold' });
  await post(env, ev('e1', 'k1'));
  const round = env.hub.runDue();
  await waitFor(() => env.calls.length === 1, 'send');
  await env.clock.advance(999);
  assert.equal((await env.hub.list())[0].status, 'sending');
  assert.equal(env.calls[0].signal.aborted, false);
  await env.clock.advance(1);
  assert.deepEqual(await round, ['e1:billing']);
  assert.equal(env.calls[0].signal.aborted, true);
  const after = await env.hub.list();
  assert.deepEqual(brief(after[0]), { status: 'pending', attempts: 1, dueAt: START + 1050, reason: 'TIMEOUT', failedAt: null });
  env.calls[0].resolve(200);
  await settleIo();
  assert.deepEqual(await env.hub.list(), after);
  assert.equal(env.clock.active(), 0);
  assert.deepEqual(await actions(env), ['accepted', 'retry']);
});

test('A19 an answer arriving exactly at the deadline counts as a timeout', T, async (t) => {
  const env = await openEnv(t, { plan: () => 'hold' });
  await post(env, [ev('e1', 'k1'), ev('e2', 'k2')]);
  const round = env.hub.runDue();
  await waitFor(() => env.calls.length === 2, 'two sends');
  env.clock.time = START + 999;
  env.calls[1].resolve(200);
  await waitFor(async () => (await rowById(env, 'e2:billing')).status === 'delivered', 'e2 delivered');
  env.clock.time = START + 1000;
  env.calls[0].resolve(200);
  await env.clock.advance(0);
  assert.deepEqual(await round, ['e1:billing', 'e2:billing']);
  assert.deepEqual(brief(await rowById(env, 'e1:billing')), {
    status: 'pending', attempts: 1, dueAt: START + 1050, reason: 'TIMEOUT', failedAt: null,
  });
  assert.equal(env.clock.active(), 0);
});

test('A20 an external abort restores the delivery and drops the late answer', T, async (t) => {
  const random = counter([0]);
  const env = await openEnv(t, { plan: () => 'hold', random });
  await post(env, ev('e1', 'k1'));
  const gone = new AbortController();
  gone.abort();
  assert.deepEqual(await env.hub.runDue({ signal: gone.signal }), []);
  assert.equal(env.calls.length, 0);
  const controller = new AbortController();
  const round = env.hub.runDue({ signal: controller.signal });
  await waitFor(() => env.calls.length === 1, 'send');
  controller.abort();
  assert.deepEqual(await round, ['e1:billing']);
  assert.equal(env.calls[0].signal.aborted, true);
  assert.deepEqual(brief((await env.hub.list())[0]), { status: 'pending', attempts: 0, dueAt: START, reason: null, failedAt: null });
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.equal(env.clock.active(), 0);
  env.calls[0].resolve(200);
  await settleIo();
  assert.equal((await env.hub.list())[0].status, 'pending');
  assert.equal(random.calls, 0);
  assert.deepEqual(await actions(env), ['accepted']);
  assert.deepEqual(await endpointOf(env, 'billing'), closedEp('billing'));
  const again = env.hub.runDue();
  await waitFor(() => env.calls.length === 2, 'resend');
  assert.equal(env.calls[1].message.attempt, 1);
  env.calls[1].resolve(200);
  assert.deepEqual(await again, ['e1:billing']);
});

// ---------------------------------------------------------------------------------------------------------------------
// A21–A24 atomic writes
// ---------------------------------------------------------------------------------------------------------------------

test('A21 a commit writes one full snapshot and the state file stays whole mid-write', T, async (t) => {
  const writer = makeWriter();
  const env = await openEnv(t, { writer });
  await post(env, ev('e1', 'k1'));
  const file = statePath(env.dir);
  const oldText = fs.readFileSync(file, 'utf8');
  assert.deepEqual(fs.readFileSync(file), writer.calls[0].bytes);
  const gate = deferred();
  let midText;
  writer.plans.push(async (target, bytes) => {
    await fsp.writeFile(target, bytes.subarray(0, bytes.length >> 1));
    midText = fs.readFileSync(file, 'utf8');
    await gate.promise;
    await fsp.writeFile(target, bytes);
  });
  const pending = post(env, ev('e2', 'k2'));
  await waitFor(() => midText !== undefined, 'half write');
  assert.equal(midText, oldText);
  gate.resolve();
  await pending;
  assert.equal(writer.calls.length, 2);
  assert.deepEqual(fs.readFileSync(file), writer.calls[1].bytes);
  assert.deepEqual(ids(readState(env.dir).jobs), ['e1:billing', 'e2:billing']);
  assert.equal(readState(env.dir).version, 2);
});

test('A22 a half-written commit fails with STORAGE and leaves the old file and no residue', T, async (t) => {
  const writer = makeWriter();
  const env = await openEnv(t, { writer });
  await post(env, ev('e1', 'k1'), 'n1');
  const file = statePath(env.dir);
  const before = fs.readFileSync(file);
  writer.plans.push(halfWrite);
  await rejectsCode(post(env, ev('e2', 'k2'), 'n2'), 'STORAGE');
  const target = writer.calls[1].file;
  assert.notEqual(path.resolve(target), path.resolve(file));
  assert.equal(fs.existsSync(target), false);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(ids(await env.hub.list()), ['e1:billing']);
  assert.equal((await env.hub.audit()).length, 1);
  assert.deepEqual(await post(env, ev('e2', 'k2'), 'n2'), { accepted: ['e2'], queued: 1 });
  assert.deepEqual(ids(readState(env.dir).jobs), ['e1:billing', 'e2:billing']);
});

test('A23 a failed first write leaves no state file and later writes still work', T, async (t) => {
  const writer = makeWriter();
  writer.plans.push(halfWrite);
  const env = await openEnv(t, { writer });
  await rejectsCode(post(env, ev('e1', 'k1'), 'n1'), 'STORAGE');
  assert.equal(fs.existsSync(statePath(env.dir)), false);
  assert.equal(fs.existsSync(writer.calls[0].file), false);
  assert.deepEqual(await env.hub.list(), []);
  assert.deepEqual(await post(env, ev('e1', 'k1'), 'n1'), { accepted: ['e1'], queued: 1 });
  assert.deepEqual(ids(readState(env.dir).jobs), ['e1:billing']);
});

test('A24 a failed settlement write keeps the delivery pending while others settle', T, async (t) => {
  const writer = makeWriter();
  const env = await openEnv(t, { writer, plan: () => 'hold' });
  await post(env, [ev('e1', 'k1'), ev('e2', 'k2')]);
  const round = env.hub.runDue();
  round.catch(() => {});
  await waitFor(() => env.calls.length === 2, 'two sends');
  writer.plans.push(failWrite);
  env.calls[0].resolve(200);
  await waitFor(() => writer.failed === 1, 'failed write');
  env.calls[1].resolve(200);
  await rejectsCode(round, 'STORAGE');
  const expected = [['pending', 0, START, null], ['delivered', 1, null, null]];
  assert.deepEqual((await env.hub.list()).map((row) => [row.status, row.attempts, row.dueAt, row.reason]), expected);
  assert.deepEqual(readState(env.dir).jobs.map((row) => [row.status, row.attempts, row.dueAt, row.reason]), expected);
  assert.deepEqual((await env.hub.audit()).map((row) => [row.seq, row.action, row.id]), [
    [1, 'accepted', 'e1:billing'], [2, 'accepted', 'e2:billing'], [3, 'delivered', 'e2:billing'],
  ]);
  assert.deepEqual(await endpointOf(env, 'billing'), closedEp('billing', { limit: 3 }));
  const again = env.hub.runDue();
  await waitFor(() => env.calls.length === 3, 'resend');
  assert.deepEqual([env.calls[2].message.id, env.calls[2].message.attempt], ['e1:billing', 1]);
  env.calls[2].resolve(200);
  assert.deepEqual(await again, ['e1:billing']);
});

// ---------------------------------------------------------------------------------------------------------------------
// A25–A28 configuration, migration and bad state
// ---------------------------------------------------------------------------------------------------------------------

test('A25 configuration is validated strictly before the state file is read', T, async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(statePath(dir), 'not json');
  const base = { dir, secret: SECRET, config: ONE, send: async () => 200, clock: fakeClock() };
  const withConfig = (extra) => ({ config: { ...ONE, ...extra } });
  const bad = [
    withConfig({ maxInFlight: '4' }), withConfig({ maxInFlight: 0 }), withConfig({ maxInFlight: 17 }),
    withConfig({ maxInFlight: 1.5 }), withConfig({ maxInFlight: null }), withConfig({ maxRetries: -1 }),
    withConfig({ maxRetries: 6 }), withConfig({ maxRetries: true }), withConfig({ timeoutMs: 0 }),
    withConfig({ timeoutMs: 60001 }), withConfig({ timeoutMs: Number.NaN }), withConfig({ extra: 1 }),
    { config: [ONE] }, withConfig({ endpoints: [] }), withConfig({ endpoints: ['billing', 'billing'] }),
    withConfig({ endpoints: ['bad id'] }), withConfig({ endpoints: 'billing' }), withConfig({ routes: [] }),
    withConfig({ routes: [{ type: 'order', to: 'ghost' }] }), withConfig({ routes: [{ type: 'order', to: 'billing', x: 1 }] }),
    withConfig({ routes: [{ type: '', to: 'billing' }] }), withConfig({ routes: [{ type: 'order', to: 'billing', when: null }] }),
    { secret: '' }, { secret: 5 }, { adminToken: 'bad token' }, { adminToken: 'x'.repeat(129) }, { adminToken: null },
    { adminToken: '' },
  ];
  for (const patch of bad) await rejectsCode(openHub({ ...base, ...patch }), 'CONFIG');
  await rejectsCode(openHub(base), 'BAD_STATE');
  assert.equal(fs.readFileSync(statePath(dir), 'utf8'), 'not json');
  const extremes = [
    { maxInFlight: 1, maxRetries: 0, timeoutMs: 1 }, { maxInFlight: 16, maxRetries: 5, timeoutMs: 60000 },
  ];
  for (const extra of extremes) {
    const hub = await openHub({ ...base, dir: tempDir(t), config: { ...ONE, ...extra }, adminToken: 'x'.repeat(128) });
    await hub.close(0);
  }
});

test('A26 a version 1 queue keeps zero, false, empty and null values and upgrades at once', T, async (t) => {
  const dir = tempDir(t);
  const item = (eventId, key, to, payload, dueAt) => ({ eventId, type: 'order', key, to, payload, dueAt });
  const queue = [
    item('z0', 'k0', 'billing', 0, 0), item('z1', 'k1', 'billing', false, 7), item('z2', 'k2', 'billing', '', START),
    item('z3', 'k3', 'billing', null, 0), item('z0', 'k0', 'crm', { n: 0 }, 1),
  ];
  fs.writeFileSync(statePath(dir), JSON.stringify({ version: 1, queue }));
  const env = await openEnv(t, { dir, config: FAN });
  const expected = queue.map((entry) => ({
    id: `${entry.eventId}:${entry.to}`, eventId: entry.eventId, type: 'order', key: entry.key, endpoint: entry.to,
    body: entry.payload, status: 'pending', attempts: 0, dueAt: entry.dueAt, reason: null, failedAt: null,
  }));
  assert.deepEqual(await env.hub.list(), expected);
  const saved = readState(dir);
  assert.equal(saved.version, 2);
  assert.deepEqual(saved.jobs.map(pickRow), expected);
  assert.deepEqual(await env.hub.audit(), []);
  assert.deepEqual(await env.hub.stats(), { accepted: 4, pending: 5, sending: 0, delivered: 0, failed: 0 });
});

test('A27 unknown versions and malformed version 1 files fail with BAD_STATE untouched', T, async (t) => {
  const good = { eventId: 'o1', type: 'order', key: 'k1', to: 'billing', payload: { a: 1 }, dueAt: 5 };
  const noDue = Object.fromEntries(Object.entries(good).filter(([name]) => name !== 'dueAt'));
  const cases = [
    { version: 3, jobs: [], nonces: [] }, { queue: [] }, { version: '1', queue: [] }, { version: 1 },
    { version: 1, queue: {} }, { version: 1, queue: [{ ...good, dueAt: -1 }] }, { version: 1, queue: [{ ...good, dueAt: '5' }] },
    { version: 1, queue: [{ ...good, dueAt: 1.5 }] }, { version: 1, queue: [noDue] }, { version: 1, queue: [{ ...good, dueAt: null }] },
    { version: 1, queue: [{ ...good, to: 'ghost' }] }, { version: 1, queue: [{ ...good, eventId: 'bad id' }] },
    { version: 1, queue: [good, good] }, [],
  ].map((value) => Buffer.from(JSON.stringify(value)));
  cases.push(Buffer.from([0x7b, 0xff, 0x7d]), Buffer.from('{"version":1,"queue":[]'));
  for (const bytes of cases) {
    const dir = tempDir(t);
    fs.writeFileSync(statePath(dir), bytes);
    await rejectsCode(openHub({ dir, secret: SECRET, config: ONE, send: async () => 200, clock: fakeClock() }), 'BAD_STATE');
    assert.deepEqual(fs.readFileSync(statePath(dir)), bytes);
  }
  const dir = tempDir(t);
  fs.writeFileSync(statePath(dir), JSON.stringify({ version: 1, queue: [] }));
  const env = await openEnv(t, { dir });
  assert.deepEqual(await env.hub.list(), []);
  assert.equal(readState(dir).version, 2);
});

test('A28 version 2 files are checked row by row and old files read with empty extensions', T, async (t) => {
  const pendingRow = {
    id: 'p1:billing', eventId: 'p1', type: 'order', key: 'k1', endpoint: 'billing', body: { a: 1 }, status: 'pending',
    attempts: 0, dueAt: START - 5, reason: null, failedAt: null,
  };
  const failedRow = {
    id: 'f1:billing', eventId: 'f1', type: 'order', key: 'k2', endpoint: 'billing', body: [1, 2], status: 'failed',
    attempts: 1, dueAt: null, reason: 'HTTP_404', failedAt: START - 10,
  };
  const without = (row, key) => Object.fromEntries(Object.entries(row).filter(([name]) => name !== key));
  const nonces = [{ nonce: 'old1', expiresAt: START + 5 }];
  const bad = [
    { jobs: [{ ...pendingRow, status: 'sending' }], nonces }, { jobs: [pendingRow, pendingRow], nonces },
    { jobs: [{ ...pendingRow, id: 'p1:crm', endpoint: 'crm' }], nonces }, { jobs: [{ ...pendingRow, id: 'p1:other' }], nonces },
    { jobs: [pendingRow] }, { nonces }, { jobs: [pendingRow], nonces: [{ nonce: 'old1' }] },
    { jobs: [pendingRow], nonces: [{ nonce: 'bad nonce', expiresAt: 1 }] }, { jobs: [pendingRow], nonces: [{ nonce: 'n', expiresAt: -1 }] },
    { jobs: [{ ...pendingRow, attempts: '0' }], nonces }, { jobs: [without(pendingRow, 'body')], nonces },
    { jobs: [without(pendingRow, 'reason')], nonces }, { jobs: [{ ...pendingRow, status: 'done' }], nonces },
  ];
  for (const value of bad) {
    const dir = tempDir(t);
    const bytes = Buffer.from(JSON.stringify({ version: 2, ...value }));
    fs.writeFileSync(statePath(dir), bytes);
    await rejectsCode(openHub({ dir, secret: SECRET, config: ONE, send: async () => 200, clock: fakeClock() }), 'BAD_STATE');
    assert.deepEqual(fs.readFileSync(statePath(dir)), bytes);
  }
  const dir = tempDir(t);
  fs.writeFileSync(statePath(dir), JSON.stringify({ version: 2, jobs: [pendingRow, failedRow], nonces }));
  const env = await openEnv(t, { dir });
  assert.deepEqual(await env.hub.list(), [pendingRow, failedRow]);
  assert.deepEqual(await env.hub.audit(), []);
  assert.deepEqual(await env.hub.dead(), { total: 1, items: [{ ...failedRow, replays: 0, quarantined: false }] });
  await rejectsCode(post(env, ev('e9', 'k9'), 'old1'), 'REPLAY');
});

// ---------------------------------------------------------------------------------------------------------------------
// A29–A32 shutdown grace and reopening
// ---------------------------------------------------------------------------------------------------------------------

test('A29 close refuses new work at once and waits for in-flight sends to settle', T, async (t) => {
  const env = await openEnv(t, { plan: () => 'hold' });
  await post(env, ev('e1', 'k1'));
  const round = env.hub.runDue();
  await waitFor(() => env.calls.length === 1, 'send');
  let closed = false;
  const closing = env.hub.close(1000).then(() => { closed = true; });
  await settleIo();
  assert.equal(closed, false);
  await rejectsCode(post(env, ev('e2', 'k2')), 'CLOSED');
  await rejectsCode(env.hub.runDue(), 'CLOSED');
  assert.equal(env.calls[0].signal.aborted, false);
  env.clock.time = START + 10;
  env.calls[0].resolve(200);
  await closing;
  assert.deepEqual(await round, ['e1:billing']);
  assert.equal((await env.hub.list())[0].status, 'delivered');
  assert.equal(readState(env.dir).jobs[0].status, 'delivered');
  assert.deepEqual((await env.hub.audit()).at(-1), { seq: 2, at: START + 10, action: 'delivered', id: 'e1:billing' });
});

test('A30 the grace deadline aborts remaining sends and restores them as pending', T, async (t) => {
  const random = counter([0]);
  const env = await openEnv(t, { plan: () => 'hold', random });
  await post(env, ev('e1', 'k1'));
  const round = env.hub.runDue();
  await waitFor(() => env.calls.length === 1, 'send');
  let closed = false;
  const closing = env.hub.close(500).then(() => { closed = true; });
  await env.clock.advance(499);
  assert.equal(closed, false);
  assert.equal(env.calls[0].signal.aborted, false);
  await env.clock.advance(1);
  await closing;
  assert.equal(env.calls[0].signal.aborted, true);
  assert.deepEqual(await round, ['e1:billing']);
  const restored = { status: 'pending', attempts: 0, dueAt: START, reason: null, failedAt: null };
  assert.deepEqual(brief((await env.hub.list())[0]), restored);
  assert.deepEqual(brief(readState(env.dir).jobs[0]), restored);
  env.calls[0].resolve(200);
  await settleIo();
  assert.deepEqual(brief((await env.hub.list())[0]), restored);
  assert.equal(random.calls, 0);
  assert.deepEqual(await actions(env), ['accepted']);
  const again = await reopen(t, env);
  assert.deepEqual(brief((await again.hub.list())[0]), restored);
});

test('A31 close validates its grace, honours only the first valid call and still allows reads', T, async (t) => {
  const env = await openEnv(t, { config: { ...ONE, timeoutMs: 60000 }, plan: () => 'hold' });
  for (const grace of [-1, 1.5, 60001, '5', null, Number.NaN]) await rejectsCode(env.hub.close(grace), 'BAD_INPUT');
  await post(env, ev('e1', 'k1'));
  const round = env.hub.runDue();
  await waitFor(() => env.calls.length === 1, 'send');
  const first = env.hub.close(5000);
  const second = env.hub.close(0);
  await settleIo();
  assert.equal(env.calls[0].signal.aborted, false);
  await env.clock.advance(4999);
  assert.equal(env.calls[0].signal.aborted, false);
  await env.clock.advance(1);
  assert.deepEqual(await Promise.all([first, second]), [undefined, undefined]);
  assert.equal(env.calls[0].signal.aborted, true);
  await round;
  assert.equal(await env.hub.close(60000), undefined);
  await rejectsCode(env.hub.runDue(), 'CLOSED');
  await rejectsCode(post(env, ev('e2', 'k2')), 'CLOSED');
  await rejectsCode(env.hub.replay({ endpoint: 'billing' }), 'CLOSED');
  assert.equal((await env.hub.list()).length, 1);
  assert.equal((await env.hub.stats()).pending, 1);
  assert.deepEqual(await env.hub.dead(), { total: 0, items: [] });
  assert.equal((await env.hub.metrics()).dead, 0);
  assert.equal((await env.hub.audit()).length, 1);
});

test('A32 a reopened hub starts fresh protection, keeps nonces and the old hub stays closed', T, async (t) => {
  const env = await openEnv(t, { config: GUARD, plan: () => 503 });
  await post(env, [ev('f1', 'k1'), ev('f2', 'k2')], 'n1');
  await env.hub.runDue();
  await post(env, ev('f3', 'k3'), 'n2');
  await env.hub.runDue();
  assert.equal((await endpointOf(env, 'billing')).state, 'open');
  const again = await reopen(t, env, { plan: () => 200 });
  assert.deepEqual((await again.hub.metrics()).endpoints, [closedEp('billing')]);
  assert.equal((await again.hub.dead()).total, 3);
  await rejectsCode(post(env, ev('x1', 'k9'), 'n9'), 'CLOSED');
  await rejectsCode(env.hub.runDue(), 'CLOSED');
  await rejectsCode(post(again, ev('x2', 'k8'), 'n1'), 'REPLAY');
  await post(again, ev('x3', 'k7'), 'n3');
  assert.deepEqual(await again.hub.runDue(), ['x3:billing']);
});

// ---------------------------------------------------------------------------------------------------------------------
// D01–D14 dead letters and replay
// ---------------------------------------------------------------------------------------------------------------------

test('D01 a permanent failure enters the dead letter queue as a full row', T, async (t) => {
  const env = await openEnv(t, { plan: () => 404 });
  await post(env, ev('e1', 'k1'));
  env.clock.time = START + 7;
  await env.hub.runDue();
  const [row] = await env.hub.list();
  assert.deepEqual(brief(row), { status: 'failed', attempts: 1, dueAt: null, reason: 'HTTP_404', failedAt: START + 7 });
  const expected = { total: 1, items: [{ ...row, replays: 0, quarantined: false }] };
  assert.deepEqual(await env.hub.dead(), expected);
  assert.deepEqual(await env.hub.dead({}), expected);
  const metrics = await env.hub.metrics();
  assert.deepEqual([metrics.dead, metrics.quarantined, metrics.stats.failed], [1, 0, 1]);
});

test('D02 only exhausted retries reach the dead letter queue', T, async (t) => {
  const env = await openEnv(t, { config: { ...ONE, maxRetries: 1 }, plan: (m) => (m.eventId === 'e1' ? 503 : 404) });
  await post(env, [ev('e1', 'k1'), ev('e2', 'k2')]);
  await env.hub.runDue();
  assert.deepEqual(ids((await env.hub.dead()).items), ['e2:billing']);
  env.clock.time = START + 50;
  assert.deepEqual(await env.hub.runDue(), ['e1:billing']);
  const dead = await env.hub.dead();
  assert.deepEqual(ids(dead.items), ['e2:billing', 'e1:billing']);
  assert.deepEqual(brief(dead.items[1]), { status: 'failed', attempts: 2, dueAt: null, reason: 'HTTP_503', failedAt: START + 50 });
});

test('D03 dead letters sort by failedAt then by ASCII delivery id', T, async (t) => {
  const env = await openEnv(t, { plan: () => 404 });
  await post(env, ev('z9', 'k0'));
  await env.hub.runDue();
  env.clock.time = START + 5;
  await post(env, [ev('b1', 'k1'), ev('B1', 'k2'), ev('a1', 'k3')]);
  await env.hub.runDue();
  await env.hub.runDue();
  const dead = await env.hub.dead();
  assert.deepEqual(ids(dead.items), ['z9:billing', 'B1:billing', 'a1:billing', 'b1:billing']);
  assert.deepEqual(dead.items.map((item) => item.failedAt), [START, START + 5, START + 5, START + 5]);
});

test('D04 dead letter filters match exactly and intersect', T, async (t) => {
  const reasons = { a: 404, b: 410, c: 503 };
  const env = await openEnv(t, { config: { ...SPLIT, maxRetries: 0 }, plan: (m) => reasons[m.eventId[0]] });
  await post(env, [ev('a1', 'k1'), ev('c1', 'k2', 'lead')]);
  await env.hub.runDue();
  env.clock.time = START + 10;
  await post(env, ev('b1', 'k3'));
  await env.hub.runDue();
  env.clock.time = START + 20;
  await post(env, ev('a2', 'k4'));
  await env.hub.runDue();
  const pick = async (filter) => {
    const result = await env.hub.dead(filter);
    return [result.total, ids(result.items)];
  };
  assert.deepEqual(await pick({ endpoint: 'billing' }), [3, ['a1:billing', 'b1:billing', 'a2:billing']]);
  assert.deepEqual(await pick({ reason: 'HTTP_404' }), [2, ['a1:billing', 'a2:billing']]);
  assert.deepEqual(await pick({ endpoint: 'billing', reason: 'HTTP_404', from: START + 1 }), [1, ['a2:billing']]);
  assert.deepEqual(await pick({ from: START, until: START + 20 }), [3, ['a1:billing', 'c1:crm', 'b1:billing']]);
  assert.deepEqual(await pick({ from: START + 10, until: START + 11 }), [1, ['b1:billing']]);
  assert.deepEqual(await pick({ id: 'c1:crm' }), [1, ['c1:crm']]);
  assert.deepEqual(await pick({ id: 'c1:crm', endpoint: 'billing' }), [0, []]);
  assert.deepEqual(await pick({ endpoint: 'ghost' }), [0, []]);
  assert.deepEqual(await pick({ reason: 'HTTP_500' }), [0, []]);
  assert.deepEqual(await pick({ quarantined: false }), [4, ['a1:billing', 'c1:crm', 'b1:billing', 'a2:billing']]);
  assert.deepEqual(await pick({ quarantined: true }), [0, []]);
  assert.deepEqual(await pick({ until: START }), [0, []]);
});

test('D05 dead letter pages use offset and limit after counting the total', T, async (t) => {
  const env = await openEnv(t, { plan: () => 404 });
  const names = Array.from({ length: 22 }, (_, n) => `p${String(n).padStart(2, '0')}`);
  await post(env, names.map((name) => ev(name, `k${name}`)));
  for (let round = 0; round < 30 && (await env.hub.stats()).failed < 22; round += 1) await env.hub.runDue();
  const page = async (filter) => {
    const result = await env.hub.dead(filter);
    return [result.total, result.items.map((item) => item.eventId)];
  };
  assert.deepEqual(await page(), [22, names.slice(0, 20)]);
  assert.deepEqual(await page({ offset: 20 }), [22, names.slice(20)]);
  assert.deepEqual(await page({ offset: 22 }), [22, []]);
  assert.deepEqual(await page({ offset: 1000 }), [22, []]);
  assert.deepEqual(await page({ limit: 50 }), [22, names]);
  assert.deepEqual(await page({ limit: 1, offset: 21 }), [22, ['p21']]);
  assert.deepEqual(await page({ limit: 5, offset: 5, endpoint: 'billing' }), [22, names.slice(5, 10)]);
});

test('D06 malformed dead letter filters fail with BAD_FILTER', T, async (t) => {
  const env = await openEnv(t);
  const bad = [
    [], null, 'x', { limit: 0 }, { limit: 51 }, { limit: 1.5 }, { limit: '1' }, { offset: -1 }, { offset: null },
    { from: 5, until: 5 }, { from: 6, until: 5 }, { from: -1 }, { until: 1.5 }, { reason: 'HTTP_600' },
    { reason: 'HTTP_099' }, { reason: 'HTTP_99' }, { reason: 'OTHER' }, { reason: 'http_404' }, { endpoint: 'bad id' },
    { endpoint: '' }, { id: 5 }, { quarantined: 'false' }, { quarantined: null }, { foo: 1 }, { endpoint: undefined, foo: 1 },
  ];
  for (const filter of bad) await rejectsCode(env.hub.dead(filter), 'BAD_FILTER');
  const fine = [
    undefined, {}, { reason: 'HTTP_100' }, { reason: 'HTTP_599' }, { reason: 'TIMEOUT' }, { reason: 'NETWORK' },
    { limit: 50 }, { limit: 1 }, { from: 0 }, { until: 1 }, { from: 0, until: 1 }, { offset: 0 }, { quarantined: true },
  ];
  for (const filter of fine) assert.deepEqual(await env.hub.dead(filter), { total: 0, items: [] });
});

test('D07 dead letters, metrics and audit are returned as copies', T, async (t) => {
  const env = await openEnv(t, { plan: () => 404 });
  await post(env, ev('e1', 'k1', 'order', { nested: { v: 1 } }));
  await env.hub.runDue();
  const filter = Object.freeze({ endpoint: 'billing' });
  const first = await env.hub.dead(filter);
  first.items[0].body.nested.v = 99;
  first.items[0].replays = 5;
  first.items.push('x');
  first.total = 0;
  const second = await env.hub.dead(filter);
  assert.deepEqual([second.total, second.items.length, second.items[0].body, second.items[0].replays], [1, 1, { nested: { v: 1 } }, 0]);
  assert.deepEqual((await env.hub.list())[0].body, { nested: { v: 1 } });
  const metrics = await env.hub.metrics();
  metrics.endpoints[0].limit = 99;
  metrics.stats.failed = 7;
  const fresh = await env.hub.metrics();
  assert.deepEqual([fresh.endpoints[0].limit, fresh.stats.failed], [2, 1]);
  const audit = await env.hub.audit();
  audit[0].id = 'changed';
  audit.pop();
  assert.deepEqual((await env.hub.audit()).map((row) => row.id), ['e1:billing', 'e1:billing']);
});

test('D08 replaying one id moves it to the queue tail as a fresh pending delivery', T, async (t) => {
  const env = await openEnv(t, { plan: () => 404 });
  await post(env, ev('e1', 'k1'));
  await env.hub.runDue();
  await post(env, ev('e2', 'k2'));
  env.clock.time = START + 30;
  assert.deepEqual(await env.hub.replay({ id: 'e1:billing' }), { queued: ['e1:billing'], skipped: [] });
  const rows = await env.hub.list();
  assert.deepEqual(ids(rows), ['e2:billing', 'e1:billing']);
  assert.deepEqual(rows[1], {
    id: 'e1:billing', eventId: 'e1', type: 'order', key: 'k1', endpoint: 'billing', body: { n: 'e1' }, status: 'pending',
    attempts: 0, dueAt: START + 30, reason: null, failedAt: null,
  });
  assert.deepEqual(await env.hub.dead(), { total: 0, items: [] });
  assert.deepEqual(await env.hub.stats(), { accepted: 2, pending: 2, sending: 0, delivered: 0, failed: 0 });
  assert.deepEqual((await env.hub.audit()).at(-1), { seq: 4, at: START + 30, action: 'replay', id: 'e1:billing' });
  assert.deepEqual(ids(readState(env.dir).jobs), ['e2:billing', 'e1:billing']);
});

test('D09 replay rejects bad filters and ids that are not dead', T, async (t) => {
  const env = await openEnv(t, { plan: (m) => (m.eventId === 'ok' ? 200 : 404) });
  await post(env, [ev('e1', 'k1'), ev('ok', 'k2')]);
  await env.hub.runDue();
  await post(env, ev('p1', 'k3'));
  for (const filter of [{ id: 'nope:billing' }, { id: 'ok:billing' }, { id: 'p1:billing' }, { id: 'e1:billing', reason: 'HTTP_500' },
    { id: 'e1:billing', endpoint: 'crm' }, { id: 'e1:billing', from: START + 1 }]) {
    await rejectsCode(env.hub.replay(filter), 'NOT_DEAD');
  }
  const bad = [undefined, null, [], {}, { limit: 3 }, { offset: 0, endpoint: 'billing' }, { quarantined: false, endpoint: 'billing' },
    { endpoint: 'billing', limit: 51 }, { endpoint: 'billing', limit: 0 }, { reason: 'HTTP_600' }, { id: 'e1:billing', x: 1 }];
  for (const filter of bad) await rejectsCode(env.hub.replay(filter), 'BAD_FILTER');
  assert.deepEqual(ids((await env.hub.dead()).items), ['e1:billing']);
  assert.equal((await env.hub.audit()).length, 5);
});

test('D10 a second replay that fails for good is quarantined, retries in between are not', T, async (t) => {
  const results = [404, 404, 503, 503];
  const env = await openEnv(t, { config: { ...ONE, maxRetries: 1 }, plan: () => results.shift() ?? 200 });
  await post(env, ev('e1', 'k1'));
  await env.hub.runDue();
  await env.hub.replay({ id: 'e1:billing' });
  await env.hub.runDue();
  let item = (await env.hub.dead()).items[0];
  assert.deepEqual([item.replays, item.quarantined], [1, false]);
  await env.hub.replay({ id: 'e1:billing' });
  await env.hub.runDue();
  assert.deepEqual(await env.hub.dead(), { total: 0, items: [] });
  assert.deepEqual(brief((await env.hub.list())[0]), { status: 'pending', attempts: 1, dueAt: START + 50, reason: 'HTTP_503', failedAt: null });
  env.clock.time = START + 50;
  await env.hub.runDue();
  item = (await env.hub.dead()).items[0];
  assert.deepEqual([item.replays, item.quarantined, item.attempts, item.reason], [2, true, 2, 'HTTP_503']);
  await rejectsCode(env.hub.replay({ id: 'e1:billing' }), 'QUARANTINED');
  assert.deepEqual(await env.hub.replay({ endpoint: 'billing' }), { queued: [], skipped: ['e1:billing'] });
  const metrics = await env.hub.metrics();
  assert.deepEqual([metrics.dead, metrics.quarantined], [1, 1]);
  assert.deepEqual(await actions(env), ['accepted', 'dead', 'replay', 'dead', 'replay', 'retry', 'quarantined']);
});

async function quarantine(env, id) {
  await env.hub.runDue();
  for (let n = 0; n < 2; n += 1) {
    await env.hub.replay({ id });
    await env.hub.runDue();
  }
}

test('D11 a batch replay skips quarantined items without filling their place', T, async (t) => {
  const env = await openEnv(t, { plan: () => 404 });
  await post(env, ev('q1', 'k0'));
  await quarantine(env, 'q1:billing');
  env.clock.time = START + 10;
  await post(env, [ev('b1', 'k1'), ev('c1', 'k2')]);
  await env.hub.runDue();
  assert.deepEqual(ids((await env.hub.dead()).items), ['q1:billing', 'b1:billing', 'c1:billing']);
  assert.deepEqual(await env.hub.replay({ endpoint: 'billing', limit: 2 }), { queued: ['b1:billing'], skipped: ['q1:billing'] });
  assert.deepEqual(ids((await env.hub.dead()).items), ['q1:billing', 'c1:billing']);
  assert.equal(ids(await env.hub.list()).at(-1), 'b1:billing');
  assert.deepEqual(await env.hub.replay({ reason: 'HTTP_404' }), { queued: ['c1:billing'], skipped: ['q1:billing'] });
});

test('D12 a batch replay without matches changes nothing and writes nothing', T, async (t) => {
  const writer = makeWriter();
  const env = await openEnv(t, { writer, plan: () => 404 });
  await post(env, ev('e1', 'k1'));
  await env.hub.runDue();
  const writes = writer.calls.length;
  const bytes = fs.readFileSync(statePath(env.dir));
  const audit = await env.hub.audit();
  for (const filter of [{ endpoint: 'billing', from: START + 1 }, { reason: 'TIMEOUT' }, { endpoint: 'ghost' }, { until: START }]) {
    assert.deepEqual(await env.hub.replay(filter), { queued: [], skipped: [] });
  }
  assert.deepEqual(await env.hub.runDue(), []);
  await env.hub.dead();
  await env.hub.metrics();
  assert.equal(writer.calls.length, writes);
  assert.deepEqual(fs.readFileSync(statePath(env.dir)), bytes);
  assert.deepEqual(await env.hub.audit(), audit);
});

test('D13 replay counts and quarantine survive a reopen', T, async (t) => {
  const env = await openEnv(t, { plan: () => 404 });
  await post(env, ev('q1', 'k0'));
  await quarantine(env, 'q1:billing');
  await post(env, ev('e1', 'k1'));
  await env.hub.runDue();
  await env.hub.replay({ id: 'e1:billing' });
  await env.hub.runDue();
  const again = await reopen(t, env, { plan: () => 404 });
  const items = (await again.hub.dead()).items.map((item) => [item.id, item.replays, item.quarantined]);
  assert.deepEqual(items, [['e1:billing', 1, false], ['q1:billing', 2, true]]);
  await rejectsCode(again.hub.replay({ id: 'q1:billing' }), 'QUARANTINED');
  await again.hub.replay({ id: 'e1:billing' });
  await again.hub.runDue();
  const last = (await again.hub.dead({ id: 'e1:billing' })).items[0];
  assert.deepEqual([last.replays, last.quarantined], [2, true]);
  assert.equal((await again.hub.metrics()).quarantined, 2);
});

test('D14 a batch replay queues in sorted order and delivered items leave the queue', T, async (t) => {
  const seen = new Set();
  const plan = (m) => {
    const first = !seen.has(m.id);
    seen.add(m.id);
    return first ? 404 : 200;
  };
  const env = await openEnv(t, { plan });
  await post(env, [ev('x1', 'k1'), ev('x2', 'k2')]);
  await env.hub.runDue();
  env.clock.time = START + 5;
  await post(env, ev('x3', 'k3'));
  await env.hub.runDue();
  await post(env, ev('x4', 'k4', 'order', { n: 'x4' }));
  seen.add('x4:billing');
  env.clock.time = START + 9;
  const replayed = ['x1:billing', 'x2:billing', 'x3:billing'];
  assert.deepEqual(await env.hub.replay({ endpoint: 'billing' }), { queued: replayed, skipped: [] });
  assert.deepEqual(ids(await env.hub.list()), ['x4:billing', ...replayed]);
  for (let round = 0; round < 6 && (await env.hub.stats()).pending > 0; round += 1) await env.hub.runDue();
  assert.deepEqual(await env.hub.dead(), { total: 0, items: [] });
  const metrics = await env.hub.metrics();
  assert.deepEqual([metrics.dead, metrics.stats.delivered, metrics.stats.failed, metrics.stats.accepted], [0, 4, 0, 4]);
  const audit = await env.hub.audit();
  assert.deepEqual(audit.filter((row) => row.action === 'replay').map((row) => [row.id, row.at]), replayed.map((id) => [id, START + 9]));
});

// ---------------------------------------------------------------------------------------------------------------------
// B01–B12 endpoint protection
// ---------------------------------------------------------------------------------------------------------------------

test('B01 every endpoint starts closed with limit 2 and a round respects the limit', T, async (t) => {
  const env = await openEnv(t, { config: SPLIT, plan: () => 'hold' });
  assert.deepEqual((await env.hub.metrics()).endpoints, [closedEp('billing'), closedEp('crm')]);
  await post(env, [ev('e1', 'k1'), ev('e2', 'k2'), ev('e3', 'k3'), ev('e4', 'k4')]);
  const round = env.hub.runDue();
  await waitFor(() => env.calls.length >= 2, 'two sends');
  await settleIo();
  assert.equal(env.calls.length, 2);
  const metrics = await env.hub.metrics();
  assert.deepEqual(metrics.endpoints, [closedEp('billing', { active: 2 }), closedEp('crm')]);
  assert.equal(metrics.stats.sending, 2);
  const [result] = await drain(env.sender, [round]);
  assert.deepEqual(result.value, ['e1:billing', 'e2:billing']);
});

test('B02 each 2xx raises the limit by one up to four', T, async (t) => {
  const env = await openEnv(t);
  await post(env, Array.from({ length: 7 }, (_, n) => ev(`e${n}`, `k${n}`)));
  assert.equal((await env.hub.runDue()).length, 2);
  assert.equal((await endpointOf(env, 'billing')).limit, 4);
  assert.equal((await env.hub.runDue()).length, 4);
  assert.equal((await env.hub.runDue()).length, 1);
  assert.deepEqual(await endpointOf(env, 'billing'), closedEp('billing', { limit: 4 }));
});

test('B03 a retryable failure halves the limit down to one and counts failures', T, async (t) => {
  const env = await openEnv(t, { config: GUARD, plan: (m) => (m.eventId.startsWith('f') ? 503 : 200) });
  const seen = [];
  const step = async (events) => {
    await post(env, events);
    await env.hub.runDue();
    const entry = await endpointOf(env, 'billing');
    seen.push([entry.state, entry.limit, entry.failures]);
  };
  await step([ev('s1', 'k1'), ev('s2', 'k2')]);
  await step(ev('f1', 'k3'));
  await step(ev('s3', 'k4'));
  await step(ev('f2', 'k5'));
  await step(ev('f3', 'k6'));
  await step(ev('s4', 'k7'));
  assert.deepEqual(seen, [
    ['closed', 4, 0], ['closed', 2, 1], ['closed', 3, 0], ['closed', 1, 1], ['closed', 1, 2], ['closed', 2, 0],
  ]);
});

test('B04 a permanent failure clears the failure count but keeps the limit', T, async (t) => {
  const env = await openEnv(t, { config: GUARD, plan: (m) => (m.eventId.startsWith('p') ? 404 : 503) });
  const run = async (event) => {
    await post(env, event);
    await env.hub.runDue();
  };
  await run(ev('f1', 'k1'));
  await run(ev('f2', 'k2'));
  await run(ev('p1', 'k3'));
  assert.deepEqual(await endpointOf(env, 'billing'), closedEp('billing', { limit: 1 }));
  await run(ev('f3', 'k4'));
  await run(ev('f4', 'k5'));
  assert.deepEqual(await endpointOf(env, 'billing'), closedEp('billing', { limit: 1, failures: 2 }));
});

test('B05 the third consecutive retryable failure opens the endpoint', T, async (t) => {
  const plans = { a: 503, b: 'throw', c: 'hold' };
  const env = await openEnv(t, { config: GUARD, plan: (m) => plans[m.eventId] });
  await post(env, ev('a', 'k1'));
  await env.hub.runDue();
  env.clock.time = START + 1;
  await post(env, ev('b', 'k2'));
  await env.hub.runDue();
  env.clock.time = START + 2;
  await post(env, ev('c', 'k3'));
  const round = env.hub.runDue();
  await waitFor(() => env.calls.length === 3, 'third send');
  assert.equal((await endpointOf(env, 'billing')).state, 'closed');
  await env.clock.advance(1000);
  await round;
  assert.deepEqual(await endpointOf(env, 'billing'), {
    endpoint: 'billing', state: 'open', limit: 1, failures: 3, retryAt: START + 2002, active: 0,
  });
  assert.deepEqual((await env.hub.dead()).items.map((item) => item.reason), ['HTTP_503', 'NETWORK', 'TIMEOUT']);
});

test('B06 an open endpoint sends nothing until retryAt and reads do not switch it', T, async (t) => {
  const random = counter([0]);
  const env = await openEnv(t, { config: GUARD, random, plan: (m) => (m.eventId.startsWith('f') ? 503 : 200) });
  const retryAt = await tripOpen(env);
  await post(env, ev('p1', 'kp'));
  assert.deepEqual(await env.hub.runDue(), []);
  env.clock.time = retryAt - 1;
  assert.deepEqual(await env.hub.runDue(), []);
  for (let n = 0; n < 3; n += 1) await env.hub.metrics();
  env.clock.time = retryAt;
  await env.hub.metrics();
  assert.deepEqual(await endpointOf(env, 'billing'), { endpoint: 'billing', state: 'open', limit: 1, failures: 3, retryAt, active: 0 });
  assert.equal((await rowById(env, 'p1:billing')).attempts, 0);
  assert.equal(random.calls, 0);
  assert.equal(env.calls.length, 3);
  assert.deepEqual(await env.hub.runDue(), ['p1:billing']);
  assert.deepEqual(await endpointOf(env, 'billing'), closedEp('billing', { limit: 1 }));
});

test('B07 half-open lets exactly one probe out until it ends', T, async (t) => {
  const env = await openEnv(t, { config: GUARD, plan: (m) => (m.eventId.startsWith('f') ? 503 : 'hold') });
  const retryAt = await tripOpen(env);
  await post(env, [ev('p1', 'kp1'), ev('p2', 'kp2')]);
  env.clock.time = retryAt;
  const probe = env.hub.runDue();
  await waitFor(() => env.calls.length === 4, 'probe');
  assert.deepEqual(await endpointOf(env, 'billing'), {
    endpoint: 'billing', state: 'half-open', limit: 1, failures: 3, retryAt, active: 1,
  });
  assert.deepEqual(await env.hub.runDue(), []);
  assert.equal(env.calls.length, 4);
  env.calls[3].resolve(200);
  assert.deepEqual(await probe, ['p1:billing']);
  assert.deepEqual(await endpointOf(env, 'billing'), closedEp('billing', { limit: 1 }));
  const next = env.hub.runDue();
  await waitFor(() => env.calls.length === 5, 'next send');
  env.calls[4].resolve(200);
  assert.deepEqual(await next, ['p2:billing']);
});

test('B08 a successful probe recovers and three failures open the endpoint again', T, async (t) => {
  const env = await openEnv(t, { config: GUARD, plan: (m) => (/^[fg]/.test(m.eventId) ? 503 : 200) });
  const retryAt = await tripOpen(env);
  await post(env, [ev('p1', 'kp1'), ev('p2', 'kp2'), ev('p3', 'kp3'), ev('p4', 'kp4')]);
  env.clock.time = retryAt;
  const sizes = [];
  for (let n = 0; n < 3; n += 1) sizes.push((await env.hub.runDue()).length);
  assert.deepEqual(sizes, [1, 1, 2]);
  assert.deepEqual(await endpointOf(env, 'billing'), closedEp('billing', { limit: 4 }));
  env.clock.time = retryAt + 50;
  await post(env, [ev('g1', 'kg1'), ev('g2', 'kg2'), ev('g3', 'kg3')]);
  assert.equal((await env.hub.runDue()).length, 3);
  assert.deepEqual(await endpointOf(env, 'billing'), {
    endpoint: 'billing', state: 'open', limit: 1, failures: 3, retryAt: retryAt + 1050, active: 0,
  });
});

test('B09 a probe answered with a permanent failure closes the endpoint and the delivery dies', T, async (t) => {
  const env = await openEnv(t, { config: GUARD, plan: (m) => (m.eventId.startsWith('f') ? 503 : 404) });
  const retryAt = await tripOpen(env);
  await post(env, ev('p1', 'kp1'));
  env.clock.time = retryAt + 3;
  assert.deepEqual(await env.hub.runDue(), ['p1:billing']);
  assert.deepEqual(await endpointOf(env, 'billing'), closedEp('billing', { limit: 1 }));
  assert.deepEqual(brief(await rowById(env, 'p1:billing')), {
    status: 'failed', attempts: 1, dueAt: null, reason: 'HTTP_404', failedAt: retryAt + 3,
  });
});

test('B10 a probe with a retryable failure reopens with a fresh cooldown', T, async (t) => {
  const env = await openEnv(t, { config: GUARD, plan: (m) => (m.eventId.startsWith('f') ? 503 : 'hold') });
  const retryAt = await tripOpen(env);
  await post(env, [ev('p1', 'kp1'), ev('p2', 'kp2')]);
  env.clock.time = retryAt;
  const probe = env.hub.runDue();
  await waitFor(() => env.calls.length === 4, 'probe');
  env.clock.time = retryAt + 7;
  env.calls[3].resolve(503);
  await probe;
  assert.deepEqual(await endpointOf(env, 'billing'), {
    endpoint: 'billing', state: 'open', limit: 1, failures: 3, retryAt: retryAt + 1007, active: 0,
  });
  assert.equal((await rowById(env, 'p1:billing')).status, 'failed');
  env.clock.time = retryAt + 1006;
  assert.deepEqual(await env.hub.runDue(), []);
  env.clock.time = retryAt + 1007;
  const next = env.hub.runDue();
  await waitFor(() => env.calls.length === 5, 'second probe');
  assert.equal(env.calls[4].message.id, 'p2:billing');
  env.calls[4].resolve(200);
  await next;
});

test('B11 a cancelled probe or a probe whose write fails falls back to the same open state', T, async (t) => {
  const writer = makeWriter();
  const env = await openEnv(t, { config: GUARD, writer, plan: (m) => (m.eventId.startsWith('f') ? 503 : 'hold') });
  const retryAt = await tripOpen(env);
  await post(env, ev('p1', 'kp1'));
  const openState = { endpoint: 'billing', state: 'open', limit: 1, failures: 3, retryAt, active: 0 };
  env.clock.time = retryAt;
  const controller = new AbortController();
  const cancelled = env.hub.runDue({ signal: controller.signal });
  await waitFor(() => env.calls.length === 4, 'probe');
  assert.equal((await endpointOf(env, 'billing')).state, 'half-open');
  controller.abort();
  await cancelled;
  assert.deepEqual(await endpointOf(env, 'billing'), openState);
  env.clock.time = retryAt + 3;
  const failing = env.hub.runDue();
  failing.catch(() => {});
  await waitFor(() => env.calls.length === 5, 'second probe');
  writer.plans.push(failWrite);
  env.calls[4].resolve(200);
  await rejectsCode(failing, 'STORAGE');
  assert.deepEqual(await endpointOf(env, 'billing'), openState);
  assert.deepEqual(brief(await rowById(env, 'p1:billing')), { status: 'pending', attempts: 0, dueAt: START, reason: null, failedAt: null });
  env.clock.time = retryAt + 4;
  const last = env.hub.runDue();
  await waitFor(() => env.calls.length === 6, 'third probe');
  env.calls[5].resolve(200);
  await last;
  assert.deepEqual(await endpointOf(env, 'billing'), closedEp('billing', { limit: 1 }));
});

test('B12 half-open waits until requests sent before opening have finished', T, async (t) => {
  const plan = (m) => (m.eventId.startsWith('s') || m.attempt > 1 ? 200 : 'hold');
  const env = await openEnv(t, { plan });
  await post(env, [ev('s1', 'k1'), ev('s2', 'k2')]);
  await env.hub.runDue();
  await post(env, ['y1', 'y2', 'y3', 'y4'].map((id) => ev(id, `k${id}`)));
  const round = env.hub.runDue();
  await waitFor(() => env.calls.length === 6, 'four sends');
  for (const id of ['y1:billing', 'y2:billing', 'y3:billing']) {
    env.sender.find(id).resolve(503);
    await waitFor(async () => (await rowById(env, id)).status === 'pending', `${id} settled`);
  }
  const retryAt = START + 1000;
  assert.deepEqual(await endpointOf(env, 'billing'), { endpoint: 'billing', state: 'open', limit: 1, failures: 3, retryAt, active: 1 });
  await post(env, ev('p1', 'kp1'));
  env.clock.time = retryAt;
  assert.deepEqual(await env.hub.runDue(), []);
  env.sender.find('y4:billing').resolve(200);
  await round;
  assert.deepEqual(await env.hub.runDue(), ['y1:billing']);
  assert.deepEqual(await endpointOf(env, 'billing'), closedEp('billing', { limit: 1 }));
});

// ---------------------------------------------------------------------------------------------------------------------
// R01–R12 routing conditions and maps
// ---------------------------------------------------------------------------------------------------------------------

const routed = (routes, endpoints = ['a', 'b', 'c', 'd', 'e', 'f']) => ({ endpoints, routes });
const item = (payload, type = 'order', id = 'e1') => ({ id, type, key: 'k1', payload });

const configDirs = new WeakMap();

async function rejectsConfig(t, config) {
  if (!configDirs.has(t)) configDirs.set(t, tempDir(t));
  const options = { dir: configDirs.get(t), secret: SECRET, config, send: async () => 200, clock: fakeClock() };
  await rejectsCode(openHub(options), 'CONFIG');
}

test('R01 the root path and the wildcard type', T, async (t) => {
  const config = routed([
    { type: '*', to: 'a', map: { whole: '$' } }, { type: 'order', to: 'b' }, { type: '*', to: 'c', when: { path: '$', op: 'exists' } },
  ]);
  const env = await openEnv(t, { config });
  assert.deepEqual(await env.hub.preview(item({ x: 1 })), [
    { endpoint: 'a', body: { whole: { x: 1 } } }, { endpoint: 'b', body: { x: 1 } }, { endpoint: 'c', body: { x: 1 } },
  ]);
  assert.deepEqual(await env.hub.preview(item(null, 'other')), [{ endpoint: 'a', body: { whole: null } }, { endpoint: 'c', body: null }]);
  assert.deepEqual(await env.hub.preview(item([1, '2'], 'other')), [
    { endpoint: 'a', body: { whole: [1, '2'] } }, { endpoint: 'c', body: [1, '2'] },
  ]);
});

test('R02 dotted names and indexes walk several levels', T, async (t) => {
  const map = {
    second: '$.order.items[1].sku', first: '$.order.items[0]', v: '$.order.meta.deep.v', miss: '$.order.items[5].sku',
    top: '$.order.meta',
  };
  const env = await openEnv(t, { config: routed([{ type: 'order', to: 'a', map }]) });
  const payload = { order: { items: [{ sku: 'A', q: 1 }, { sku: 'B' }], meta: { deep: { v: 0 } } } };
  assert.deepEqual(await env.hub.preview(item(payload)), [{
    endpoint: 'a', body: { second: 'B', first: { sku: 'A', q: 1 }, v: 0, miss: null, top: { deep: { v: 0 } } },
  }]);
  assert.deepEqual((await env.hub.preview(item({ order: { items: [{ sku: 'A' }] } })))[0].body, {
    second: null, first: { sku: 'A' }, v: null, miss: null, top: null,
  });
});

test('R03 stars expand arrays in order and keep duplicates', T, async (t) => {
  const map = {
    tags: '$.lines[*].tags[*]', all: '$.lines[*]', firstTags: '$.lines[0].tags[*]', objStar: '$.meta[*]', grid: '$.grid[*][*]',
  };
  const env = await openEnv(t, { config: routed([{ type: 'order', to: 'a', map }]) });
  const lines = [{ tags: ['x', 'y'] }, { tags: [] }, { tags: ['x'] }, { no: 1 }, 7];
  const payload = { lines, meta: { a: 1 }, grid: [[1, 2], [3], [], [1]] };
  assert.deepEqual((await env.hub.preview(item(payload)))[0].body, {
    tags: ['x', 'y', 'x'], all: lines, firstTags: ['x', 'y'], objStar: [], grid: [1, 2, 3, 1],
  });
});

test('R04 exists counts null and eq needs the same type and value', T, async (t) => {
  const config = routed([
    { type: 'order', to: 'a', when: { path: '$.flag', op: 'exists' } },
    { type: 'order', to: 'b', when: { path: '$.n', op: 'eq', value: 1 } },
    { type: 'order', to: 'c', when: { path: '$.list[*]', op: 'eq', value: true } },
    { type: 'order', to: 'd', when: { path: '$.missing', op: 'exists' } },
    { type: 'order', to: 'e', when: { path: '$.z', op: 'eq', value: null } },
    { type: 'order', to: 'f', when: { path: '$.s', op: 'eq', value: '1' } },
  ]);
  const env = await openEnv(t, { config });
  const targets = async (payload) => (await env.hub.preview(item(payload))).map((entry) => entry.endpoint);
  assert.deepEqual(await targets({ flag: null, n: 1, list: [false, true], z: null, s: '1' }), ['a', 'b', 'c', 'e', 'f']);
  assert.deepEqual(await targets({ n: '1', list: ['true', 1], s: 1, z: 0 }), []);
  assert.deepEqual(await targets({ flag: 0, n: 1.0, list: [], z: [null] }), ['a', 'b']);
});

test('R05 missing values become null and empty star results become empty arrays', T, async (t) => {
  const config = routed([
    { type: 'order', to: 'a', map: { one: '$.a.b', many: '$.list[*].v', emptyStar: '$.empty[*]', arr: '$.empty', idx: '$.list[9]', deep: '$.nope[*].x' } },
    { type: 'order', to: 'b', map: { first: '$[0]', name: '$.a' } },
  ]);
  const env = await openEnv(t, { config });
  const payload = { list: [{ v: 0 }, { w: 1 }, { v: false }, { v: null }], empty: [] };
  assert.deepEqual(await env.hub.preview(item(payload)), [
    { endpoint: 'a', body: { one: null, many: [0, false, null], emptyStar: [], arr: [], idx: null, deep: [] } },
    { endpoint: 'b', body: { first: null, name: null } },
  ]);
  assert.deepEqual((await env.hub.preview(item([5])))[1].body, { first: 5, name: null });
});

test('R06 each endpoint takes only its first matching rule, in rule order', T, async (t) => {
  const config = routed([
    { type: 'order', to: 'a', when: { path: '$.vip', op: 'eq', value: true }, map: { tier: '$.vip' } },
    { type: 'order', to: 'b' }, { type: 'order', to: 'a', map: { plain: '$.id' } }, { type: '*', to: 'b', map: { x: '$' } },
  ]);
  const env = await openEnv(t, { config });
  assert.deepEqual(await env.hub.preview(item({ vip: true, id: '1' })), [
    { endpoint: 'a', body: { tier: true } }, { endpoint: 'b', body: { vip: true, id: '1' } },
  ]);
  assert.deepEqual(await env.hub.preview(item({ vip: false, id: '1' })), [
    { endpoint: 'b', body: { vip: false, id: '1' } }, { endpoint: 'a', body: { plain: '1' } },
  ]);
});

test('R07 bodies from different rules are independent copies', T, async (t) => {
  const config = routed([
    { type: 'order', to: 'a', map: { o: '$.obj' } }, { type: 'order', to: 'b', map: { o: '$.obj', list: '$.obj.list[*]' } },
    { type: 'order', to: 'c' },
  ]);
  const env = await openEnv(t, { config, plan: (m) => {
    m.body.touched = true;
    return 200;
  } });
  const event = item({ obj: { v: 1, list: [{ w: 1 }] } });
  const before = structuredClone(event);
  const out = await env.hub.preview(event);
  assert.deepEqual(event, before);
  out[0].body.o.v = 9;
  out[0].body.o.list[0].w = 9;
  assert.deepEqual(out[1].body, { o: { v: 1, list: [{ w: 1 }] }, list: [{ w: 1 }] });
  assert.deepEqual(out[2].body, { obj: { v: 1, list: [{ w: 1 }] } });
  await post(env, event);
  event.payload.obj.v = 5;
  const rows = await env.hub.list();
  rows[0].body.o.v = 7;
  await env.hub.runDue();
  assert.deepEqual((await env.hub.list()).map((row) => row.body), [
    { o: { v: 1, list: [{ w: 1 }] } }, { o: { v: 1, list: [{ w: 1 }] }, list: [{ w: 1 }] }, { obj: { v: 1, list: [{ w: 1 }] } },
  ]);
});

test('R08 preview validates like accept and has no side effects', T, async (t) => {
  const writer = makeWriter();
  const env = await openEnv(t, { writer });
  const event = ev('e1', 'k1');
  assert.deepEqual(await env.hub.preview(event), [{ endpoint: 'billing', body: { n: 'e1' } }]);
  assert.deepEqual(await env.hub.preview(ev('e2', 'k2', 'nope')), []);
  const bad = [[event], { ...event, extra: 1 }, { ...event, id: 'bad id' }, { ...event, key: 5 }, { ...event, payload: { x: Number.NaN } },
    { ...event, payload: [Infinity] }, null, 'x'];
  for (const value of bad) await rejectsCode(env.hub.preview(value), 'BAD_INPUT');
  assert.equal(writer.calls.length, 0);
  assert.equal(fs.existsSync(statePath(env.dir)), false);
  assert.deepEqual(await env.hub.list(), []);
  assert.deepEqual(await env.hub.audit(), []);
  assert.deepEqual(await env.hub.stats(), { accepted: 0, pending: 0, sending: 0, delivered: 0, failed: 0 });
  assert.equal(env.calls.length, 0);
  assert.deepEqual(await post(env, event), { accepted: ['e1'], queued: 1 });
});

test('R09 a path may have 16 steps but not 17', T, async (t) => {
  let nested = 'deep';
  for (let n = 0; n < 16; n += 1) nested = { a: nested };
  const map = { v: `$${'.a'.repeat(16)}`, w: `$${'[0]'.repeat(16)}`, s: `$${'[*]'.repeat(16)}` };
  const env = await openEnv(t, { config: routed([{ type: 'order', to: 'a', map }]) });
  assert.deepEqual((await env.hub.preview(item(nested)))[0].body, { v: 'deep', w: null, s: [] });
  const tooLong = [`$${'.a'.repeat(17)}`, `$${'[0]'.repeat(17)}`, `$${'[*]'.repeat(17)}`, `$${'.a'.repeat(9)}${'[0]'.repeat(8)}`];
  for (const pathText of tooLong) {
    await rejectsConfig(t, routed([{ type: 'order', to: 'a', map: { v: pathText } }]));
    await rejectsConfig(t, routed([{ type: 'order', to: 'a', when: { path: pathText, op: 'exists' } }]));
  }
});

test('R10 prototype names are refused and dots read own fields of plain objects only', T, async (t) => {
  const badMaps = [JSON.parse('{"__proto__":"$"}'), { constructor: '$' }, { prototype: '$' }];
  for (const name of ['__proto__', 'constructor', 'prototype']) {
    badMaps.push({ v: `$.${name}` }, { v: `$.a.${name}` }, { v: `$.a[0].${name}` });
  }
  for (const map of badMaps) await rejectsConfig(t, routed([{ type: 'never', to: 'a', map }]));
  await rejectsConfig(t, routed([{ type: 'never', to: 'a', when: { path: '$.constructor', op: 'exists' } }]));
  const map = { t: '$.toString', h: '$.hasOwnProperty', len: '$.list.length', z: '$.obj[0]' };
  const env = await openEnv(t, { config: routed([{ type: 'order', to: 'a', map }]) });
  assert.deepEqual((await env.hub.preview(item({ list: [1], obj: { 0: 'zero' } })))[0].body, { t: null, h: null, len: null, z: null });
});

test('R11 every rule is validated strictly even when it never matches', T, async (t) => {
  const badPaths = ['', 'a', '$.', '$..a', '$.1a', '$.a-b', '$[01]', '$[65536]', '$[-1]', '$[1.5]', "$['a']", '$["a"]', '$[*',
    '$.a[*]x', '$ .a', ' $.a', '$.a ', '$[ 0]', '$.*', '$*', '$.a.', 5, null];
  const bad = badPaths.flatMap((value) => [{ map: { v: value } }, { when: { path: value, op: 'exists' } }]);
  bad.push(
    { when: { path: '$.a', op: 'gt', value: 1 } }, { when: { path: '$.a', op: 'eq' } }, { when: { path: '$.a', op: 'exists', value: 1 } },
    { when: { path: '$.a', op: 'eq', value: {} } }, { when: { path: '$.a', op: 'eq', value: [1] } },
    { when: { path: '$.a', op: 'eq', value: Infinity } }, { when: { path: '$.a', op: 'eq', value: Number.NaN } }, { when: [] },
    { when: null }, { when: { path: '$.a' } }, { when: { path: '$.a', op: 'exists', x: 1 } }, { map: {} }, { map: [] },
    { map: null }, { map: { '1x': '$' } }, { map: { 'a-b': '$' } }, { map: { a: 5 } }, { extra: 1 },
  );
  for (const extra of bad) await rejectsConfig(t, routed([{ type: 'order', to: 'a' }, { type: 'never', to: 'b', ...extra }]));
  const config = routed([{ type: 'order', to: 'a', when: { path: '$[65535]', op: 'exists' } }, { type: 'never', to: 'b', map: { a_9: '$[0].a_b9' } }]);
  const env = await openEnv(t, { config });
  assert.deepEqual(await env.hub.preview(item([1])), []);
});

test('R12 accept stores exactly the bodies preview returns and refuses unroutable batches', T, async (t) => {
  const config = routed([
    { type: 'order', to: 'a', when: { path: '$.ok', op: 'eq', value: true }, map: { id: '$.ref' } },
    { type: 'order', to: 'b', when: { path: '$.copy', op: 'exists' } },
  ]);
  const env = await openEnv(t, { config });
  const events = [item({ ok: true, ref: 'R1' }, 'order', 'e1'), item({ ok: true, copy: 1, ref: 'R2' }, 'order', 'e2')];
  assert.deepEqual(await post(env, events), { accepted: ['e1', 'e2'], queued: 3 });
  const previews = [...await env.hub.preview(events[0]), ...await env.hub.preview(events[1])];
  assert.deepEqual((await env.hub.list()).map((row) => ({ endpoint: row.endpoint, body: row.body })), previews);
  assert.deepEqual(ids(await env.hub.list()), ['e1:a', 'e2:a', 'e2:b']);
  await rejectsCode(post(env, item({ ok: false }, 'order', 'e3'), 'nr1'), 'NO_ROUTE');
  await rejectsCode(post(env, [item({ ok: true }, 'order', 'e4'), item({}, 'order', 'e5')], 'nr2'), 'NO_ROUTE');
  assert.equal((await env.hub.list()).length, 3);
  assert.deepEqual(await post(env, item({ ok: true }, 'order', 'e4'), 'nr2'), { accepted: ['e4'], queued: 1 });
});

// ---------------------------------------------------------------------------------------------------------------------
// M01–M14 admin HTTP, metrics, audit and CLI
// ---------------------------------------------------------------------------------------------------------------------

test('M01 admin paths need exactly one Bearer token header', T, async (t) => {
  const env = await openEnv(t);
  const srv = await listen(t, env.hub);
  const denied = [{}, { authorization: 'Bearer wrong' }, { authorization: `bearer ${TOKEN}` }, { authorization: `Bearer  ${TOKEN}` },
    { authorization: TOKEN }, { authorization: `Basic ${TOKEN}` }, { authorization: [`Bearer ${TOKEN}`, `Bearer ${TOKEN}`] }];
  for (const headers of denied) {
    for (const [method, target] of [['GET', '/metrics'], ['GET', '/admin/audit'], ['GET', '/admin/dlq'], ['POST', '/admin/replay']]) {
      // A GET takes no body: Node's own parser may answer one without a length before the server does.
      assertError(await request(srv.port, method, target, { headers, ...(method === 'POST' && { body: '{"endpoint":"billing"}' }) }), 401, 'AUTH');
    }
  }
  for (const target of ['/metrics', '/admin/audit', '/admin/dlq']) {
    const res = await request(srv.port, 'GET', target, { headers: { AUTHORIZATION: `Bearer ${TOKEN}` } });
    assert.equal(res.status, 200);
    assert.match(res.type, /^application\/json/);
  }
  assert.equal((await request(srv.port, 'GET', '/stats')).status, 200);
  const bare = await openEnv(t, { adminToken: null });
  const bareSrv = await listen(t, bare.hub);
  for (const authorization of ['Bearer anything', 'Bearer ', `Bearer ${TOKEN}`]) {
    assertError(await request(bareSrv.port, 'GET', '/metrics', { headers: { authorization } }), 401, 'AUTH');
  }
});

test('M02 path, auth, method, query and body are checked in that order', T, async (t) => {
  const env = await openEnv(t);
  const srv = await listen(t, env.hub);
  for (const target of ['/nope', '/admin', '/metrics/', '/Metrics', '/admin/dlq/x']) {
    assertError(await request(srv.port, 'GET', target), 404, 'NOT_FOUND');
  }
  assertError(await request(srv.port, 'POST', '/metrics'), 401, 'AUTH');
  assertError(await request(srv.port, 'GET', '/metrics?x=1'), 401, 'AUTH');
  assertError(await admin(srv, 'POST', '/metrics'), 405, 'METHOD');
  assertError(await admin(srv, 'GET', '/admin/replay'), 405, 'METHOD');
  assertError(await admin(srv, 'GET', '/admin/replay?x=1'), 405, 'METHOD');
  assertError(await admin(srv, 'DELETE', '/admin/dlq'), 405, 'METHOD');
  assertError(await admin(srv, 'GET', '/metrics?x=1'), 400, 'BAD_FILTER');
  assertError(await admin(srv, 'GET', '/admin/audit?limit=1'), 400, 'BAD_FILTER');
  assertError(await admin(srv, 'POST', '/admin/replay?id=e1:billing', '{"id":"e1:billing"}'), 400, 'BAD_FILTER');
  assertError(await admin(srv, 'POST', '/admin/replay', '{"id":'), 400, 'BAD_JSON');
  assertError(await request(srv.port, 'GET', '/events'), 405, 'METHOD');
  assertError(await request(srv.port, 'POST', '/stats'), 405, 'METHOD');
});

test('M03 the dead letter query is URL-decoded into the same filter', T, async (t) => {
  const reasons = { a: 404, c: 503 };
  const env = await openEnv(t, { config: { ...SPLIT, maxRetries: 0 }, plan: (m) => reasons[m.eventId[0]] });
  const srv = await listen(t, env.hub);
  await post(env, [ev('a1', 'k1'), ev('c1', 'k2', 'lead')]);
  await env.hub.runDue();
  env.clock.time = START + 10;
  await post(env, ev('a2', 'k3'));
  await env.hub.runDue();
  const all = await admin(srv, 'GET', '/admin/dlq');
  assert.deepEqual(all.body, await env.hub.dead());
  assert.equal(all.body.total, 3);
  const query = `?endpoint=billing&reason=HTTP%5F404&limit=1&offset=1&quarantined=false&from=0&until=${START + 11}`;
  const filtered = await admin(srv, 'GET', `/admin/dlq${query}`);
  assert.equal(filtered.status, 200);
  assert.deepEqual([filtered.body.total, ids(filtered.body.items)], [2, ['a2:billing']]);
  const filter = { endpoint: 'billing', reason: 'HTTP_404', limit: 1, offset: 1, quarantined: false, from: 0, until: START + 11 };
  assert.deepEqual(filtered.body, await env.hub.dead(filter));
  assert.deepEqual(ids((await admin(srv, 'GET', '/admin/dlq?id=c1%3Acrm')).body.items), ['c1:crm']);
  assert.deepEqual((await admin(srv, 'GET', '/admin/dlq?endpoint=ghost')).body, { total: 0, items: [] });
});

test('M04 malformed dead letter queries fail with BAD_FILTER', T, async (t) => {
  const env = await openEnv(t);
  const srv = await listen(t, env.hub);
  const bad = ['limit=01', 'limit=%2B1', 'limit=1.0', 'limit=', 'limit=0', 'offset=-1', 'quarantined=1', 'quarantined=TRUE',
    'limit=1&limit=2', 'foo=1', 'from=5&until=5', 'reason=http_404', 'endpoint=a%20b', 'endpoint=a+b', 'from=1e3'];
  for (const query of bad) assertError(await admin(srv, 'GET', `/admin/dlq?${query}`), 400, 'BAD_FILTER');
  for (const query of ['offset=0', 'limit=50', 'quarantined=true', 'from=0&until=1']) {
    assert.deepEqual((await admin(srv, 'GET', `/admin/dlq?${query}`)).body, { total: 0, items: [] });
  }
});

test('M05 POST /admin/replay reads a UTF-8 JSON object with the intake limits', T, async (t) => {
  const env = await openEnv(t, { plan: () => 404 });
  const srv = await listen(t, env.hub);
  await post(env, [ev('e1', 'k1'), ev('e2', 'k2')]);
  await env.hub.runDue();
  const ok = await admin(srv, 'POST', '/admin/replay', '{"id":"nope:billing","id":"e1:billing"}');
  assert.equal(ok.status, 200);
  assert.match(ok.type, /^application\/json/);
  assert.deepEqual(ok.body, { queued: ['e1:billing'], skipped: [] });
  assert.equal(ids(await env.hub.list()).at(-1), 'e1:billing');
  const target = Buffer.from('{"id":"e2:billing"}');
  assertError(await admin(srv, 'POST', '/admin/replay', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), target])), 400, 'BAD_JSON');
  const invalid = Buffer.concat([Buffer.from('{"id":"e2:billing","x":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  assertError(await admin(srv, 'POST', '/admin/replay', invalid), 400, 'BAD_JSON');
  assertError(await admin(srv, 'POST', '/admin/replay', '{"id":'), 400, 'BAD_JSON');
  const big = JSON.stringify({ id: 'e2:billing', pad: 'a'.repeat(65537) });
  assertError(await admin(srv, 'POST', '/admin/replay', big), 413, 'TOO_LARGE');
  for (const body of ['[]', 'null', '"e2:billing"']) assert.equal((await admin(srv, 'POST', '/admin/replay', body)).status, 400);
  assert.deepEqual(ids((await env.hub.dead()).items), ['e2:billing']);
});

test('M06 replay errors map to their HTTP statuses and CLOSED wins over the body', T, async (t) => {
  const writer = makeWriter();
  const env = await openEnv(t, { writer, plan: () => 404 });
  const srv = await listen(t, env.hub);
  await post(env, [ev('e1', 'k1'), ev('q1', 'k2')]);
  await quarantine(env, 'q1:billing');
  assertError(await admin(srv, 'POST', '/admin/replay', '{"id":"nope:billing"}'), 404, 'NOT_DEAD');
  assertError(await admin(srv, 'POST', '/admin/replay', '{"id":"q1:billing"}'), 409, 'QUARANTINED');
  assertError(await admin(srv, 'POST', '/admin/replay', '{}'), 400, 'BAD_FILTER');
  assertError(await admin(srv, 'POST', '/admin/replay', '{"offset":0,"endpoint":"billing"}'), 400, 'BAD_FILTER');
  writer.plans.push(failWrite);
  assertError(await admin(srv, 'POST', '/admin/replay', '{"id":"e1:billing"}'), 500, 'STORAGE');
  await env.hub.close();
  assertError(await admin(srv, 'POST', '/admin/replay', '{broken'), 503, 'CLOSED');
  assertError(await admin(srv, 'POST', '/admin/replay', '{"id":"e1:billing"}'), 503, 'CLOSED');
  const raw = rawOf(ev('e9', 'k9'));
  assertError(await postEvents(srv, raw, headersFor(raw, START, 'late')), 503, 'CLOSED');
  assert.equal((await admin(srv, 'GET', '/metrics')).status, 200);
  assert.equal((await admin(srv, 'GET', '/admin/dlq')).body.total, 2);
});

test('M07 metrics report stats, dead counts and endpoint state together', T, async (t) => {
  const plans = { e1: 200, e2: 404, l1: 'hold' };
  const env = await openEnv(t, { config: SPLIT, plan: (m) => plans[m.eventId] });
  const srv = await listen(t, env.hub);
  await post(env, [ev('e1', 'k1'), ev('e2', 'k2'), ev('l1', 'k3', 'lead')]);
  const round = env.hub.runDue();
  await waitFor(async () => (await env.hub.audit()).length === 5, 'two settlements');
  const expected = {
    stats: { accepted: 3, pending: 0, sending: 1, delivered: 1, failed: 1 }, dead: 1, quarantined: 0,
    endpoints: [closedEp('billing', { limit: 3 }), closedEp('crm', { active: 1 })],
  };
  assert.deepEqual(await env.hub.metrics(), expected);
  const res = await admin(srv, 'GET', '/metrics');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, expected);
  env.sender.find('l1:crm').resolve(200);
  await round;
  await env.hub.replay({ id: 'e2:billing' });
  const after = await env.hub.metrics();
  assert.deepEqual([after.stats, after.dead], [{ accepted: 3, pending: 1, sending: 0, delivered: 2, failed: 0 }, 0]);
  assert.deepEqual(after.stats, await env.hub.stats());
});

test('M08 audit rows follow commit order with continuous sequence numbers', T, async (t) => {
  const env = await openEnv(t, { config: { ...FAN, maxRetries: 1 }, plan: () => 'hold' });
  const srv = await listen(t, env.hub);
  await post(env, [ev('e1', 'k1'), ev('e2', 'k2')]);
  const round = env.hub.runDue();
  await waitFor(() => env.calls.length === 4, 'four sends');
  const answers = [['e2:crm', 200], ['e1:billing', 404], ['e1:crm', 503], ['e2:billing', 503]];
  for (const [index, [id, status]] of answers.entries()) {
    env.clock.time = START + 10 * (index + 1);
    env.sender.find(id).resolve(status);
    await waitFor(async () => (await env.hub.audit()).length === 5 + index, `${id} settled`);
  }
  await round;
  env.clock.time = START + 50;
  await env.hub.replay({ id: 'e1:billing' });
  const expected = [
    [START, 'accepted', 'e1:billing'], [START, 'accepted', 'e1:crm'], [START, 'accepted', 'e2:billing'], [START, 'accepted', 'e2:crm'],
    [START + 10, 'delivered', 'e2:crm'], [START + 20, 'dead', 'e1:billing'], [START + 30, 'retry', 'e1:crm'],
    [START + 40, 'retry', 'e2:billing'], [START + 50, 'replay', 'e1:billing'],
  ].map(([at, action, id], index) => ({ seq: index + 1, at, action, id }));
  assert.deepEqual(await env.hub.audit(), expected);
  const res = await admin(srv, 'GET', '/admin/audit');
  assert.deepEqual([res.status, res.body], [200, expected]);
});

test('M09 rejected, cancelled and rolled back work leaves no audit rows or gaps', T, async (t) => {
  const writer = makeWriter();
  const env = await openEnv(t, { writer, plan: () => 'hold' });
  await post(env, ev('e1', 'k1'), 'n1');
  await rejectsCode(post(env, ev('e2', 'k2'), 'n1'), 'REPLAY');
  await rejectsCode(post(env, ev('e1', 'k1'), 'n2'), 'DUPLICATE');
  await rejectsCode(post(env, ev('e3', 'k3', 'nope'), 'n3'), 'NO_ROUTE');
  const raw = rawOf(ev('e4', 'k4'));
  await rejectsCode(env.hub.accept(raw, { ...headersFor(raw, START, 'n4'), 'x-signature': `v1=${'1'.repeat(64)}` }), 'AUTH');
  const broken = Buffer.from('[');
  await rejectsCode(env.hub.accept(broken, headersFor(broken, START, 'n5')), 'BAD_JSON');
  writer.plans.push(failWrite);
  await rejectsCode(post(env, ev('e5', 'k5'), 'n6'), 'STORAGE');
  await post(env, ev('e6', 'k6'), 'n7');
  const controller = new AbortController();
  const round = env.hub.runDue({ signal: controller.signal });
  await waitFor(() => env.calls.length === 2, 'two sends');
  controller.abort();
  await round;
  await env.hub.preview(ev('e7', 'k7'));
  await env.hub.dead();
  await env.hub.metrics();
  assert.deepEqual(await env.hub.audit(), [
    { seq: 1, at: START, action: 'accepted', id: 'e1:billing' }, { seq: 2, at: START, action: 'accepted', id: 'e6:billing' },
  ]);
});

test('M10 metrics, audit and errors carry no secrets, payloads or external error text', T, async (t) => {
  const writer = makeWriter();
  const env = await openEnv(t, { writer, config: GUARD, plan: () => 'throw' });
  const srv = await listen(t, env.hub);
  const marked = ev('e1', 'k1', 'order', { card: MARK });
  await post(env, marked);
  await env.hub.runDue();
  const errors = [];
  const capture = async (promise) => {
    try {
      await promise;
    } catch (error) {
      errors.push(error);
    }
  };
  const raw = rawOf(ev('e2', 'k2', 'order', { card: MARK }));
  const signature = headersFor(raw, START, 'n-bad');
  await capture(env.hub.accept(raw, { ...signature, 'x-signature': `v1=${'2'.repeat(64)}` }));
  const broken = Buffer.from(`{"card":"${MARK}"`);
  await capture(env.hub.accept(broken, headersFor(broken, START, 'n-json')));
  writer.plans.push(failWrite);
  await capture(post(env, ev('e3', 'k3', 'order', { card: MARK })));
  await capture(env.hub.dead({ reason: MARK }));
  await capture(env.hub.preview({ ...marked, extra: MARK }));
  assert.equal(errors.length, 5);
  const texts = errors.map((error) => `${error.code}|${error.message}|${JSON.stringify(error)}`);
  texts.push(JSON.stringify(await env.hub.metrics()), JSON.stringify(await env.hub.audit()));
  texts.push((await request(srv.port, 'GET', '/metrics', { headers: { authorization: `Bearer ${SECRET}` } })).text);
  texts.push((await postEvents(srv, broken, headersFor(broken, START, 'n-http'))).text);
  texts.push((await admin(srv, 'GET', `/admin/dlq?reason=${MARK}`)).text);
  texts.push(JSON.stringify((await env.hub.dead()).items.map((entry) => entry.reason)));
  for (const text of texts) {
    for (const secret of [SECRET, TOKEN, MARK, LEAK, signature['x-signature'].slice(3)]) {
      assert.equal(text.includes(secret), false, `${secret} leaked in ${text}`);
    }
  }
  assert.equal((await env.hub.dead()).items[0].reason, 'NETWORK');
});

test('M11 diagnose prints the metrics as one JSON line using the token', T, async (t) => {
  const env = await openEnv(t, { config: SPLIT });
  await post(env, ev('e1', 'k1'));
  const srv = await listen(t, env.hub);
  const result = await cli(['diagnose'], { baseUrl: srv.base, token: TOKEN });
  assert.equal(result.code, 0);
  assert.match(result.out, /^[^\n]+\n$/);
  assert.deepEqual(JSON.parse(result.out), await env.hub.metrics());
  assert.equal(result.err, '');
  const stats = await cli(['stats'], { baseUrl: srv.base, token: TOKEN });
  assert.deepEqual([stats.code, JSON.parse(stats.out)], [0, await env.hub.stats()]);
});

test('M12 diagnose --endpoint keeps only that endpoint and leaves the rest unchanged', T, async (t) => {
  const env = await openEnv(t, { config: SPLIT });
  await post(env, ev('e1', 'k1'));
  const srv = await listen(t, env.hub);
  const metrics = await env.hub.metrics();
  const crm = await cli(['diagnose', '--endpoint', 'crm'], { baseUrl: srv.base, token: TOKEN });
  assert.equal(crm.code, 0);
  assert.match(crm.out, /^[^\n]+\n$/);
  assert.deepEqual(JSON.parse(crm.out), { ...metrics, endpoints: [closedEp('crm')] });
  const ghost = await cli(['diagnose', '--endpoint', 'ghost'], { baseUrl: srv.base, token: TOKEN });
  assert.deepEqual([ghost.code, JSON.parse(ghost.out), ghost.err], [0, { ...metrics, endpoints: [] }, '']);
});

test('M13 the CLI exits 2 on usage errors without a request and 1 on HTTP or network errors', T, async (t) => {
  const env = await openEnv(t);
  const srv = await listen(t, env.hub);
  const usage = [['diagnose', '--endpoint'], ['diagnose', '--endpoint', 'bad id'], ['diagnose', '--endpoint', 'a', '--endpoint', 'b'],
    ['diagnose', '--other', 'a'], ['diagnose', 'extra'], ['Diagnose'], ['stats', '--endpoint', 'a'], ['diagnose', '--endpoint', '']];
  for (const argv of usage) {
    assert.deepEqual(await cli(argv, { baseUrl: srv.base, token: TOKEN }), { code: 2, out: '', err: 'USAGE\n' });
  }
  assert.equal(srv.requests(), 0);
  assert.deepEqual(await cli(['diagnose'], { baseUrl: srv.base }), { code: 1, out: '', err: 'AUTH\n' });
  assert.deepEqual(await cli(['diagnose'], { baseUrl: srv.base, token: 'wrong' }), { code: 1, out: '', err: 'AUTH\n' });
  const port = await closedPort();
  assert.deepEqual(await cli(['diagnose'], { baseUrl: `http://127.0.0.1:${port}`, token: TOKEN }), { code: 1, out: '', err: 'NETWORK\n' });
});

test('M14 the real bin entry runs diagnose from RELAY_URL and RELAY_TOKEN', { timeout: 30000 }, async (t) => {
  const env = await openEnv(t, { config: SPLIT });
  await post(env, ev('e1', 'k1'));
  const srv = await listen(t, env.hub);
  const ok = await runBin(['diagnose', '--endpoint', 'billing'], { RELAY_URL: srv.base, RELAY_TOKEN: TOKEN });
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /^[^\n]+\n$/);
  const metrics = await env.hub.metrics();
  assert.deepEqual(JSON.parse(ok.out), { ...metrics, endpoints: metrics.endpoints.filter((entry) => entry.endpoint === 'billing') });
  assert.equal(ok.err, '');
  assert.deepEqual(await runBin(['diagnose'], { RELAY_URL: srv.base }), { code: 1, out: '', err: 'AUTH\n' });
  assert.deepEqual(await runBin(['nope'], { RELAY_URL: srv.base, RELAY_TOKEN: TOKEN }), { code: 2, out: '', err: 'USAGE\n' });
});

// ---------------------------------------------------------------------------------------------------------------------
// C01–C12 concurrency and shutdown pressure
// ---------------------------------------------------------------------------------------------------------------------

test('C01 sixteen concurrent accepts with one nonce let only the first in', T, async (t) => {
  const env = await openEnv(t);
  const results = await Promise.allSettled(Array.from({ length: 16 }, (_, n) => post(env, ev(`e${n}`, `k${n}`), 'same')));
  assert.deepEqual(results[0], { status: 'fulfilled', value: { accepted: ['e0'], queued: 1 } });
  for (const result of results.slice(1)) {
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason.code, 'REPLAY');
  }
  assert.deepEqual(ids(await env.hub.list()), ['e0:billing']);
});

test('C02 thirty-two overlapping batches commit in arrival order and roll back whole', T, async (t) => {
  const env = await openEnv(t);
  const batches = Array.from({ length: 32 }, (_, n) => [ev(`x${n}`, `k${n}`), ev(`x${(n + 1) % 32}`, `k${(n + 1) % 32}`)]);
  const results = await Promise.allSettled(batches.map((batch, n) => post(env, batch, `c2-n${n}`)));
  results.forEach((result, n) => {
    if (n % 2 === 0) assert.deepEqual(result.value, { accepted: [`x${n}`, `x${n + 1}`], queued: 2 });
    else assert.equal(result.reason?.code, 'DUPLICATE');
  });
  const expected = Array.from({ length: 32 }, (_, n) => `x${n}:billing`);
  assert.deepEqual(ids(await env.hub.list()), expected);
  assert.deepEqual(ids(readState(env.dir).jobs), expected);
  assert.equal((await env.hub.stats()).accepted, 32);
  assert.equal((await env.hub.audit()).length, 32);
  assert.deepEqual(await post(env, ev('y1', 'ky'), 'c2-n1'), { accepted: ['y1'], queued: 1 });
});

test('C03 concurrent rounds over two endpoints never exceed global or endpoint limits', T, async (t) => {
  const env = await openEnv(t, { config: { ...SPLIT, maxInFlight: 3 }, plan: () => 'hold' });
  const events = [];
  for (let n = 1; n <= 6; n += 1) events.push(ev(`b${n}`, `kb${n}`), ev(`c${n}`, `kc${n}`, 'lead'));
  await post(env, events);
  const rounds = [env.hub.runDue(), env.hub.runDue()];
  await waitFor(() => env.calls.length >= 3, 'first sends');
  await settleIo();
  assert.deepEqual(env.sender.ids(), ['b1:billing', 'c1:crm', 'b2:billing']);
  for (let pass = 0; pass < 12 && (await env.hub.stats()).delivered < 12; pass += 1) {
    await drain(env.sender, rounds.splice(0));
    rounds.push(env.hub.runDue(), env.hub.runDue());
  }
  await drain(env.sender, rounds);
  assert.equal((await env.hub.stats()).delivered, 12);
  assert.equal(env.sender.peak, 3);
  assert.equal(new Set(env.sender.ids()).size, 12);
  assert.equal(env.calls.length, 12);
});

test('C04 interleaved keys deliver in accept order with one send per key at a time', T, async (t) => {
  const env = await openEnv(t, { plan: () => 'hold' });
  const names = Array.from({ length: 12 }, (_, n) => `e${String(n).padStart(2, '0')}`);
  await post(env, names.map((name, n) => ev(name, `k${n % 3}`)));
  const delivered = [];
  const decide = (call) => {
    const index = names.indexOf(call.message.eventId);
    if (index % 4 === 1 && call.message.attempt === 1) return 503;
    delivered.push(call.message);
    return 200;
  };
  for (let pass = 0; pass < 100 && (await env.hub.stats()).delivered < 12; pass += 1) {
    await drain(env.sender, [env.hub.runDue()], decide);
    env.clock.time += 50;
  }
  assert.equal((await env.hub.stats()).delivered, 12);
  for (let key = 0; key < 3; key += 1) {
    const order = delivered.filter((message) => message.key === `k${key}`).map((message) => message.eventId);
    assert.deepEqual(order, names.filter((_, n) => n % 3 === key));
    assert.equal(env.sender.peakBy.get(`key:billing/k${key}`), 1);
  }
});

test('C05 answers from requests sent before opening do not change the open state', T, async (t) => {
  const plan = (m) => (m.eventId.startsWith('s') ? 200 : 'hold');
  const env = await openEnv(t, { plan });
  await post(env, [ev('s1', 'k1'), ev('s2', 'k2')]);
  await env.hub.runDue();
  await post(env, ['y1', 'y2', 'y3', 'y4'].map((id) => ev(id, `k${id}`)));
  const round = env.hub.runDue();
  await waitFor(() => env.calls.length === 6, 'four sends');
  for (const id of ['y1:billing', 'y2:billing', 'y3:billing']) {
    env.sender.find(id).resolve(503);
    await waitFor(async () => (await rowById(env, id)).status === 'pending', `${id} settled`);
  }
  const openState = { endpoint: 'billing', state: 'open', limit: 1, failures: 3, retryAt: START + 1000, active: 0 };
  env.clock.time = START + 20;
  env.sender.find('y4:billing').resolve(200);
  await round;
  assert.deepEqual(await endpointOf(env, 'billing'), openState);
  assert.equal((await rowById(env, 'y4:billing')).status, 'delivered');
  assert.deepEqual((await env.hub.audit()).at(-1), { seq: 12, at: START + 20, action: 'delivered', id: 'y4:billing' });
});

test('C06 rounds racing past each cooldown let exactly one probe out', T, async (t) => {
  const plan = (m) => (m.eventId.startsWith('f') && m.attempt === 1 ? 503 : 'hold');
  const env = await openEnv(t, { config: { ...ONE, maxRetries: 5 }, plan });
  const retryAt = await tripOpen(env);
  await post(env, ev('p1', 'kp1'));
  env.clock.time = retryAt;
  const first = [env.hub.runDue(), env.hub.runDue(), env.hub.runDue()];
  await waitFor(() => env.calls.length === 4, 'first probe');
  await settleIo();
  assert.equal(env.calls.length, 4);
  env.clock.time = retryAt + 5;
  env.calls[3].resolve(503);
  assert.deepEqual((await Promise.all(first)), [['f1:billing'], [], []]);
  assert.equal((await endpointOf(env, 'billing')).retryAt, retryAt + 1005);
  env.clock.time = retryAt + 1004;
  assert.deepEqual(await env.hub.runDue(), []);
  env.clock.time = retryAt + 1005;
  const second = [env.hub.runDue(), env.hub.runDue(), env.hub.runDue()];
  await waitFor(() => env.calls.length === 5, 'second probe');
  await settleIo();
  assert.equal(env.calls.length, 5);
  env.calls[4].resolve(200);
  assert.deepEqual((await Promise.all(second)), [['f1:billing'], [], []]);
  const [next] = await drain(env.sender, [env.hub.runDue()]);
  assert.deepEqual(next.value, ['f2:billing']);
  const [last] = await drain(env.sender, [env.hub.runDue()]);
  assert.deepEqual(last.value, ['f3:billing', 'p1:billing']);
});

test('C07 two endpoints keep independent protection and limits', T, async (t) => {
  const env = await openEnv(t, { config: { ...SPLIT, maxRetries: 0 }, plan: (m) => (m.endpoint === 'billing' ? 503 : 200) });
  await post(env, [ev('b1', 'k1'), ev('b2', 'k2'), ev('c1', 'k3', 'lead')]);
  assert.deepEqual(await env.hub.runDue(), ['b1:billing', 'b2:billing', 'c1:crm']);
  await post(env, [ev('b3', 'k4'), ev('c2', 'k5', 'lead')]);
  assert.deepEqual(await env.hub.runDue(), ['b3:billing', 'c2:crm']);
  await post(env, [ev('b4', 'k6'), ...['c3', 'c4', 'c5', 'c6'].map((id) => ev(id, `k${id}`, 'lead'))]);
  assert.deepEqual(await env.hub.runDue(), ['c3:crm', 'c4:crm', 'c5:crm', 'c6:crm']);
  assert.deepEqual((await env.hub.metrics()).endpoints, [
    { endpoint: 'billing', state: 'open', limit: 1, failures: 3, retryAt: START + 1000, active: 0 }, closedEp('crm', { limit: 4 }),
  ]);
});

test('C08 overlapping concurrent replays take each dead letter once in arrival order', T, async (t) => {
  const env = await openEnv(t, { plan: () => 404 });
  await post(env, [ev('d1', 'k1'), ev('d2', 'k2'), ev('d3', 'k3')]);
  await env.hub.runDue();
  await env.hub.runDue();
  const results = await Promise.allSettled([
    env.hub.replay({ endpoint: 'billing', limit: 2 }), env.hub.replay({ id: 'd1:billing' }), env.hub.replay({ endpoint: 'billing' }),
  ]);
  assert.deepEqual(results[0].value, { queued: ['d1:billing', 'd2:billing'], skipped: [] });
  assert.equal(results[1].reason?.code, 'NOT_DEAD');
  assert.deepEqual(results[2].value, { queued: ['d3:billing'], skipped: [] });
  assert.deepEqual(ids(await env.hub.list()), ['d1:billing', 'd2:billing', 'd3:billing']);
  const replays = (await env.hub.audit()).filter((row) => row.action === 'replay');
  assert.deepEqual(ids(replays), ['d1:billing', 'd2:billing', 'd3:billing']);
  assert.deepEqual(await env.hub.dead(), { total: 0, items: [] });
});

test('C09 one signal reused for thirty-two rounds leaves no listeners or timers', T, async (t) => {
  const env = await openEnv(t);
  const controller = new AbortController();
  for (let n = 0; n < 32; n += 1) {
    await post(env, ev(`s${n}`, `k${n}`));
    assert.deepEqual(await env.hub.runDue({ signal: controller.signal }), [`s${n}:billing`]);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  }
  assert.equal(env.clock.active(), 0);
  assert.equal(env.clock.delays.length, 32);
  assert.equal(env.calls.some((call) => call.signal.aborted), false);
  assert.equal((await env.hub.stats()).delivered, 32);
});

test('C10 closing with mixed states keeps finished work and restores in-flight work', T, async (t) => {
  const plans = { d: 200, f: 404, r: 503, s1: 'hold', s2: 'hold' };
  const env = await openEnv(t, { config: SPLIT, plan: (m) => plans[m.eventId] });
  for (const id of ['d', 'f', 'r']) {
    await post(env, ev(id, `k${id}`));
    await env.hub.runDue();
  }
  await post(env, [ev('s1', 'ks1'), ev('s2', 'ks2', 'lead')]);
  const round = env.hub.runDue();
  await waitFor(() => env.calls.length === 5, 'in-flight sends');
  await env.hub.close(0);
  await round;
  assert.equal(env.calls.slice(3).every((call) => call.signal.aborted), true);
  const rows = await env.hub.list();
  assert.deepEqual(rows.map((row) => [row.id, row.status, row.attempts, row.dueAt, row.reason]), [
    ['d:billing', 'delivered', 1, null, null], ['f:billing', 'failed', 1, null, 'HTTP_404'],
    ['r:billing', 'pending', 1, START + 50, 'HTTP_503'], ['s1:billing', 'pending', 0, START, null], ['s2:crm', 'pending', 0, START, null],
  ]);
  assert.equal(env.clock.active(), 0);
  const again = await reopen(t, env);
  assert.deepEqual(await again.hub.list(), rows);
  assert.deepEqual((await again.hub.metrics()).endpoints, [closedEp('billing'), closedEp('crm')]);
  assert.equal((await again.hub.dead()).total, 1);
});

test('C11 a shutdown deadline equal to the send deadline is handled as shutdown', T, async (t) => {
  const random = counter([0]);
  const env = await openEnv(t, { config: { ...ONE, timeoutMs: 500 }, plan: () => 'hold', random });
  await post(env, ev('e1', 'k1'));
  const round = env.hub.runDue();
  await waitFor(() => env.calls.length === 1, 'send');
  const closing = env.hub.close(500);
  await env.clock.advance(500);
  await closing;
  await round;
  assert.equal(env.calls[0].signal.aborted, true);
  assert.deepEqual(brief((await env.hub.list())[0]), { status: 'pending', attempts: 0, dueAt: START, reason: null, failedAt: null });
  assert.equal(random.calls, 0);
  assert.deepEqual(await actions(env), ['accepted']);
});

test('C12 paused writes and an injected failure never overwrite each other', T, async (t) => {
  const writer = makeWriter();
  const env = await openEnv(t, { writer });
  const gate = deferred();
  writer.plans.push(async () => {
    await gate.promise;
    throw new Error(`disk ${LEAK}`);
  });
  const results = Promise.allSettled([post(env, ev('a1', 'k1'), 'na'), post(env, ev('b1', 'k2'), 'nb'), post(env, ev('c1', 'k3'), 'nc')]);
  await waitFor(() => writer.calls.length >= 1, 'first write');
  await settleIo();
  gate.resolve();
  const [a, b, c] = await results;
  assert.equal(a.reason?.code, 'STORAGE');
  assert.deepEqual([b.value, c.value], [{ accepted: ['b1'], queued: 1 }, { accepted: ['c1'], queued: 1 }]);
  assert.equal(writer.calls.length, 3);
  assert.deepEqual(ids(JSON.parse(writer.calls[1].bytes.toString('utf8')).jobs), ['b1:billing']);
  assert.deepEqual(ids(readState(env.dir).jobs), ['b1:billing', 'c1:billing']);
  assert.deepEqual(ids(await env.hub.list()), ['b1:billing', 'c1:billing']);
  assert.deepEqual((await env.hub.audit()).map((row) => [row.seq, row.id]), [[1, 'b1:billing'], [2, 'c1:billing']]);
  assert.deepEqual(await post(env, ev('a1', 'k1'), 'na'), { accepted: ['a1'], queued: 1 });
});

// ---------------------------------------------------------------------------------------------------------------------
// E01–E12 end to end
// ---------------------------------------------------------------------------------------------------------------------

test('E01 a signed HTTP batch is routed, mapped and fanned out to every endpoint', T, async (t) => {
  const config = {
    endpoints: ['billing', 'crm', 'trace'],
    routes: [
      { type: 'order', to: 'billing', map: { orderId: '$.ref', skus: '$.items[*].sku' } },
      { type: 'order', to: 'crm', when: { path: '$.vip', op: 'eq', value: true } },
      { type: '*', to: 'trace', when: { path: '$.tags[*]', op: 'eq', value: 'trace' }, map: { tags: '$.tags' } },
    ],
  };
  const env = await openEnv(t, { config });
  const srv = await listen(t, env.hub);
  const o1 = { ref: 'R1', vip: true, items: [{ sku: 'A' }, { sku: 'B' }], tags: ['trace'] };
  const raw = Buffer.from(`[\n ${JSON.stringify(ev('o1', 'c1', 'order', o1))},\n ${JSON.stringify(ev('o2', 'c2', 'order', { ref: 'R2', vip: false, items: [] }))}\n]`);
  const res = await postEvents(srv, raw, headersFor(raw, START, 'http1'));
  assert.deepEqual([res.status, res.body], [202, { accepted: ['o1', 'o2'], queued: 4 }]);
  assert.deepEqual(await env.hub.runDue(), ['o1:billing', 'o1:crm', 'o1:trace', 'o2:billing']);
  const message = (id, eventId, key, endpoint, body) => ({ id, eventId, type: 'order', key, endpoint, body, attempt: 1 });
  assert.deepEqual(env.calls.map((call) => call.message), [
    message('o1:billing', 'o1', 'c1', 'billing', { orderId: 'R1', skus: ['A', 'B'] }), message('o1:crm', 'o1', 'c1', 'crm', o1),
    message('o1:trace', 'o1', 'c1', 'trace', { tags: ['trace'] }), message('o2:billing', 'o2', 'c2', 'billing', { orderId: 'R2', skus: [] }),
  ]);
  const stats = await request(srv.port, 'GET', '/stats');
  assert.deepEqual([stats.status, stats.body], [200, { accepted: 2, pending: 0, sending: 0, delivered: 4, failed: 0 }]);
  const audit = await admin(srv, 'GET', '/admin/audit');
  assert.deepEqual(audit.body.map((row) => row.action), ['accepted', 'accepted', 'accepted', 'accepted', 'delivered', 'delivered', 'delivered', 'delivered']);
});

test('E02 a migrated legacy delivery dies and is replayed over HTTP', T, async (t) => {
  const dir = tempDir(t);
  const queue = [{ eventId: 'old1', type: 'order', key: 'k1', to: 'billing', payload: { legacy: true }, dueAt: START - 100 }];
  fs.writeFileSync(statePath(dir), JSON.stringify({ version: 1, queue }));
  const statuses = [404];
  const env = await openEnv(t, { dir, plan: () => statuses.shift() ?? 200 });
  const srv = await listen(t, env.hub);
  assert.deepEqual(await env.hub.runDue(), ['old1:billing']);
  assert.equal((await admin(srv, 'GET', '/admin/dlq')).body.total, 1);
  const res = await admin(srv, 'POST', '/admin/replay', JSON.stringify({ id: 'old1:billing' }));
  assert.deepEqual([res.status, res.body], [200, { queued: ['old1:billing'], skipped: [] }]);
  assert.deepEqual(await env.hub.runDue(), ['old1:billing']);
  assert.deepEqual(env.calls.map((call) => [call.message.body, call.message.attempt]), [[{ legacy: true }, 1], [{ legacy: true }, 1]]);
  assert.deepEqual((await admin(srv, 'GET', '/admin/dlq')).body, { total: 0, items: [] });
  assert.deepEqual((await env.hub.audit()).map((row) => [row.seq, row.action]), [[1, 'dead'], [2, 'replay'], [3, 'delivered']]);
});

test('E03 a batch that fails on its last event takes nothing and can be signed again', T, async (t) => {
  const env = await openEnv(t);
  const srv = await listen(t, env.hub);
  const good = [ev('ok1', 'k1'), ev('ok2', 'k2')];
  const send = (events) => {
    const raw = rawOf(events);
    return postEvents(srv, raw, headersFor(raw, START, 'batch-n'));
  };
  assertError(await send([...good, ev('x3', 'k3', 'nope')]), 422, 'NO_ROUTE');
  assertError(await send([...good, { id: 'x3', type: 'order', key: 'bad key', payload: 1 }]), 400, 'BAD_INPUT');
  assertError(await send([...good, ev('ok1', 'k9')]), 409, 'DUPLICATE');
  assert.deepEqual(await env.hub.stats(), { accepted: 0, pending: 0, sending: 0, delivered: 0, failed: 0 });
  const res = await send(good);
  assert.deepEqual([res.status, res.body], [202, { accepted: ['ok1', 'ok2'], queued: 2 }]);
  assertError(await send([ev('ok3', 'k3')]), 409, 'REPLAY');
  assert.equal((await env.hub.stats()).accepted, 2);
});

test('E04 HTTP intake accepts 65536 bytes, refuses a BOM and checks in priority order', T, async (t) => {
  const env = await openEnv(t);
  const srv = await listen(t, env.hub);
  const sized = (size) => {
    const base = JSON.stringify(ev('big', 'k1', 'order', { pad: '' }));
    return Buffer.from(JSON.stringify(ev('big', 'k1', 'order', { pad: 'a'.repeat(size - base.length) })));
  };
  const exact = sized(65536);
  assert.equal(exact.length, 65536);
  const res = await postEvents(srv, exact, headersFor(exact, START, 'big1'));
  assert.deepEqual([res.status, res.body], [202, { accepted: ['big'], queued: 1 }]);
  const over = sized(65537);
  assertError(await postEvents(srv, over, headersFor(over, START, 'big2')), 413, 'TOO_LARGE');
  assertError(await postEvents(srv, over, {}), 413, 'TOO_LARGE');
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), rawOf(ev('b1', 'k2'))]);
  assertError(await postEvents(srv, bom, headersFor(bom, START, 'bom1')), 400, 'BAD_JSON');
  const broken = Buffer.from('{"id":');
  assertError(await postEvents(srv, broken, { ...headersFor(broken, START, 'p1'), 'x-signature': `v1=${'3'.repeat(64)}` }), 401, 'AUTH');
  const invalid = Buffer.concat([Buffer.from('{"id":"u1","type":"order","key":"k3","payload":"'), Buffer.from([0xc3]), Buffer.from('"}')]);
  assertError(await postEvents(srv, invalid, headersFor(invalid, START, 'utf1')), 400, 'BAD_JSON');
  const nan = Buffer.from('{"id":"n1","type":"order","key":"k4","payload":1e400}');
  assertError(await postEvents(srv, nan, headersFor(nan, START, 'nan1')), 400, 'BAD_INPUT');
  await env.hub.close();
  assertError(await postEvents(srv, over, {}), 503, 'CLOSED');
  assertError(await request(srv.port, 'POST', '/nope', { body: over }), 404, 'NOT_FOUND');
});

test('E05 a version 1 file upgrades once and survives two restarts', T, async (t) => {
  const dir = tempDir(t);
  const queue = [
    { eventId: 'a1', type: 'order', key: 'k1', to: 'billing', payload: 0, dueAt: 0 },
    { eventId: 'a2', type: 'order', key: 'k2', to: 'billing', payload: { x: false }, dueAt: START - 1 },
  ];
  fs.writeFileSync(statePath(dir), JSON.stringify({ version: 1, queue }));
  const env = await openEnv(t, { dir });
  const rows = await env.hub.list();
  assert.equal(readState(dir).version, 2);
  const second = await reopen(t, env);
  assert.deepEqual(await second.hub.list(), rows);
  assert.deepEqual(await second.hub.runDue(), ['a1:billing', 'a2:billing']);
  assert.deepEqual(second.calls.map((call) => call.message.body), [0, { x: false }]);
  const third = await reopen(t, second);
  assert.deepEqual(await third.hub.stats(), { accepted: 2, pending: 0, sending: 0, delivered: 2, failed: 0 });
  assert.deepEqual((await third.hub.audit()).map((row) => [row.seq, row.action]), [[1, 'delivered'], [2, 'delivered']]);
});

test('E06 a replay after a rule change sends the original mapped body', T, async (t) => {
  const first = { endpoints: ['billing'], routes: [{ type: 'order', to: 'billing', map: { v: '$.a' } }] };
  const second = { endpoints: ['billing'], routes: [{ type: 'lead', to: 'billing', map: { w: '$.b' } }] };
  const env = await openEnv(t, { config: first, plan: () => 404 });
  await post(env, ev('e1', 'k1', 'order', { a: 1, b: 2 }));
  await env.hub.runDue();
  const again = await reopen(t, env, { config: second });
  assert.deepEqual((await again.hub.dead()).items[0].body, { v: 1 });
  assert.deepEqual(await again.hub.replay({ id: 'e1:billing' }), { queued: ['e1:billing'], skipped: [] });
  assert.deepEqual(await again.hub.runDue(), ['e1:billing']);
  assert.deepEqual(again.calls[0].message.body, { v: 1 });
  await rejectsCode(post(again, ev('e2', 'k2', 'order', { a: 1, b: 2 })), 'NO_ROUTE');
  await post(again, ev('e3', 'k3', 'lead', { a: 1, b: 2 }));
  assert.deepEqual((await rowById(again, 'e3:billing')).body, { w: 2 });
});

test('E07 an endpoint opens, cools down, probes and climbs back up', T, async (t) => {
  let failures = 3;
  const plan = () => {
    failures -= 1;
    return failures >= 0 ? 503 : 200;
  };
  const env = await openEnv(t, { config: { ...ONE, maxRetries: 5 }, plan });
  const srv = await listen(t, env.hub);
  const retryAt = await tripOpen(env);
  const metrics = async () => (await admin(srv, 'GET', '/metrics')).body.endpoints[0];
  assert.deepEqual(await metrics(), { endpoint: 'billing', state: 'open', limit: 1, failures: 3, retryAt, active: 0 });
  env.clock.time = retryAt - 1;
  assert.deepEqual(await env.hub.runDue(), []);
  env.clock.time = retryAt;
  assert.deepEqual(await env.hub.runDue(), ['f1:billing']);
  assert.deepEqual(await metrics(), closedEp('billing', { limit: 1 }));
  assert.deepEqual(await env.hub.runDue(), ['f2:billing']);
  assert.deepEqual(await env.hub.runDue(), ['f3:billing']);
  assert.deepEqual(await metrics(), closedEp('billing', { limit: 3 }));
  assert.equal((await env.hub.stats()).delivered, 3);
});

test('E08 two failed replays quarantine a delivery over HTTP and survive restart', T, async (t) => {
  const env = await openEnv(t, { plan: () => 404 });
  const srv = await listen(t, env.hub);
  await post(env, ev('e1', 'k1'));
  await env.hub.runDue();
  for (let n = 0; n < 2; n += 1) {
    const res = await admin(srv, 'POST', '/admin/replay', '{"id":"e1:billing"}');
    assert.deepEqual([res.status, res.body], [200, { queued: ['e1:billing'], skipped: [] }]);
    await env.hub.runDue();
  }
  assertError(await admin(srv, 'POST', '/admin/replay', '{"id":"e1:billing"}'), 409, 'QUARANTINED');
  const held = (await admin(srv, 'GET', '/admin/dlq?quarantined=true')).body;
  assert.deepEqual([held.total, held.items[0].replays, held.items[0].quarantined], [1, 2, true]);
  assert.equal((await admin(srv, 'GET', '/admin/dlq?quarantined=false')).body.total, 0);
  const metrics = (await admin(srv, 'GET', '/metrics')).body;
  assert.deepEqual([metrics.dead, metrics.quarantined], [1, 1]);
  assert.deepEqual(await actions(env), ['accepted', 'dead', 'replay', 'dead', 'replay', 'quarantined']);
  const again = await reopen(t, env);
  assert.deepEqual((await again.hub.dead({ quarantined: true })).items.map((entry) => entry.id), ['e1:billing']);
  await rejectsCode(again.hub.replay({ id: 'e1:billing' }), 'QUARANTINED');
});

test('E09 a dead or replayed delivery never jumps ahead of its key', T, async (t) => {
  const seen = new Set();
  const plan = (m) => {
    const first = !seen.has(m.id);
    seen.add(m.id);
    return m.eventId === 'e1' && first ? 404 : 200;
  };
  const env = await openEnv(t, { plan });
  await post(env, ev('e1', 'k1'));
  assert.deepEqual(await env.hub.runDue(), ['e1:billing']);
  await post(env, ev('e2', 'k1'));
  assert.deepEqual(await env.hub.runDue(), ['e2:billing']);
  await post(env, ev('e3', 'k1'));
  await env.hub.replay({ id: 'e1:billing' });
  assert.deepEqual(ids(await env.hub.list()), ['e2:billing', 'e3:billing', 'e1:billing']);
  assert.deepEqual(await env.hub.runDue(), ['e3:billing']);
  assert.deepEqual(await env.hub.runDue(), ['e1:billing']);
  assert.deepEqual(env.sender.ids(), ['e1:billing', 'e2:billing', 'e3:billing', 'e1:billing']);
  assert.equal((await env.hub.stats()).delivered, 3);
});

test('E10 a half-written replay rolls back completely', T, async (t) => {
  const writer = makeWriter();
  const env = await openEnv(t, { writer, plan: () => 404 });
  await post(env, ev('e1', 'k1'));
  await env.hub.runDue();
  const bytes = fs.readFileSync(statePath(env.dir));
  const dead = await env.hub.dead();
  const rows = await env.hub.list();
  const audit = await env.hub.audit();
  writer.plans.push(halfWrite);
  await rejectsCode(env.hub.replay({ id: 'e1:billing' }), 'STORAGE');
  assert.equal(fs.existsSync(writer.calls.at(-1).file), false);
  assert.deepEqual(fs.readFileSync(statePath(env.dir)), bytes);
  assert.deepEqual([await env.hub.dead(), await env.hub.list(), await env.hub.audit()], [dead, rows, audit]);
  assert.deepEqual(await env.hub.replay({ id: 'e1:billing' }), { queued: ['e1:billing'], skipped: [] });
  assert.equal((await env.hub.audit()).at(-1).seq, audit.length + 1);
});

test('E11 closing during a probe restores the open state and a reopen starts fresh', T, async (t) => {
  const env = await openEnv(t, { config: GUARD, plan: (m) => (m.eventId.startsWith('f') ? 503 : 'hold') });
  const retryAt = await tripOpen(env);
  await post(env, ev('p1', 'kp1'));
  env.clock.time = retryAt;
  const probe = env.hub.runDue();
  await waitFor(() => env.calls.length === 4, 'probe');
  assert.equal((await endpointOf(env, 'billing')).state, 'half-open');
  await env.hub.close(0);
  await probe;
  assert.deepEqual(await endpointOf(env, 'billing'), { endpoint: 'billing', state: 'open', limit: 1, failures: 3, retryAt, active: 0 });
  assert.deepEqual(brief(await rowById(env, 'p1:billing')), { status: 'pending', attempts: 0, dueAt: START, reason: null, failedAt: null });
  const again = await reopen(t, env);
  assert.deepEqual((await again.hub.metrics()).endpoints, [closedEp('billing')]);
  assert.deepEqual(await again.hub.runDue(), ['p1:billing']);
});

test('E12 a delivery sent but not settled before shutdown is sent again after restart', T, async (t) => {
  const env = await openEnv(t, { plan: () => 'hold' });
  await post(env, ev('e1', 'k1', 'order', { v: 1 }));
  const round = env.hub.runDue();
  await waitFor(() => env.calls.length === 1, 'send');
  const firstMessage = structuredClone(env.calls[0].message);
  await env.hub.close(0);
  await round;
  assert.equal(readState(env.dir).jobs[0].status, 'pending');
  const again = await reopen(t, env);
  assert.deepEqual(await again.hub.runDue(), ['e1:billing']);
  assert.deepEqual(again.calls[0].message, firstMessage);
  assert.equal((await again.hub.list())[0].status, 'delivered');
  assert.deepEqual((await again.hub.audit()).map((row) => row.action), ['accepted', 'delivered']);
});
