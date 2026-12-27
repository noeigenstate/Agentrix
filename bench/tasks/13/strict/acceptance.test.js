// Stricter acceptance tests for chronomesh. Every test names the section of docs/contracts.md it comes from and relies
// only on what that section says. Business time always comes from an injected manual clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ValidationError, InsufficientFundsError, NotFoundError, ConflictError, LeaseConflictError, InvalidStateError, RateLimitError, CorruptionError,
} from '../src/core/errors.js';
import { createManualClock } from '../src/core/clock.js';
import { crc32 } from '../src/core/crc32.js';
import { writeSnapshot } from '../src/storage/snapshotStore.js';
import { createInitialState, createWalEngine } from '../src/storage/walEngine.js';
import { createEventBus } from '../src/events/eventBus.js';
import { createTokenService } from '../src/security/tokenService.js';
import { can } from '../src/security/rbac.js';
import { createRateLimiter } from '../src/security/rateLimiter.js';
import { createLedgerService } from '../src/billing/ledgerService.js';
import { createScheduler } from '../src/dag/scheduler.js';
import { createLeaseManager } from '../src/dag/leaseManager.js';
import { createWorkerPool } from '../src/dag/workerPool.js';
import { verifySystemIntegrity } from '../src/ops/integrity.js';
import { createHttpServer } from '../src/http/server.js';
import { runCli } from '../src/cli/main.js';
import { createChronoMeshApp } from '../src/app.js';

const T0 = 1_700_000_000_000;
const KEYS = { k1: 'k1-secret-0123456789', k2: 'k2-secret-abcdefghij' };
const OPT = { timeout: 30_000 };
const PROJECT = fileURLToPath(new URL('..', import.meta.url));

// ---------- shared helpers ----------

// Cleanups run newest first, so servers and engines close before their folder is removed.
function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chronomesh-strict-'));
  const closers = [];
  t.after(async () => {
    for (const close of closers.reverse()) {
      try { await close(); } catch { /* cleanup only */ }
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return { root, dataDir: path.join(root, 'data'), onClose: close => closers.push(close) };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const turn = () => new Promise(resolve => setImmediate(resolve));
const ticks = async (n = 20) => { for (let i = 0; i < n; i += 1) await turn(); };

// Waits for a condition, not for a time: the limit only stops a run that would hang.
async function until(pred, what = 'condition') {
  const limit = Date.now() + 15_000;
  while (!pred()) {
    if (Date.now() > limit) throw new Error(`${what} not reached`);
    await turn();
  }
}

function isErr(Cls, code, extra) {
  return e => {
    assert.ok(e instanceof Cls, `expected ${Cls.name}, got ${e?.name}: ${e?.message}`);
    if (code) assert.equal(e.code, code);
    if (extra) extra(e);
    return true;
  };
}

function assertFields(actual, expected) {
  assert.ok(actual && typeof actual === 'object', 'expected an object');
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(actual[key], value, `field ${key}`);
}

const walPath = dataDir => path.join(dataDir, 'wal.log');
const walBytes = dataDir => fs.readFileSync(walPath(dataDir));
const filesOf = dataDir => fs.readdirSync(dataDir).sort();

function frame(lsn, op, data) {
  const payload = Buffer.from(JSON.stringify({ op, at: T0 + lsn, data }));
  const header = Buffer.alloc(24);
  header.write('CMWL', 0, 'latin1');
  header.writeUInt8(1, 4);
  header.writeBigUInt64BE(BigInt(lsn), 8);
  header.writeUInt32BE(payload.length, 16);
  header.writeUInt32BE(crc32(payload, crc32(header.subarray(0, 20))), 20);
  return Buffer.concat([header, payload]);
}
const put = (lsn, v = lsn) => frame(lsn, 'demo.put', { v });

// Splits a healthy log into its frames by the length field of the header.
function framesOf(wal) {
  const frames = [];
  for (let at = 0; at < wal.length; at += frames.at(-1).length) frames.push(wal.subarray(at, at + 24 + wal.readUInt32BE(at + 16)));
  return frames;
}

function demoEngine(dataDir, clock = createManualClock(T0)) {
  const engine = createWalEngine({ dataDir, clock, fsync: false, initialState: () => ({ items: [] }) });
  engine.register('demo.put', (draft, data) => draft.items.push(data.v));
  return engine;
}

async function openDemo(t) {
  const { root, dataDir, onClose } = tempRoot(t);
  const engine = demoEngine(dataDir);
  onClose(() => engine.close());
  await engine.open();
  return { root, dataDir, onClose, engine };
}

async function stack(t, { dir, clock = createManualClock(T0), keys = KEYS, activeKid = 'k1', leaseOpts = {} } = {}) {
  const { dataDir, onClose } = dir ?? tempRoot(t);
  const engine = createWalEngine({ dataDir, clock, fsync: false });
  const tokens = createTokenService({ engine, keys, activeKid, clock });
  const ledger = createLedgerService({ engine });
  const scheduler = createScheduler({ engine });
  const leases = createLeaseManager({ engine, ...leaseOpts });
  onClose(() => engine.close());
  await engine.open();
  return { dataDir, onClose, clock, engine, tokens, ledger, scheduler, leases, events: createEventBus(engine) };
}

async function dagStack(t, { funds = 1_000_000, ...opts } = {}) {
  const s = await stack(t, opts);
  await s.ledger.createTenant({ tenantId: 'acme', name: 'Acme' });
  await s.ledger.createTenant({ tenantId: 'beta', name: 'Beta' });
  for (const tenantId of ['acme', 'beta']) await s.ledger.topUp({ tenantId, amountMicros: funds });
  return s;
}

const job = (id, extra = {}) => ({ id, handler: 'job', ...extra });
const typesOf = list => list.map(e => e.type);
const audit = s => verifySystemIntegrity(s.engine.getState(), { lastLsn: s.engine.getLastLsn() });
const statusOf = run => Object.fromEntries(Object.entries(run.nodes).map(([id, node]) => [id, node.status]));

async function submit(s, nodes, { tenantId = 'acme', ...spec } = {}) {
  await s.scheduler.createWorkflow(tenantId, { workflowId: 'wf', nodes, ...spec });
  return s.scheduler.submitRun({ tenantId, workflowId: 'wf' });
}

async function failNext(s, code = 'BROKEN') {
  const { lease, task } = await s.leases.claim({ tenantId: 'acme', workerId: 'w-1' });
  await s.leases.fail({ tenantId: 'acme', leaseId: lease.leaseId, workerId: 'w-1', epoch: lease.epoch, error: { code, retryable: false } });
  return task.nodeId;
}

async function completeNext(s, output = null) {
  const { lease, task } = await s.leases.claim({ tenantId: 'acme', workerId: 'w-1' });
  await s.leases.complete({ tenantId: 'acme', leaseId: lease.leaseId, workerId: 'w-1', epoch: lease.epoch, output });
  return task.nodeId;
}

function fakeClient(tasks, overrides = {}) {
  const calls = { claim: 0, heartbeat: [], complete: [], fail: [] };
  const queue = [...tasks];
  const accept = name => async args => { calls[name].push(args); return { ok: true }; };
  const client = {
    claim: async () => { calls.claim += 1; return queue.shift() ?? null; },
    heartbeat: accept('heartbeat'), complete: accept('complete'), fail: accept('fail'), ...overrides,
  };
  return { client, calls, queue };
}

function fakeTask({ ttlMs = 3000, timeoutMs = 60_000, handler = 'job' } = {}) {
  const ids = { leaseId: 'lse-000001', runId: 'run-000001', nodeId: 'n1', attempt: 1, epoch: 1 };
  return { lease: { ...ids, tenantId: 'acme', workerId: 'w-1', status: 'ACTIVE', ttlMs }, task: { ...ids, handler, params: {}, timeoutMs } };
}

async function appFixture(t, { defaults = {}, serverOpts = {}, prepare } = {}) {
  const { root, dataDir, onClose } = tempRoot(t);
  if (prepare) prepare(dataDir);
  const clock = createManualClock(T0);
  const app = await createChronoMeshApp({ dataDir, masterKeys: KEYS, activeKid: 'k1', clock, timers: clock, defaults: { fsync: false, ...defaults } });
  onClose(() => app.close());
  for (const tenantId of ['acme', 'beta']) await app.ledger.createTenant({ tenantId, name: tenantId });
  const tokenFor = async role => (await app.tokens.issue({ sub: role, tenantId: 'acme', role })).token;
  const tokens = { owner: await tokenFor('owner'), viewer: await tokenFor('viewer') };
  const server = createHttpServer(app, serverOpts);
  const { port } = await server.listen(0, '127.0.0.1');
  onClose(() => server.close());
  return { root, dataDir, onClose, clock, app, port, tokens };
}

// Sends the path byte for byte and the body in pieces without a content-length.
function send(port, method, target, { token, pieces = [], headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const auth = token ? { authorization: `Bearer ${token}` } : {};
    const chunked = pieces.length ? { 'transfer-encoding': 'chunked' } : {};
    const req = http.request({ host: '127.0.0.1', port, method, path: target, agent: false, headers: { ...auth, ...chunked, ...headers } }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: text ? JSON.parse(text) : null }));
      res.on('error', reject);
    });
    req.on('error', reject);
    for (const piece of pieces) req.write(piece);
    req.end();
  });
}

function sse(port, target, headers) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: target, headers, agent: false }, res => {
      const client = { status: res.statusCode, text: '', ended: false, close: () => req.destroy() };
      client.ids = () => [...client.text.matchAll(/^id: (\d+)$/gm)].map(m => Number(m[1]));
      res.setEncoding('utf8');
      res.on('data', chunk => { client.text += chunk; });
      res.on('close', () => { client.ended = true; });
      res.on('error', () => {});
      resolve(client);
    });
    req.on('error', reject);
  });
}

const childEnv = extra => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(AGENTRIX|CHRONOMESH|NODE_)/.test(k))), ...extra });

// Runs a script of its own process; `lines` grows with its output, `exit` resolves once it ends.
function child(t, code, args = []) {
  const file = ['--input-type=module', '-e', `const src = ${JSON.stringify(new URL('../src/', import.meta.url).href)};\n${code}`, ...args];
  const proc = spawn(process.execPath, file, { cwd: PROJECT, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const run = { proc, out: '', err: '' };
  proc.stdout.setEncoding('utf8').on('data', chunk => { run.out += chunk; });
  proc.stderr.setEncoding('utf8').on('data', chunk => { run.err += chunk; });
  run.exit = new Promise(resolve => proc.on('close', (status, signal) => resolve({ status, signal })));
  t.after(() => { if (proc.exitCode === null) proc.kill('SIGKILL'); });
  return run;
}

async function cli(argv, io) {
  let out = '';
  let err = '';
  const code = await runCli(argv, { ...io, stdout: { write: s => { out += s; return true; } }, stderr: { write: s => { err += s; return true; } } });
  return { code, out, err };
}

// ======================================================================
// Storage: §3
// ======================================================================

// §3.1 the payload limit, §3.3 commit step 5: nothing changes until the frame is on disk.
test('§3.3 a commit whose payload is over 16 MiB changes nothing and the next commit still works', OPT, async t => {
  const { dataDir, onClose, engine } = await openDemo(t);
  await engine.commit('demo.put', { v: 'a' });
  const before = walBytes(dataDir);
  let notified = 0;
  engine.onCommit(() => { notified += 1; });
  await assert.rejects(engine.commit('demo.put', { v: 'x'.repeat(16_777_216) }), isErr(ValidationError, 'WAL_FRAME_TOO_LARGE'));
  assert.deepEqual(engine.getState(), { items: ['a'] });
  assert.equal(engine.getLastLsn(), 1);
  assert.equal(notified, 0);
  assert.ok(walBytes(dataDir).equals(before));
  assert.equal((await engine.commit('demo.put', { v: 'b' })).lsn, 2);
  await engine.close();
  const again = demoEngine(dataDir);
  onClose(() => again.close());
  await again.open();
  assert.deepEqual(again.getState(), { items: ['a', 'b'] });
});

// §3.2 data folder rule and writeSnapshot failure, §3.3 compact. A folder in the way stops the rename on every system.
test('§3.2 a failed compaction keeps the log, leaves no temp file and the engine goes on', OPT, async t => {
  const { dataDir, engine } = await openDemo(t);
  for (const v of ['a', 'b']) await engine.commit('demo.put', { v });
  const snapshot = path.join(dataDir, 'snapshot.json');
  fs.mkdirSync(path.join(snapshot, 'in-the-way'), { recursive: true });
  const before = walBytes(dataDir);
  await assert.rejects(engine.compact());
  assert.deepEqual(filesOf(dataDir), ['snapshot.json', 'wal.log']);
  assert.ok(walBytes(dataDir).equals(before));
  assert.equal((await engine.commit('demo.put', { v: 'c' })).lsn, 3);
  fs.rmSync(snapshot, { recursive: true });
  assert.deepEqual(await engine.compact(), { lastLsn: 3 });
  assert.equal(walBytes(dataDir).length, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(snapshot, 'utf8')).state, { items: ['a', 'b', 'c'] });
});

// §3.3 compact runs in the same FIFO lock as the commits.
test('§3.3 a compaction queued between commits snapshots exactly the commits before it', OPT, async t => {
  const { dataDir, onClose, engine } = await openDemo(t);
  const commit = v => engine.commit('demo.put', { v });
  const work = [commit(1), commit(2), commit(3), engine.compact(), commit(4), commit(5)];
  const results = await Promise.all(work);
  assert.deepEqual(results.map(r => r.lsn ?? r.lastLsn), [1, 2, 3, 3, 4, 5]);
  assert.deepEqual(framesOf(walBytes(dataDir)).map(f => Number(f.readBigUInt64BE(8))), [4, 5]);
  await engine.close();
  const again = demoEngine(dataDir);
  onClose(() => again.close());
  assert.deepEqual(await again.open(), { lastLsn: 5, snapshotLsn: 3, replayedFrames: 2, skippedFrames: 0, truncatedBytes: 0 });
  assert.deepEqual(again.getState().items, [1, 2, 3, 4, 5]);
});

// §3.3 close waits for what is queued, then refuses, and may be called twice.
test('§3.3 close() finishes every commit already queued and refuses later ones', OPT, async t => {
  const { dataDir, engine } = await openDemo(t);
  const queued = Array.from({ length: 20 }, (_, i) => engine.commit('demo.put', { v: i }));
  const closing = engine.close();
  const late = assert.rejects(engine.commit('demo.put', { v: 'late' }), isErr(InvalidStateError, 'ENGINE_NOT_OPEN'));
  await closing;
  assert.deepEqual((await Promise.all(queued)).map(r => r.lsn), Array.from({ length: 20 }, (_, i) => i + 1));
  await late;
  await engine.close();
  await assert.rejects(engine.compact(), isErr(InvalidStateError, 'ENGINE_NOT_OPEN'));
  assert.equal(engine.getState().items.length, 20);
  assert.equal(framesOf(walBytes(dataDir)).length, 20);
});

// §3.4 step 3: a tail torn at any byte is cut off, and the log is healthy again afterwards.
test('§3.4 a last frame torn at any byte is cut off and the log can be written and read again', OPT, async t => {
  const { root, onClose } = tempRoot(t);
  const last = put(3);
  const intact = Buffer.concat([put(1), put(2)]);
  for (let cut = 1; cut < last.length; cut += 1) {
    const dataDir = path.join(root, `cut-${cut}`);
    fs.mkdirSync(dataDir);
    fs.writeFileSync(walPath(dataDir), Buffer.concat([intact, last.subarray(0, cut)]));
    const engine = demoEngine(dataDir);
    onClose(() => engine.close());
    assert.equal((await engine.open()).truncatedBytes, cut);
    assert.ok(walBytes(dataDir).equals(intact), `cut ${cut}`);
    await engine.commit('demo.put', { v: 'new' });
    await engine.close();
    const again = demoEngine(dataDir);
    onClose(() => again.close());
    assertFields(await again.open(), { lastLsn: 3, replayedFrames: 3, truncatedBytes: 0 });
    assert.deepEqual(again.getState().items, [1, 2, 'new'], `cut ${cut}`);
    await again.close();
  }
});

// §3.4 steps 3 and 5 together: power lost between the snapshot and emptying a log whose tail is torn.
test('§3.4 a log of only snapshotted frames plus a torn tail ends up empty and keeps counting', OPT, async t => {
  const { dataDir, onClose } = tempRoot(t);
  fs.mkdirSync(dataDir);
  writeSnapshot(dataDir, { lastLsn: 2, state: { items: [1, 2] } }, { fsync: false });
  fs.writeFileSync(walPath(dataDir), Buffer.concat([put(1), put(2), put(3).subarray(0, 30)]));
  const engine = demoEngine(dataDir);
  onClose(() => engine.close());
  assert.deepEqual(await engine.open(), { lastLsn: 2, snapshotLsn: 2, replayedFrames: 0, skippedFrames: 2, truncatedBytes: 30 });
  assert.equal(walBytes(dataDir).length, 0);
  assert.equal((await engine.commit('demo.put', { v: 3 })).lsn, 3);
  await engine.close();
  const again = demoEngine(dataDir);
  onClose(() => again.close());
  assertFields(await again.open(), { lastLsn: 3, replayedFrames: 1, skippedFrames: 0 });
  assert.deepEqual(again.getState().items, [1, 2, 3]);
});

// §3.4 step 3 "the first problem decides", step 6 "stays unopened", §3.3 read() before open shows the initial state.
test('§3.4 the first problem decides, and a failed open leaves the engine unopened with its initial state', OPT, async t => {
  const { dataDir, onClose } = tempRoot(t);
  fs.mkdirSync(dataDir);
  const broken = put(9);
  broken[broken.length - 2] ^= 0xFF;
  const files = [
    [[put(1), put(2), put(4), broken, put(5)], 'WAL_LSN_GAP'],
    [[put(1), put(2), broken, put(4), put(9)], 'WAL_CORRUPT'],
  ];
  const engine = demoEngine(dataDir);
  onClose(() => engine.close());
  for (const [frames, code] of files) {
    const bytes = Buffer.concat(frames);
    fs.writeFileSync(walPath(dataDir), bytes);
    await assert.rejects(engine.open(), isErr(CorruptionError, code));
    assert.equal(engine.isOpen(), false);
    assert.deepEqual(engine.getState(), { items: [] }, code);
    await assert.rejects(engine.commit('demo.put', { v: 1 }), isErr(InvalidStateError, 'ENGINE_NOT_OPEN'));
    assert.ok(walBytes(dataDir).equals(bytes));
  }
  fs.writeFileSync(walPath(dataDir), Buffer.concat([put(1), put(2)]));
  assertFields(await engine.open(), { lastLsn: 2, replayedFrames: 2 });
  assert.deepEqual(engine.getState(), { items: [1, 2] });
});

// §3.3 reducers depend on (draft, data, ctx) only, so replay cannot depend on the clock, keys or limits of the next process.
test('§3.3 replay gives the same state under another clock, key set and lease configuration', OPT, async t => {
  const dir = tempRoot(t);
  const s = await dagStack(t, { dir, leaseOpts: { maxConcurrentWorkers: 5, defaultLeaseTtlMs: 7000 } });
  const old = await s.tokens.issue({ sub: 'ann', tenantId: 'acme', role: 'owner' });
  await submit(s, ['a', 'b', 'c'].map(id => job(id, { maxRetries: 2, pricing: { baseMicros: 10, perSecMicros: 3 } })));
  for (const workerId of ['w-1', 'w-2', 'w-3']) await s.leases.claim({ tenantId: 'acme', workerId });
  s.clock.advance(7000);
  await s.leases.reclaimExpired();
  const state = s.engine.getState();
  await s.engine.close();
  const later = createManualClock(T0 + 86_400_000);
  const next = await stack(t, { dir, clock: later, keys: { k2: KEYS.k2 }, activeKid: 'k2', leaseOpts: { maxConcurrentWorkers: 1, defaultLeaseTtlMs: 1000 } });
  assert.deepEqual(next.engine.getState(), state);
  assert.equal(next.tokens.get(old.jti).kid, 'k1');
  assert.equal((await next.tokens.issue({ sub: 'bob', tenantId: 'acme', role: 'owner' })).jti, 'tok-000002');
});

// §3.3 a commit resolves only once its frame is on disk: a process killed right after an answer keeps that answer.
test('§3.3 every commit acknowledged before a hard kill is there after recovery', OPT, async t => {
  const { dataDir, onClose } = tempRoot(t);
  const run = child(t, `
    const fs = await import('node:fs');
    const { createChronoMeshApp } = await import(src + 'app.js');
    const app = await createChronoMeshApp({ dataDir: process.argv[1], masterKeys: ${JSON.stringify(KEYS)}, activeKid: 'k1' });
    await app.ledger.createTenant({ tenantId: 'acme', name: 'Acme' });
    for (let i = 1; i <= 40; i += 1) {
      app.ledger.topUp({ tenantId: 'acme', amountMicros: i }).then(tx => {
        fs.writeSync(1, tx.txId + ' ' + tx.amountMicros + '\\n');
        if (i === 25) process.kill(process.pid, 'SIGKILL');
      });
    }`, [dataDir]);
  await run.exit;
  const acknowledged = run.out.trim().split('\n').map(text => text.split(' '));
  assert.ok(acknowledged.length >= 25, `${run.out}${run.err}`);
  const s = await stack(t, { dir: { dataDir, onClose } });
  for (const [txId, amount] of acknowledged) assert.equal(s.ledger.getTransaction(txId).amountMicros, Number(amount));
  assert.equal(audit(s).ok, true);
  const total = s.ledger.listTransactions().items.length;
  assert.equal((await s.ledger.topUp({ tenantId: 'acme', amountMicros: 1 })).txId, `tx-${String(total + 1).padStart(6, '0')}`);
});

// §4 events and business changes share one commit, §7.4-7.5 "in one commit", §8: any prefix of the log is a consistent system.
test('§8 recovering any prefix of a busy log gives the live state of that moment and a clean audit', OPT, async t => {
  const s = await dagStack(t);
  const live = new Map([[4, s.engine.getState()]]);
  s.engine.onCommit(({ lsn }) => live.set(lsn, s.engine.getState()));
  const priced = { timeoutMs: 2000, pricing: { baseMicros: 100, retryMicros: 20, perSecMicros: 10 } };
  const run = await submit(s, [job('a', { ...priced, maxRetries: 1, backoffBaseMs: 0 }), job('b', { ...priced, deps: ['a'] }), job('c', priced)],
    { onFailure: 'SKIP_DOWNSTREAM' });
  await s.leases.claim({ tenantId: 'acme', workerId: 'w-1', leaseTtlMs: 1000 });
  s.clock.advance(1500);
  assert.equal(await failNext(s), 'a');
  assert.equal(await completeNext(s), 'c');
  await s.scheduler.replayDlq({ tenantId: 'acme', dlqId: 'dlq-000001' });
  await completeNext(s);
  await completeNext(s);
  assert.equal(s.scheduler.getRun('acme', run.runId).status, 'SUCCEEDED');
  const other = await s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' });
  await s.leases.claim({ tenantId: 'acme', workerId: 'w-1' });
  await s.scheduler.cancelRun({ tenantId: 'acme', runId: other.runId });
  const frames = framesOf(walBytes(s.dataDir));
  assert.equal(frames.length, s.engine.getLastLsn());
  for (let lsn = 4; lsn <= frames.length; lsn += 1) {
    const dataDir = path.join(s.dataDir, '..', `prefix-${lsn}`);
    fs.mkdirSync(dataDir);
    fs.writeFileSync(walPath(dataDir), Buffer.concat(frames.slice(0, lsn)));
    const back = await stack(t, { dir: { dataDir, onClose: s.onClose } });
    assert.deepEqual(back.engine.getState(), live.get(lsn), `prefix ${lsn}`);
    assert.deepEqual(audit(back).issues, [], `prefix ${lsn}`);
    await back.engine.close();
  }
});

// ======================================================================
// Ids, money, limits: §0, §5, §6
// ======================================================================

// §0.4 the id patterns allow names that every JavaScript object already has.
test('§0.4 ids such as constructor are ordinary ids, missing until created', OPT, async t => {
  const s = await stack(t);
  assert.throws(() => s.ledger.getTenant('constructor'), NotFoundError);
  assert.throws(() => s.ledger.getBalance('constructor'), NotFoundError);
  await assert.rejects(s.ledger.topUp({ tenantId: 'constructor', amountMicros: 1 }), NotFoundError);
  await assert.rejects(s.leases.claim({ tenantId: 'constructor', workerId: 'w-1' }), NotFoundError);
  await assert.rejects(s.tokens.issue({ sub: 'x', tenantId: 'constructor', role: 'owner' }), NotFoundError);
  assert.equal(s.tokens.get('constructor'), null);
  await assert.rejects(s.tokens.revoke({ jti: 'constructor' }), NotFoundError);
  // Not of the form run-000001, so it may be refused as malformed before it is looked up.
  assert.throws(() => s.scheduler.getRun(null, 'constructor'), error => error instanceof ValidationError || error instanceof NotFoundError);
  assert.equal(can('constructor', 'length'), false);
  assert.equal((await s.ledger.createTenant({ tenantId: 'constructor', name: 'C' })).tenantId, 'constructor');
  await s.ledger.topUp({ tenantId: 'constructor', amountMicros: 5, idempotencyKey: 'toString' });
  const nodes = [job('constructor'), job('valueOf', { deps: ['constructor'], params: { v: '$nodes.constructor.name' } })];
  await s.scheduler.createWorkflow('constructor', { workflowId: 'constructor', nodes });
  await s.scheduler.submitRun({ tenantId: 'constructor', workflowId: 'constructor' });
  const { lease } = await s.leases.claim({ tenantId: 'constructor', workerId: 'w-1' });
  await s.leases.complete({ tenantId: 'constructor', leaseId: lease.leaseId, workerId: 'w-1', epoch: 1, output: {} });
  // An output without its own `name` cannot be resolved, even though every function has one.
  assertFields(s.scheduler.getRun(null, 'run-000001').nodes.valueOf.lastError, { code: 'TEMPLATE_UNRESOLVED' });
});

// §0.1 every amount is a safe integer, so a sum that would leave that range has to be refused.
test('§0.1 a top-up that would push a balance past the safe integers is refused and changes nothing', OPT, async t => {
  const s = await stack(t);
  await s.ledger.createTenant({ tenantId: 'acme', name: 'Acme' });
  await s.ledger.topUp({ tenantId: 'acme', amountMicros: Number.MAX_SAFE_INTEGER });
  const state = s.engine.getState();
  const wal = walBytes(s.dataDir);
  await assert.rejects(s.ledger.topUp({ tenantId: 'acme', amountMicros: 1 }));
  assert.deepEqual(s.engine.getState(), state);
  assert.ok(walBytes(s.dataDir).equals(wal));
  assert.equal(s.ledger.getBalance('acme').availableMicros, Number.MAX_SAFE_INTEGER);
  assert.equal(audit(s).ok, true);
});

// §8 check 3 compares a tenant's HELD balance with its own open holds, for every id that §0.4 allows.
test('§8 the audit of a healthy tenant named constructor finds nothing', OPT, async t => {
  const s = await stack(t);
  await s.ledger.createTenant({ tenantId: 'constructor', name: 'C' });
  assert.deepEqual(audit(s).issues, []);
  await s.ledger.topUp({ tenantId: 'constructor', amountMicros: 5 });
  await s.ledger.createHold({ tenantId: 'constructor', amountMicros: 3 });
  assert.deepEqual(audit(s).issues, []);
});

// §6.2 all four writes share one (tenant, key) namespace, are kept in the state, and are decided before the 422 checks.
test('§6.2 one key serves one write of any kind, also under concurrency and after compaction and restart', OPT, async t => {
  const dir = tempRoot(t);
  const s = await dagStack(t, { dir });
  const reused = isErr(ConflictError, 'IDEMPOTENCY_KEY_REUSED');
  const topup = await s.ledger.topUp({ tenantId: 'acme', amountMicros: 9, idempotencyKey: 'k-top' });
  const { hold } = await s.ledger.createHold({ tenantId: 'acme', amountMicros: 50, idempotencyKey: 'k-hold' });
  await assert.rejects(s.ledger.settleHold({ holdId: hold.holdId, actualMicros: 5, idempotencyKey: 'k-top' }), reused);
  await assert.rejects(s.ledger.reverseTx({ txId: topup.txId, idempotencyKey: 'k-hold' }), reused);
  const settle = () => s.ledger.settleHold({ holdId: hold.holdId, actualMicros: 30, idempotencyKey: 'k-settle' });
  const settled = await Promise.all([settle(), settle(), settle(), settle()]);
  assert.equal(new Set(settled.map(r => r.tx.txId)).size, 1);
  await assert.rejects(s.ledger.settleHold({ holdId: hold.holdId, actualMicros: 31, idempotencyKey: 'k-settle' }), reused);
  await assert.rejects(s.ledger.topUp({ tenantId: 'acme', amountMicros: 9, idempotencyKey: 'k-settle' }), reused);
  assert.equal((await s.ledger.topUp({ tenantId: 'beta', amountMicros: 9, idempotencyKey: 'k-settle' })).kind, 'TOPUP');
  // §7.4 runs keep their own keys, and a repeated submission returns the run as it is now.
  await s.scheduler.createWorkflow('acme', { workflowId: 'wf', nodes: [job('a')] });
  const order = { tenantId: 'acme', workflowId: 'wf', idempotencyKey: 'k-top' };
  const run = await s.scheduler.submitRun(order);
  await s.scheduler.cancelRun({ tenantId: 'acme', runId: run.runId });
  await s.engine.compact();
  await s.engine.close();
  const next = await stack(t, { dir });
  assert.equal((await next.ledger.settleHold({ holdId: hold.holdId, actualMicros: 30, idempotencyKey: 'k-settle' })).tx.txId, settled[0].tx.txId);
  assert.equal((await next.ledger.topUp({ tenantId: 'acme', amountMicros: 9, idempotencyKey: 'k-top' })).txId, topup.txId);
  assertFields(await next.scheduler.submitRun(order), { runId: run.runId, status: 'CANCELLED' });
  await assert.rejects(next.ledger.createHold({ tenantId: 'acme', amountMicros: 51, idempotencyKey: 'k-hold' }), reused);
  assert.equal(walBytes(dir.dataDir).length, 0);
});

// §5.3 elapsed = max(0, now - lastMs) and lastMs = now, also when the clock was set back.
test('§5.3 a clock set back neither drains the bucket nor refills it early', () => {
  let now = 10_000;
  const limiter = createRateLimiter({ clock: { now: () => now }, limits: { api: { capacity: 3, refillPerSec: 1 } } });
  assert.equal(limiter.consume('acme').remaining, 2);
  now = 4_000;
  assert.equal(limiter.peek('acme').tokensMilli, 2000);
  assert.equal(limiter.consume('acme').remaining, 1);
  assert.equal(limiter.consume('acme').remaining, 0);
  now = 4_400;
  assert.throws(() => limiter.consume('acme'), isErr(RateLimitError, 'RATE_LIMITED', e => assert.equal(e.details.retryAfterMs, 600)));
  now = 5_000;
  assert.equal(limiter.consume('acme').remaining, 0);
});

// ======================================================================
// Leases, dead letters and the worker pool: §7
// ======================================================================

// §7.3 an expired attempt is billed up to expiresAt and never past timeoutMs, however late it is found.
test('§7.3 an expired lease found much later is billed to its expiry and capped by the timeout', OPT, async t => {
  const s = await dagStack(t);
  const pricing = { baseMicros: 100, perSecMicros: 10 };
  const run = await submit(s, [job('capped', { timeoutMs: 2000, pricing }), job('expired', { timeoutMs: 60_000, pricing })], { onFailure: 'SKIP_DOWNSTREAM' });
  await s.leases.claim({ tenantId: 'acme', workerId: 'w-1', leaseTtlMs: 9000 });
  await s.leases.claim({ tenantId: 'acme', workerId: 'w-1', leaseTtlMs: 4001 });
  s.clock.advance(3_600_000);
  assert.deepEqual(await s.leases.reclaimExpired(), ['lse-000001', 'lse-000002']);
  const done = s.scheduler.getRun('acme', run.runId);
  assert.deepEqual([done.nodes.capped.costMicros, done.nodes.expired.costMicros], [120, 150]);
  assertFields(done, { status: 'FAILED', costMicros: 270, unsettledMicros: 0, holdId: null, finishedAt: s.clock.now() });
  assert.deepEqual(s.ledger.getBalance('acme'), { tenantId: 'acme', availableMicros: 1_000_000 - 270, heldMicros: 0 });
});

// §7.5 claim step 1 reclaims for all tenants, even when the caller then gets nothing.
test('§7.5 a claim that finds no work still reclaims the expired leases of every tenant in one commit', OPT, async t => {
  const s = await dagStack(t);
  const run = await submit(s, [job('a', { pricing: { baseMicros: 40 } }), job('b')], { tenantId: 'beta' });
  for (let i = 0; i < 2; i += 1) await s.leases.claim({ tenantId: 'beta', workerId: 'w-1', leaseTtlMs: 1000 });
  s.clock.advance(1000);
  const lsn = s.engine.getLastLsn();
  const last = s.events.lastEventId();
  assert.equal(await s.leases.claim({ tenantId: 'acme', workerId: 'w-9' }), null);
  assert.equal(s.engine.getLastLsn(), lsn + 1);
  const events = s.events.list({ afterEventId: last });
  assert.ok(events.every(e => e.tenantId === 'beta' && e.lsn === lsn + 1));
  assert.deepEqual(events.map(e => [e.type, e.nodeId]), [
    ['node.lease_expired', 'a'], ['node.dead_lettered', 'a'], ['node.lease_expired', 'b'], ['node.dead_lettered', 'b'],
    ['run.failed', null], ['billing.settle', null],
  ]);
  assert.equal(s.scheduler.getRun('beta', run.runId).status, 'FAILED');
  assert.equal(s.ledger.getBalance('beta').heldMicros, 0);
  assert.equal(await s.leases.claim({ tenantId: 'acme', workerId: 'w-9' }), null);
  assert.equal(s.engine.getLastLsn(), lsn + 1);
});

// §7.4 replayDlq step 1: nodes behind another dead letter stay skipped.
test('§7.4 replaying one of two dead letters only wakes what does not depend on the other', OPT, async t => {
  const s = await dagStack(t);
  const pricing = { baseMicros: 100 };
  const node = (id, deps = []) => job(id, { deps, pricing });
  const run = await submit(s, [node('a'), node('b'), node('c', ['a']), node('d', ['b']), node('e', ['c', 'd'])], { onFailure: 'SKIP_DOWNSTREAM' });
  await failNext(s);
  await failNext(s);
  const replay = dlqId => s.scheduler.replayDlq({ tenantId: 'acme', dlqId, extraRetries: 0 });
  const first = await replay('dlq-000001');
  assert.deepEqual(statusOf(first), { a: 'READY', b: 'DEAD_LETTERED', c: 'WAITING', d: 'SKIPPED', e: 'SKIPPED' });
  assert.equal(s.ledger.getHold(first.holdId).amountMicros, 200);
  await assert.rejects(replay('dlq-000002'), isErr(InvalidStateError, 'RUN_NOT_FAILED'));
  assert.deepEqual([await completeNext(s), await completeNext(s)], ['a', 'c']);
  assert.equal(s.scheduler.getRun('acme', run.runId).status, 'FAILED');
  const second = await replay('dlq-000002');
  assert.deepEqual(statusOf(second), { a: 'SUCCEEDED', b: 'READY', c: 'SUCCEEDED', d: 'WAITING', e: 'WAITING' });
  assert.equal(s.ledger.getHold(second.holdId).amountMicros, 300);
  assert.deepEqual([await completeNext(s), await completeNext(s), await completeNext(s)], ['b', 'd', 'e']);
  assertFields(s.scheduler.getRun('acme', run.runId), { status: 'SUCCEEDED', costMicros: 700, holdIds: ['hld-000001', 'hld-000002', 'hld-000003'] });
  assert.equal(audit(s).ok, true);
});

// §7.4 replayDlq steps 2 and 3: an unresolved template or missing funds undoes the whole replay.
test('§7.4 a replay that cannot resolve its parameters or pay its hold changes nothing', OPT, async t => {
  const s = await dagStack(t, { funds: 1000 });
  await submit(s, [job('a', { pricing: { baseMicros: 600 } }), job('b', { deps: ['a'] })]);
  await failNext(s);
  const state = s.engine.getState();
  const wal = walBytes(s.dataDir);
  const replay = extra => s.scheduler.replayDlq({ tenantId: 'acme', dlqId: 'dlq-000001', ...extra });
  await assert.rejects(replay({ overrideParams: { x: { y: ['$input.missing'] } } }), isErr(ValidationError, 'TEMPLATE_UNRESOLVED'));
  await assert.rejects(replay({ extraRetries: 0 }), isErr(InsufficientFundsError, 'INSUFFICIENT_FUNDS', e => {
    assert.deepEqual(e.details, { tenantId: 'acme', availableMicros: 400, requiredMicros: 600 });
  }));
  assert.deepEqual(s.engine.getState(), state);
  assert.ok(walBytes(s.dataDir).equals(wal));
  await s.ledger.topUp({ tenantId: 'acme', amountMicros: 200 });
  assertFields(await replay({ extraRetries: 0 }), { status: 'RUNNING', holdId: 'hld-000002' });
});

// §7.4 cancelRun + §7.5 fencing + §7.6 step 4: the worker learns of a cancellation by its next heartbeat.
test('§7.6 cancelling a run stops the worker at its next heartbeat and only finished work is billed', OPT, async t => {
  const s = await dagStack(t);
  const pricing = { baseMicros: 100 };
  const run = await submit(s, [job('a', { pricing }), job('b', { deps: ['a'], pricing }), job('c', { deps: ['b'], pricing })]);
  const started = deferred();
  const bind = name => args => s.leases[name]({ tenantId: 'acme', ...args });
  const pool = createWorkerPool({
    client: { claim: bind('claim'), heartbeat: bind('heartbeat'), complete: bind('complete'), fail: bind('fail') },
    workerId: 'w-1', timers: s.clock,
    handlers: { job: (params, ctx) => (ctx.nodeId === 'a' ? 'ok' : new Promise(() => started.resolve(ctx.signal))) },
  });
  const idle = pool.runUntilIdle();
  const signal = await started.promise;
  await until(() => s.clock.pendingTimers() === 2, 'timeout and heartbeat timers');
  await s.scheduler.cancelRun({ tenantId: 'acme', runId: run.runId });
  assert.equal(signal.aborted, false);
  s.clock.advance(3333);
  assertFields(await idle, { claimed: 2, completed: 1, failed: 0, lost: 1, inFlight: 0 });
  assert.equal(signal.aborted, true);
  assert.equal(s.clock.pendingTimers(), 0);
  const done = s.scheduler.getRun('acme', run.runId);
  assert.deepEqual(statusOf(done), { a: 'SUCCEEDED', b: 'CANCELLED', c: 'CANCELLED' });
  assertFields(done, { status: 'CANCELLED', costMicros: 100, unsettledMicros: 0 });
  assert.deepEqual(s.ledger.getBalance('acme'), { tenantId: 'acme', availableMicros: 1_000_000 - 100, heldMicros: 0 });
});

// §7.6 steps 1, 3 and 5: answered heartbeats keep their beat; after a timeout the handler's end no longer matters.
test('§7.6 heartbeats go on until the timeout, and a handler failing after its timeout is ignored', OPT, async () => {
  const clock = createManualClock(0);
  const fake = fakeClient([fakeTask({ timeoutMs: 3500 })]);
  const gate = deferred();
  let signal = null;
  const pool = createWorkerPool({
    client: fake.client, workerId: 'w-1', timers: clock,
    handlers: { job: (params, ctx) => { signal = ctx.signal; return gate.promise; } },
  });
  const idle = pool.runUntilIdle();
  await until(() => signal && clock.pendingTimers() === 2, 'task start');
  for (let n = 1; n <= 3; n += 1) {
    clock.advance(1000);
    await ticks();
    assert.equal(fake.calls.heartbeat.length, n);
  }
  clock.advance(500);
  const stats = await idle;
  assertFields(stats, { failed: 1, completed: 0, lost: 0, inFlight: 0 });
  assert.equal(signal.aborted, true);
  // An unhandled rejection here would fail the test run.
  gate.reject(new Error('too late'));
  await ticks();
  assert.deepEqual(fake.calls.fail.map(f => f.error.code), ['TIMEOUT']);
  assert.equal(fake.calls.complete.length, 0);
  assert.deepEqual(pool.stats(), stats);
  assert.equal(clock.pendingTimers(), 0);
});

// §7.6 start(): a rejected claim waits one poll interval like an empty one.
test('§7.6 a running pool survives rejected claims and picks up work after the next poll', OPT, async () => {
  const clock = createManualClock(0);
  const answers = [() => { throw new RateLimitError('slow down'); }, () => { throw new Error('network'); }, () => fakeTask()];
  let claims = 0;
  const fake = fakeClient([], { claim: async () => { claims += 1; return answers.shift()?.() ?? null; } });
  const pool = createWorkerPool({ client: fake.client, workerId: 'w-1', timers: clock, pollIntervalMs: 40, handlers: { job: async () => 'done' } });
  pool.start();
  for (let n = 1; n <= 2; n += 1) {
    await until(() => claims === n && clock.pendingTimers() === 1, `claim ${n}`);
    clock.advance(39);
    await ticks();
    assert.equal(claims, n);
    clock.advance(1);
  }
  await until(() => fake.calls.complete.length === 1, 'the task');
  assertFields(await pool.stop(), { claimed: 1, completed: 1, failed: 0, inFlight: 0 });
  assert.equal(clock.pendingTimers(), 0);
});

// ======================================================================
// HTTP and SSE: §9
// ======================================================================

// §9.2 open replays ALL persisted events after the id; events.list alone returns 1000 at most by default.
test('§9.2 a stream resumed far back replays every missed event of its tenant, not just a page', OPT, async t => {
  const fx = await appFixture(t, {
    prepare: dataDir => {
      const state = createInitialState();
      for (let i = 1; i <= 2600; i += 1) {
        const tenantId = i % 2 ? 'acme' : 'beta';
        state.events.items.push({ eventId: i, lsn: i, at: T0, tenantId, type: 'billing.topup', runId: null, nodeId: null, data: { n: i } });
      }
      state.events.lastEventId = 2600;
      fs.mkdirSync(dataDir);
      writeSnapshot(dataDir, { lastLsn: 2600, state }, { fsync: false });
    },
  });
  const client = await sse(fx.port, '/v1/events/stream', { authorization: `Bearer ${fx.tokens.owner}`, 'last-event-id': '3' });
  fx.onClose(() => client.close());
  await fx.app.ledger.topUp({ tenantId: 'acme', amountMicros: 1 });
  const last = fx.app.events.lastEventId();
  await until(() => client.ids().includes(last), 'the live event');
  const expected = fx.app.events.list({ tenantId: 'acme', afterEventId: 3, limit: 100_000 }).map(e => e.eventId);
  assert.ok(expected.length > 1290);
  assert.deepEqual(client.ids(), expected);
});

// §9.2 "when the connection closes: unsubscribe and clear the timer".
test('§9.2 a client that goes away frees its timer while the other streams go on', OPT, async t => {
  const fx = await appFixture(t, { serverOpts: { sseHeartbeatMs: 1000 } });
  const headers = { authorization: `Bearer ${fx.tokens.owner}` };
  const gone = await sse(fx.port, '/v1/events/stream', headers);
  const stays = await sse(fx.port, '/v1/events/stream', headers);
  fx.onClose(() => stays.close());
  await until(() => fx.clock.pendingTimers() === 2, 'two ping timers');
  gone.close();
  await until(() => fx.clock.pendingTimers() === 1, 'the freed ping timer');
  await fx.app.ledger.topUp({ tenantId: 'acme', amountMicros: 1 });
  await until(() => stays.ids().length === 1, 'the live event');
  for (let n = 1; n <= 2; n += 1) {
    fx.clock.advance(1000);
    await until(() => stays.text.split(': ping\n\n').length === n + 1, `ping ${n}`);
  }
  assert.equal(fx.clock.pendingTimers(), 1);
});

// §9.1 readJsonBody counts the bytes really read; the limit itself is still allowed.
test('§9.1 a chunked body is measured in bytes: 1 MiB passes, one byte more is 413', OPT, async t => {
  const fx = await appFixture(t);
  const post = pieces => send(fx.port, 'POST', '/v1/billing/topup', { token: fx.tokens.owner, pieces });
  const json = '{"amountMicros":5}';
  const pad = Buffer.alloc(1_048_576 - json.length, ' ');
  const exact = await post([json.slice(0, 1), pad.subarray(0, 500_000), pad.subarray(500_000), json.slice(1)].map(p => Buffer.from(p)));
  assert.equal(exact.status, 201);
  const over = await post([Buffer.from(json), pad, Buffer.from(' ')]);
  assert.deepEqual([over.status, over.json.error.code], [413, 'PAYLOAD_TOO_LARGE']);
  // Fewer than 1 Mi characters, but more than 1 MiB of UTF-8.
  const wide = await post([Buffer.from(`{"amountMicros":5,"memo":"${'汉'.repeat(349_520)}"}`)]);
  assert.equal(wide.status, 413);
  assert.equal(fx.app.ledger.getBalance('acme').availableMicros, 5);
});

// §0.3 and §9.3 steps 1-7: route, 401, 403, 429, 413, 400, 404, and only step 5 spends a token.
test('§9.3 the first failing step answers, and only requests past authorization spend a token', OPT, async t => {
  const fx = await appFixture(t, { defaults: { rateLimits: { api: { capacity: 3, refillPerSec: 1 }, submit: { capacity: 1, refillPerSec: 1 } } }, serverOpts: { bodyLimitBytes: 64 } });
  const { owner, viewer } = fx.tokens;
  const big = [Buffer.alloc(80, '{')];
  const answer = async (...args) => {
    const res = await send(fx.port, ...args);
    return [res.status, res.json.error.code, res.headers['x-ratelimit-remaining'] ?? null];
  };
  const missing = '/v1/billing/tx/tx-000099/reverse';
  assert.deepEqual(await answer('POST', '/v1/nowhere', { pieces: big }), [404, 'ROUTE_NOT_FOUND', null]);
  assert.deepEqual(await answer('POST', '/v1/billing/balance', { pieces: big }), [405, 'METHOD_NOT_ALLOWED', null]);
  assert.deepEqual(await answer('POST', missing, { pieces: big }), [401, 'UNAUTHORIZED', null]);
  assert.deepEqual(await answer('POST', missing, { token: viewer, pieces: big }), [403, 'FORBIDDEN', null]);
  assert.deepEqual(await answer('POST', `${missing}?tenantId=beta`, { token: owner, pieces: big }), [403, 'CROSS_TENANT_FORBIDDEN', null]);
  assert.equal(fx.app.limiter.peek('acme').remaining, 3);
  assert.deepEqual(await answer('POST', missing, { token: owner, pieces: big }), [413, 'PAYLOAD_TOO_LARGE', '2']);
  assert.deepEqual(await answer('POST', missing, { token: owner, pieces: ['{"memo":5}'] }), [400, 'VALIDATION_ERROR', '1']);
  assert.deepEqual(await answer('POST', missing, { token: owner, pieces: ['{}'] }), [404, 'NOT_FOUND', '0']);
  assert.deepEqual(await answer('POST', missing, { token: owner, pieces: big }), [429, 'RATE_LIMITED', '0']);
  assert.deepEqual(await answer('POST', missing, { token: viewer, pieces: big }), [403, 'FORBIDDEN', null]);
});

// §9.1 paths match strictly, §9.3 step 1: whatever matches no route is 404 ROUTE_NOT_FOUND.
test('§9.3 request paths that start with two slashes match no route', OPT, async t => {
  const fx = await appFixture(t);
  for (const target of ['/v1/health/', '/v1//health', '//x/v1/health', '//']) {
    const res = await send(fx.port, 'GET', target);
    assert.deepEqual([res.status, res.json.error?.code], [404, 'ROUTE_NOT_FOUND'], target);
  }
  assert.equal((await send(fx.port, 'GET', '/v1/health')).status, 200);
});

// §9.3 close() leaves no handle behind; §7.6 stop() clears every timer. The process must end by itself.
test('§9.3 after stop(), server.close() and app.close() the process ends by itself', OPT, async t => {
  const { dataDir } = tempRoot(t);
  const run = child(t, `
    const { createChronoMeshApp } = await import(src + 'app.js');
    const { createHttpServer } = await import(src + 'http/server.js');
    const { createWorkerPool } = await import(src + 'dag/workerPool.js');
    const app = await createChronoMeshApp({ dataDir: process.argv[1], masterKeys: ${JSON.stringify(KEYS)}, activeKid: 'k1' });
    await app.ledger.createTenant({ tenantId: 'acme', name: 'Acme' });
    const { token } = await app.tokens.issue({ sub: 'ann', tenantId: 'acme', role: 'owner' });
    await app.scheduler.createWorkflow('acme', { workflowId: 'wf', nodes: [{ id: 'a', handler: 'hang' }] });
    await app.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' });
    const started = new Promise(resolve => { globalThis.hang = () => { resolve(); return new Promise(() => {}); }; });
    const pool = createWorkerPool({ client: app.workerClient('acme'), handlers: { hang: globalThis.hang }, workerId: 'w-1', concurrency: 2, pollIntervalMs: 60000 });
    pool.start();
    await started;
    const server = createHttpServer(app);
    const { port } = await server.listen();
    process.once('message', async () => {
      await pool.stop({ graceful: false });
      await server.close();
      await app.close();
      process.disconnect();
      console.log('closed');
    });
    process.send({ port, token });`, [dataDir]);
  const ready = await new Promise((resolve, reject) => {
    run.proc.once('message', resolve);
    run.exit.then(() => reject(new Error(run.err)));
  });
  const agent = new http.Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: ready.port, path: '/v1/health', agent }, res => res.resume().on('end', resolve)).on('error', reject);
  });
  const stream = await sse(ready.port, '/v1/events/stream', { authorization: `Bearer ${ready.token}` });
  run.proc.send('close');
  await until(() => run.out.includes('closed') && stream.ended, 'the closed server');
  // The ping timer would hold the process for 15 s, the poll timer for 60 s; a clean exit is immediate.
  const slow = new Promise(resolve => setTimeout(resolve, 10_000, 'still running').unref());
  assert.deepEqual(await Promise.race([run.exit, slow]), { status: 0, signal: null }, run.err);
});

// ======================================================================
// Command line: §10.2
// ======================================================================

// §10.2 an unknown command or option is a usage error whatever it is called.
test('§10.2 unknown commands and options named like object members are usage errors too', OPT, async t => {
  const { dataDir } = tempRoot(t);
  const io = { dataDir, masterKeys: KEYS, activeKid: 'k1', clock: createManualClock(T0) };
  for (const argv of [['constructor'], ['toString'], ['tenant', 'list', '--constructor', 'x'], ['tenant', 'list', '--__proto__', 'x']]) {
    const res = await cli(argv, io);
    assert.deepEqual([res.code, res.out, res.err.startsWith('usage:')], [2, '', true], argv.join(' '));
    assert.equal(fs.existsSync(dataDir), false, argv.join(' '));
  }
});

// §10.2 through the real bin: separate processes share the folder, --data-dir wins over the environment, the last one wins.
test('§10.2 separate command line processes share one data folder and report failures on one line', OPT, t => {
  const { root, dataDir } = tempRoot(t);
  const env = childEnv({ CHRONOMESH_DATA_DIR: path.join(root, 'from-env'), CHRONOMESH_KEYS: 'k1=k1-secret-0123456789', CHRONOMESH_ACTIVE_KID: 'k1' });
  const bin = (...argv) => {
    const res = spawnSync(process.execPath, [path.join(PROJECT, 'bin', 'chronomesh.js'), '--data-dir', path.join(root, 'first'), ...argv, '--data-dir', dataDir], { env, encoding: 'utf8' });
    return [res.status, res.stdout, res.stderr];
  };
  assert.deepEqual(bin('tenant', 'create', 'acme', '--name', 'Acme'), [0, 'tenant acme created\n', '']);
  const token = bin('token', 'issue', '--sub', 'ann', '--tenant', 'acme', '--role', 'owner')[1].trim();
  assert.deepEqual(bin('billing', 'topup', '5000', '--token', token), [0, 'tx-000001 topup 5000\n', '']);
  fs.appendFileSync(walPath(dataDir), put(4).subarray(0, 33));
  assert.deepEqual(bin('--token', token, 'billing', 'balance'), [0, 'available 5000 held 0\n', '']);
  const [status, out, err] = bin('billing', 'topup', '0', '--token', token);
  assert.deepEqual([status, out], [1, '']);
  assert.match(err, /^error: VALIDATION_ERROR: [^\n]*\n$/);
  assert.deepEqual(bin('billing', 'topup', '1', '--token', 'nonsense', '--token', token), [0, 'tx-000002 topup 1\n', '']);
  assert.equal(bin('storage', 'compact')[0], 0);
  assert.deepEqual(bin('audit', 'verify'), [0, 'integrity ok\n', '']);
  assert.deepEqual(filesOf(dataDir), ['snapshot.json', 'wal.log']);
  assert.deepEqual(filesOf(root), ['data']);
});
