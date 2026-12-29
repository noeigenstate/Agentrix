import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createServer, openHub, RelayError, runCli } from '../src/index.js';

// Stricter acceptance tests for relayhub. Every test names the section of prompt.md (or the README it keeps in force)
// that it comes from. Time comes from a manual clock; real waits only let pending file work finish.

const SECRET = 'strict-secret-k14';
const TOKEN = 'admin-Token_14';
const START = 1_700_000_000_000;
const T = { timeout: 15000 };
const ONE = { endpoints: ['billing'], routes: [{ type: 'order', to: 'billing' }] };
const PAIR = { endpoints: ['billing', 'crm'], routes: [{ type: 'order', to: 'billing' }, { type: 'lead', to: 'crm' }] };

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relayhub-strict-'));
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
  throw new Error('disk full');
};

const halfWrite = async (file, bytes) => {
  await fsp.writeFile(file, bytes.subarray(0, bytes.length >> 1));
  throw new Error('disk full');
};

async function shut(hub) {
  await Promise.race([hub.close(0).then(() => {}, () => {}), realWait(1500)]);
}

// plan(message, index) returns a status, or 'hold' for a request the test answers through call.resolve().
function makeSender(plan = () => 200) {
  const calls = [];
  const send = (message, { signal }) => {
    const call = { message, signal };
    calls.push(call);
    const outcome = plan(message, calls.length - 1);
    return outcome === 'hold' ? new Promise((resolve) => { call.resolve = resolve; }) : Promise.resolve(outcome);
  };
  return { calls, send };
}

async function openEnv(t, opts = {}) {
  const dir = opts.dir ?? tempDir(t);
  const clock = opts.clock ?? fakeClock();
  const sender = makeSender(opts.plan);
  const writer = opts.writer ?? makeWriter();
  const params = { dir, secret: SECRET, config: opts.config ?? ONE, send: opts.send ?? sender.send, clock, random: () => 0, adminToken: TOKEN };
  const hub = await openHub({ ...params, writeBytes: writer.writeBytes, ...(opts.equal ? { equal: opts.equal } : {}) });
  cleanup(t, () => shut(hub));
  return { dir, clock, writer, config: params.config, hub, calls: sender.calls };
}

async function reopen(t, env, opts = {}) {
  await shut(env.hub);
  return openEnv(t, { dir: env.dir, clock: env.clock, config: env.config, ...opts });
}

// Holds the next write until open() is called; `entered` tells that the write has begun.
function gateWrite(writer) {
  const gate = deferred();
  const state = { entered: false, open: gate.resolve };
  writer.plans.push(async (file, bytes) => {
    state.entered = true;
    await gate.promise;
    await fsp.writeFile(file, bytes);
  });
  return state;
}

function headersFor(raw, time, nonce) {
  const digest = createHmac('sha256', SECRET).update(`${time}.${nonce}.`).update(raw).digest('hex');
  return { 'x-time': String(time), 'x-nonce': nonce, 'x-signature': `v1=${digest}` };
}

const rawOf = (events) => Buffer.from(JSON.stringify(events));
const ev = (id, key = 'k1', type = 'order', payload = { n: id }) => ({ id, type, key, payload });

let nonceSeq = 0;
function post(env, events, nonce = `auto${nonceSeq += 1}`) {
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
const ids = (rows) => rows.map((row) => row.id);
const PENDING = { status: 'pending', attempts: 0, dueAt: START, reason: null, failedAt: null };
const DELIVERED = { status: 'delivered', attempts: 1, dueAt: null, reason: null, failedAt: null };

async function briefOf(env, id) {
  const { status, attempts, dueAt, reason, failedAt } = (await env.hub.list()).find((row) => row.id === id);
  return { status, attempts, dueAt, reason, failedAt };
}

const guardOf = async (env, name = 'billing') => (await env.hub.metrics()).endpoints.find((row) => row.endpoint === name);
const actions = async (env) => (await env.hub.audit()).map((row) => row.action);

async function isSettled(promise) {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  await settleIo();
  return settled;
}

async function listen(t, handler) {
  await new Promise((resolve) => { handler.listen(0, '127.0.0.1', resolve); });
  cleanup(t, () => new Promise((resolve) => {
    handler.closeAllConnections();
    handler.close(resolve);
  }));
  return handler.address().port;
}

// Without a content-length the body goes out in chunks, one per given piece.
function request(port, method, target, { headers = {}, pieces = [] } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: target, headers, agent: false }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body: JSON.parse(text) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    for (const piece of pieces) req.write(piece);
    req.end();
  });
}

const BEARER = { authorization: `Bearer ${TOKEN}` };

function assertError(res, status, code, label = '') {
  assert.deepEqual([res.status, res.body], [status, { error: code }], label);
  assert.match(res.type, /^application\/json/);
}

async function cli(argv, port) {
  const out = [];
  const err = [];
  const sink = (list) => ({ write: (text) => { list.push(String(text)); return true; } });
  const code = await runCli(argv, { baseUrl: `http://127.0.0.1:${port}`, token: TOKEN, stdout: sink(out), stderr: sink(err) });
  return { code, out: out.join(''), err: err.join('') };
}

// Runs a script in a process of its own; `accept`, `openHub` and `dir` are ready for it.
function runChild(t, dir, code) {
  const prelude = `
    import { createHmac } from 'node:crypto';
    import fs from 'node:fs';
    import { openHub } from ${JSON.stringify(new URL('../src/index.js', import.meta.url).href)};
    const [dir] = process.argv.slice(1);
    const config = ${JSON.stringify({ ...ONE, timeoutMs: 60000 })};
    const accept = (hub, id, time = Date.now()) => {
      const raw = Buffer.from(JSON.stringify({ id, type: 'order', key: id, payload: 'x'.repeat(500) }));
      const digest = createHmac('sha256', '${SECRET}').update(time + '.n-' + id + '.').update(raw).digest('hex');
      return hub.accept(raw, { 'x-time': String(time), 'x-nonce': 'n-' + id, 'x-signature': 'v1=' + digest });
    };`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(AGENTRIX_|RELAY_|NODE_)/.test(key)));
  const child = spawn(process.execPath, ['--input-type=module', '-e', prelude + code, dir], { env, windowsHide: true });
  cleanup(t, () => child.kill('SIGKILL'));
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', reject);
    child.on('close', (status, signal) => resolve({ status, signal, out, err }));
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The state file: real files that are blocked, half-written or damaged
// ---------------------------------------------------------------------------------------------------------------------

// 打开与状态文件: only a missing file is empty, every other read or write error is STORAGE.
test('S01 a state.json that cannot be read fails to open with STORAGE instead of starting empty', T, async (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(statePath(dir), 'in-the-way'), { recursive: true });
  await rejectsCode(openEnv(t, { dir }), 'STORAGE');
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);
  fs.rmSync(statePath(dir), { recursive: true });
  assert.deepEqual(await (await openEnv(t, { dir })).hub.list(), []);
});

// 顺序与提交: a commit that cannot replace the file keeps the old state, leaves nothing behind and may be repeated.
test('S02 a blocked state.json fails the accept with STORAGE, and the same signed post works once it is free', T, async (t) => {
  const env = await openEnv(t);
  fs.mkdirSync(path.join(statePath(env.dir), 'in-the-way'), { recursive: true });
  await rejectsCode(post(env, ev('e1'), 'n1'), 'STORAGE');
  assert.deepEqual(fs.readdirSync(env.dir), ['state.json']);
  assert.deepEqual([await env.hub.list(), await env.hub.audit()], [[], []]);
  fs.rmSync(statePath(env.dir), { recursive: true });
  assert.deepEqual(await post(env, ev('e1'), 'n1'), { accepted: ['e1'], queued: 1 });
  assert.deepEqual(ids(readState(env.dir).jobs), ['e1:billing']);
});

// 打开与状态文件 + 顺序与提交: the upgrade is a commit like any other.
test('S03 a failed version 1 upgrade keeps the old file byte for byte and the next open upgrades it', T, async (t) => {
  const dir = tempDir(t);
  const queue = [{ eventId: 'e1', type: 'order', key: 'k1', to: 'billing', payload: 0, dueAt: 0 }];
  const bytes = Buffer.from(JSON.stringify({ version: 1, queue }));
  fs.writeFileSync(statePath(dir), bytes);
  for (const plan of [failWrite, halfWrite]) {
    const writer = makeWriter();
    writer.plans.push(plan);
    await rejectsCode(openEnv(t, { dir, writer }), 'STORAGE');
    assert.deepEqual(fs.readdirSync(dir), ['state.json']);
    assert.deepEqual(fs.readFileSync(statePath(dir)), bytes);
  }
  const env = await openEnv(t, { dir });
  assert.equal(readState(dir).version, 2);
  assert.deepEqual((await env.hub.list()).map((row) => [row.id, row.body, row.dueAt]), [['e1:billing', 0, 0]]);
});

// 顺序与提交: while a write is half done the real file is the complete old version, so a killed process loses only that commit.
test('S04 a process killed half-way through a write leaves the complete previous state', T, async (t) => {
  const dir = tempDir(t);
  const run = await runChild(t, dir, `
    let writes = 0;
    const writeBytes = async (file, bytes) => {
      writes += 1;
      fs.writeFileSync(file, writes === 3 ? bytes.subarray(0, bytes.length >> 1) : bytes);
      if (writes === 3) process.kill(process.pid, 'SIGKILL');
    };
    const clock = { now: () => ${START}, setTimeout, clearTimeout };
    const hub = await openHub({ dir, secret: '${SECRET}', config, send: async () => 200, clock, writeBytes });
    for (const id of ['e1', 'e2', 'e3']) {
      await accept(hub, id, ${START});
      fs.writeSync(1, id + ' ');
    }`);
  assert.equal(run.out, 'e1 e2 ', run.err);
  const env = await openEnv(t, { dir });
  assert.deepEqual(ids(await env.hub.list()), ['e1:billing', 'e2:billing']);
  await rejectsCode(post(env, ev('e9', 'k9'), 'n-e2'), 'REPLAY');
  assert.deepEqual(await post(env, ev('e3', 'k3'), 'n-e3'), { accepted: ['e3'], queued: 1 });
  assert.deepEqual((await env.hub.audit()).map((row) => row.seq), [1, 2, 3]);
});

// 打开与状态文件: missing data or a wrong field type is BAD_STATE and the file is never overwritten.
test('S05 damaged files and wrongly typed rows are BAD_STATE and stay untouched', T, async (t) => {
  const dir = tempDir(t);
  const row = { id: 'p1:billing', eventId: 'p1', type: 'order', key: 'k1', endpoint: 'billing', body: 1, ...PENDING };
  const failed = { ...row, status: 'failed', attempts: 1, dueAt: null, reason: 'HTTP_404', failedAt: START };
  const good = JSON.stringify({ version: 2, jobs: [row, { ...failed, id: 'p2:billing', eventId: 'p2' }], nonces: [] });
  const jobs = [
    { ...row, dueAt: null }, { ...row, dueAt: String(START) }, { ...row, attempts: -1 }, { ...row, attempts: 0.5 }, { ...row, reason: 5 },
    { ...row, type: 'bad type' }, { ...row, key: undefined }, { ...failed, failedAt: null }, { ...failed, failedAt: 1.5 }, null, [],
  ].map((bad) => JSON.stringify({ version: 2, jobs: [bad], nonces: [] }));
  const files = [good.slice(0, good.length >> 1), '', '[]', 'null', '{"version":"2","jobs":[],"nonces":[]}', '{"version":2,"jobs":{},"nonces":[]}',
    '{"version":2,"jobs":[],"nonces":null}', '{"version":1,"queue":[{"eventId":"e1","type":"order","key":"k1","to":"billing","dueAt":0}]}', ...jobs];
  for (const text of files) {
    fs.writeFileSync(statePath(dir), text);
    await assert.rejects(openEnv(t, { dir }), (error) => error instanceof RelayError && error.code === 'BAD_STATE', text);
    assert.equal(fs.readFileSync(statePath(dir), 'utf8'), text);
    assert.deepEqual(fs.readdirSync(dir), ['state.json']);
  }
  fs.writeFileSync(statePath(dir), good);
  assert.equal((await (await openEnv(t, { dir })).hub.list()).length, 2);
});

// 顺序与提交: exactly one writeBytes per commit, none for an operation that changes nothing.
test('S06 each commit writes once; reopening, empty, cancelled and unmatched operations write nothing', T, async (t) => {
  const env = await openEnv(t, { plan: () => 'hold' });
  await post(env, ev('e1'));
  assert.equal(env.writer.calls.length, 1);
  const controller = new AbortController();
  const round = env.hub.runDue({ signal: controller.signal });
  await waitFor(() => env.calls.length === 1, 'send');
  assert.deepEqual(await env.hub.runDue(), []);
  assert.deepEqual(await env.hub.runDue({ signal: AbortSignal.abort() }), []);
  controller.abort();
  assert.deepEqual(await round, ['e1:billing']);
  assert.deepEqual(await env.hub.replay({ endpoint: 'billing' }), { queued: [], skipped: [] });
  await env.hub.close();
  assert.equal(env.writer.calls.length, 1);
  const again = await reopen(t, env);
  assert.equal(again.writer.calls.length, 0);
  assert.deepEqual(await again.hub.runDue(), ['e1:billing']);
  assert.equal(again.writer.calls.length, 1);
});

// ---------------------------------------------------------------------------------------------------------------------
// Intake
// ---------------------------------------------------------------------------------------------------------------------

// README 打开网关: arguments are isolated by value, also while the accept is still waiting for its turn.
test('I01 changing the buffer and headers right after the call does not change what is accepted', T, async (t) => {
  const env = await openEnv(t);
  const gate = gateWrite(env.writer);
  const first = post(env, ev('e1'));
  const raw = rawOf(ev('e2', 'k2'));
  const headers = headersFor(raw, START, 'n2');
  const second = env.hub.accept(raw, headers);
  raw.fill(0x20);
  headers['x-nonce'] = 'other';
  await waitFor(() => gate.entered, 'write');
  gate.open();
  await first;
  assert.deepEqual(await second, { accepted: ['e2'], queued: 1 });
  assert.deepEqual((await env.hub.list())[1].body, { n: 'e2' });
  await rejectsCode(post(env, ev('e3', 'k3'), 'n2'), 'REPLAY');
});

// 接收: a nonce is taken until the original x-time plus 300000 ms, not until 300000 ms after the accept.
test('I02 a nonce signed for the future stays taken until its own x-time plus the window', T, async (t) => {
  const env = await openEnv(t);
  const raw = rawOf(ev('e1'));
  await env.hub.accept(raw, headersFor(raw, START + 300000, 'n1'));
  for (const later of [300001, 599999, 600000]) {
    env.clock.time = START + later;
    await rejectsCode(post(env, ev('e2', 'k2'), 'n1'), 'REPLAY');
  }
  env.clock.time = START + 600001;
  assert.deepEqual(await post(env, ev('e2', 'k2'), 'n1'), { accepted: ['e2'], queued: 1 });
});

// 接收: with three well-formed headers equal is called exactly once, and an old time is AUTH whatever it answers.
test('I03 equal is called once for an expired time too, and the answer is still AUTH', T, async (t) => {
  let calls = 0;
  const env = await openEnv(t, { equal: () => { calls += 1; return true; } });
  const raw = rawOf(ev('e1'));
  await rejectsCode(env.hub.accept(raw, headersFor(raw, START - 300001, 'n1')), 'AUTH');
  assert.equal(calls, 1);
  await env.hub.accept(raw, headersFor(raw, START, 'n1'));
  assert.equal(calls, 2);
});

// 接收 and README 网关方法: 1-32 events, only a Buffer, and BAD_INPUT before DUPLICATE before NO_ROUTE for the whole batch.
test('I04 batch sizes, raw types and the order of batch errors', T, async (t) => {
  const env = await openEnv(t);
  const many = (count) => Array.from({ length: count }, (_, n) => ev(`b${n}`, `k${n}`));
  const text = JSON.stringify(ev('e1'));
  const headers = headersFor(Buffer.from(text), START, 'n1');
  for (const raw of [text, new Uint8Array(Buffer.from(text)), null, undefined, {}]) await rejectsCode(env.hub.accept(raw, headers), 'BAD_INPUT');
  await rejectsCode(post(env, [], 'n1'), 'BAD_INPUT');
  await rejectsCode(post(env, many(33), 'n1'), 'BAD_INPUT');
  assert.deepEqual(await post(env, many(32), 'n0'), { accepted: many(32).map((event) => event.id), queued: 32 });
  const nowhere = ev('x1', 'k1', 'nope');
  await rejectsCode(post(env, [nowhere, ev('b0'), { ...ev('x2'), extra: 1 }], 'n1'), 'BAD_INPUT');
  await rejectsCode(post(env, [nowhere, ev('b0')], 'n1'), 'DUPLICATE');
  await rejectsCode(post(env, [nowhere, ev('x3'), ev('x3', 'k2')], 'n1'), 'DUPLICATE');
  await rejectsCode(post(env, [ev('x3'), nowhere], 'n1'), 'NO_ROUTE');
  assert.equal((await post(env, ev('x3'), 'n1')).queued, 1);
});

// README 网关方法: payload is any JSON value; 路由条件与映射: a rule without map copies all of it.
test('I05 payload keys such as __proto__ and constructor survive routing, sending, the file and a reopen', T, async (t) => {
  const config = { endpoints: ['billing', 'crm'], routes: [{ type: 'order', to: 'billing' }, { type: 'order', to: 'crm', map: { all: '$' } }] };
  const env = await openEnv(t, { config });
  const payload = '{"__proto__":{"a":1},"constructor":null,"list":[{"__proto__":0}],"toString":""}';
  const raw = Buffer.from(`{"id":"e1","type":"order","key":"k1","payload":${payload}}`);
  await env.hub.accept(raw, headersFor(raw, START, 'n1'));
  const expected = [payload, `{"all":${payload}}`];
  const texts = (rows) => rows.map((row) => JSON.stringify(row.body));
  assert.deepEqual(texts(await env.hub.preview(JSON.parse(raw))), expected);
  assert.deepEqual(texts(await env.hub.list()), expected);
  const again = await reopen(t, env);
  assert.deepEqual(texts(await again.hub.list()), expected);
  await again.hub.runDue();
  assert.deepEqual(texts(again.calls.map((call) => call.message)), expected);
});

// README 打开网关: methods fail with a RelayError only; 接收: 65536 bytes are allowed, whatever their shape.
test('I06 a payload nested thirty thousand levels deep is accepted or refused properly, never a crash', T, async (t) => {
  const env = await openEnv(t);
  const depth = 30000;
  const raw = Buffer.from(`{"id":"e1","type":"order","key":"k1","payload":${'['.repeat(depth)}${']'.repeat(depth)}}`);
  const [result] = await Promise.allSettled([env.hub.accept(raw, headersFor(raw, START, 'n1'))]);
  if (result.status === 'rejected') assert.ok(result.reason instanceof RelayError, `got ${result.reason}`);
  else assert.deepEqual(result.value, { accepted: ['e1'], queued: 1 });
  assert.deepEqual(await post(env, ev('e2', 'k2'), 'n2'), { accepted: ['e2'], queued: 1 });
  assert.ok(ids(await env.hub.list()).includes('e2:billing'));
});

// 派发 + 顺序与提交: whatever accept took in is sent whole, and settling it frees its slot; 接收: 65536 bytes are allowed.
test('I07 a deeply nested payload that was accepted is also delivered and gives its slot back', T, async (t) => {
  const shapes = [['[', ']'], ['{"a":', '}']];
  for (const [shape, depth] of [[0, 1000], [0, 3000], [0, 8000], [0, 30000], [1, 3000], [1, 10000]]) {
    const [open, close] = shapes[shape];
    const label = `${depth} levels of ${open}`;
    const env = await openEnv(t, { config: { ...ONE, maxInFlight: 1 } });
    const inner = shape === 0 ? '' : 'null';
    const raw = Buffer.from(`{"id":"e1","type":"order","key":"k1","payload":${open.repeat(depth)}${inner}${close.repeat(depth)}}`);
    const [taken] = await Promise.allSettled([env.hub.accept(raw, headersFor(raw, START, 'n1'))]);
    if (taken.status === 'rejected') {
      assert.ok(taken.reason instanceof RelayError, `${label}: ${taken.reason}`);
      continue;
    }
    await post(env, ev('e2', 'k2'), 'n2');
    const rounds = [env.hub.runDue(), env.hub.runDue()];
    const [first] = await Promise.allSettled(rounds);
    assert.deepEqual([first.status, first.value], ['fulfilled', ['e1:billing']], `${label}: ${first.reason}`);
    let levels = 0;
    for (let at = env.calls[0].message.body; at && typeof at === 'object'; at = Object.values(at)[0]) levels += 1;
    assert.equal(levels, depth, label);
    await rounds[1];
    await env.hub.runDue();
    assert.deepEqual(await env.hub.stats(), { accepted: 2, pending: 0, sending: 0, delivered: 2, failed: 0 }, label);
    assert.equal((await guardOf(env)).active, 0, label);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// Order, commits and reads
// ---------------------------------------------------------------------------------------------------------------------

// 顺序与提交: accept, replay and selection take effect in the order the calls entered the hub.
test('Q01 calls made without waiting take effect in call order', T, async (t) => {
  const env = await openEnv(t, { config: PAIR, plan: (message, index) => (index === 0 ? 404 : 200) });
  await post(env, ev('f1', 'kf'));
  await env.hub.runDue();
  assert.equal((await env.hub.dead()).total, 1);
  const results = await Promise.all([
    env.hub.runDue(), post(env, ev('e1', 'k1', 'lead')), env.hub.runDue(),
    env.hub.replay({ id: 'f1:billing' }), post(env, ev('e2', 'k2')), env.hub.runDue(),
  ]);
  assert.deepEqual([results[0], results[2], results[5]], [[], ['e1:crm'], ['f1:billing', 'e2:billing']]);
  assert.deepEqual(await actions(env), ['accepted', 'dead', 'accepted', 'replay', 'accepted', 'delivered', 'delivered', 'delivered']);
});

// 顺序与提交: reads show only whole committed states plus current sends, and a slot is free only after the settlement is written.
test('Q02 while a result is being written, reads still show it sending and its slot stays taken', T, async (t) => {
  const env = await openEnv(t, { config: { ...ONE, maxInFlight: 1 } });
  await post(env, [ev('e1', 'k1'), ev('e2', 'k2')]);
  const gate = gateWrite(env.writer);
  const round = env.hub.runDue();
  await waitFor(() => gate.entered, 'settlement write');
  const next = env.hub.runDue();
  const seen = {};
  for (const name of ['list', 'stats', 'metrics', 'audit']) env.hub[name]().then((value) => { seen[name] ??= value; });
  await settleIo();
  assert.equal(env.calls.length, 1);
  // A hub may also let reads wait for the write; what it answers before that must be the old state.
  if (!seen.list) gate.open();
  else {
    assert.deepEqual(seen.list.map((row) => [row.status, row.attempts]), [['sending', 0], ['pending', 0]]);
    assert.deepEqual(seen.stats, { accepted: 2, pending: 1, sending: 1, delivered: 0, failed: 0 });
    assert.deepEqual([seen.metrics.stats, seen.metrics.endpoints[0].active, seen.metrics.endpoints[0].limit], [seen.stats, 1, 2]);
    assert.deepEqual(seen.audit.map((row) => row.action), ['accepted', 'accepted']);
    gate.open();
  }
  assert.deepEqual([await round, await next], [['e1:billing'], ['e2:billing']]);
  assert.deepEqual(await env.hub.stats(), { accepted: 2, pending: 0, sending: 0, delivered: 2, failed: 0 });
});

// 端点保护: only a result whose commit succeeded changes the protection.
test('Q03 a retryable failure that could not be written does not count towards opening the endpoint', T, async (t) => {
  const env = await openEnv(t, { config: { ...ONE, maxRetries: 0 }, plan: () => 503 });
  await post(env, [ev('f1', 'k1'), ev('f2', 'k2')]);
  await env.hub.runDue();
  await post(env, ev('f3', 'k3'));
  env.writer.plans.push(failWrite);
  await rejectsCode(env.hub.runDue(), 'STORAGE');
  assert.deepEqual(await guardOf(env), { endpoint: 'billing', state: 'closed', limit: 1, failures: 2, retryAt: null, active: 0 });
  assert.deepEqual(await briefOf(env, 'f3:billing'), PENDING);
  assert.deepEqual(await env.hub.runDue(), ['f3:billing']);
  assert.deepEqual(await guardOf(env), { endpoint: 'billing', state: 'open', limit: 1, failures: 3, retryAt: START + 1000, active: 0 });
  assert.deepEqual(await actions(env), ['accepted', 'accepted', 'dead', 'dead', 'accepted', 'dead']);
});

// ---------------------------------------------------------------------------------------------------------------------
// Sending, cancelling, protection
// ---------------------------------------------------------------------------------------------------------------------

// README 打开网关: send may return the status itself instead of a promise.
test('P01 a send that returns its status directly settles like one that returns a promise', T, async (t) => {
  const answers = { ok: 201, gone: 410, busy: 429 };
  const env = await openEnv(t, { config: { ...ONE, maxInFlight: 3 }, send: ({ eventId }) => answers[eventId] });
  await post(env, [ev('ok', 'k1'), ev('gone', 'k2'), ev('busy', 'k3')]);
  assert.deepEqual([await env.hub.runDue(), await env.hub.runDue()], [['ok:billing', 'gone:billing'], ['busy:billing']]);
  assert.deepEqual(await briefOf(env, 'ok:billing'), DELIVERED);
  assert.deepEqual(await briefOf(env, 'gone:billing'), { status: 'failed', attempts: 1, dueAt: null, reason: 'HTTP_410', failedAt: START });
  assert.deepEqual(await briefOf(env, 'busy:billing'), { status: 'pending', attempts: 1, dueAt: START + 50, reason: 'HTTP_429', failedAt: null });
  assert.equal(env.clock.active(), 0);
});

// 超时、取消与关闭: the signal of one runDue cancels that round only.
test('P02 cancelling one round leaves the requests of another round alone', T, async (t) => {
  const env = await openEnv(t, { plan: () => 'hold' });
  const controller = new AbortController();
  await post(env, ev('e1', 'k1'));
  const first = env.hub.runDue({ signal: controller.signal });
  await waitFor(() => env.calls.length === 1, 'first send');
  await post(env, ev('e2', 'k2'));
  const second = env.hub.runDue();
  await waitFor(() => env.calls.length === 2, 'second send');
  controller.abort();
  assert.deepEqual(await first, ['e1:billing']);
  assert.deepEqual(env.calls.map((call) => call.signal.aborted), [true, false]);
  assert.equal(await isSettled(second), false);
  assert.deepEqual(await briefOf(env, 'e1:billing'), PENDING);
  assert.equal((await env.hub.stats()).sending, 1);
  env.calls[1].resolve(200);
  assert.deepEqual(await second, ['e2:billing']);
  assert.deepEqual(await briefOf(env, 'e2:billing'), DELIVERED);
  assert.equal(env.clock.active(), 0);
});

// 端点保护: half-open begins only when runDue really selects something for that endpoint and a global slot is free.
test('P03 an open endpoint stays open at retryAt while no slot is free or nothing is due', T, async (t) => {
  const plan = (m) => (m.eventId.startsWith('f') ? 503 : 'hold');
  const env = await openEnv(t, { config: { ...PAIR, maxInFlight: 1, maxRetries: 0 }, plan });
  for (const id of ['f1', 'f2', 'f3']) {
    await post(env, ev(id, id));
    await env.hub.runDue();
  }
  const open = { endpoint: 'billing', state: 'open', limit: 1, failures: 3, retryAt: START + 1000, active: 0 };
  env.clock.time = START + 1000;
  assert.deepEqual(await env.hub.runDue(), []);
  assert.deepEqual(await guardOf(env), open);
  await post(env, [ev('c1', 'k1', 'lead'), ev('p1', 'k1')]);
  const busy = env.hub.runDue();
  await waitFor(() => env.calls.length === 4, 'the slot to fill');
  assert.deepEqual(await env.hub.runDue(), []);
  assert.deepEqual(await guardOf(env), open);
  env.calls[3].resolve(200);
  assert.deepEqual(await busy, ['c1:crm']);
  const probe = env.hub.runDue();
  await waitFor(() => env.calls.length === 5, 'the probe');
  assert.deepEqual(await guardOf(env), { ...open, state: 'half-open', active: 1 });
  env.calls[4].resolve(200);
  assert.deepEqual(await probe, ['p1:billing']);
});

// 死信与重放: replay takes the filter defaults, so 20 items without a limit.
test('P04 a replay without a limit takes the first twenty dead letters', T, async (t) => {
  const env = await openEnv(t, { config: { ...ONE, maxInFlight: 16 }, plan: () => 404 });
  const names = Array.from({ length: 23 }, (_, n) => `p${String(n).padStart(2, '0')}`);
  await post(env, names.map((name) => ev(name, name)));
  while ((await env.hub.stats()).pending > 0) await env.hub.runDue();
  const expected = names.map((name) => `${name}:billing`);
  assert.deepEqual(await env.hub.replay({ reason: 'HTTP_404' }), { queued: expected.slice(0, 20), skipped: [] });
  assert.deepEqual(ids((await env.hub.dead()).items), expected.slice(20));
  assert.deepEqual(ids(await env.hub.list()), [...expected.slice(20), ...expected.slice(0, 20)]);
});

// ---------------------------------------------------------------------------------------------------------------------
// Closing
// ---------------------------------------------------------------------------------------------------------------------

// 超时、取消与关闭: close waits for earlier commits, even with a grace of zero.
test('C01 close(0) waits for accepts that entered before it, and they count', T, async (t) => {
  const env = await openEnv(t);
  const gate = gateWrite(env.writer);
  const accepts = [post(env, ev('e1', 'k1')), post(env, ev('e2', 'k2'))];
  await waitFor(() => gate.entered, 'write');
  const closing = env.hub.close(0);
  assert.equal(await isSettled(closing), false);
  await rejectsCode(post(env, ev('e3', 'k3')), 'CLOSED');
  gate.open();
  assert.equal(await closing, undefined);
  assert.deepEqual(ids(readState(env.dir).jobs), ['e1:billing', 'e2:billing']);
  assert.deepEqual((await Promise.all(accepts)).map((result) => result.accepted), [['e1'], ['e2']]);
});

// 超时、取消与关闭: a round that has not selected anything when close is called is empty, whatever the grace.
test('C02 a round still waiting for its turn when the hub closes sends nothing', T, async (t) => {
  const env = await openEnv(t);
  const gate = gateWrite(env.writer);
  const accepted = post(env, ev('e1'));
  const round = env.hub.runDue();
  const closing = env.hub.close(60000);
  gate.open();
  assert.deepEqual(await round, []);
  await Promise.all([accepted, closing]);
  assert.equal(env.calls.length, 0);
  assert.deepEqual(await briefOf(env, 'e1:billing'), PENDING);
  assert.equal(env.clock.active(), 0);
});

// 超时、取消与关闭: once a result has entered settlement, neither close nor a cancel can take it back.
test('C03 a result waiting to be written survives close(0) and an abort', T, async (t) => {
  for (const stop of ['close', 'abort']) {
    const env = await openEnv(t, { plan: () => 'hold' });
    const controller = new AbortController();
    await post(env, ev('e1', 'k1'));
    const round = env.hub.runDue({ signal: controller.signal });
    await waitFor(() => env.calls.length === 1, 'send');
    const gate = gateWrite(env.writer);
    const other = post(env, ev('e2', 'k2'));
    await waitFor(() => gate.entered, 'an earlier write');
    env.calls[0].resolve(200);
    await settleIo();
    const closing = stop === 'close' ? env.hub.close(0) : controller.abort();
    await settleIo();
    gate.open();
    await Promise.all([other, closing]);
    assert.deepEqual(await round, ['e1:billing'], stop);
    assert.deepEqual(await briefOf(env, 'e1:billing'), DELIVERED, stop);
    assert.equal(readState(env.dir).jobs[0].status, 'delivered', stop);
    assert.equal((await env.hub.audit()).filter((row) => row.action === 'delivered').length, 1, stop);
  }
});

// 超时、取消与关闭: with no work in progress close is immediate, and finished work leaves no grace timer behind.
test('C04 a long grace never delays a hub without work and its timer goes with the last request', T, async (t) => {
  const idle = await openEnv(t, { plan: () => 503 });
  await post(idle, ev('e1'));
  await idle.hub.runDue();
  assert.equal(await isSettled(idle.hub.close(60000)), true);
  assert.equal(idle.clock.active(), 0);
  const busy = await openEnv(t, { plan: () => 'hold' });
  await post(busy, ev('e1'));
  const round = busy.hub.runDue();
  await waitFor(() => busy.calls.length === 1, 'send');
  const closing = busy.hub.close(900);
  busy.clock.time = START + 899;
  busy.calls[0].resolve(200);
  assert.deepEqual([await round, await closing], [['e1:billing'], undefined]);
  assert.deepEqual(await briefOf(busy, 'e1:billing'), DELIVERED);
  assert.equal(busy.clock.active(), 0);
});

// 超时、取消与关闭: a result that arrives exactly at the shutdown deadline is not early, so the send is cancelled.
test('C05 an answer in the millisecond of the shutdown deadline is dropped like a cancelled one', T, async (t) => {
  const env = await openEnv(t, { config: { ...ONE, timeoutMs: 60000 }, plan: () => 'hold' });
  await post(env, ev('e1'));
  const round = env.hub.runDue();
  await waitFor(() => env.calls.length === 1, 'send');
  const closing = env.hub.close(500);
  env.clock.time = START + 500;
  env.calls[0].resolve(200);
  // The answer is handled first; only then does the deadline timer get to run.
  await settleIo();
  await env.clock.advance(0);
  await Promise.all([round, closing]);
  assert.deepEqual(await briefOf(env, 'e1:billing'), PENDING);
  assert.deepEqual(await actions(env), ['accepted']);
  const again = await reopen(t, env);
  assert.deepEqual(await again.hub.runDue(), ['e1:billing']);
  assert.equal(again.calls[0].message.attempt, 1);
});

// 超时、取消与关闭: settling and cancelling clear the hub's own timers and never wait for a sender that ignores the signal.
test('C06 with the system clock a closed hub lets its process end although a send never answers', T, async (t) => {
  const dir = tempDir(t);
  const run = runChild(t, dir, `
    const hub = await openHub({ dir, secret: '${SECRET}', config, send: () => new Promise(() => {}) });
    await accept(hub, 'e1');
    const round = hub.runDue();
    while ((await hub.stats()).sending === 0) await new Promise((resolve) => setImmediate(resolve));
    await hub.close(0);
    console.log((await round).join());`);
  // The send timeout alone would hold the process for a minute.
  const slow = new Promise((resolve) => { setTimeout(resolve, 10000, 'still running').unref(); });
  const { status, out, err } = await Promise.race([run, slow]);
  assert.deepEqual([status, out], [0, 'e1:billing\n'], err);
  assert.equal(readState(dir).jobs[0].status, 'pending');
});

// ---------------------------------------------------------------------------------------------------------------------
// HTTP and command line
// ---------------------------------------------------------------------------------------------------------------------

// 接收: repeated signature headers are AUTH; 校验、HTTP 与命令行: header names are case-insensitive.
test('H01 a repeated signature header is AUTH over HTTP even with equal values', T, async (t) => {
  const env = await openEnv(t);
  const port = await listen(t, createServer(env.hub));
  const raw = rawOf(ev('e1'));
  const headers = headersFor(raw, START, 'n1');
  for (const name of Object.keys(headers)) {
    const twice = { ...headers, [name]: [headers[name], headers[name]] };
    assertError(await request(port, 'POST', '/events', { headers: twice, pieces: [raw] }), 401, 'AUTH', name);
  }
  const upper = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toUpperCase(), value]));
  assert.equal((await request(port, 'POST', '/events', { headers: upper, pieces: [raw] })).status, 202);
});

// 接收 and 管理接口: the 65536 byte limit counts what arrives, also without a content-length.
test('H02 chunked bodies one byte over the limit are 413 on both routes and the server goes on', T, async (t) => {
  const env = await openEnv(t);
  const port = await listen(t, createServer(env.hub));
  const base = rawOf(ev('e1'));
  const body = (size) => [base, Buffer.alloc(40000 - base.length, ' '), Buffer.alloc(size - 40000, ' ')];
  const signed = (size, nonce) => headersFor(Buffer.concat(body(size)), START, nonce);
  assertError(await request(port, 'POST', '/events', { headers: signed(65537, 'n1'), pieces: body(65537) }), 413, 'TOO_LARGE');
  assertError(await request(port, 'POST', '/admin/replay', { headers: BEARER, pieces: body(65537) }), 413, 'TOO_LARGE');
  const exact = await request(port, 'POST', '/events', { headers: signed(65536, 'n1'), pieces: body(65536) });
  assert.deepEqual([exact.status, exact.body], [202, { accepted: ['e1'], queued: 1 }]);
});

// 管理接口: query fields are decoded first, may not repeat, and only /admin/dlq takes any.
test('H03 decoded repeats and queries on the old routes are BAD_FILTER', T, async (t) => {
  const env = await openEnv(t);
  const port = await listen(t, createServer(env.hub));
  const raw = rawOf(ev('e1'));
  assertError(await request(port, 'GET', '/stats?x=1'), 400, 'BAD_FILTER');
  assertError(await request(port, 'POST', '/events?x=1', { headers: headersFor(raw, START, 'n1'), pieces: [raw] }), 400, 'BAD_FILTER');
  assert.equal((await env.hub.stats()).accepted, 0);
  const dlq = (query) => request(port, 'GET', `/admin/dlq?${query}`, { headers: BEARER });
  for (const query of ['limit=1&l%69mit=1', 'id=a%3Ab&id=a:b', '%71uarantined=1', 'constructor=1', '__proto__=1']) {
    assertError(await dlq(query), 400, 'BAD_FILTER', query);
  }
  assert.deepEqual((await dlq('l%69mit=1&%6fffset=0')).body, { total: 0, items: [] });
});

// 校验、HTTP 与命令行: HTTP errors print their code, a broken connection prints NETWORK; stdout stays empty.
test('H04 the command line reports a cut answer as NETWORK and passes other error codes on', T, async (t) => {
  let answer;
  const port = await listen(t, http.createServer((req, res) => answer(res)));
  const failure = (err) => ({ code: 1, out: '', err });
  for (const argv of [['stats'], ['diagnose', '--endpoint', 'billing']]) {
    answer = (res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': 200 });
      res.write('{"stats":{}', () => res.destroy());
    };
    assert.deepEqual(await cli(argv, port), failure('NETWORK\n'), argv[0]);
    answer = (res) => res.destroy();
    assert.deepEqual(await cli(argv, port), failure('NETWORK\n'), argv[0]);
    for (const [status, code] of [[503, 'CLOSED'], [500, 'STORAGE'], [404, 'NOT_FOUND']]) {
      answer = (res) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: code }));
      assert.deepEqual(await cli(argv, port), failure(`${code}\n`), argv[0]);
    }
  }
});
