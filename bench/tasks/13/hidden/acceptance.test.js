// Hidden acceptance tests for chronomesh. Every test relies only on docs/contracts.md; time always comes from an injected manual clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import {
  ChronoMeshError, ValidationError, AuthenticationError, InsufficientFundsError, AuthorizationError, NotFoundError,
  ConflictError, LeaseConflictError, PayloadTooLargeError, InvalidStateError, RateLimitError, CorruptionError,
} from '../src/core/errors.js';
import { systemClock, systemTimers, createManualClock } from '../src/core/clock.js';
import { crc32, crc32Hex } from '../src/core/crc32.js';
import { createMutex, createSemaphore } from '../src/core/mutex.js';
import {
  ID_PREFIXES, validateTenantId, validateWorkflowId, validateNodeId, validateWorkerId, validateIdempotencyKey,
  validateMicros, validatePositiveMicros, validateIntInRange, validateNonEmptyString, isPlainObject, formatSeqId, parseSeqId,
} from '../src/core/validators.js';
import {
  WAL_MAGIC, WAL_VERSION, WAL_HEADER_BYTES, WAL_MAX_PAYLOAD_BYTES, encodeFrame, decodeFrame, scanFrames,
} from '../src/storage/walCodec.js';
import { SNAPSHOT_FILE, WAL_FILE, readSnapshot, writeSnapshot, removeStaleTemps } from '../src/storage/snapshotStore.js';
import { createInitialState, noChange, createWalEngine } from '../src/storage/walEngine.js';
import { EVENT_TYPES, createEventBus } from '../src/events/eventBus.js';
import { createTokenService } from '../src/security/tokenService.js';
import { ROLES, PERMISSIONS, ROLE_PERMISSIONS, can, authorize, assertTenantResource } from '../src/security/rbac.js';
import { DEFAULT_RATE_LIMITS, createRateLimiter } from '../src/security/rateLimiter.js';
import {
  CLEARING_ACCOUNT, REVENUE_ACCOUNT, availableAccount, heldAccount, accountType, normalBalance, assertBalancedLines,
  applyLines, trialBalance,
} from '../src/billing/accounts.js';
import { TX_KINDS, createLedgerService } from '../src/billing/ledgerService.js';
import {
  validateWorkflowSpec, topoSort, ancestors, descendants, resolveParams, billedSeconds, computeAttemptCost,
  computeNodeMaxCost, computeBackoffMs,
} from '../src/dag/graph.js';
import { RUN_STATUSES, NODE_STATUSES, createScheduler } from '../src/dag/scheduler.js';
import { LEASE_STATUSES, createLeaseManager } from '../src/dag/leaseManager.js';
import { createWorkerPool } from '../src/dag/workerPool.js';
import { INTEGRITY_CODES, verifySystemIntegrity } from '../src/ops/integrity.js';
import { BODY_LIMIT_BYTES, createRouter, readJsonBody, sendJson, sendError } from '../src/http/router.js';
import { parseLastEventId, formatSseEvent, createSseHub } from '../src/http/sse.js';
import { createHttpServer } from '../src/http/server.js';
import { runCli } from '../src/cli/main.js';
import { createChronoMeshApp } from '../src/app.js';

const T0 = 1_700_000_000_000;
const KEYS = { k1: 'k1-secret-0123456789', k2: 'k2-secret-abcdefghij' };
const OPT = { timeout: 20_000 };

// ---------- shared helpers ----------

// Cleanups run newest first, so servers and engines close before their folder is removed.
function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chronomesh-hidden-'));
  const closers = [];
  t.after(async () => {
    for (const close of closers.reverse()) {
      try { await close(); } catch { /* cleanup only */ }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, dataDir: path.join(root, 'data'), onClose: close => closers.push(close) };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// Promise barrier: yields to the event loop until the condition holds (no fixed sleeps).
async function until(pred, max = 5000) {
  for (let i = 0; i < max; i += 1) {
    if (pred()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('condition not reached');
}

function isErr(Cls, code, extra) {
  return e => {
    assert.ok(e instanceof Cls, `expected ${Cls.name}, got ${e?.name}: ${e?.message}`);
    if (code) assert.equal(e.code, code);
    if (extra) extra(e);
    return true;
  };
}

function fieldErr(field) {
  return isErr(ValidationError, 'VALIDATION_ERROR', e => assert.equal(e.details?.field, field));
}

function assertFields(actual, expected) {
  assert.ok(actual && typeof actual === 'object', 'expected an object');
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(actual[key], value, `field ${key}`);
}

function sink() {
  let text = '';
  return { write: chunk => { text += chunk; return true; }, text: () => text };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function refCrc(buf, previous = 0) {
  let c = (previous ^ 0xFFFFFFFF) >>> 0;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function rawFrame({ lsn = 1, payload, magic = 'CMWL', version = 1, flags = 0, reserved = 0, length = payload.length }) {
  const header = Buffer.alloc(24);
  header.write(magic, 0, 'latin1');
  header.writeUInt8(version, 4);
  header.writeUInt8(flags, 5);
  header.writeUInt16BE(reserved, 6);
  header.writeBigUInt64BE(BigInt(lsn), 8);
  header.writeUInt32BE(length, 16);
  header.writeUInt32BE(refCrc(payload, refCrc(header.subarray(0, 20))), 20);
  return Buffer.concat([header, payload]);
}

const jsonFrame = (lsn, op, at, data) => rawFrame({ lsn, payload: Buffer.from(JSON.stringify({ op, at, data })) });
const putFrame = (lsn, v) => jsonFrame(lsn, 'demo.put', T0 + lsn, { v });

function flipLast(buf) {
  const copy = Buffer.from(buf);
  copy[copy.length - 1] ^= 0xFF;
  return copy;
}

function writeWal(dataDir, ...bufs) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'wal.log'), Buffer.concat(bufs));
}

const walPath = dataDir => path.join(dataDir, 'wal.log');
const walBytes = dataDir => fs.readFileSync(walPath(dataDir));

function demoEngine(dataDir, { clock = createManualClock(T0), fsync = false } = {}) {
  const engine = createWalEngine({ dataDir, clock, fsync, initialState: () => ({ items: [] }) });
  engine.register('demo.put', (draft, data, ctx) => {
    draft.items.push(data.v);
    draft.last = { lsn: ctx.lsn, at: ctx.at, op: ctx.op };
    return draft.items.length;
  });
  engine.register('demo.fail', () => { throw new ConflictError('nope', { code: 'DEMO_FAIL' }); });
  engine.register('demo.noop', (draft, data) => noChange(data));
  return engine;
}

function services(dataDir, clock, { keys = KEYS, activeKid = 'k1', leaseOpts = {} } = {}) {
  const engine = createWalEngine({ dataDir, clock, fsync: false });
  const tokens = createTokenService({ engine, keys, activeKid, clock });
  const ledger = createLedgerService({ engine });
  const scheduler = createScheduler({ engine });
  const leases = createLeaseManager({ engine, ...leaseOpts });
  return { engine, tokens, ledger, scheduler, leases };
}

async function stack(t, opts = {}) {
  const { root, dataDir, onClose } = tempRoot(t);
  const clock = createManualClock(T0);
  const svc = services(dataDir, clock, opts);
  await svc.engine.open();
  onClose(() => svc.engine.close());
  const events = createEventBus(svc.engine);
  return { root, dataDir, onClose, clock, events, ...svc };
}

async function dagStack(t, { maxConcurrentLeases = 4, topUp = 1_000_000, leaseOpts } = {}) {
  const s = await stack(t, { leaseOpts });
  await s.ledger.createTenant({ tenantId: 'acme', name: 'Acme', maxConcurrentLeases });
  if (topUp) await s.ledger.topUp({ tenantId: 'acme', amountMicros: topUp });
  return s;
}

const job = (id, extra = {}) => ({ id, handler: 'job', ...extra });
const lastEvents = (s, n) => s.events.list().slice(-n);
const typesOf = list => list.map(e => e.type);

function leaseClient(leases, tenantId) {
  return {
    claim: args => leases.claim({ tenantId, ...args }),
    heartbeat: args => leases.heartbeat({ tenantId, ...args }),
    complete: args => leases.complete({ tenantId, ...args }),
    fail: args => leases.fail({ tenantId, ...args }),
  };
}

// ======================================================================
// Core / Validators (10)
// ======================================================================

test('core: crc32 follows IEEE 802.3, chains, and rejects other input types', () => {
  assert.equal(crc32('123456789'), 0xCBF43926);
  assert.equal(crc32(''), 0);
  assert.equal(crc32('6789', crc32('12345')), 0xCBF43926);
  assert.equal(crc32(new Uint8Array(Buffer.from('123456789'))), 0xCBF43926);
  assert.equal(crc32(Buffer.from('héllo')), refCrc(Buffer.from('héllo')));
  assert.equal(crc32('héllo'), refCrc(Buffer.from('héllo', 'utf8')));
  assert.equal(crc32Hex(''), '00000000');
  assert.equal(crc32Hex('123456789'), 'cbf43926');
  assert.equal(crc32Hex('a'), refCrc(Buffer.from('a')).toString(16).padStart(8, '0'));
  assert.throws(() => crc32(5), fieldErr('input'));
  assert.throws(() => crc32({}), fieldErr('input'));
});

test('core: manual clock fires timers in (dueAt, handle) order, including nested ones', () => {
  const clock = createManualClock(100);
  const log = [];
  const h1 = clock.setTimeout(() => log.push(['a', clock.now()]), 50);
  const h2 = clock.setTimeout(() => {
    log.push(['b', clock.now()]);
    clock.setTimeout(() => log.push(['d', clock.now()]), 10);
  }, 20);
  const h3 = clock.setTimeout(() => log.push(['c', clock.now()]), 20);
  const h4 = clock.setTimeout(() => log.push(['x', clock.now()]), 500);
  assert.deepEqual([h1, h2, h3, h4], [1, 2, 3, 4]);
  clock.clearTimeout(h4);
  clock.clearTimeout(999);
  assert.equal(clock.pendingTimers(), 3);
  assert.equal(clock.advance(100), 200);
  assert.deepEqual(log, [['b', 120], ['c', 120], ['d', 130], ['a', 150]]);
  assert.equal(clock.now(), 200);
  assert.equal(clock.pendingTimers(), 0);
  clock.clearTimeout(h1);
  clock.setTimeout(() => log.push(['nan', clock.now()]), Number.NaN);
  clock.setTimeout(() => log.push(['neg', clock.now()]), -5);
  clock.setTimeout(() => log.push(['frac', clock.now()]), 1.9);
  assert.equal(clock.advance(0), 200);
  assert.deepEqual(log.slice(4), [['nan', 200], ['neg', 200]]);
  assert.equal(clock.set(201), 201);
  assert.deepEqual(log.slice(6), [['frac', 201]]);
});

test('core: manual clock validates its arguments and surfaces callback errors', () => {
  assert.throws(() => createManualClock(-1), fieldErr('startMs'));
  assert.throws(() => createManualClock(1.5), fieldErr('startMs'));
  const clock = createManualClock();
  assert.equal(clock.now(), 0);
  assert.throws(() => clock.advance(-1), fieldErr('ms'));
  assert.throws(() => clock.advance(0.5), fieldErr('ms'));
  clock.advance(10);
  assert.throws(() => clock.set(5), fieldErr('ms'));
  assert.equal(clock.set(40), 40);
  assert.equal(clock.now(), 40);
  const boom = new Error('boom');
  clock.setTimeout(() => { throw boom; }, 10);
  clock.setTimeout(() => {}, 20);
  assert.throws(() => clock.advance(100), e => e === boom);
  assert.equal(clock.pendingTimers(), 1);
  const now = systemClock.now();
  assert.ok(Number.isSafeInteger(now) && Math.abs(now - Date.now()) < 5_000);
  const handle = systemTimers.setTimeout(() => assert.fail('must not fire'), 60_000);
  systemTimers.clearTimeout(handle);
});

test('core: mutex runs callers FIFO, isolates failures and reports its queue', async () => {
  const mutex = createMutex();
  const order = [];
  const gate = deferred();
  const p1 = mutex.runExclusive(async () => { order.push('1s'); await gate.promise; order.push('1e'); return 1; });
  const p2 = mutex.runExclusive(() => { order.push('2'); throw new Error('two'); });
  const p3 = mutex.runExclusive(async () => { order.push('3'); return 3; });
  await until(() => order.includes('1s'));
  assert.equal(mutex.isLocked(), true);
  assert.equal(mutex.pendingCount(), 2);
  gate.resolve();
  assert.equal(await p1, 1);
  await assert.rejects(p2, /two/);
  assert.equal(await p3, 3);
  assert.deepEqual(order, ['1s', '1e', '2', '3']);
  assert.equal(mutex.isLocked(), false);
  assert.equal(mutex.pendingCount(), 0);
});

test('core: semaphore validates its limit, queues FIFO and releases once', async () => {
  for (const bad of [0, 1025, 1.5, '2']) assert.throws(() => createSemaphore(bad), fieldErr('limit'));
  const sem = createSemaphore(2);
  const r1 = await sem.acquire();
  const r2 = await sem.acquire();
  assert.equal(sem.available(), 0);
  let got3 = false;
  const p3 = sem.acquire().then(release => { got3 = true; return release; });
  await until(() => sem.pendingCount() === 1);
  assert.equal(got3, false);
  r1();
  r1();
  const r3 = await p3;
  assert.equal(sem.available(), 0);
  r2();
  assert.equal(sem.available(), 1);
  r3();
  assert.equal(sem.available(), 2);
  await assert.rejects(sem.run(async () => { throw new Error('x'); }), /x/);
  assert.equal(sem.available(), 2);
  let active = 0;
  let max = 0;
  const results = await Promise.all(Array.from({ length: 5 }, (_, i) => sem.run(async () => {
    active += 1;
    max = Math.max(max, active);
    await new Promise(resolve => setImmediate(resolve));
    active -= 1;
    return i;
  })));
  assert.deepEqual(results, [0, 1, 2, 3, 4]);
  assert.equal(max, 2);
});

test('core: id validators trim, keep case and enforce their patterns', () => {
  assert.equal(validateTenantId('  acme-1 '), 'acme-1');
  assert.equal(validateTenantId('a'.repeat(32)), 'a'.repeat(32));
  for (const bad of ['Acme', 'a', '-ab', 'a'.repeat(33), 'ab cd', '', 42, null]) {
    assert.throws(() => validateTenantId(bad), fieldErr('tenantId'));
  }
  assert.equal(validateWorkflowId(`w${'x'.repeat(63)}`), `w${'x'.repeat(63)}`);
  assert.throws(() => validateWorkflowId(`w${'x'.repeat(64)}`), fieldErr('workflowId'));
  assert.throws(() => validateWorkflowId('WF'), fieldErr('workflowId'));
  assert.equal(validateNodeId('N'), 'N');
  assert.equal(validateNodeId(' Node_1 '), 'Node_1');
  for (const bad of ['_a', 'a.b', '', 7]) assert.throws(() => validateNodeId(bad), fieldErr('nodeId'));
  assert.equal(validateWorkerId('w.1'), 'w.1');
  assert.equal(validateWorkerId(' W-1 '), 'W-1');
  for (const bad of ['w', '.w1', 'w 1', {}]) assert.throws(() => validateWorkerId(bad), fieldErr('workerId'));
});

test('core: idempotency keys are optional, trimmed and pattern checked', () => {
  assert.equal(validateIdempotencyKey(null), null);
  assert.equal(validateIdempotencyKey(undefined), null);
  assert.equal(validateIdempotencyKey(' k:1.a_b-C '), 'k:1.a_b-C');
  assert.equal(validateIdempotencyKey('k'.repeat(64)), 'k'.repeat(64));
  for (const bad of ['bad key', 'k'.repeat(65), '', '   ', 'k/1', 12]) {
    assert.throws(() => validateIdempotencyKey(bad), fieldErr('idempotencyKey'));
  }
});

test('core: numeric and string validators report the given field', () => {
  assert.equal(validateMicros(0, 'amt'), 0);
  assert.equal(validateMicros(Number.MAX_SAFE_INTEGER, 'amt'), Number.MAX_SAFE_INTEGER);
  for (const bad of [-1, 1.5, 2 ** 53, '5', Number.NaN]) assert.throws(() => validateMicros(bad, 'amt'), fieldErr('amt'));
  assert.equal(validatePositiveMicros(1, 'p'), 1);
  assert.throws(() => validatePositiveMicros(0, 'p'), fieldErr('p'));
  assert.equal(validateIntInRange(5, 'n', 1, 5), 5);
  assert.equal(validateIntInRange(1, 'n', 1, 5), 1);
  for (const bad of [0, 6, 2.5, '3']) assert.throws(() => validateIntInRange(bad, 'n', 1, 5), fieldErr('n'));
  assert.equal(validateNonEmptyString('  hi ', 'name'), 'hi');
  assert.equal(validateNonEmptyString('x'.repeat(200), 'name'), 'x'.repeat(200));
  assert.throws(() => validateNonEmptyString('x'.repeat(201), 'name'), fieldErr('name'));
  assert.throws(() => validateNonEmptyString('   ', 'name'), fieldErr('name'));
  assert.throws(() => validateNonEmptyString('abc', 'name', 2), fieldErr('name'));
  assert.throws(() => validateNonEmptyString(5, 'name'), fieldErr('name'));
});

test('core: isPlainObject accepts only plain objects', () => {
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject({ a: 1 }), true);
  assert.equal(isPlainObject(Object.create(null)), true);
  for (const bad of [[], null, undefined, new Date(0), new (class Thing {})(), 'x', 3, new Map(), Object.create({})]) {
    assert.equal(isPlainObject(bad), false);
  }
});

test('core: sequence ids format and parse with six-digit padding', () => {
  assert.deepEqual(ID_PREFIXES, ['run', 'lse', 'dlq', 'tx', 'hld', 'tok']);
  assert.equal(formatSeqId('run', 7), 'run-000007');
  assert.equal(formatSeqId('tx', 1_234_567), 'tx-1234567');
  assert.throws(() => formatSeqId('foo', 1), fieldErr('prefix'));
  assert.throws(() => formatSeqId('run', 0), fieldErr('n'));
  assert.throws(() => formatSeqId('run', 1.5), fieldErr('n'));
  assert.equal(parseSeqId('run-000042', 'run'), 42);
  assert.equal(parseSeqId('hld-1234567', 'hld'), 1_234_567);
  for (const bad of ['run-42', 'lse-000001', 'run-000000', 'run-00000a', 5]) {
    assert.throws(() => parseSeqId(bad, 'run'), fieldErr('id'));
  }
});

// ======================================================================
// WAL / Snapshot crash recovery (18)
// ======================================================================

test('wal: encodeFrame writes the big-endian 24-byte header and the JSON payload', () => {
  assert.equal(WAL_MAGIC, 'CMWL');
  assert.equal(WAL_VERSION, 1);
  assert.equal(WAL_HEADER_BYTES, 24);
  assert.equal(WAL_MAX_PAYLOAD_BYTES, 16_777_216);
  const buf = encodeFrame({ lsn: 7, op: 'demo.put', at: 1234, data: { v: 'é' } });
  const payload = buf.subarray(24);
  assert.equal(buf.toString('latin1', 0, 4), 'CMWL');
  assert.equal(buf[4], 1);
  assert.equal(buf[5], 0);
  assert.equal(buf.readUInt16BE(6), 0);
  assert.equal(buf.readBigUInt64BE(8), 7n);
  assert.equal(buf.readUInt32BE(16), payload.length);
  assert.equal(buf.readUInt32BE(20), refCrc(payload, refCrc(buf.subarray(0, 20))));
  assert.equal(payload.toString('utf8'), JSON.stringify({ op: 'demo.put', at: 1234, data: { v: 'é' } }));
  const empty = encodeFrame({ lsn: Number.MAX_SAFE_INTEGER, op: 'a', at: 0 });
  assert.equal(empty.readBigUInt64BE(8), BigInt(Number.MAX_SAFE_INTEGER));
  assert.deepEqual(JSON.parse(empty.subarray(24).toString('utf8')), { op: 'a', at: 0, data: null });
});

test('wal: encodeFrame validates lsn, op, at and the payload size', () => {
  for (const lsn of [0, 1.5, Number.MAX_SAFE_INTEGER + 1, '1']) {
    assert.throws(() => encodeFrame({ lsn, op: 'a', at: 0, data: null }), fieldErr('lsn'));
  }
  for (const op of ['Bad', 'a..b', '1a', 5, `a${'b'.repeat(64)}`]) {
    assert.throws(() => encodeFrame({ lsn: 1, op, at: 0, data: null }), fieldErr('op'));
  }
  for (const at of [-1, 1.5, '0']) assert.throws(() => encodeFrame({ lsn: 1, op: 'a', at, data: null }), fieldErr('at'));
  assert.throws(
    () => encodeFrame({ lsn: 1, op: 'a', at: 0, data: 'x'.repeat(WAL_MAX_PAYLOAD_BYTES) }),
    isErr(ValidationError, 'WAL_FRAME_TOO_LARGE', e => assert.equal(e.details.field, 'data')),
  );
});

test('wal: decodeFrame checks the header fields in contract order', () => {
  const good = encodeFrame({ lsn: 3, op: 'demo.put', at: 9, data: { v: 1 } });
  const mutate = fn => { const b = Buffer.from(good); fn(b); return decodeFrame(b); };
  const corrupt = reason => ({ status: 'corrupt', reason, bytes: null });
  assert.deepEqual(decodeFrame(good.subarray(0, 23)), { status: 'truncated', reason: 'SHORT_HEADER', bytes: null });
  assert.deepEqual(mutate(b => b.write('XXXX', 0, 'latin1')), corrupt('BAD_MAGIC'));
  assert.deepEqual(mutate(b => { b.write('XXXX', 0, 'latin1'); b[4] = 9; }), corrupt('BAD_MAGIC'));
  assert.deepEqual(mutate(b => { b[4] = 2; b[5] = 1; }), corrupt('BAD_VERSION'));
  assert.deepEqual(mutate(b => { b[5] = 1; b.writeUInt16BE(1, 6); }), corrupt('BAD_FLAGS'));
  assert.deepEqual(mutate(b => b.writeUInt16BE(1, 6)), corrupt('BAD_RESERVED'));
  assert.deepEqual(mutate(b => b.writeBigUInt64BE(0n, 8)), corrupt('BAD_LSN'));
  assert.deepEqual(mutate(b => b.writeBigUInt64BE(2n ** 53n, 8)), corrupt('BAD_LSN'));
  assert.deepEqual(mutate(b => b.writeUInt32BE(0, 16)), corrupt('BAD_LENGTH'));
  assert.deepEqual(mutate(b => b.writeUInt32BE(16_777_217, 16)), corrupt('BAD_LENGTH'));
});

test('wal: decodeFrame reports short payloads, CRC errors, bad JSON and honours the offset', () => {
  const good = encodeFrame({ lsn: 3, op: 'demo.put', at: 9, data: { v: 1 } });
  assert.deepEqual(decodeFrame(good.subarray(0, good.length - 1)), { status: 'truncated', reason: 'SHORT_PAYLOAD', bytes: null });
  assert.deepEqual(decodeFrame(flipLast(good)), { status: 'corrupt', reason: 'BAD_CRC', bytes: good.length });
  const badPayloads = [
    Buffer.from('not json'),
    Buffer.from('[1]'),
    Buffer.from('{"op":5,"at":1,"data":null}'),
    Buffer.from('{"op":"a","at":-1,"data":null}'),
    Buffer.from('{"op":"a","at":1.5,"data":null}'),
    Buffer.from('{"op":"a","at":1}'),
    Buffer.from([0xFF, 0xFE, 0xFD]),
  ];
  for (const payload of badPayloads) {
    assert.deepEqual(decodeFrame(rawFrame({ lsn: 1, payload })), { status: 'corrupt', reason: 'BAD_JSON', bytes: 24 + payload.length });
  }
  const prefix = Buffer.from('garbage!');
  assert.deepEqual(decodeFrame(Buffer.concat([prefix, good]), prefix.length), {
    status: 'ok', frame: { lsn: 3, op: 'demo.put', at: 9, data: { v: 1 } }, bytes: good.length,
  });
});

test('wal: scanFrames lists good frames and stops at the first failure without checking LSNs', () => {
  const f1 = jsonFrame(1, 'demo.put', 5, { v: 'a' });
  const f2 = jsonFrame(2, 'demo.put', 6, { v: 'b' });
  const tail = Buffer.from([1, 2, 3]);
  const res = scanFrames(Buffer.concat([f1, f2, tail]));
  assert.deepEqual(res.frames, [
    { lsn: 1, op: 'demo.put', at: 5, data: { v: 'a' }, offset: 0, bytes: f1.length },
    { lsn: 2, op: 'demo.put', at: 6, data: { v: 'b' }, offset: f1.length, bytes: f2.length },
  ]);
  assert.equal(res.endOffset, f1.length + f2.length);
  assert.deepEqual(res.stop, { offset: f1.length + f2.length, status: 'truncated', reason: 'SHORT_HEADER', bytes: null });
  assert.equal(scanFrames(Buffer.concat([f1, f2])).stop, null);
  assert.deepEqual(scanFrames(Buffer.alloc(0)), { frames: [], endOffset: 0, stop: null });
  const gap = scanFrames(Buffer.concat([f1, jsonFrame(5, 'demo.put', 7, { v: 'c' })]));
  assert.deepEqual(gap.frames.map(f => f.lsn), [1, 5]);
  assert.equal(gap.stop, null);
  const mid = scanFrames(Buffer.concat([f1, flipLast(f2), f1]));
  assert.equal(mid.frames.length, 1);
  assert.equal(mid.endOffset, f1.length);
  assert.deepEqual(mid.stop, { offset: f1.length, status: 'corrupt', reason: 'BAD_CRC', bytes: f2.length });
});

test('wal: commit applies the reducer with ctx, persists the frame and notifies listeners', async t => {
  const { dataDir, onClose } = tempRoot(t);
  const a = createInitialState();
  assert.deepEqual(a, {
    counters: { run: 0, lse: 0, dlq: 0, tx: 0, hld: 0, tok: 0 },
    events: { lastEventId: 0, items: [] },
    tenants: {},
    tokens: {},
    billing: {
      accounts: { 'SYS:CLEARING': { debit: 0, credit: 0 }, 'SYS:REVENUE': { debit: 0, credit: 0 } },
      txs: [],
      holds: {},
      idempotency: {},
    },
    dag: { workflows: {}, runs: {}, leases: {}, dlq: {}, runIdempotency: {} },
  });
  a.counters.run = 9;
  assert.equal(createInitialState().counters.run, 0);
  const clock = createManualClock(T0);
  const engine = demoEngine(dataDir, { clock });
  onClose(() => engine.close());
  assert.equal(engine.isOpen(), false);
  assert.deepEqual(engine.read(s => s.items), []);
  assert.deepEqual(await engine.open(), { lastLsn: 0, snapshotLsn: 0, replayedFrames: 0, skippedFrames: 0, truncatedBytes: 0 });
  assert.equal(engine.isOpen(), true);
  assert.deepEqual(fs.readdirSync(dataDir), ['wal.log']);
  const seen = [];
  const unsubscribe = engine.onCommit(e => seen.push(e));
  engine.onCommit(() => { throw new Error('ignored'); });
  clock.advance(5);
  const res = await engine.commit('demo.put', { v: 'a', drop: undefined, when: new Date(0) });
  assert.deepEqual(res, { lsn: 1, at: T0 + 5, value: 1 });
  assert.deepEqual(engine.getState().last, { lsn: 1, at: T0 + 5, op: 'demo.put' });
  assert.deepEqual(seen, [{ lsn: 1, at: T0 + 5, op: 'demo.put', data: { v: 'a', when: '1970-01-01T00:00:00.000Z' } }]);
  unsubscribe();
  await engine.commit('demo.put', { v: 'b' });
  assert.equal(seen.length, 1);
  assert.equal(engine.getLastLsn(), 2);
  const copy = engine.getState();
  copy.items.push('mutated');
  assert.deepEqual(engine.getState().items, ['a', 'b']);
  const scanned = scanFrames(walBytes(dataDir));
  assert.deepEqual(scanned.frames.map(f => [f.lsn, f.op, f.at, f.data]), [
    [1, 'demo.put', T0 + 5, { v: 'a', when: '1970-01-01T00:00:00.000Z' }],
    [2, 'demo.put', T0 + 5, { v: 'b' }],
  ]);
});

test('wal: rejected and noChange commits write nothing and keep the LSN', async t => {
  const { dataDir, onClose } = tempRoot(t);
  const clock = createManualClock(T0);
  const engine = demoEngine(dataDir, { clock });
  onClose(() => engine.close());
  await engine.open();
  const seen = [];
  engine.onCommit(e => seen.push(e.lsn));
  await assert.rejects(engine.commit('demo.fail', {}), isErr(ConflictError, 'DEMO_FAIL'));
  assert.equal(fs.statSync(walPath(dataDir)).size, 0);
  assert.equal(engine.getLastLsn(), 0);
  assert.deepEqual(await engine.commit('demo.noop', { z: 1 }), { lsn: null, at: T0, value: { z: 1 } });
  assert.deepEqual(await engine.commit('demo.noop'), { lsn: null, at: T0, value: null });
  assert.equal(fs.statSync(walPath(dataDir)).size, 0);
  assert.deepEqual(seen, []);
  const results = await Promise.all(['a', 'b', 'c', 'd', 'e'].map(v => engine.commit('demo.put', { v })));
  assert.deepEqual(results.map(r => r.lsn), [1, 2, 3, 4, 5]);
  assert.deepEqual(engine.getState().items, ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(seen, [1, 2, 3, 4, 5]);
});

test('wal: engine lifecycle and registration errors use the contract codes', async t => {
  const { dataDir, onClose } = tempRoot(t);
  const engine = demoEngine(dataDir);
  onClose(() => engine.close());
  assert.throws(() => engine.register('Bad.Op', () => {}), fieldErr('op'));
  assert.throws(() => engine.register(`a${'b'.repeat(64)}`, () => {}), fieldErr('op'));
  assert.throws(() => engine.register('ok.op', 5), fieldErr('reducer'));
  assert.throws(() => engine.register('demo.put', () => {}), isErr(ConflictError, 'OP_ALREADY_REGISTERED'));
  await assert.rejects(engine.commit('demo.missing', {}), isErr(InvalidStateError, 'ENGINE_NOT_OPEN'));
  await assert.rejects(engine.compact(), isErr(InvalidStateError, 'ENGINE_NOT_OPEN'));
  await engine.open();
  await assert.rejects(engine.open(), isErr(InvalidStateError, 'ENGINE_ALREADY_OPEN'));
  assert.throws(() => engine.register('late.op', () => {}), isErr(InvalidStateError, 'ENGINE_ALREADY_OPEN'));
  await assert.rejects(engine.commit('demo.missing', {}), isErr(ValidationError, 'UNKNOWN_OP', e => assert.equal(e.details.field, 'op')));
  await engine.commit('demo.put', { v: 'x' });
  await engine.close();
  await engine.close();
  assert.equal(engine.isOpen(), false);
  await assert.rejects(engine.commit('demo.put', { v: 'y' }), isErr(InvalidStateError, 'ENGINE_NOT_OPEN'));
  await assert.rejects(engine.compact(), isErr(InvalidStateError, 'ENGINE_NOT_OPEN'));
  assert.deepEqual(engine.read(s => s.items), ['x']);
  assert.deepEqual(engine.getState().items, ['x']);
});

test('wal: a torn half header at the tail is cut off on open', async t => {
  const { dataDir, onClose } = tempRoot(t);
  const f1 = putFrame(1, 'a');
  const f2 = putFrame(2, 'b');
  writeWal(dataDir, f1, f2, putFrame(3, 'c').subarray(0, 10));
  const engine = demoEngine(dataDir);
  onClose(() => engine.close());
  assert.deepEqual(await engine.open(), { lastLsn: 2, snapshotLsn: 0, replayedFrames: 2, skippedFrames: 0, truncatedBytes: 10 });
  assert.deepEqual(engine.getState().items, ['a', 'b']);
  assert.equal(fs.statSync(walPath(dataDir)).size, f1.length + f2.length);
  assert.equal((await engine.commit('demo.put', { v: 'n' })).lsn, 3);
  await engine.close();
  const again = demoEngine(dataDir);
  onClose(() => again.close());
  assert.equal((await again.open()).lastLsn, 3);
  assert.deepEqual(again.getState().items, ['a', 'b', 'n']);
  assert.deepEqual(fs.readdirSync(dataDir), ['wal.log']);
});

test('wal: a torn half payload at the tail is cut off on open', async t => {
  const { dataDir, onClose } = tempRoot(t);
  const f1 = putFrame(1, 'a');
  const f2 = putFrame(2, 'b');
  writeWal(dataDir, f1, f2, putFrame(3, 'c').subarray(0, 30));
  const engine = demoEngine(dataDir);
  onClose(() => engine.close());
  assert.deepEqual(await engine.open(), { lastLsn: 2, snapshotLsn: 0, replayedFrames: 2, skippedFrames: 0, truncatedBytes: 30 });
  assert.deepEqual(engine.getState().items, ['a', 'b']);
  assert.deepEqual(walBytes(dataDir), Buffer.concat([f1, f2]));
});

test('wal: a final frame with a bad CRC that ends at the file end counts as torn', async t => {
  const { dataDir, onClose } = tempRoot(t);
  const f1 = putFrame(1, 'a');
  const f2 = putFrame(2, 'b');
  const f3 = flipLast(putFrame(3, 'c'));
  writeWal(dataDir, f1, f2, f3);
  const engine = demoEngine(dataDir);
  onClose(() => engine.close());
  assert.deepEqual(await engine.open(), { lastLsn: 2, snapshotLsn: 0, replayedFrames: 2, skippedFrames: 0, truncatedBytes: f3.length });
  assert.deepEqual(engine.getState().items, ['a', 'b']);
  assert.equal(fs.statSync(walPath(dataDir)).size, f1.length + f2.length);
});

test('wal: repairTail false refuses a torn tail and leaves the file untouched', async t => {
  const { dataDir, onClose } = tempRoot(t);
  const f1 = putFrame(1, 'a');
  const f2 = putFrame(2, 'b');
  const torn = Buffer.concat([f1, f2, putFrame(3, 'c').subarray(0, 30)]);
  writeWal(dataDir, torn);
  const strict = demoEngine(dataDir);
  await assert.rejects(strict.open({ repairTail: false }), isErr(CorruptionError, 'WAL_TORN_TAIL', e => {
    assert.deepEqual(e.details, { offset: f1.length + f2.length, reason: 'SHORT_PAYLOAD' });
  }));
  assert.equal(strict.isOpen(), false);
  assert.deepEqual(walBytes(dataDir), torn);
  const crcTail = Buffer.concat([f1, flipLast(f2)]);
  writeWal(dataDir, crcTail);
  await assert.rejects(demoEngine(dataDir).open({ repairTail: false }), isErr(CorruptionError, 'WAL_TORN_TAIL', e => {
    assert.deepEqual(e.details, { offset: f1.length, reason: 'BAD_CRC' });
  }));
  assert.deepEqual(walBytes(dataDir), crcTail);
  const repaired = demoEngine(dataDir);
  onClose(() => repaired.close());
  assert.equal((await repaired.open()).truncatedBytes, f2.length);
});

test('wal: damage in the middle of the log is corruption even with repairTail', async t => {
  const { dataDir, onClose } = tempRoot(t);
  const f1 = putFrame(1, 'a');
  const f2 = putFrame(2, 'b');
  const f3 = putFrame(3, 'c');
  const midCrc = Buffer.concat([f1, flipLast(f2), f3]);
  writeWal(dataDir, midCrc);
  await assert.rejects(demoEngine(dataDir).open(), isErr(CorruptionError, 'WAL_CORRUPT', e => {
    assert.deepEqual(e.details, { offset: f1.length, reason: 'BAD_CRC' });
  }));
  assert.deepEqual(walBytes(dataDir), midCrc);
  const badMagic = Buffer.from(f2);
  badMagic.write('ZZZZ', 0, 'latin1');
  writeWal(dataDir, f1, badMagic, f3);
  await assert.rejects(demoEngine(dataDir).open(), isErr(CorruptionError, 'WAL_CORRUPT', e => {
    assert.deepEqual(e.details, { offset: f1.length, reason: 'BAD_MAGIC' });
  }));
  writeWal(dataDir, f1, f2, rawFrame({ lsn: 3, payload: Buffer.from('{"op":"demo.put","at":1}') }));
  await assert.rejects(demoEngine(dataDir).open(), isErr(CorruptionError, 'WAL_CORRUPT', e => {
    assert.deepEqual(e.details, { offset: f1.length + f2.length, reason: 'BAD_JSON' });
  }));
});

test('wal: LSN gaps and repeats are reported with the expected and actual values', async t => {
  const { dataDir, onClose } = tempRoot(t);
  const f1 = putFrame(1, 'a');
  writeWal(dataDir, f1, putFrame(3, 'c'));
  await assert.rejects(demoEngine(dataDir).open(), isErr(CorruptionError, 'WAL_LSN_GAP', e => {
    assert.deepEqual(e.details, { offset: f1.length, expected: 2, actual: 3 });
  }));
  writeWal(dataDir, putFrame(2, 'b'));
  await assert.rejects(demoEngine(dataDir).open(), isErr(CorruptionError, 'WAL_LSN_GAP', e => {
    assert.deepEqual(e.details, { offset: 0, expected: 1, actual: 2 });
  }));
  writeWal(dataDir, f1, putFrame(1, 'again'));
  await assert.rejects(demoEngine(dataDir).open(), isErr(CorruptionError, 'WAL_LSN_GAP', e => {
    assert.deepEqual(e.details, { offset: f1.length, expected: 2, actual: 1 });
  }));
});

test('wal: unknown ops and failing reducers during replay are corruption', async t => {
  const { dataDir, onClose } = tempRoot(t);
  writeWal(dataDir, jsonFrame(1, 'demo.other', T0, {}));
  await assert.rejects(demoEngine(dataDir).open(), isErr(CorruptionError, 'WAL_UNKNOWN_OP', e => {
    assert.deepEqual(e.details, { offset: 0, lsn: 1, op: 'demo.other' });
  }));
  const f1 = putFrame(1, 'a');
  writeWal(dataDir, f1, jsonFrame(2, 'demo.fail', T0, {}));
  await assert.rejects(demoEngine(dataDir).open(), isErr(CorruptionError, 'WAL_REPLAY_FAILED', e => {
    assert.deepEqual(e.details, { offset: f1.length, lsn: 2, op: 'demo.fail' });
  }));
  writeWal(dataDir, f1, jsonFrame(2, 'demo.noop', T0, {}));
  await assert.rejects(demoEngine(dataDir).open(), isErr(CorruptionError, 'WAL_REPLAY_FAILED', e => {
    assert.deepEqual(e.details, { offset: f1.length, lsn: 2, op: 'demo.noop' });
  }));
});

test('wal: compact writes a checksummed snapshot, empties the log and recovery resumes from it', async t => {
  const { dataDir, onClose } = tempRoot(t);
  const engine = demoEngine(dataDir);
  onClose(() => engine.close());
  await engine.open();
  for (const v of ['a', 'b', 'c']) await engine.commit('demo.put', { v });
  assert.deepEqual(await engine.compact(), { lastLsn: 3 });
  assert.equal(fs.statSync(walPath(dataDir)).size, 0);
  assert.deepEqual(fs.readdirSync(dataDir).sort(), ['snapshot.json', 'wal.log']);
  assert.equal(SNAPSHOT_FILE, 'snapshot.json');
  assert.equal(WAL_FILE, 'wal.log');
  const snap = JSON.parse(fs.readFileSync(path.join(dataDir, 'snapshot.json'), 'utf8'));
  assert.equal(snap.schemaVersion, 1);
  assert.equal(snap.lastLsn, 3);
  assert.equal(snap.checksum, refCrc(Buffer.from(JSON.stringify(snap.state))).toString(16).padStart(8, '0'));
  assert.deepEqual(snap.state, engine.getState());
  assert.deepEqual(readSnapshot(dataDir), { lastLsn: 3, state: engine.getState() });
  assert.equal((await engine.commit('demo.put', { v: 'd' })).lsn, 4);
  await engine.close();
  const again = demoEngine(dataDir);
  onClose(() => again.close());
  assert.deepEqual(await again.open(), { lastLsn: 4, snapshotLsn: 3, replayedFrames: 1, skippedFrames: 0, truncatedBytes: 0 });
  assert.deepEqual(again.getState().items, ['a', 'b', 'c', 'd']);
});

test('wal: frames already in the snapshot are skipped, stale temps removed and the log emptied', async t => {
  const { root, dataDir, onClose } = tempRoot(t);
  fs.mkdirSync(dataDir, { recursive: true });
  writeSnapshot(dataDir, { lastLsn: 2, state: { items: ['a', 'b'] } }, { fsync: false });
  fs.appendFileSync(walPath(dataDir), Buffer.concat([putFrame(1, 'a'), putFrame(2, 'b')]));
  fs.writeFileSync(path.join(dataDir, 'snapshot.json.tmp-123-1'), 'junk');
  fs.writeFileSync(path.join(dataDir, 'snapshot.json.tmp-x'), 'junk');
  const engine = demoEngine(dataDir);
  onClose(() => engine.close());
  assert.deepEqual(await engine.open(), { lastLsn: 2, snapshotLsn: 2, replayedFrames: 0, skippedFrames: 2, truncatedBytes: 0 });
  assert.equal(fs.statSync(walPath(dataDir)).size, 0);
  assert.deepEqual(fs.readdirSync(dataDir).sort(), ['snapshot.json', 'wal.log']);
  assert.deepEqual(engine.getState().items, ['a', 'b']);
  const partial = path.join(root, 'partial');
  fs.mkdirSync(partial);
  writeSnapshot(partial, { lastLsn: 1, state: { items: ['a'] } }, { fsync: false });
  writeWal(partial, putFrame(1, 'a'), putFrame(2, 'b'));
  const second = demoEngine(partial);
  onClose(() => second.close());
  assert.deepEqual(await second.open(), { lastLsn: 2, snapshotLsn: 1, replayedFrames: 1, skippedFrames: 1, truncatedBytes: 0 });
  assert.deepEqual(second.getState().items, ['a', 'b']);
  const ahead = path.join(root, 'ahead');
  fs.mkdirSync(ahead);
  writeSnapshot(ahead, { lastLsn: 2, state: { items: [] } }, { fsync: false });
  writeWal(ahead, putFrame(4, 'd'));
  await assert.rejects(demoEngine(ahead).open(), isErr(CorruptionError, 'WAL_LSN_GAP', e => {
    assert.deepEqual(e.details, { offset: 0, expected: 3, actual: 4 });
  }));
  const temps = path.join(root, 'temps');
  fs.mkdirSync(temps);
  fs.writeFileSync(path.join(temps, 'snapshot.json.tmp-1-1'), '');
  fs.writeFileSync(path.join(temps, 'snapshot.json.tmp-2-9'), '');
  fs.writeFileSync(path.join(temps, 'keep.txt'), '');
  assert.equal(removeStaleTemps(temps), 2);
  assert.deepEqual(fs.readdirSync(temps), ['keep.txt']);
  assert.equal(removeStaleTemps(path.join(root, 'missing')), 0);
});

test('wal: damaged snapshots are refused before the log is read', async t => {
  const { dataDir, onClose } = tempRoot(t);
  fs.mkdirSync(dataDir, { recursive: true });
  assert.equal(readSnapshot(dataDir), null);
  assert.equal(writeSnapshot(dataDir, { lastLsn: 0, state: { items: [] } }, { fsync: false }), undefined);
  assert.deepEqual(fs.readdirSync(dataDir), ['snapshot.json']);
  const snapFile = path.join(dataDir, 'snapshot.json');
  const state = { items: ['a'] };
  const checksum = refCrc(Buffer.from(JSON.stringify(state))).toString(16).padStart(8, '0');
  const corruptCases = [
    'not json',
    JSON.stringify([1]),
    JSON.stringify({ schemaVersion: 2, lastLsn: 0, checksum, state }),
    JSON.stringify({ schemaVersion: 1, lastLsn: -1, checksum, state }),
    JSON.stringify({ schemaVersion: 1, lastLsn: 0, checksum, state: [1] }),
    JSON.stringify({ schemaVersion: 1, lastLsn: 0, checksum: checksum.toUpperCase().replace(/^./, 'A'), state }),
  ];
  for (const text of corruptCases) {
    fs.writeFileSync(snapFile, text);
    assert.throws(() => readSnapshot(dataDir), isErr(CorruptionError, 'SNAPSHOT_CORRUPT'));
  }
  const wrong = checksum === '00000000' ? '00000001' : '00000000';
  fs.writeFileSync(snapFile, JSON.stringify({ schemaVersion: 1, lastLsn: 0, checksum: wrong, state }));
  assert.throws(() => readSnapshot(dataDir), isErr(CorruptionError, 'SNAPSHOT_CHECKSUM_MISMATCH'));
  fs.writeFileSync(walPath(dataDir), Buffer.from('garbage that is not a frame at all......'));
  const engine = demoEngine(dataDir);
  await assert.rejects(engine.open(), isErr(CorruptionError, 'SNAPSHOT_CHECKSUM_MISMATCH'));
  assert.equal(engine.isOpen(), false);
});

// ======================================================================
// Security: HMAC tokens, key rotation, RBAC, cross-tenant, rate limits (18)
// ======================================================================

const b64 = text => Buffer.from(text).toString('base64url');
const hmac = (secret, data) => crypto.createHmac('sha256', Buffer.from(secret, 'utf8')).update(data).digest('base64url');
const nowSec = clock => Math.floor(clock.now() / 1000);

async function secStack(t, opts) {
  const s = await stack(t, opts);
  await s.ledger.createTenant({ tenantId: 'acme', name: 'Acme' });
  return s;
}

test('security: issue signs header and payload exactly as the contract lays out', async t => {
  const s = await secStack(t);
  const iat = nowSec(s.clock);
  const issued = await s.tokens.issue({ sub: 'ann', tenantId: 'acme', role: 'owner' });
  assertFields(issued, { jti: 'tok-000001', kid: 'k1', sub: 'ann', tenantId: 'acme', role: 'owner', iat, exp: iat + 3600 });
  const [h, p, sig] = issued.token.split('.');
  assert.equal(Buffer.from(h, 'base64url').toString('utf8'), JSON.stringify({ alg: 'HS256', typ: 'CMT', kid: 'k1' }));
  assert.equal(Buffer.from(p, 'base64url').toString('utf8'),
    JSON.stringify({ sub: 'ann', tid: 'acme', role: 'owner', jti: 'tok-000001', iat, exp: iat + 3600 }));
  assert.equal(sig, hmac(KEYS.k1, `${h}.${p}`));
  assert.ok(!issued.token.includes('='));
  assertFields(s.tokens.get('tok-000001'), { jti: 'tok-000001', sub: 'ann', tenantId: 'acme', role: 'owner', kid: 'k1', iat, exp: iat + 3600, revokedAt: null });
  assert.equal(s.tokens.get('tok-999999'), null);
  const event = s.events.list().at(-1);
  assertFields(event, { type: 'token.issued', tenantId: 'acme', runId: null, nodeId: null });
  assertFields(event.data, { jti: 'tok-000001', sub: 'ann', role: 'owner', exp: iat + 3600 });
});

test('security: issue validates role, sub, tenant and ttl in order and needs the tenant', async t => {
  const s = await secStack(t);
  await assert.rejects(s.tokens.issue({ sub: '', tenantId: 'acme', role: 'king' }), fieldErr('role'));
  await assert.rejects(s.tokens.issue({ sub: '', tenantId: 'acme', role: 'owner' }), fieldErr('sub'));
  await assert.rejects(s.tokens.issue({ sub: 'x'.repeat(65), tenantId: 'acme', role: 'owner' }), fieldErr('sub'));
  await assert.rejects(s.tokens.issue({ sub: 'ann', tenantId: '*', role: 'owner' }), fieldErr('tenantId'));
  await assert.rejects(s.tokens.issue({ sub: 'ann', tenantId: 'acme', role: 'sysadmin' }), fieldErr('tenantId'));
  await assert.rejects(s.tokens.issue({ sub: 'ann', tenantId: 'acme', role: 'owner', ttlSec: 0 }), fieldErr('ttlSec'));
  await assert.rejects(s.tokens.issue({ sub: 'ann', tenantId: 'acme', role: 'owner', ttlSec: 31_536_001 }), fieldErr('ttlSec'));
  await assert.rejects(s.tokens.issue({ sub: 'ann', tenantId: 'ghost', role: 'owner' }), NotFoundError);
  const root = await s.tokens.issue({ sub: 'root', tenantId: '*', role: 'sysadmin', ttlSec: 60 });
  assertFields(root, { jti: 'tok-000001', tenantId: '*', role: 'sysadmin', exp: root.iat + 60 });
  assert.equal(s.events.list().at(-1).tenantId, '*');
});

test('security: the token service validates its keys and active kid', t => {
  const { dataDir } = tempRoot(t);
  const mk = (keys, activeKid) => createTokenService({ engine: createWalEngine({ dataDir, fsync: false }), keys, activeKid });
  assert.throws(() => mk({}, 'k1'), fieldErr('keys'));
  assert.throws(() => mk([], 'k1'), fieldErr('keys'));
  assert.throws(() => mk({ k1: 'short' }, 'k1'), fieldErr('keys'));
  assert.throws(() => mk({ 'bad kid!': KEYS.k1 }, 'bad kid!'), fieldErr('keys'));
  assert.throws(() => mk({ k1: 12345678901234567 }, 'k1'), fieldErr('keys'));
  assert.throws(() => mk(KEYS, 'k9'), fieldErr('activeKid'));
  assert.doesNotThrow(() => mk(KEYS, 'k2'));
});

test('security: verify returns the principal and sign builds tokens for any key', async t => {
  const s = await secStack(t);
  const issued = await s.tokens.issue({ sub: 'ann', tenantId: 'acme', role: 'viewer', ttlSec: 120 });
  assert.deepEqual(s.tokens.verify(issued.token), {
    sub: 'ann', tenantId: 'acme', role: 'viewer', jti: 'tok-000001', iat: issued.iat, exp: issued.exp, kid: 'k1',
  });
  const iat = nowSec(s.clock);
  const other = s.tokens.sign({ sub: 'bob', tid: 'acme', role: 'worker', jti: 'tok-000050', iat, exp: iat + 10 }, { kid: 'k2' });
  const [h, p] = other.split('.');
  assert.equal(Buffer.from(h, 'base64url').toString(), JSON.stringify({ alg: 'HS256', typ: 'CMT', kid: 'k2' }));
  assert.equal(Buffer.from(p, 'base64url').toString(), JSON.stringify({ sub: 'bob', tid: 'acme', role: 'worker', jti: 'tok-000050', iat, exp: iat + 10 }));
  assertFields(s.tokens.verify(other), { sub: 'bob', role: 'worker', kid: 'k2', tenantId: 'acme' });
  assert.throws(() => s.tokens.sign({ a: 1 }, { kid: 'k9' }), fieldErr('kid'));
});

test('security: malformed tokens are rejected before any key lookup', async t => {
  const s = await secStack(t);
  const { token } = await s.tokens.issue({ sub: 'ann', tenantId: 'acme', role: 'owner' });
  const [h, p, sig] = token.split('.');
  const header = obj => b64(JSON.stringify(obj));
  const cases = [
    42, null, 'abc', `${h}.${p}`, `${h}.${p}.${sig}.x`, `${h}..${sig}`, `${h}.${p}.${sig}=`, `${h}.${p}+.${sig}`,
    `${b64('nope')}.${p}.${sig}`,
    `${b64('[1]')}.${p}.${sig}`,
    `${header({ alg: 'none', typ: 'CMT', kid: 'k1' })}.${p}.${sig}`,
    `${header({ alg: 'HS256', typ: 'JWT', kid: 'k1' })}.${p}.${sig}`,
    `${header({ alg: 'HS256', typ: 'CMT', kid: 1 })}.${p}.${sig}`,
  ];
  for (const bad of cases) assert.throws(() => s.tokens.verify(bad), isErr(AuthenticationError, 'TOKEN_MALFORMED'), String(bad));
});

test('security: an unknown kid is TOKEN_UNKNOWN_KEY', async t => {
  const s = await secStack(t);
  const { token } = await s.tokens.issue({ sub: 'ann', tenantId: 'acme', role: 'owner' });
  const [, p, sig] = token.split('.');
  const forged = `${b64(JSON.stringify({ alg: 'HS256', typ: 'CMT', kid: 'k9' }))}.${p}.${sig}`;
  assert.throws(() => s.tokens.verify(forged), isErr(AuthenticationError, 'TOKEN_UNKNOWN_KEY'));
});

test('security: tampered, truncated or foreign signatures fail before the payload is read', async t => {
  const s = await secStack(t);
  const { token } = await s.tokens.issue({ sub: 'ann', tenantId: 'acme', role: 'viewer' });
  const [h, p, sig] = token.split('.');
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
  const elevated = b64(JSON.stringify({ ...payload, role: 'owner' }));
  const invalid = isErr(AuthenticationError, 'TOKEN_INVALID_SIGNATURE');
  assert.throws(() => s.tokens.verify(`${h}.${elevated}.${sig}`), invalid);
  assert.throws(() => s.tokens.verify(`${h}.${p}.${sig.slice(0, -2)}`), invalid);
  assert.throws(() => s.tokens.verify(`${h}.${p}.${hmac('another-secret-0123456789', `${h}.${p}`)}`), invalid);
  assert.throws(() => s.tokens.verify(`${h}.${b64('garbage')}.${sig}`), invalid);
  const malformed = isErr(AuthenticationError, 'TOKEN_MALFORMED');
  const iat = nowSec(s.clock);
  assert.throws(() => s.tokens.verify(s.tokens.sign({ sub: 'x' })), malformed);
  assert.throws(() => s.tokens.verify(s.tokens.sign({ sub: 'a', tid: 'acme', role: 'root', jti: 'j', iat, exp: iat + 5 })), malformed);
  assert.throws(() => s.tokens.verify(s.tokens.sign({ sub: 'a', tid: 'acme', role: 'owner', jti: 'j', iat: 1.5, exp: iat + 5 })), malformed);
  assert.throws(() => s.tokens.verify(s.tokens.sign({ sub: '', tid: 'acme', role: 'owner', jti: 'j', iat, exp: iat + 5 })), malformed);
});

test('security: a token expires exactly at its exp second, before revocation is checked', async t => {
  const s = await secStack(t);
  const iat = nowSec(s.clock);
  const token = s.tokens.sign({ sub: 'a', tid: 'acme', role: 'viewer', jti: 'tok-777777', iat, exp: iat + 1 });
  assert.equal(s.tokens.verify(token).jti, 'tok-777777');
  s.clock.advance(999);
  assert.equal(s.tokens.verify(token).exp, iat + 1);
  s.clock.advance(1);
  assert.throws(() => s.tokens.verify(token), isErr(AuthenticationError, 'TOKEN_EXPIRED'));
  const issued = await s.tokens.issue({ sub: 'b', tenantId: 'acme', role: 'viewer', ttlSec: 5 });
  await s.tokens.revoke({ jti: issued.jti });
  assert.throws(() => s.tokens.verify(issued.token), isErr(AuthenticationError, 'TOKEN_REVOKED'));
  s.clock.advance(5_000);
  assert.throws(() => s.tokens.verify(issued.token), isErr(AuthenticationError, 'TOKEN_EXPIRED'));
});

test('security: key rotation keeps old tokens valid until their key is removed', async t => {
  const { dataDir, onClose } = tempRoot(t);
  const clock = createManualClock(T0);
  let svc = services(dataDir, clock, { keys: KEYS, activeKid: 'k1' });
  onClose(() => svc.engine.close());
  await svc.engine.open();
  await svc.ledger.createTenant({ tenantId: 'acme', name: 'Acme' });
  const old = await svc.tokens.issue({ sub: 'ann', tenantId: 'acme', role: 'owner' });
  await svc.engine.close();
  svc = services(dataDir, clock, { keys: KEYS, activeKid: 'k2' });
  await svc.engine.open();
  const fresh = await svc.tokens.issue({ sub: 'bob', tenantId: 'acme', role: 'owner' });
  assertFields(fresh, { kid: 'k2', jti: 'tok-000002' });
  assert.equal(svc.tokens.verify(old.token).kid, 'k1');
  assert.equal(svc.tokens.verify(fresh.token).kid, 'k2');
  await svc.engine.close();
  svc = services(dataDir, clock, { keys: { k2: KEYS.k2 }, activeKid: 'k2' });
  await svc.engine.open();
  assert.throws(() => svc.tokens.verify(old.token), isErr(AuthenticationError, 'TOKEN_UNKNOWN_KEY'));
  assert.equal(svc.tokens.verify(fresh.token).sub, 'bob');
});

test('security: revoke records the time, emits an event and refuses repeats and other tenants', async t => {
  const s = await secStack(t);
  const issued = await s.tokens.issue({ sub: 'ann', tenantId: 'acme', role: 'viewer' });
  await assert.rejects(s.tokens.revoke({ jti: 5 }), fieldErr('jti'));
  await assert.rejects(s.tokens.revoke({ jti: 'tok-999999' }), NotFoundError);
  await assert.rejects(s.tokens.revoke({ jti: issued.jti, tenantId: 'beta' }), NotFoundError);
  s.clock.advance(42);
  assert.deepEqual(await s.tokens.revoke({ jti: issued.jti, tenantId: 'acme' }), { jti: issued.jti, revokedAt: T0 + 42 });
  assert.equal(s.tokens.get(issued.jti).revokedAt, T0 + 42);
  const event = s.events.list().at(-1);
  assertFields(event, { type: 'token.revoked', tenantId: 'acme' });
  assertFields(event.data, { jti: issued.jti });
  assert.throws(() => s.tokens.verify(issued.token), isErr(AuthenticationError, 'TOKEN_REVOKED'));
  await assert.rejects(s.tokens.revoke({ jti: issued.jti }), isErr(ConflictError, 'TOKEN_ALREADY_REVOKED'));
  await assert.rejects(s.tokens.revoke({ jti: issued.jti, tenantId: 'beta' }), NotFoundError);
});

test('security: revocations and the token counter survive a restart', async t => {
  const { dataDir, onClose } = tempRoot(t);
  const clock = createManualClock(T0);
  let svc = services(dataDir, clock);
  onClose(() => svc.engine.close());
  await svc.engine.open();
  await svc.ledger.createTenant({ tenantId: 'acme', name: 'Acme' });
  const issued = await svc.tokens.issue({ sub: 'ann', tenantId: 'acme', role: 'owner' });
  const { revokedAt } = await svc.tokens.revoke({ jti: issued.jti });
  await svc.engine.close();
  svc = services(dataDir, clock);
  await svc.engine.open();
  assert.throws(() => svc.tokens.verify(issued.token), isErr(AuthenticationError, 'TOKEN_REVOKED'));
  assert.equal(svc.tokens.get(issued.jti).revokedAt, revokedAt);
  assert.equal((await svc.tokens.issue({ sub: 'bob', tenantId: 'acme', role: 'owner' })).jti, 'tok-000002');
});

test('security: a validly signed token whose jti was never stored still verifies', async t => {
  const s = await secStack(t);
  const iat = nowSec(s.clock);
  const token = s.tokens.sign({ sub: 'svc', tid: 'acme', role: 'worker', jti: 'external-1', iat, exp: iat + 10 });
  assert.deepEqual(s.tokens.verify(token), { sub: 'svc', tenantId: 'acme', role: 'worker', jti: 'external-1', iat, exp: iat + 10, kid: 'k1' });
});

test('security: roles, permissions and the frozen role matrix match the contract', () => {
  assert.deepEqual(ROLES, ['sysadmin', 'owner', 'operator', 'viewer', 'worker']);
  assert.deepEqual(PERMISSIONS, ['tenant:admin', 'token:revoke', 'billing:read', 'billing:write', 'workflow:read', 'workflow:write',
    'run:read', 'run:submit', 'run:control', 'dlq:read', 'dlq:replay', 'events:read', 'lease:work']);
  assert.deepEqual({ ...ROLE_PERMISSIONS }, {
    sysadmin: ['tenant:admin', 'token:revoke'],
    owner: ['token:revoke', 'billing:read', 'billing:write', 'workflow:read', 'workflow:write', 'run:read', 'run:submit', 'run:control',
      'dlq:read', 'dlq:replay', 'events:read'],
    operator: ['billing:read', 'workflow:read', 'workflow:write', 'run:read', 'run:submit', 'run:control', 'dlq:read', 'dlq:replay', 'events:read'],
    viewer: ['billing:read', 'workflow:read', 'run:read', 'dlq:read', 'events:read'],
    worker: ['lease:work'],
  });
  assert.ok(Object.isFrozen(ROLE_PERMISSIONS));
  for (const role of ROLES) assert.ok(Object.isFrozen(ROLE_PERMISSIONS[role]), role);
});

test('security: can() follows the matrix for every role and permission', () => {
  for (const role of ROLES) {
    for (const permission of PERMISSIONS) {
      assert.equal(can(role, permission), ROLE_PERMISSIONS[role].includes(permission), `${role} ${permission}`);
    }
  }
  assert.equal(can('owner', 'lease:work'), false);
  assert.equal(can('sysadmin', 'billing:read'), false);
  assert.equal(can('king', 'billing:read'), false);
  assert.equal(can('owner', 'billing:fly'), false);
});

test('security: authorize checks principal, permission, role and tenant in order', () => {
  const owner = { sub: 'ann', tenantId: 'acme', role: 'owner' };
  const viewer = { sub: 'vic', tenantId: 'acme', role: 'viewer' };
  const root = { sub: 'root', tenantId: '*', role: 'sysadmin' };
  assert.throws(() => authorize(null, 'bogus'), isErr(AuthenticationError, 'UNAUTHORIZED'));
  assert.throws(() => authorize(owner, 'bogus'), fieldErr('permission'));
  assert.throws(() => authorize(viewer, 'billing:write', { tenantId: 'beta' }), isErr(AuthorizationError, 'FORBIDDEN', e => {
    assert.deepEqual(e.details, { role: 'viewer', permission: 'billing:write' });
  }));
  assert.throws(() => authorize(viewer, 'billing:read', { tenantId: 'beta' }), isErr(AuthorizationError, 'CROSS_TENANT_FORBIDDEN', e => {
    assert.deepEqual(e.details, { tenantId: 'beta' });
  }));
  assert.throws(() => authorize(root, 'billing:read'), isErr(AuthorizationError, 'FORBIDDEN'));
  assert.equal(authorize(owner, 'run:read'), 'acme');
  assert.equal(authorize(owner, 'run:read', { tenantId: 'acme' }), 'acme');
  assert.equal(authorize(root, 'tenant:admin', { tenantId: 'beta' }), 'beta');
  assert.equal(authorize(root, 'tenant:admin'), null);
});

test('security: resources of another tenant look like they do not exist', () => {
  const owner = { sub: 'ann', tenantId: 'acme', role: 'owner' };
  assert.throws(() => assertTenantResource(owner, 'beta'), isErr(NotFoundError, 'NOT_FOUND'));
  assert.doesNotThrow(() => assertTenantResource(owner, 'acme'));
  assert.doesNotThrow(() => assertTenantResource({ sub: 'root', tenantId: '*', role: 'sysadmin' }, 'beta'));
});

test('security: the milli-token bucket refills per millisecond and computes retryAfterMs', () => {
  assert.deepEqual(DEFAULT_RATE_LIMITS, { api: { capacity: 60, refillPerSec: 30 }, submit: { capacity: 10, refillPerSec: 2 } });
  const clock = createManualClock(0);
  const defaults = createRateLimiter({ clock });
  for (let i = 0; i < 60; i += 1) defaults.consume('acme');
  assert.throws(() => defaults.consume('acme'), isErr(RateLimitError, 'RATE_LIMITED', e => assert.equal(e.details.retryAfterMs, 34)));
  const limiter = createRateLimiter({ clock, limits: { api: { capacity: 2, refillPerSec: 3 }, submit: { capacity: 1, refillPerSec: 1 } } });
  assert.deepEqual(limiter.peek('acme'), { limit: 2, remaining: 2, tokensMilli: 2000 });
  assert.deepEqual(limiter.consume('acme'), { limit: 2, remaining: 1, retryAfterMs: 0 });
  assert.deepEqual(limiter.peek('acme'), { limit: 2, remaining: 1, tokensMilli: 1000 });
  assert.deepEqual(limiter.peek('acme'), { limit: 2, remaining: 1, tokensMilli: 1000 });
  assert.deepEqual(limiter.consume('acme'), { limit: 2, remaining: 0, retryAfterMs: 0 });
  assert.throws(() => limiter.consume('acme'), isErr(RateLimitError, 'RATE_LIMITED', e => {
    assert.deepEqual(e.details, { bucket: 'api', limit: 2, remaining: 0, retryAfterMs: 334 });
  }));
  clock.advance(333);
  assert.throws(() => limiter.consume('acme'), isErr(RateLimitError, 'RATE_LIMITED', e => assert.equal(e.details.retryAfterMs, 1)));
  clock.advance(1);
  assert.deepEqual(limiter.consume('acme'), { limit: 2, remaining: 0, retryAfterMs: 0 });
  assert.deepEqual(limiter.consume('beta'), { limit: 2, remaining: 1, retryAfterMs: 0 });
});

test('security: rate limit buckets cap at capacity, are separate per bucket and reset', () => {
  for (const limits of [
    { api: { capacity: 0, refillPerSec: 1 } },
    { api: { capacity: 1, refillPerSec: 1_000_001 } },
    { api: { capacity: 1.5, refillPerSec: 1 } },
  ]) assert.throws(() => createRateLimiter({ limits }), fieldErr('limits'));
  const clock = createManualClock(500);
  const limiter = createRateLimiter({ clock, limits: { api: { capacity: 2, refillPerSec: 3 }, submit: { capacity: 1, refillPerSec: 1 } } });
  limiter.consume('acme');
  clock.advance(10_000);
  assert.deepEqual(limiter.peek('acme'), { limit: 2, remaining: 2, tokensMilli: 2000 });
  assert.deepEqual(limiter.consume('acme', 'submit'), { limit: 1, remaining: 0, retryAfterMs: 0 });
  assert.throws(() => limiter.consume('acme', 'submit'), isErr(RateLimitError, 'RATE_LIMITED', e => {
    assert.deepEqual(e.details, { bucket: 'submit', limit: 1, remaining: 0, retryAfterMs: 1000 });
  }));
  assert.equal(limiter.peek('acme').remaining, 2);
  assert.throws(() => limiter.consume('acme', 'nope'), fieldErr('bucket'));
  limiter.reset();
  assert.deepEqual(limiter.peek('acme', 'submit'), { limit: 1, remaining: 1, tokensMilli: 1000 });
});

// ======================================================================
// Double-entry ledger: holds, settlement, reversal, idempotency, concurrency (16)
// ======================================================================

const AV = tid => `TENANT:${tid}:AVAILABLE`;
const HD = tid => `TENANT:${tid}:HELD`;
const line = (accountId, side, amount) => ({ accountId, side, amount });

async function billStack(t) {
  const s = await stack(t);
  await s.ledger.createTenant({ tenantId: 'acme', name: 'Acme' });
  await s.ledger.createTenant({ tenantId: 'beta', name: 'Beta' });
  return s;
}

test('billing: account helpers name, type and balance the four account kinds', () => {
  assert.equal(CLEARING_ACCOUNT, 'SYS:CLEARING');
  assert.equal(REVENUE_ACCOUNT, 'SYS:REVENUE');
  assert.equal(availableAccount('acme'), 'TENANT:acme:AVAILABLE');
  assert.equal(heldAccount('acme'), 'TENANT:acme:HELD');
  assert.equal(accountType('SYS:CLEARING'), 'asset');
  assert.equal(accountType('TENANT:acme:AVAILABLE'), 'liability');
  assert.equal(accountType('TENANT:acme:HELD'), 'liability');
  assert.equal(accountType('SYS:REVENUE'), 'revenue');
  for (const bad of ['TENANT:ACME:AVAILABLE', 'SYS:OTHER', 'TENANT:acme:FROZEN', 'acme']) {
    assert.throws(() => accountType(bad), fieldErr('accountId'));
  }
  assert.equal(normalBalance('SYS:CLEARING', { debit: 10, credit: 3 }), 7);
  assert.equal(normalBalance('TENANT:acme:HELD', { debit: 10, credit: 3 }), -7);
  assert.equal(normalBalance('SYS:REVENUE', { debit: 1, credit: 5 }), 4);
});

test('billing: lines must balance; applyLines and trialBalance total them', () => {
  const unbalanced = isErr(ValidationError, 'LEDGER_UNBALANCED', e => assert.equal(e.details.field, 'lines'));
  assert.throws(() => assertBalancedLines([line('SYS:CLEARING', 'DEBIT', 5)]), unbalanced);
  assert.throws(() => assertBalancedLines([line('SYS:CLEARING', 'DEBIT', 5), line(AV('acme'), 'CREDIT', 4)]), unbalanced);
  assert.throws(() => assertBalancedLines([line('SYS:CLEARING', 'DEBIT', 0), line(AV('acme'), 'CREDIT', 0)]), unbalanced);
  assert.throws(() => assertBalancedLines([line('SYS:CLEARING', 'LEFT', 5), line(AV('acme'), 'CREDIT', 5)]), unbalanced);
  assert.throws(() => assertBalancedLines('nope'), unbalanced);
  assert.doesNotThrow(() => assertBalancedLines([line('SYS:CLEARING', 'DEBIT', 5), line(AV('acme'), 'CREDIT', 3), line(HD('acme'), 'CREDIT', 2)]));
  const accounts = { 'SYS:CLEARING': { debit: 0, credit: 0 } };
  const out = applyLines(accounts, [line('SYS:CLEARING', 'DEBIT', 9), line(AV('acme'), 'CREDIT', 6), line(HD('acme'), 'CREDIT', 3)]);
  assert.equal(out, accounts);
  assert.deepEqual(accounts, { 'SYS:CLEARING': { debit: 9, credit: 0 }, [AV('acme')]: { debit: 0, credit: 6 }, [HD('acme')]: { debit: 0, credit: 3 } });
  applyLines(accounts, [line(HD('acme'), 'DEBIT', 2), line('SYS:REVENUE', 'CREDIT', 2)]);
  assert.deepEqual(trialBalance(accounts), {
    totalDebit: 11, totalCredit: 11, clearingMicros: 9, availableMicros: 6, heldMicros: 1, revenueMicros: 2, balanced: true,
  });
});

test('billing: createTenant opens both accounts and validates its input', async t => {
  const s = await stack(t);
  const tenant = await s.ledger.createTenant({ tenantId: ' acme ', name: '  Acme Co ' });
  assertFields(tenant, { tenantId: 'acme', name: 'Acme Co', maxConcurrentLeases: 4, createdAt: T0 });
  await s.ledger.createTenant({ tenantId: 'abc', name: 'Abc', maxConcurrentLeases: 64 });
  await assert.rejects(s.ledger.createTenant({ tenantId: 'acme', name: 'Again' }), isErr(ConflictError, 'TENANT_EXISTS'));
  await assert.rejects(s.ledger.createTenant({ tenantId: 'Bad', name: 'x' }), fieldErr('tenantId'));
  await assert.rejects(s.ledger.createTenant({ tenantId: 'zed', name: '  ' }), fieldErr('name'));
  await assert.rejects(s.ledger.createTenant({ tenantId: 'zed', name: 'Z', maxConcurrentLeases: 65 }), fieldErr('maxConcurrentLeases'));
  const accounts = s.engine.getState().billing.accounts;
  assert.deepEqual(accounts[AV('acme')], { debit: 0, credit: 0 });
  assert.deepEqual(accounts[HD('acme')], { debit: 0, credit: 0 });
  assert.deepEqual(s.ledger.listTenants().map(x => x.tenantId), ['abc', 'acme']);
  assert.deepEqual(s.ledger.getTenant('acme'), tenant);
  assert.throws(() => s.ledger.getTenant('ghost'), NotFoundError);
  const created = s.events.list().filter(e => e.type === 'tenant.created');
  assert.equal(created.length, 2);
  assertFields(created[0], { eventId: 1, tenantId: 'acme', runId: null, nodeId: null, at: T0 });
  assertFields(created[0].data, { name: 'Acme Co', maxConcurrentLeases: 4 });
});

test('billing: topUp posts CLEARING to AVAILABLE and validates before looking up the tenant', async t => {
  const s = await billStack(t);
  s.clock.advance(7);
  const tx = await s.ledger.topUp({ tenantId: 'acme', amountMicros: 5_000, memo: ' note ' });
  assertFields(tx, {
    txId: 'tx-000001', tenantId: 'acme', kind: 'TOPUP',
    lines: [line('SYS:CLEARING', 'DEBIT', 5_000), line(AV('acme'), 'CREDIT', 5_000)],
    amountMicros: 5_000, holdId: null, runId: null, refTxId: null, reversedBy: null, idempotencyKey: null, memo: ' note ', at: T0 + 7,
  });
  assert.deepEqual(s.ledger.getBalance('acme'), { tenantId: 'acme', availableMicros: 5_000, heldMicros: 0 });
  assertFields(s.events.list().at(-1).data, { txId: 'tx-000001', amountMicros: 5_000 });
  await assert.rejects(s.ledger.topUp({ tenantId: 'acme', amountMicros: 0 }), ValidationError);
  await assert.rejects(s.ledger.topUp({ tenantId: 'acme', amountMicros: 1.5 }), ValidationError);
  await assert.rejects(s.ledger.topUp({ tenantId: 'acme', amountMicros: 1, memo: 'm'.repeat(201) }), fieldErr('memo'));
  await assert.rejects(s.ledger.topUp({ tenantId: 'ghost', amountMicros: 0 }), ValidationError);
  await assert.rejects(s.ledger.topUp({ tenantId: 'ghost', amountMicros: 1 }), NotFoundError);
  assert.equal(s.ledger.listTransactions().items.length, 1);
});

test('billing: idempotency keys replay the same result and refuse a changed payload', async t => {
  const s = await billStack(t);
  const first = await s.ledger.topUp({ tenantId: 'acme', amountMicros: 100, idempotencyKey: ' k-1 ' });
  assert.equal(first.idempotencyKey, 'k-1');
  const lsn = s.engine.getLastLsn();
  const again = await s.ledger.topUp({ tenantId: 'acme', amountMicros: 100, idempotencyKey: 'k-1' });
  assert.equal(again.txId, first.txId);
  assert.equal(s.engine.getLastLsn(), lsn);
  await assert.rejects(s.ledger.topUp({ tenantId: 'acme', amountMicros: 101, idempotencyKey: 'k-1' }), isErr(ConflictError, 'IDEMPOTENCY_KEY_REUSED'));
  await assert.rejects(s.ledger.topUp({ tenantId: 'acme', amountMicros: 100, memo: 'x', idempotencyKey: 'k-1' }), isErr(ConflictError, 'IDEMPOTENCY_KEY_REUSED'));
  await assert.rejects(s.ledger.createHold({ tenantId: 'acme', amountMicros: 7, idempotencyKey: 'k-1' }), isErr(ConflictError, 'IDEMPOTENCY_KEY_REUSED'));
  const beta = await s.ledger.topUp({ tenantId: 'beta', amountMicros: 100, idempotencyKey: 'k-1' });
  assert.notEqual(beta.txId, first.txId);
  await assert.rejects(s.ledger.topUp({ tenantId: 'acme', amountMicros: 1, idempotencyKey: 'bad key' }), fieldErr('idempotencyKey'));
  assert.deepEqual(s.ledger.getBalance('acme'), { tenantId: 'acme', availableMicros: 100, heldMicros: 0 });
});

test('billing: holds move money to HELD and settlement refunds the unused part', async t => {
  const s = await billStack(t);
  await s.ledger.topUp({ tenantId: 'acme', amountMicros: 10_000 });
  const { hold, tx } = await s.ledger.createHold({ tenantId: 'acme', amountMicros: 6_000 });
  assertFields(hold, {
    holdId: 'hld-000001', tenantId: 'acme', runId: null, amountMicros: 6_000, status: 'OPEN', actualMicros: null,
    holdTxId: 'tx-000002', settleTxId: null, createdAt: T0, settledAt: null,
  });
  assertFields(tx, { txId: 'tx-000002', kind: 'HOLD', holdId: 'hld-000001', amountMicros: 6_000, lines: [line(AV('acme'), 'DEBIT', 6_000), line(HD('acme'), 'CREDIT', 6_000)] });
  assert.deepEqual(s.ledger.getBalance('acme'), { tenantId: 'acme', availableMicros: 4_000, heldMicros: 6_000 });
  s.clock.advance(50);
  const settled = await s.ledger.settleHold({ holdId: 'hld-000001', actualMicros: 2_500 });
  assertFields(settled.tx, {
    txId: 'tx-000003', kind: 'SETTLE', holdId: 'hld-000001', amountMicros: 6_000,
    lines: [line(HD('acme'), 'DEBIT', 6_000), line('SYS:REVENUE', 'CREDIT', 2_500), line(AV('acme'), 'CREDIT', 3_500)],
  });
  assertFields(settled.hold, { status: 'SETTLED', actualMicros: 2_500, settleTxId: 'tx-000003', settledAt: T0 + 50 });
  assert.deepEqual(s.ledger.getBalance('acme'), { tenantId: 'acme', availableMicros: 7_500, heldMicros: 0 });
  assertFields(s.ledger.trialBalance(), { revenueMicros: 2_500, clearingMicros: 10_000, balanced: true });
  const event = s.events.list().at(-1);
  assertFields(event, { type: 'billing.settle', tenantId: 'acme' });
  assertFields(event.data, { txId: 'tx-000003', holdId: 'hld-000001', actualMicros: 2_500, refundMicros: 3_500, extraMicros: 0 });
});

test('billing: settling above the hold charges the difference; zero settles refund everything', async t => {
  const s = await billStack(t);
  await s.ledger.topUp({ tenantId: 'acme', amountMicros: 2_000 });
  const a = await s.ledger.createHold({ tenantId: 'acme', amountMicros: 1_000 });
  const extra = await s.ledger.settleHold({ holdId: a.hold.holdId, actualMicros: 1_500 });
  assert.deepEqual(extra.tx.lines, [line(HD('acme'), 'DEBIT', 1_000), line(AV('acme'), 'DEBIT', 500), line('SYS:REVENUE', 'CREDIT', 1_500)]);
  assertFields(s.events.list().at(-1).data, { refundMicros: 0, extraMicros: 500 });
  const b = await s.ledger.createHold({ tenantId: 'acme', amountMicros: 300 });
  const zero = await s.ledger.settleHold({ holdId: b.hold.holdId, actualMicros: 0 });
  assert.deepEqual(zero.tx.lines, [line(HD('acme'), 'DEBIT', 300), line(AV('acme'), 'CREDIT', 300)]);
  const c = await s.ledger.createHold({ tenantId: 'acme', amountMicros: 100 });
  await assert.rejects(s.ledger.settleHold({ holdId: c.hold.holdId, actualMicros: 10_000 }), InsufficientFundsError);
  assert.equal(s.ledger.getHold(c.hold.holdId).status, 'OPEN');
  await assert.rejects(s.ledger.settleHold({ holdId: a.hold.holdId, actualMicros: 1 }), isErr(InvalidStateError, 'HOLD_NOT_OPEN'));
  await assert.rejects(s.ledger.settleHold({ holdId: 'hld-000099', actualMicros: 1 }), NotFoundError);
  await assert.rejects(s.ledger.settleHold({ holdId: 'hld-000099', actualMicros: -1 }), ValidationError);
  assert.equal(s.ledger.trialBalance().balanced, true);
});

test('billing: an overdrawn hold reports the shortfall and consumes no ids', async t => {
  const s = await billStack(t);
  await s.ledger.topUp({ tenantId: 'acme', amountMicros: 500 });
  const lsn = s.engine.getLastLsn();
  await assert.rejects(s.ledger.createHold({ tenantId: 'acme', amountMicros: 501, runId: 'run-000001' }), isErr(InsufficientFundsError, 'INSUFFICIENT_FUNDS', e => {
    assert.deepEqual(e.details, { tenantId: 'acme', availableMicros: 500, requiredMicros: 501 });
  }));
  assert.equal(s.engine.getLastLsn(), lsn);
  await assert.rejects(s.ledger.createHold({ tenantId: 'ghost', amountMicros: 1 }), NotFoundError);
  await assert.rejects(s.ledger.createHold({ tenantId: 'acme', amountMicros: 1, runId: 5 }), ValidationError);
  const ok = await s.ledger.createHold({ tenantId: 'acme', amountMicros: 500, runId: 'run-000001' });
  assertFields(ok.hold, { holdId: 'hld-000001', runId: 'run-000001' });
  assertFields(ok.tx, { txId: 'tx-000002', runId: 'run-000001' });
});

test('billing: reversing a top-up swaps its lines and marks the original', async t => {
  const s = await billStack(t);
  const topup = await s.ledger.topUp({ tenantId: 'acme', amountMicros: 900, memo: 'orig' });
  const rev = await s.ledger.reverseTx({ txId: topup.txId, memo: 'oops' });
  assertFields(rev, {
    txId: 'tx-000002', tenantId: 'acme', kind: 'REVERSAL', refTxId: 'tx-000001', amountMicros: 900, memo: 'oops',
    lines: [line(AV('acme'), 'DEBIT', 900), line('SYS:CLEARING', 'CREDIT', 900)],
  });
  assertFields(s.ledger.getTransaction('tx-000001'), { reversedBy: 'tx-000002', kind: 'TOPUP', memo: 'orig', amountMicros: 900 });
  assert.deepEqual(s.ledger.getBalance('acme'), { tenantId: 'acme', availableMicros: 0, heldMicros: 0 });
  assertFields(s.events.list().at(-1), { type: 'billing.reversal' });
  assertFields(s.events.list().at(-1).data, { txId: 'tx-000002', refTxId: 'tx-000001' });
  await assert.rejects(s.ledger.reverseTx({ txId: 'tx-000001' }), isErr(ConflictError, 'TX_ALREADY_REVERSED'));
  await assert.rejects(s.ledger.reverseTx({ txId: 'tx-000002' }), isErr(InvalidStateError, 'TX_NOT_REVERSIBLE'));
  await s.ledger.topUp({ tenantId: 'acme', amountMicros: 400 });
  const { hold, tx: holdTx } = await s.ledger.createHold({ tenantId: 'acme', amountMicros: 100 });
  await assert.rejects(s.ledger.reverseTx({ txId: holdTx.txId }), isErr(InvalidStateError, 'TX_NOT_REVERSIBLE'));
  const zero = await s.ledger.settleHold({ holdId: hold.holdId, actualMicros: 0 });
  await assert.rejects(s.ledger.reverseTx({ txId: zero.tx.txId }), isErr(InvalidStateError, 'TX_NOT_REVERSIBLE'));
});

test('billing: reversal checks tenant ownership first and refuses to overdraw', async t => {
  const s = await billStack(t);
  const topup = await s.ledger.topUp({ tenantId: 'acme', amountMicros: 1_000 });
  await s.ledger.createHold({ tenantId: 'acme', amountMicros: 800 });
  await assert.rejects(s.ledger.reverseTx({ txId: topup.txId, tenantId: 'beta' }), NotFoundError);
  await assert.rejects(s.ledger.reverseTx({ txId: 'tx-000099' }), NotFoundError);
  await assert.rejects(s.ledger.reverseTx({ txId: topup.txId, tenantId: 'acme' }), InsufficientFundsError);
  assert.equal(s.ledger.getTransaction(topup.txId).reversedBy, null);
  await s.ledger.topUp({ tenantId: 'acme', amountMicros: 1_000 });
  const rev = await s.ledger.reverseTx({ txId: topup.txId, tenantId: 'acme' });
  await assert.rejects(s.ledger.reverseTx({ txId: topup.txId, tenantId: 'beta' }), NotFoundError);
  assert.equal(rev.refTxId, topup.txId);
  assert.equal(s.ledger.trialBalance().balanced, true);
});

test('billing: reversing a settlement returns its revenue and keeps the hold settled', async t => {
  const s = await billStack(t);
  await s.ledger.topUp({ tenantId: 'acme', amountMicros: 1_000 });
  const { hold } = await s.ledger.createHold({ tenantId: 'acme', amountMicros: 600 });
  const settled = await s.ledger.settleHold({ holdId: hold.holdId, actualMicros: 250 });
  const rev = await s.ledger.reverseTx({ txId: settled.tx.txId });
  assertFields(rev, { kind: 'REVERSAL', refTxId: settled.tx.txId, amountMicros: 250, lines: [line('SYS:REVENUE', 'DEBIT', 250), line(AV('acme'), 'CREDIT', 250)] });
  assert.equal(s.ledger.getHold(hold.holdId).status, 'SETTLED');
  assert.deepEqual(s.ledger.getBalance('acme'), { tenantId: 'acme', availableMicros: 1_000, heldMicros: 0 });
  assertFields(s.ledger.trialBalance(), { revenueMicros: 0, balanced: true });
});

test('billing: idempotent replays win over state errors and return the current record', async t => {
  const s = await billStack(t);
  const topup = await s.ledger.topUp({ tenantId: 'acme', amountMicros: 1_000, idempotencyKey: 'top' });
  const rev = await s.ledger.reverseTx({ txId: topup.txId, idempotencyKey: 'rev' });
  const revAgain = await s.ledger.reverseTx({ txId: topup.txId, idempotencyKey: 'rev' });
  assert.equal(revAgain.txId, rev.txId);
  const replayTopup = await s.ledger.topUp({ tenantId: 'acme', amountMicros: 1_000, idempotencyKey: 'top' });
  assertFields(replayTopup, { txId: topup.txId, reversedBy: rev.txId });
  await s.ledger.topUp({ tenantId: 'acme', amountMicros: 500 });
  const { hold } = await s.ledger.createHold({ tenantId: 'acme', amountMicros: 200, idempotencyKey: 'h1' });
  const first = await s.ledger.settleHold({ holdId: hold.holdId, actualMicros: 50, idempotencyKey: 's1' });
  const lsn = s.engine.getLastLsn();
  const again = await s.ledger.settleHold({ holdId: hold.holdId, actualMicros: 50, idempotencyKey: 's1' });
  assert.equal(again.tx.txId, first.tx.txId);
  assertFields(again.hold, { holdId: hold.holdId, status: 'SETTLED' });
  const holdReplay = await s.ledger.createHold({ tenantId: 'acme', amountMicros: 200, idempotencyKey: 'h1' });
  assertFields(holdReplay.hold, { holdId: hold.holdId, status: 'SETTLED', actualMicros: 50 });
  assert.equal(s.engine.getLastLsn(), lsn);
  await assert.rejects(s.ledger.settleHold({ holdId: hold.holdId, actualMicros: 60, idempotencyKey: 's1' }), isErr(ConflictError, 'IDEMPOTENCY_KEY_REUSED'));
});

test('billing: concurrent holds never overdraw thanks to the FIFO engine lock', async t => {
  const s = await billStack(t);
  await s.ledger.topUp({ tenantId: 'acme', amountMicros: 10_000 });
  const results = await Promise.allSettled(Array.from({ length: 20 }, () => s.ledger.createHold({ tenantId: 'acme', amountMicros: 1_000 })));
  results.forEach((r, i) => {
    if (i < 10) assert.equal(r.status, 'fulfilled');
    else assert.ok(r.status === 'rejected' && r.reason instanceof InsufficientFundsError, `call ${i}`);
  });
  assert.deepEqual(results.slice(0, 10).map(r => r.value.hold.holdId), Array.from({ length: 10 }, (_, i) => formatSeqId('hld', i + 1)));
  assert.deepEqual(s.ledger.getBalance('acme'), { tenantId: 'acme', availableMicros: 0, heldMicros: 10_000 });
  assert.equal(s.ledger.trialBalance().balanced, true);
  assert.equal(s.ledger.listHolds({ tenantId: 'acme', status: 'OPEN' }).length, 10);
});

test('billing: concurrent idempotent top-ups post exactly once', async t => {
  const s = await billStack(t);
  const results = await Promise.all(Array.from({ length: 10 }, () => s.ledger.topUp({ tenantId: 'acme', amountMicros: 250, idempotencyKey: 'same' })));
  assert.deepEqual(new Set(results.map(r => r.txId)), new Set(['tx-000001']));
  const mixed = await Promise.allSettled([
    s.ledger.topUp({ tenantId: 'acme', amountMicros: 250, idempotencyKey: 'same' }),
    s.ledger.topUp({ tenantId: 'acme', amountMicros: 999, idempotencyKey: 'same' }),
  ]);
  assert.equal(mixed[0].status, 'fulfilled');
  assert.ok(mixed[1].reason instanceof ConflictError && mixed[1].reason.code === 'IDEMPOTENCY_KEY_REUSED');
  assert.equal(s.ledger.listTransactions({ kind: 'TOPUP' }).items.length, 1);
  assert.deepEqual(s.ledger.getBalance('acme'), { tenantId: 'acme', availableMicros: 250, heldMicros: 0 });
});

test('billing: transactions page by txId with filters and cursors; holds filter by status', async t => {
  const s = await billStack(t);
  for (let i = 1; i <= 4; i += 1) await s.ledger.topUp({ tenantId: 'acme', amountMicros: i * 100 });
  await s.ledger.topUp({ tenantId: 'beta', amountMicros: 1 });
  await s.ledger.createHold({ tenantId: 'acme', amountMicros: 50 });
  const page1 = s.ledger.listTransactions({ tenantId: 'acme', kind: 'TOPUP', limit: 2 });
  assert.deepEqual(page1.items.map(x => x.txId), ['tx-000001', 'tx-000002']);
  assert.equal(page1.nextCursor, 'tx-000002');
  const page2 = s.ledger.listTransactions({ tenantId: 'acme', kind: 'TOPUP', limit: 2, cursor: page1.nextCursor });
  assert.deepEqual(page2.items.map(x => x.txId), ['tx-000003', 'tx-000004']);
  assert.equal(page2.nextCursor, null);
  assert.deepEqual(s.ledger.listTransactions().items.map(x => x.txId), ['tx-000001', 'tx-000002', 'tx-000003', 'tx-000004', 'tx-000005', 'tx-000006']);
  assert.deepEqual(s.ledger.listTransactions({ kind: 'HOLD' }).items.map(x => x.txId), ['tx-000006']);
  assert.deepEqual(s.ledger.listTransactions({ cursor: 'tx-000005' }).items.map(x => x.txId), ['tx-000006']);
  assert.throws(() => s.ledger.listTransactions({ limit: 0 }), ValidationError);
  assert.throws(() => s.ledger.listTransactions({ limit: 501 }), ValidationError);
  assert.throws(() => s.ledger.listTransactions({ kind: 'BAD' }), ValidationError);
  assert.deepEqual(TX_KINDS, ['TOPUP', 'HOLD', 'SETTLE', 'REVERSAL']);
  assert.equal(s.ledger.listHolds({ status: 'OPEN' }).length, 1);
  assert.equal(s.ledger.listHolds({ tenantId: 'beta' }).length, 0);
  assert.equal(s.ledger.listHolds({ status: 'SETTLED' }).length, 0);
});

test('billing: getters return deep copies and the trial balance stays conserved', async t => {
  const s = await billStack(t);
  await s.ledger.topUp({ tenantId: 'acme', amountMicros: 1_000 });
  const { hold } = await s.ledger.createHold({ tenantId: 'acme', amountMicros: 400 });
  await s.ledger.settleHold({ holdId: hold.holdId, actualMicros: 100 });
  await s.ledger.createHold({ tenantId: 'acme', amountMicros: 200 });
  const tx = s.ledger.getTransaction('tx-000001');
  tx.lines[0].amount = 1;
  tx.memo = 'hacked';
  assert.equal(s.ledger.getTransaction('tx-000001').lines[0].amount, 1_000);
  const tenant = s.ledger.getTenant('acme');
  tenant.name = 'hacked';
  assert.equal(s.ledger.getTenant('acme').name, 'Acme');
  s.ledger.getHold(hold.holdId).status = 'OPEN';
  assert.equal(s.ledger.getHold(hold.holdId).status, 'SETTLED');
  assert.throws(() => s.ledger.getHold('hld-000099'), NotFoundError);
  assert.throws(() => s.ledger.getTransaction('tx-000099'), NotFoundError);
  assert.throws(() => s.ledger.getBalance('ghost'), NotFoundError);
  assert.deepEqual(s.ledger.trialBalance(), {
    totalDebit: 1_000 + 400 + 400 + 200, totalCredit: 1_000 + 400 + 400 + 200,
    clearingMicros: 1_000, availableMicros: 700, heldMicros: 200, revenueMicros: 100, balanced: true,
  });
});

// ======================================================================
// DAG: topology, templates, lease fencing, backoff, DLQ (22)
// ======================================================================

test('dag: topoSort is Kahn with the smallest ready id first', () => {
  assert.deepEqual(topoSort([{ id: 'c', deps: [] }, { id: 'b', deps: ['c'] }, { id: 'a', deps: [] }]), ['a', 'c', 'b']);
  assert.deepEqual(topoSort([
    { id: 'd', deps: ['b', 'c'] }, { id: 'c', deps: ['a'] }, { id: 'b', deps: ['a'] }, { id: 'a', deps: [] }, { id: 'B', deps: [] },
  ]), ['B', 'a', 'b', 'c', 'd']);
  assert.deepEqual(topoSort([{ id: 'z', deps: [] }, { id: 'y', deps: ['z'] }, { id: 'x', deps: [] }]), ['x', 'z', 'y']);
});

test('dag: cycles are named by a unique deterministic path', () => {
  const cycleOf = nodes => {
    try { topoSort(nodes); } catch (e) {
      assert.ok(e instanceof ValidationError && e.code === 'DAG_CYCLE', `got ${e?.name}: ${e?.message}`);
      assert.equal(e.details.field, 'nodes');
      return e.details.cycle;
    }
    return assert.fail('expected a cycle');
  };
  assert.deepEqual(cycleOf([{ id: 'a', deps: ['b'] }, { id: 'b', deps: ['a'] }]), ['a', 'b', 'a']);
  assert.deepEqual(cycleOf([{ id: 'a', deps: ['a'] }]), ['a', 'a']);
  assert.deepEqual(cycleOf([
    { id: 'z', deps: [] }, { id: 'a', deps: ['b'] }, { id: 'b', deps: ['c'] }, { id: 'c', deps: ['d'] }, { id: 'd', deps: ['b'] },
  ]), ['b', 'c', 'd', 'b']);
  assert.deepEqual(cycleOf([{ id: 'q', deps: ['r', 'p'] }, { id: 'p', deps: ['q'] }, { id: 'r', deps: ['q'] }]), ['p', 'q', 'p']);
});

test('dag: ancestors and descendants are transitive and sorted', () => {
  const nodes = [
    { id: 'e', deps: ['c', 'd'] }, { id: 'c', deps: ['a'] }, { id: 'd', deps: ['b'] }, { id: 'a', deps: [] }, { id: 'b', deps: [] }, { id: 'f', deps: [] },
  ];
  assert.deepEqual(ancestors(nodes, 'e'), ['a', 'b', 'c', 'd']);
  assert.deepEqual(ancestors(nodes, 'a'), []);
  assert.deepEqual(descendants(nodes, 'a'), ['c', 'e']);
  assert.deepEqual(descendants(nodes, 'b'), ['d', 'e']);
  assert.deepEqual(descendants(nodes, 'f'), []);
});

test('dag: validateWorkflowSpec fills every default and sorts deps', () => {
  const spec = {
    workflowId: 'etl',
    nodes: [
      { id: 'load', deps: ['tr', 'ex'], handler: 'db.load' },
      { id: 'ex', handler: 'http.get', params: { url: '$input.url' } },
      { id: 'tr', deps: ['ex'], handler: 'xf', pricing: { baseMicros: 5 }, maxRetries: 2, timeoutMs: 1500 },
    ],
  };
  const out = validateWorkflowSpec(spec);
  assertFields(out, { workflowId: 'etl', name: 'etl', onFailure: 'FAIL_RUN', topoOrder: ['ex', 'tr', 'load'] });
  assert.deepEqual(out.nodes.map(n => n.id), ['load', 'ex', 'tr']);
  assertFields(out.nodes[0], {
    id: 'load', deps: ['ex', 'tr'], handler: 'db.load', params: {}, timeoutMs: 30_000, maxRetries: 0,
    backoffBaseMs: 1000, backoffFactor: 2, maxBackoffMs: 60_000, pricing: { baseMicros: 0, retryMicros: 0, perSecMicros: 0 },
  });
  assertFields(out.nodes[1], { params: { url: '$input.url' }, deps: [] });
  assertFields(out.nodes[2], { maxRetries: 2, timeoutMs: 1500, pricing: { baseMicros: 5, retryMicros: 0, perSecMicros: 0 } });
  assertFields(validateWorkflowSpec({ workflowId: 'w2', name: ' Nice ', onFailure: 'SKIP_DOWNSTREAM', nodes: [job('a')] }), { name: 'Nice', onFailure: 'SKIP_DOWNSTREAM' });
});

test('dag: validateWorkflowSpec reports the first problem in contract order', () => {
  const many = Array.from({ length: 101 }, (_, i) => job(`n${i}`));
  const spec = nodes => ({ workflowId: 'wf', nodes });
  assert.throws(() => validateWorkflowSpec(null), fieldErr('spec'));
  assert.throws(() => validateWorkflowSpec([]), fieldErr('spec'));
  assert.throws(() => validateWorkflowSpec({ workflowId: 'Bad', nodes: [job('a')] }), fieldErr('workflowId'));
  assert.throws(() => validateWorkflowSpec({ workflowId: 'wf', onFailure: 'NOPE', nodes: [job('a')] }), ValidationError);
  assert.throws(() => validateWorkflowSpec(spec([])), fieldErr('nodes'));
  assert.throws(() => validateWorkflowSpec(spec(many)), fieldErr('nodes'));
  assert.throws(() => validateWorkflowSpec(spec([job('a'), 5])), fieldErr('nodes'));
  assert.throws(() => validateWorkflowSpec(spec([{ id: '-a', handler: 'BAD' }])), fieldErr('nodeId'));
  assert.throws(() => validateWorkflowSpec(spec([{ id: 'a', handler: 'H' }])), ValidationError);
  assert.throws(() => validateWorkflowSpec(spec([job('a', { maxRetries: 11 })])), ValidationError);
  assert.throws(() => validateWorkflowSpec(spec([job('a', { backoffBaseMs: 5000, maxBackoffMs: 4000 })])), ValidationError);
  assert.throws(() => validateWorkflowSpec(spec([job('a', { pricing: { baseMicros: -1 } })])), fieldErr('pricing.baseMicros'));
  assert.throws(() => validateWorkflowSpec(spec([job('a', { pricing: { perSecMicros: 1.5 } })])), fieldErr('pricing.perSecMicros'));
  const withDetails = (code, details) => isErr(ValidationError, code, e => assert.deepEqual(e.details, details));
  assert.throws(() => validateWorkflowSpec(spec([job('a'), job('a', { deps: ['zz'] })])), withDetails('DAG_DUPLICATE_NODE', { field: 'nodeId', nodeId: 'a' }));
  assert.throws(() => validateWorkflowSpec(spec([job('a'), job('b', { deps: ['a', 'a'] })])), withDetails('DAG_DUPLICATE_DEP', { field: 'deps', nodeId: 'b', dep: 'a' }));
  assert.throws(() => validateWorkflowSpec(spec([job('a', { deps: ['q', 'b'] }), job('b', { deps: ['a'] })])), withDetails('DAG_UNKNOWN_DEP', { field: 'deps', nodeId: 'a', dep: 'q' }));
  assert.throws(() => validateWorkflowSpec(spec([job('a', { deps: ['b'] }), job('b', { deps: ['a'] })])), isErr(ValidationError, 'DAG_CYCLE'));
  assert.throws(() => validateWorkflowSpec(spec([job('a'), job('b', { params: { list: [{ x: '$nodes.c.v' }] } }), job('c', { deps: ['a'], params: { y: '$nodes.a' } })])),
    withDetails('TEMPLATE_INVALID_REF', { field: 'params', nodeId: 'b', ref: '$nodes.c.v' }));
  assert.throws(() => validateWorkflowSpec(spec([job('a', { params: { me: '$nodes.a.v' } })])), isErr(ValidationError, 'TEMPLATE_INVALID_REF'));
});

test('dag: resolveParams replaces whole-string references with deep copies', () => {
  const input = { url: 'u', deep: { list: [10, { k: 'v' }] } };
  const outputs = { a: { rows: [1, 2, 3], meta: { n: 1 } } };
  const params = {
    all: '$input', url: '$input.url', k: '$input.deep.list.1.k', rows: '$nodes.a.rows', whole: '$nodes.a', second: '$nodes.a.rows.1',
    lit: 'see $input.url', arr: ['$input.url', 3, null, true], nested: { x: '$nodes.a.meta' },
  };
  const snapshot = structuredClone(params);
  const out = resolveParams(params, { input, outputs });
  assert.deepEqual(out, {
    all: input, url: 'u', k: 'v', rows: [1, 2, 3], whole: outputs.a, second: 2, lit: 'see $input.url', arr: ['u', 3, null, true], nested: { x: { n: 1 } },
  });
  out.rows.push(9);
  out.all.deep.list.push(0);
  assert.deepEqual(outputs.a.rows, [1, 2, 3]);
  assert.equal(input.deep.list.length, 2);
  assert.deepEqual(params, snapshot);
  for (const ref of ['$input.missing', '$input.deep.list.01', '$input.url.x', '$input.deep..list', '$nodes.zz.x', '$nodes.a.rows.length',
    '$input.deep.list.5', '$input.constructor']) {
    assert.throws(() => resolveParams({ p: ref }, { input, outputs }), isErr(ValidationError, 'TEMPLATE_UNRESOLVED', e => {
      assert.deepEqual(e.details, { field: 'params', ref });
    }), ref);
  }
});

test('dag: billing math and backoff are integer formulas', () => {
  assert.deepEqual([0, 1, 999, 1000, 1001, 2500].map(ms => billedSeconds(ms)), [0, 1, 1, 1, 2, 3]);
  const node = { timeoutMs: 2500, maxRetries: 2, pricing: { baseMicros: 100, retryMicros: 40, perSecMicros: 7 } };
  assert.equal(computeAttemptCost(node, 1, 1500), 114);
  assert.equal(computeAttemptCost(node, 2, 0), 40);
  assert.equal(computeAttemptCost(node, 3, 2001), 61);
  assert.equal(computeNodeMaxCost(node), 243);
  const back = { backoffBaseMs: 1000, backoffFactor: 3, maxBackoffMs: 5000 };
  assert.deepEqual([1, 2, 3, 4].map(n => computeBackoffMs(back, n)), [1000, 3000, 5000, 5000]);
  assert.equal(computeBackoffMs({ backoffBaseMs: 0, backoffFactor: 2, maxBackoffMs: 0 }, 3), 0);
});

test('dag: createWorkflow stores the normalised workflow and enforces 400, 404, 409 in order', async t => {
  const s = await dagStack(t);
  s.clock.advance(3);
  const wf = await s.scheduler.createWorkflow(' acme ', { workflowId: 'wf', name: 'Flow', nodes: [job('b', { deps: ['a'] }), job('a')] });
  assertFields(wf, { tenantId: 'acme', workflowId: 'wf', name: 'Flow', onFailure: 'FAIL_RUN', topoOrder: ['a', 'b'], createdAt: T0 + 3 });
  assert.deepEqual(wf.nodes.map(n => n.id), ['b', 'a']);
  await assert.rejects(s.scheduler.createWorkflow('acme', { workflowId: 'wf', nodes: [job('a')] }), isErr(ConflictError, 'WORKFLOW_EXISTS'));
  await assert.rejects(s.scheduler.createWorkflow('ghost', { workflowId: 'wf', nodes: [job('a')] }), NotFoundError);
  await assert.rejects(s.scheduler.createWorkflow('ghost', { workflowId: 'wf', nodes: [] }), ValidationError);
  await assert.rejects(s.scheduler.createWorkflow('Bad!', { workflowId: 'wf', nodes: [job('a')] }), fieldErr('tenantId'));
  await s.scheduler.createWorkflow('acme', { workflowId: 'aaa', nodes: [job('x')] });
  assert.deepEqual(s.scheduler.listWorkflows('acme').map(w => w.workflowId), ['aaa', 'wf']);
  assertFields(s.scheduler.getWorkflow('acme', 'wf'), { workflowId: 'wf', topoOrder: ['a', 'b'] });
  assert.throws(() => s.scheduler.getWorkflow('acme', 'nope'), NotFoundError);
  const event = s.events.list({ tenantId: 'acme' }).at(-1);
  assertFields(event, { type: 'workflow.created', tenantId: 'acme' });
  assertFields(event.data, { workflowId: 'aaa', nodeCount: 1 });
});

const PRICED = { pricing: { baseMicros: 100, perSecMicros: 10 }, timeoutMs: 5000 };

test('dag: submitRun freezes the maximum cost and readies the roots in one commit', async t => {
  const s = await dagStack(t);
  await s.scheduler.createWorkflow('acme', {
    workflowId: 'wf',
    nodes: [job('a', PRICED), job('b', { ...PRICED, deps: ['a'], params: { v: '$nodes.a.v' } }), job('c', { pricing: { baseMicros: 50 }, params: { u: '$input.url' } })],
  });
  const before = s.events.lastEventId();
  const lsn = s.engine.getLastLsn();
  s.clock.advance(10);
  const run = await s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf', input: { url: 'x' } });
  assert.equal(s.engine.getLastLsn(), lsn + 1);
  assertFields(run, {
    runId: 'run-000001', tenantId: 'acme', workflowId: 'wf', status: 'RUNNING', onFailure: 'FAIL_RUN', input: { url: 'x' },
    topoOrder: ['a', 'b', 'c'], holdId: 'hld-000001', holdIds: ['hld-000001'], heldMicros: 350, costMicros: 0, unsettledMicros: 0,
    idempotencyKey: null, createdAt: T0 + 10, finishedAt: null,
  });
  assertFields(run.nodes.a, { nodeId: 'a', status: 'READY', resolvedParams: {}, attempts: 0, leaseEpoch: 0, costMicros: 0, leaseId: null, output: null });
  assertFields(run.nodes.c, { status: 'READY', resolvedParams: { u: 'x' } });
  assertFields(run.nodes.b, { status: 'WAITING', deps: ['a'], params: { v: '$nodes.a.v' } });
  const evs = s.events.list({ afterEventId: before });
  assert.deepEqual(typesOf(evs), ['run.created', 'billing.hold', 'node.ready', 'node.ready']);
  assertFields(evs[0].data, { workflowId: 'wf', heldMicros: 350 });
  assertFields(evs[1].data, { txId: 'tx-000002', holdId: 'hld-000001', amountMicros: 350 });
  assert.deepEqual(evs.map(e => [e.runId, e.nodeId]), [['run-000001', null], ['run-000001', null], ['run-000001', 'a'], ['run-000001', 'c']]);
  assert.ok(evs.every(e => e.lsn === lsn + 1 && e.at === T0 + 10));
  assert.deepEqual(s.ledger.getBalance('acme'), { tenantId: 'acme', availableMicros: 1_000_000 - 350, heldMicros: 350 });
  assert.equal(s.ledger.getHold('hld-000001').runId, 'run-000001');
});

test('dag: submitRun is atomic on 402 and idempotent per key', async t => {
  const s = await dagStack(t, { topUp: 100 });
  await s.scheduler.createWorkflow('acme', { workflowId: 'wf', nodes: [job('a', PRICED)] });
  const lsn = s.engine.getLastLsn();
  await assert.rejects(s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' }), InsufficientFundsError);
  assert.equal(s.engine.getLastLsn(), lsn);
  assert.deepEqual(s.scheduler.listRuns({ tenantId: 'acme' }).items, []);
  await assert.rejects(s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf', input: [] }), fieldErr('input'));
  await assert.rejects(s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'nope' }), NotFoundError);
  await assert.rejects(s.scheduler.submitRun({ tenantId: 'Bad', workflowId: 'wf' }), ValidationError);
  await s.ledger.topUp({ tenantId: 'acme', amountMicros: 1_000 });
  const first = await s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' });
  assertFields(first, { runId: 'run-000001', holdId: 'hld-000001' });
  const keyed = await s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf', input: { n: 1 }, idempotencyKey: 'k1' });
  assertFields(keyed, { runId: 'run-000002', idempotencyKey: 'k1' });
  const lsn2 = s.engine.getLastLsn();
  const replay = await s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf', input: { n: 1 }, idempotencyKey: 'k1' });
  assert.equal(replay.runId, 'run-000002');
  assert.equal(s.engine.getLastLsn(), lsn2);
  await assert.rejects(s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf', input: { n: 2 }, idempotencyKey: 'k1' }), isErr(ConflictError, 'IDEMPOTENCY_KEY_REUSED'));
  assert.equal(s.ledger.listHolds({ tenantId: 'acme' }).length, 2);
});

test('dag: claim takes the oldest run and smallest node id and creates a fenced lease', async t => {
  const s = await dagStack(t);
  await s.scheduler.createWorkflow('acme', { workflowId: 'wf', nodes: [job('b'), job('a', { params: { q: '$input.q' } })] });
  const r1 = await s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf', input: { q: 1 } });
  s.clock.advance(10);
  const r2 = await s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf', input: { q: 2 } });
  await assert.rejects(s.leases.claim({ tenantId: 'ghost', workerId: 'w-1' }), NotFoundError);
  await assert.rejects(s.leases.claim({ tenantId: 'acme', workerId: 'w-1', leaseTtlMs: 999 }), ValidationError);
  await assert.rejects(s.leases.claim({ tenantId: 'acme', workerId: 'x' }), ValidationError);
  s.clock.advance(5);
  const now = s.clock.now();
  const first = await s.leases.claim({ tenantId: 'acme', workerId: 'w-1' });
  assertFields(first.lease, {
    leaseId: 'lse-000001', tenantId: 'acme', runId: r1.runId, nodeId: 'a', workerId: 'w-1', epoch: 1, attempt: 1, status: 'ACTIVE',
    ttlMs: 10_000, claimedAt: now, expiresAt: now + 10_000, endedAt: null,
  });
  assertFields(first.task, { leaseId: 'lse-000001', runId: r1.runId, nodeId: 'a', handler: 'job', params: { q: 1 }, attempt: 1, epoch: 1, timeoutMs: 30_000 });
  assertFields(s.scheduler.getRun('acme', r1.runId).nodes.a, {
    status: 'LEASED', leaseId: 'lse-000001', workerId: 'w-1', leaseExpiresAt: now + 10_000, nextAttemptAt: null, startedAt: now, attempts: 1, leaseEpoch: 1,
  });
  const leased = s.events.list().at(-1);
  assertFields(leased, { type: 'node.leased', runId: r1.runId, nodeId: 'a' });
  assertFields(leased.data, { leaseId: 'lse-000001', workerId: 'w-1', epoch: 1, attempt: 1 });
  const order = [];
  for (let i = 0; i < 3; i += 1) {
    const c = await s.leases.claim({ tenantId: 'acme', workerId: 'w-2' });
    order.push([c.task.runId, c.task.nodeId]);
  }
  assert.deepEqual(order, [[r1.runId, 'b'], [r2.runId, 'a'], [r2.runId, 'b']]);
  await s.ledger.createTenant({ tenantId: 'beta', name: 'Beta' });
  const lsn = s.engine.getLastLsn();
  assert.equal(await s.leases.claim({ tenantId: 'beta', workerId: 'w-3' }), null);
  assert.equal(s.engine.getLastLsn(), lsn);
  assert.deepEqual(s.leases.listLeases({ tenantId: 'acme', status: 'ACTIVE' }).map(l => l.leaseId), ['lse-000001', 'lse-000002', 'lse-000003', 'lse-000004']);
  assertFields(s.leases.getLease('acme', 'lse-000002'), { nodeId: 'b' });
  assert.throws(() => s.leases.getLease('beta', 'lse-000002'), NotFoundError);
  assert.equal(s.leases.getLease(null, 'lse-000002').leaseId, 'lse-000002');
});

test('dag: completing nodes bills each attempt, readies successors and settles the run', async t => {
  const s = await dagStack(t);
  await s.scheduler.createWorkflow('acme', { workflowId: 'wf', nodes: [job('a', PRICED), job('b', { ...PRICED, deps: ['a'], params: { v: '$nodes.a.v' } })] });
  const run = await s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' });
  assert.equal(run.heldMicros, 300);
  const a = await s.leases.claim({ tenantId: 'acme', workerId: 'w-1' });
  s.clock.advance(1500);
  const before = s.events.lastEventId();
  const doneA = await s.leases.complete({ tenantId: 'acme', leaseId: a.lease.leaseId, workerId: 'w-1', epoch: 1, output: { v: 7 } });
  assertFields(doneA, { status: 'COMPLETED', endedAt: s.clock.now() });
  let cur = s.scheduler.getRun('acme', run.runId);
  assertFields(cur, { costMicros: 120, unsettledMicros: 120, status: 'RUNNING' });
  assertFields(cur.nodes.a, { status: 'SUCCEEDED', output: { v: 7 }, costMicros: 120, finishedAt: s.clock.now() });
  assertFields(cur.nodes.b, { status: 'READY', resolvedParams: { v: 7 } });
  const evA = s.events.list({ afterEventId: before });
  assert.deepEqual(typesOf(evA), ['node.succeeded', 'node.ready']);
  assertFields(evA[0].data, { leaseId: a.lease.leaseId, attempt: 1, costMicros: 120 });
  const b = await s.leases.claim({ tenantId: 'acme', workerId: 'w-1' });
  assert.deepEqual(b.task.params, { v: 7 });
  s.clock.advance(200);
  const before2 = s.events.lastEventId();
  await s.leases.complete({ tenantId: 'acme', leaseId: b.lease.leaseId, workerId: 'w-1', epoch: 1 });
  cur = s.scheduler.getRun('acme', run.runId);
  assertFields(cur, { status: 'SUCCEEDED', costMicros: 230, unsettledMicros: 0, holdId: null, holdIds: ['hld-000001'], finishedAt: s.clock.now() });
  assert.equal(cur.nodes.b.output, null);
  const evB = s.events.list({ afterEventId: before2 });
  assert.deepEqual(typesOf(evB), ['node.succeeded', 'run.succeeded', 'billing.settle']);
  assertFields(evB[1].data, { costMicros: 230 });
  assertFields(evB[2].data, { actualMicros: 230, refundMicros: 70, extraMicros: 0 });
  assertFields(s.ledger.getHold('hld-000001'), { status: 'SETTLED', actualMicros: 230 });
  assert.deepEqual(s.ledger.getBalance('acme'), { tenantId: 'acme', availableMicros: 1_000_000 - 230, heldMicros: 0 });
});

test('dag: fencing rejects wrong worker, epoch or expired leases without writing', async t => {
  const s = await dagStack(t);
  await s.ledger.createTenant({ tenantId: 'beta', name: 'Beta' });
  await s.scheduler.createWorkflow('acme', { workflowId: 'wf', nodes: [job('a')] });
  await s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' });
  const { lease } = await s.leases.claim({ tenantId: 'acme', workerId: 'w-1' });
  const lsn = s.engine.getLastLsn();
  const state = s.engine.getState();
  const fence = reason => isErr(LeaseConflictError, 'LEASE_FENCING_MISMATCH', e => {
    assert.ok(e instanceof ConflictError);
    assert.equal(e.status, 409);
    assert.deepEqual(e.details, { leaseId: lease.leaseId, reason });
  });
  const base = { tenantId: 'acme', leaseId: lease.leaseId };
  await assert.rejects(s.leases.heartbeat({ ...base, workerId: 'w-2', epoch: 1 }), fence('WORKER'));
  await assert.rejects(s.leases.complete({ ...base, workerId: 'w-2', epoch: 2 }), fence('WORKER'));
  await assert.rejects(s.leases.complete({ ...base, workerId: 'w-1', epoch: 2 }), fence('EPOCH'));
  await assert.rejects(s.leases.fail({ ...base, workerId: 'w-2', epoch: 1, error: { code: 'X' } }), fence('WORKER'));
  await assert.rejects(s.leases.complete({ ...base, workerId: 'bad id', epoch: 1 }), ValidationError);
  await assert.rejects(s.leases.complete({ ...base, workerId: 'w-1', epoch: 0 }), ValidationError);
  await assert.rejects(s.leases.complete({ tenantId: 'acme', leaseId: 'lse-000099', workerId: 'w-1', epoch: 1 }), NotFoundError);
  await assert.rejects(s.leases.complete({ ...base, tenantId: 'beta', workerId: 'w-1', epoch: 1 }), NotFoundError);
  s.clock.advance(10_000);
  await assert.rejects(s.leases.complete({ ...base, workerId: 'w-1', epoch: 1 }), fence('EXPIRED'));
  await assert.rejects(s.leases.heartbeat({ ...base, workerId: 'w-1', epoch: 1 }), fence('EXPIRED'));
  assert.equal(s.engine.getLastLsn(), lsn);
  assert.deepEqual(s.engine.getState(), state);
});

test('dag: expired leases are reclaimed and the stale worker can no longer write back', async t => {
  const s = await dagStack(t);
  await s.scheduler.createWorkflow('acme', {
    workflowId: 'wf', nodes: [job('a', { maxRetries: 1, backoffBaseMs: 500, timeoutMs: 5000, pricing: { baseMicros: 100, retryMicros: 20, perSecMicros: 10 } })],
  });
  const run = await s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' });
  const old = await s.leases.claim({ tenantId: 'acme', workerId: 'w-1', leaseTtlMs: 2000 });
  s.clock.advance(2000);
  const before = s.events.lastEventId();
  assert.deepEqual(await s.leases.reclaimExpired(), ['lse-000001']);
  const now = s.clock.now();
  assertFields(s.leases.getLease('acme', 'lse-000001'), { status: 'EXPIRED', endedAt: now });
  const node = s.scheduler.getRun('acme', run.runId).nodes.a;
  assertFields(node, { status: 'RETRY_WAIT', attempts: 1, nextAttemptAt: now + 500, costMicros: 120 });
  assertFields(node.lastError, { code: 'LEASE_EXPIRED', retryable: true });
  const evs = s.events.list({ afterEventId: before });
  assert.deepEqual(typesOf(evs), ['node.lease_expired', 'node.retry_scheduled']);
  assertFields(evs[0].data, { leaseId: 'lse-000001', epoch: 1 });
  assertFields(evs[1].data, { attempt: 1, nextAttemptAt: now + 500 });
  const lsn = s.engine.getLastLsn();
  assert.deepEqual(await s.leases.reclaimExpired(), []);
  s.clock.advance(499);
  assert.equal(await s.leases.claim({ tenantId: 'acme', workerId: 'w-2' }), null);
  assert.equal(s.engine.getLastLsn(), lsn);
  s.clock.advance(1);
  const fresh = await s.leases.claim({ tenantId: 'acme', workerId: 'w-2' });
  assertFields(fresh.lease, { epoch: 2, attempt: 2, workerId: 'w-2' });
  const state = s.engine.getState();
  const fence = reason => isErr(LeaseConflictError, 'LEASE_FENCING_MISMATCH', e => assert.equal(e.details.reason, reason));
  await assert.rejects(s.leases.complete({ tenantId: 'acme', leaseId: old.lease.leaseId, workerId: 'w-1', epoch: 1 }), fence('STATUS'));
  await assert.rejects(s.leases.heartbeat({ tenantId: 'acme', leaseId: old.lease.leaseId, workerId: 'w-1', epoch: 1 }), fence('STATUS'));
  await assert.rejects(s.leases.complete({ tenantId: 'acme', leaseId: fresh.lease.leaseId, workerId: 'w-1', epoch: 1 }), fence('WORKER'));
  await assert.rejects(s.leases.complete({ tenantId: 'acme', leaseId: fresh.lease.leaseId, workerId: 'w-2', epoch: 1 }), fence('EPOCH'));
  assert.deepEqual(s.engine.getState(), state);
  await s.leases.complete({ tenantId: 'acme', leaseId: fresh.lease.leaseId, workerId: 'w-2', epoch: 2 });
  assertFields(s.scheduler.getRun('acme', run.runId), { status: 'SUCCEEDED', costMicros: 140 });
});

test('dag: heartbeat extends the lease from now by its ttl', async t => {
  const s = await dagStack(t);
  await s.scheduler.createWorkflow('acme', { workflowId: 'wf', nodes: [job('a')] });
  const run = await s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' });
  const { lease } = await s.leases.claim({ tenantId: 'acme', workerId: 'w-1', leaseTtlMs: 3000 });
  s.clock.advance(2000);
  const hb = await s.leases.heartbeat({ tenantId: 'acme', leaseId: lease.leaseId, workerId: 'w-1', epoch: 1 });
  assertFields(hb, { status: 'ACTIVE', epoch: 1, expiresAt: s.clock.now() + 3000, ttlMs: 3000 });
  assert.equal(s.scheduler.getRun('acme', run.runId).nodes.a.leaseExpiresAt, s.clock.now() + 3000);
  s.clock.advance(2000);
  const done = await s.leases.complete({ tenantId: 'acme', leaseId: lease.leaseId, workerId: 'w-1', epoch: 1, output: 1 });
  assert.equal(done.status, 'COMPLETED');
  assert.equal(s.scheduler.getRun('acme', run.runId).status, 'SUCCEEDED');
});

test('dag: retryable failures back off exponentially until the dead-letter queue', async t => {
  const s = await dagStack(t);
  await s.scheduler.createWorkflow('acme', {
    workflowId: 'wf',
    nodes: [job('a', { maxRetries: 2, backoffBaseMs: 1000, backoffFactor: 3, maxBackoffMs: 5000, pricing: { baseMicros: 100, retryMicros: 30 } })],
  });
  const run = await s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' });
  assert.equal(run.heldMicros, 160);
  const error = { code: 'E_TMP', message: 'flaky' };
  const failOnce = async expectAttempt => {
    const c = await s.leases.claim({ tenantId: 'acme', workerId: 'w-1' });
    assertFields(c.task, { attempt: expectAttempt, epoch: expectAttempt });
    return s.leases.fail({ tenantId: 'acme', leaseId: c.lease.leaseId, workerId: 'w-1', epoch: c.lease.epoch, error });
  };
  const failed = await failOnce(1);
  assertFields(failed, { status: 'FAILED', endedAt: s.clock.now() });
  let node = s.scheduler.getRun('acme', run.runId).nodes.a;
  assertFields(node, { status: 'RETRY_WAIT', nextAttemptAt: s.clock.now() + 1000, lastError: { code: 'E_TMP', message: 'flaky', retryable: true } });
  const retryEvent = s.events.list().at(-1);
  assertFields(retryEvent, { type: 'node.retry_scheduled', nodeId: 'a' });
  assertFields(retryEvent.data, { attempt: 1, nextAttemptAt: s.clock.now() + 1000, error: { code: 'E_TMP', message: 'flaky', retryable: true } });
  assert.equal(await s.leases.claim({ tenantId: 'acme', workerId: 'w-1' }), null);
  s.clock.advance(1000);
  await failOnce(2);
  assert.equal(s.scheduler.getRun('acme', run.runId).nodes.a.nextAttemptAt, s.clock.now() + 3000);
  s.clock.advance(3000);
  const before = s.events.lastEventId();
  await failOnce(3);
  const cur = s.scheduler.getRun('acme', run.runId);
  node = cur.nodes.a;
  assertFields(node, { status: 'DEAD_LETTERED', dlqId: 'dlq-000001', attempts: 3, costMicros: 160, finishedAt: s.clock.now() });
  assertFields(cur, { status: 'FAILED', costMicros: 160, holdId: null });
  const [entry] = s.scheduler.listDlq({ tenantId: 'acme' });
  assertFields(entry, {
    dlqId: 'dlq-000001', tenantId: 'acme', runId: run.runId, nodeId: 'a', attempts: 3, status: 'OPEN', createdAt: s.clock.now(), replayedAt: null,
    error: { code: 'E_TMP', message: 'flaky', retryable: true },
  });
  const evs = s.events.list({ afterEventId: before });
  assert.deepEqual(typesOf(evs), ['node.leased', 'node.dead_lettered', 'run.failed', 'billing.settle']);
  assertFields(evs[1].data, { dlqId: 'dlq-000001', attempts: 3 });
  assertFields(evs[3].data, { actualMicros: 160, refundMicros: 0 });
});

test('dag: non-retryable failures dead-letter at once and fail() validates the error', async t => {
  const s = await dagStack(t);
  await s.scheduler.createWorkflow('acme', { workflowId: 'wf', nodes: [job('a', { maxRetries: 3 })] });
  const run = await s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' });
  const { lease } = await s.leases.claim({ tenantId: 'acme', workerId: 'w-1' });
  const base = { tenantId: 'acme', leaseId: lease.leaseId, workerId: 'w-1', epoch: 1 };
  for (const error of [{ code: 'lower' }, 'str', { code: 'OK', message: 'm'.repeat(501) }, { code: 'OK', retryable: 'yes' }, [1]]) {
    await assert.rejects(s.leases.fail({ ...base, error }), fieldErr('error'));
  }
  await s.leases.fail({ ...base, error: { code: 'FATAL', retryable: false } });
  const cur = s.scheduler.getRun('acme', run.runId);
  assertFields(cur.nodes.a, { status: 'DEAD_LETTERED', attempts: 1, lastError: { code: 'FATAL', message: '', retryable: false } });
  assert.equal(cur.status, 'FAILED');
});

test('dag: FAIL_RUN skips pending nodes while leased nodes finish and later failures dead-letter', async t => {
  const s = await dagStack(t);
  await s.scheduler.createWorkflow('acme', { workflowId: 'wf', nodes: [job('a'), job('b'), job('c', { deps: ['a'] }), job('e', { maxRetries: 2 })] });
  const run = await s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' });
  assert.deepEqual(run.topoOrder, ['a', 'b', 'c', 'e']);
  const la = await s.leases.claim({ tenantId: 'acme', workerId: 'w-1' });
  const lb = await s.leases.claim({ tenantId: 'acme', workerId: 'w-2' });
  const le = await s.leases.claim({ tenantId: 'acme', workerId: 'w-3' });
  assert.deepEqual([la.task.nodeId, lb.task.nodeId, le.task.nodeId], ['a', 'b', 'e']);
  let before = s.events.lastEventId();
  await s.leases.fail({ tenantId: 'acme', leaseId: la.lease.leaseId, workerId: 'w-1', epoch: 1, error: { code: 'BROKEN', retryable: false } });
  let evs = s.events.list({ afterEventId: before });
  assert.deepEqual(evs.map(e => [e.type, e.nodeId]), [['node.dead_lettered', 'a'], ['node.skipped', 'c']]);
  let cur = s.scheduler.getRun('acme', run.runId);
  assert.equal(cur.status, 'RUNNING');
  assert.deepEqual(['a', 'b', 'c', 'e'].map(id => cur.nodes[id].status), ['DEAD_LETTERED', 'LEASED', 'SKIPPED', 'LEASED']);
  await s.leases.complete({ tenantId: 'acme', leaseId: lb.lease.leaseId, workerId: 'w-2', epoch: 1, output: 'ok' });
  assert.equal(s.scheduler.getRun('acme', run.runId).nodes.b.status, 'SUCCEEDED');
  before = s.events.lastEventId();
  await s.leases.fail({ tenantId: 'acme', leaseId: le.lease.leaseId, workerId: 'w-3', epoch: 1, error: { code: 'FLAKY' } });
  evs = s.events.list({ afterEventId: before });
  assert.deepEqual(typesOf(evs), ['node.dead_lettered', 'run.failed']);
  cur = s.scheduler.getRun('acme', run.runId);
  assertFields(cur.nodes.e, { status: 'DEAD_LETTERED', dlqId: 'dlq-000002' });
  assert.equal(cur.status, 'FAILED');
});

test('dag: SKIP_DOWNSTREAM only skips the failed branch and the run still fails at the end', async t => {
  const s = await dagStack(t);
  await s.scheduler.createWorkflow('acme', {
    workflowId: 'wf', onFailure: 'SKIP_DOWNSTREAM',
    nodes: [job('a'), job('b'), job('c', { deps: ['a'] }), job('d', { deps: ['c'] }), job('e', { deps: ['b'] })],
  });
  const run = await s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' });
  const la = await s.leases.claim({ tenantId: 'acme', workerId: 'w-1' });
  assert.equal(la.task.nodeId, 'a');
  const before = s.events.lastEventId();
  await s.leases.fail({ tenantId: 'acme', leaseId: la.lease.leaseId, workerId: 'w-1', epoch: 1, error: { code: 'BROKEN', retryable: false } });
  assert.deepEqual(s.events.list({ afterEventId: before }).map(e => [e.type, e.nodeId]), [['node.dead_lettered', 'a'], ['node.skipped', 'c'], ['node.skipped', 'd']]);
  assert.equal(s.scheduler.getRun('acme', run.runId).nodes.b.status, 'READY');
  await assert.rejects(s.scheduler.replayDlq({ tenantId: 'acme', dlqId: 'dlq-000001' }), isErr(InvalidStateError, 'RUN_NOT_FAILED'));
  const lb = await s.leases.claim({ tenantId: 'acme', workerId: 'w-1' });
  assert.equal(lb.task.nodeId, 'b');
  await s.leases.complete({ tenantId: 'acme', leaseId: lb.lease.leaseId, workerId: 'w-1', epoch: 1 });
  const le = await s.leases.claim({ tenantId: 'acme', workerId: 'w-1' });
  assert.equal(le.task.nodeId, 'e');
  await s.leases.complete({ tenantId: 'acme', leaseId: le.lease.leaseId, workerId: 'w-1', epoch: 1 });
  const cur = s.scheduler.getRun('acme', run.runId);
  assert.deepEqual(['a', 'b', 'c', 'd', 'e'].map(id => cur.nodes[id].status), ['DEAD_LETTERED', 'SUCCEEDED', 'SKIPPED', 'SKIPPED', 'SUCCEEDED']);
  assert.equal(cur.status, 'FAILED');
});

test('dag: unresolved templates dead-letter at readiness, also right at submission', async t => {
  const s = await dagStack(t);
  await s.scheduler.createWorkflow('acme', { workflowId: 'wf', nodes: [job('a'), job('b', { deps: ['a'], params: { x: '$nodes.a.missing' } })] });
  const run = await s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' });
  const la = await s.leases.claim({ tenantId: 'acme', workerId: 'w-1' });
  const before = s.events.lastEventId();
  await s.leases.complete({ tenantId: 'acme', leaseId: la.lease.leaseId, workerId: 'w-1', epoch: 1, output: {} });
  assert.deepEqual(typesOf(s.events.list({ afterEventId: before })), ['node.succeeded', 'node.dead_lettered', 'run.failed']);
  const cur = s.scheduler.getRun('acme', run.runId);
  assertFields(cur.nodes.b, { status: 'DEAD_LETTERED', costMicros: 0, attempts: 0 });
  assertFields(cur.nodes.b.lastError, { code: 'TEMPLATE_UNRESOLVED', retryable: false });
  assert.equal(cur.status, 'FAILED');
  await s.scheduler.createWorkflow('acme', { workflowId: 'wf2', nodes: [job('r', { params: { x: '$input.nope' }, pricing: { baseMicros: 10 } })] });
  const before2 = s.events.lastEventId();
  const run2 = await s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf2' });
  assertFields(run2, { status: 'FAILED', holdId: null, costMicros: 0 });
  assert.deepEqual(typesOf(s.events.list({ afterEventId: before2 })), ['run.created', 'billing.hold', 'node.dead_lettered', 'run.failed', 'billing.settle']);
  assertFields(s.ledger.getHold(run2.holdIds[0]), { status: 'SETTLED', actualMicros: 0 });
});

test('dag: replaying a dead letter resets the branch, freezes again and can succeed', async t => {
  const s = await dagStack(t);
  await s.ledger.createTenant({ tenantId: 'beta', name: 'Beta' });
  await s.scheduler.createWorkflow('acme', {
    workflowId: 'wf', nodes: [job('a', { timeoutMs: 1000, pricing: { baseMicros: 100 } }), job('b', { deps: ['a'], pricing: { baseMicros: 50 } })],
  });
  const run = await s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' });
  const la = await s.leases.claim({ tenantId: 'acme', workerId: 'w-1' });
  await s.leases.fail({ tenantId: 'acme', leaseId: la.lease.leaseId, workerId: 'w-1', epoch: 1, error: { code: 'BROKEN', retryable: false } });
  assertFields(s.scheduler.getRun('acme', run.runId), { status: 'FAILED', costMicros: 100 });
  assertFields(s.ledger.getHold('hld-000001'), { status: 'SETTLED', actualMicros: 100 });
  await assert.rejects(s.scheduler.replayDlq({ tenantId: 'acme', dlqId: 'dlq-000001', extraRetries: 11 }), ValidationError);
  await assert.rejects(s.scheduler.replayDlq({ tenantId: 'acme', dlqId: 'dlq-000001', overrideParams: [] }), ValidationError);
  await assert.rejects(s.scheduler.replayDlq({ tenantId: 'acme', dlqId: 'dlq-000009' }), NotFoundError);
  await assert.rejects(s.scheduler.replayDlq({ tenantId: 'beta', dlqId: 'dlq-000001' }), NotFoundError);
  s.clock.advance(5);
  const before = s.events.lastEventId();
  const replayed = await s.scheduler.replayDlq({ tenantId: 'acme', dlqId: 'dlq-000001', extraRetries: 1, overrideParams: { fixed: true } });
  assertFields(replayed, { status: 'RUNNING', finishedAt: null, holdId: 'hld-000002', holdIds: ['hld-000001', 'hld-000002'], heldMicros: 300 });
  assertFields(replayed.nodes.a, {
    status: 'READY', attempts: 0, params: { fixed: true }, resolvedParams: { fixed: true }, maxRetries: 1, leaseEpoch: 1, costMicros: 100,
    lastError: null, dlqId: null, leaseId: null, finishedAt: null,
  });
  assertFields(replayed.nodes.b, { status: 'WAITING', attempts: 0 });
  assertFields(s.scheduler.listDlq({ tenantId: 'acme' })[0], { status: 'REPLAYED', replayedAt: T0 + 5 });
  const evs = s.events.list({ afterEventId: before });
  assert.deepEqual(evs.map(e => [e.type, e.nodeId]), [['dlq.replayed', 'a'], ['billing.hold', null], ['node.ready', 'a']]);
  assertFields(evs[0].data, { dlqId: 'dlq-000001', extraRetries: 1, heldMicros: 150 });
  await assert.rejects(s.scheduler.replayDlq({ tenantId: 'acme', dlqId: 'dlq-000001' }), isErr(InvalidStateError, 'DLQ_NOT_OPEN'));
  const again = await s.leases.claim({ tenantId: 'acme', workerId: 'w-1' });
  assertFields(again.task, { nodeId: 'a', attempt: 1, epoch: 2, params: { fixed: true } });
  await s.leases.complete({ tenantId: 'acme', leaseId: again.lease.leaseId, workerId: 'w-1', epoch: 2 });
  const lb = await s.leases.claim({ tenantId: 'acme', workerId: 'w-1' });
  await s.leases.complete({ tenantId: 'acme', leaseId: lb.lease.leaseId, workerId: 'w-1', epoch: 1 });
  assertFields(s.scheduler.getRun('acme', run.runId), { status: 'SUCCEEDED', costMicros: 250, holdId: null });
  assertFields(s.ledger.getHold('hld-000002'), { status: 'SETTLED', actualMicros: 150 });
  assert.deepEqual(s.ledger.getBalance('acme'), { tenantId: 'acme', availableMicros: 1_000_000 - 250, heldMicros: 0 });
});

test('dag: cancelling a run cancels its nodes, revokes leases and refunds the hold', async t => {
  const s = await dagStack(t);
  await s.ledger.createTenant({ tenantId: 'beta', name: 'Beta' });
  await s.scheduler.createWorkflow('acme', { workflowId: 'wf', nodes: [job('a', { pricing: { baseMicros: 100 } }), job('b', { deps: ['a'], pricing: { baseMicros: 100 } })] });
  const run = await s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' });
  const la = await s.leases.claim({ tenantId: 'acme', workerId: 'w-1' });
  s.clock.advance(700);
  await assert.rejects(s.scheduler.cancelRun({ tenantId: 'beta', runId: run.runId }), NotFoundError);
  const before = s.events.lastEventId();
  const cancelled = await s.scheduler.cancelRun({ tenantId: 'acme', runId: run.runId, reason: 'stop' });
  assertFields(cancelled, { status: 'CANCELLED', cancelReason: 'stop', finishedAt: s.clock.now(), costMicros: 0, holdId: null });
  assert.deepEqual([cancelled.nodes.a.status, cancelled.nodes.b.status], ['CANCELLED', 'CANCELLED']);
  assertFields(s.leases.getLease('acme', la.lease.leaseId), { status: 'REVOKED', endedAt: s.clock.now() });
  const evs = s.events.list({ afterEventId: before });
  assert.deepEqual(evs.map(e => [e.type, e.nodeId]), [['node.cancelled', 'a'], ['node.cancelled', 'b'], ['run.cancelled', null], ['billing.settle', null]]);
  assertFields(evs[2].data, { costMicros: 0 });
  assertFields(evs[3].data, { actualMicros: 0, refundMicros: 200 });
  assert.deepEqual(s.ledger.getBalance('acme'), { tenantId: 'acme', availableMicros: 1_000_000, heldMicros: 0 });
  await assert.rejects(s.scheduler.cancelRun({ tenantId: 'acme', runId: run.runId }), isErr(InvalidStateError, 'RUN_NOT_RUNNING'));
  await assert.rejects(s.leases.complete({ tenantId: 'acme', leaseId: la.lease.leaseId, workerId: 'w-1', epoch: 1 }),
    isErr(LeaseConflictError, 'LEASE_FENCING_MISMATCH', e => assert.equal(e.details.reason, 'STATUS')));
  assert.throws(() => s.scheduler.getRun('beta', run.runId), NotFoundError);
  assert.equal(s.scheduler.getRun(null, run.runId).runId, run.runId);
  assert.deepEqual(s.scheduler.listRuns({ tenantId: 'acme', status: 'CANCELLED' }).items.map(r => r.runId), [run.runId]);
  assert.deepEqual(RUN_STATUSES, ['RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED']);
  assert.deepEqual(NODE_STATUSES, ['WAITING', 'READY', 'LEASED', 'RETRY_WAIT', 'SUCCEEDED', 'DEAD_LETTERED', 'SKIPPED', 'CANCELLED']);
  assert.deepEqual(LEASE_STATUSES, ['ACTIVE', 'COMPLETED', 'FAILED', 'EXPIRED', 'REVOKED']);
});

// ======================================================================
// Real concurrency, worker pool and AbortController (10)
// ======================================================================

function fakeTask(n, { handler = 'job', ttlMs = 3000, timeoutMs = 10_000, params = {} } = {}) {
  const leaseId = formatSeqId('lse', n);
  return {
    lease: { leaseId, tenantId: 'acme', runId: 'run-000001', nodeId: `n${n}`, workerId: 'w-1', epoch: 1, attempt: 1, status: 'ACTIVE', ttlMs },
    task: { leaseId, runId: 'run-000001', nodeId: `n${n}`, handler, params, attempt: 1, epoch: 1, timeoutMs },
  };
}

function fakeClient(tasks) {
  const calls = { claim: 0, heartbeat: [], complete: [], fail: [] };
  const queue = [...tasks];
  const client = {
    claim: async () => { calls.claim += 1; return queue.shift() ?? null; },
    heartbeat: async args => { calls.heartbeat.push(args); return { ok: true }; },
    complete: async args => { calls.complete.push(args); return { ok: true }; },
    fail: async args => { calls.fail.push(args); return { ok: true }; },
  };
  return { client, calls, queue };
}

const ticks = async (n = 20) => { for (let i = 0; i < n; i += 1) await new Promise(resolve => setImmediate(resolve)); };

test('pool: a real worker pool runs a wide DAG with exactly the configured concurrency', OPT, async t => {
  const s = await dagStack(t, { maxConcurrentLeases: 8 });
  const ids = Array.from({ length: 12 }, (_, i) => `n${String(i).padStart(2, '0')}`);
  await s.scheduler.createWorkflow('acme', {
    workflowId: 'wide', nodes: [...ids.map(id => job(id, { params: { id } })), job('z', { deps: ids, params: { first: '$nodes.n00' } })],
  });
  const run = await s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wide' });
  const gate = deferred();
  let active = 0;
  let peak = 0;
  const pool = createWorkerPool({
    client: leaseClient(s.leases, 'acme'), workerId: 'w-1', concurrency: 4, timers: s.clock,
    handlers: {
      job: async params => {
        active += 1;
        peak = Math.max(peak, active);
        if (active === 4) gate.resolve();
        await gate.promise;
        await new Promise(resolve => setImmediate(resolve));
        active -= 1;
        return { id: params.id ?? 'z', first: params.first ?? null };
      },
    },
  });
  const stats = await pool.runUntilIdle();
  assert.deepEqual(stats, { inFlight: 0, maxInFlight: 4, claimed: 13, completed: 13, failed: 0, lost: 0 });
  assert.equal(peak, 4);
  const done = s.scheduler.getRun('acme', run.runId);
  assert.equal(done.status, 'SUCCEEDED');
  assert.deepEqual(done.nodes.z.output, { id: 'z', first: { id: 'n00', first: null } });
  assert.equal(s.clock.pendingTimers(), 0);
  assert.equal(verifySystemIntegrity(s.engine.getState(), { lastLsn: s.engine.getLastLsn() }).ok, true);
});

test('pool: a timeout aborts the signal and fails the lease without waiting for the handler', OPT, async t => {
  const s = await dagStack(t);
  await s.scheduler.createWorkflow('acme', { workflowId: 'wf', nodes: [{ id: 'a', handler: 'hang', timeoutMs: 2000 }] });
  const run = await s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' });
  const started = deferred();
  const pool = createWorkerPool({
    client: leaseClient(s.leases, 'acme'), workerId: 'w-1', timers: s.clock,
    handlers: { hang: (params, ctx) => { started.resolve(ctx); return new Promise(() => {}); } },
  });
  const done = pool.runUntilIdle();
  const ctx = await started.promise;
  assertFields(ctx, { attempt: 1, runId: run.runId, nodeId: 'a', leaseId: 'lse-000001' });
  assert.ok(ctx.signal instanceof AbortSignal);
  assert.equal(ctx.signal.aborted, false);
  s.clock.advance(2000);
  const stats = await done;
  assert.equal(ctx.signal.aborted, true);
  assertFields(stats, { inFlight: 0, claimed: 1, completed: 0, failed: 1, lost: 0 });
  const cur = s.scheduler.getRun('acme', run.runId);
  assertFields(cur.nodes.a.lastError, { code: 'TIMEOUT', retryable: true });
  assert.equal(cur.status, 'FAILED');
  assert.equal(s.clock.pendingTimers(), 0);
});

test('pool: heartbeats fire every ttl/3 through the injected timers and stop after completion', OPT, async () => {
  const clock = createManualClock(0);
  const fake = fakeClient([fakeTask(1, { ttlMs: 3000 })]);
  const gate = deferred();
  const started = deferred();
  const pool = createWorkerPool({
    client: fake.client, workerId: 'w-1', timers: clock,
    handlers: { job: async (params, ctx) => { started.resolve(ctx); await gate.promise; return { ok: 1 }; } },
  });
  const done = pool.runUntilIdle();
  const ctx = await started.promise;
  assertFields(ctx, { attempt: 1, runId: 'run-000001', nodeId: 'n1', leaseId: 'lse-000001' });
  await until(() => clock.pendingTimers() === 2);
  clock.advance(999);
  await ticks();
  assert.equal(fake.calls.heartbeat.length, 0);
  clock.advance(1);
  await until(() => fake.calls.heartbeat.length === 1 && clock.pendingTimers() === 2);
  clock.advance(1000);
  await until(() => fake.calls.heartbeat.length === 2);
  assertFields(fake.calls.heartbeat[0], { leaseId: 'lse-000001', workerId: 'w-1', epoch: 1 });
  gate.resolve();
  const stats = await done;
  assertFields(stats, { completed: 1, failed: 0, lost: 0, claimed: 1, inFlight: 0 });
  assert.equal(fake.calls.complete.length, 1);
  assertFields(fake.calls.complete[0], { leaseId: 'lse-000001', workerId: 'w-1', epoch: 1, output: { ok: 1 } });
  assert.equal(clock.pendingTimers(), 0);
});

test('pool: a rejected heartbeat aborts the handler and the task counts as lost', OPT, async () => {
  const clock = createManualClock(0);
  const fake = fakeClient([fakeTask(1, { ttlMs: 3000 })]);
  fake.client.heartbeat = async args => {
    fake.calls.heartbeat.push(args);
    throw new LeaseConflictError('gone', { code: 'LEASE_FENCING_MISMATCH' });
  };
  let signal = null;
  const pool = createWorkerPool({
    client: fake.client, workerId: 'w-1', timers: clock,
    handlers: { job: (params, ctx) => { signal = ctx.signal; return new Promise(resolve => ctx.signal.addEventListener('abort', () => resolve('late'))); } },
  });
  const done = pool.runUntilIdle();
  await until(() => signal !== null && clock.pendingTimers() === 2);
  clock.advance(1000);
  const stats = await done;
  await ticks();
  assert.equal(signal.aborted, true);
  assertFields(stats, { lost: 1, completed: 0, failed: 0 });
  assert.equal(fake.calls.complete.length, 0);
  assert.equal(fake.calls.fail.length, 0);
  assert.equal(clock.pendingTimers(), 0);
});

test('pool: handler errors map to codes, messages and retryability; config is validated', OPT, async () => {
  const fake = fakeClient([fakeTask(1, { handler: 'coded' }), fakeTask(2, { handler: 'plain' }), fakeTask(3, { handler: 'missing' }), fakeTask(4, { handler: 'str' })]);
  const handlers = {
    coded: () => { throw Object.assign(new Error('bad input'), { code: 'BAD_INPUT', retryable: false }); },
    plain: async () => { const e = new Error('x'.repeat(600)); e.code = 'lowercase'; throw e; },
    str: async () => { throw 'oops'; },
  };
  const base = { client: fake.client, workerId: 'w-1', timers: createManualClock(0) };
  assert.throws(() => createWorkerPool({ ...base, handlers, concurrency: 65 }), ValidationError);
  assert.throws(() => createWorkerPool({ ...base, handlers, concurrency: 0 }), ValidationError);
  assert.throws(() => createWorkerPool({ ...base, handlers, pollIntervalMs: 0 }), ValidationError);
  assert.throws(() => createWorkerPool({ ...base, handlers, workerId: 'x' }), ValidationError);
  assert.throws(() => createWorkerPool({ ...base, handlers: { a: 5 } }), fieldErr('handlers'));
  assert.throws(() => createWorkerPool({ ...base, handlers: [] }), fieldErr('handlers'));
  const pool = createWorkerPool({ ...base, handlers });
  const stats = await pool.runUntilIdle();
  assertFields(stats, { claimed: 4, failed: 4, completed: 0, lost: 0, maxInFlight: 1 });
  const byLease = Object.fromEntries(fake.calls.fail.map(f => [f.leaseId, f]));
  assertFields(byLease['lse-000001'], { workerId: 'w-1', epoch: 1, error: { code: 'BAD_INPUT', message: 'bad input', retryable: false } });
  assert.deepEqual(byLease['lse-000002'].error, { code: 'HANDLER_ERROR', message: 'x'.repeat(500), retryable: true });
  assertFields(byLease['lse-000003'].error, { code: 'UNKNOWN_HANDLER', retryable: false });
  assert.equal(typeof byLease['lse-000003'].error.message, 'string');
  assert.deepEqual(byLease['lse-000004'].error, { code: 'HANDLER_ERROR', message: 'oops', retryable: true });
});

test('pool: undefined output completes as null and a rejected completion is lost', OPT, async () => {
  const fake = fakeClient([fakeTask(1, { handler: 'undef' }), fakeTask(2)]);
  fake.client.complete = async args => {
    fake.calls.complete.push(args);
    if (args.leaseId === 'lse-000002') throw new LeaseConflictError('late', { code: 'LEASE_FENCING_MISMATCH' });
    return { ok: true };
  };
  const pool = createWorkerPool({
    client: fake.client, workerId: 'w-1', timers: createManualClock(0),
    handlers: { undef: async () => undefined, job: async () => ({ a: 1 }) },
  });
  const stats = await pool.runUntilIdle();
  assertFields(stats, { claimed: 2, completed: 1, lost: 1, failed: 0, inFlight: 0 });
  assert.equal(fake.calls.complete[0].output, null);
  assert.deepEqual(fake.calls.complete[1].output, { a: 1 });
  assert.deepEqual(pool.stats(), stats);
});

test('pool: start polls with the injected timers and a graceful stop waits for in-flight work', OPT, async () => {
  const idleClock = createManualClock(0);
  const idle = fakeClient([]);
  const poller = createWorkerPool({ client: idle.client, workerId: 'w-1', timers: idleClock, pollIntervalMs: 50, handlers: { job: async () => 1 } });
  poller.start();
  poller.start();
  await until(() => idle.calls.claim === 1 && idleClock.pendingTimers() === 1);
  await ticks();
  assert.equal(idle.calls.claim, 1);
  idleClock.advance(49);
  await ticks();
  assert.equal(idle.calls.claim, 1);
  idleClock.advance(1);
  await until(() => idle.calls.claim === 2 && idleClock.pendingTimers() === 1);
  await poller.stop();
  assert.equal(idleClock.pendingTimers(), 0);
  idleClock.advance(1000);
  await ticks();
  assert.equal(idle.calls.claim, 2);

  const clock = createManualClock(0);
  const fake = fakeClient([fakeTask(1)]);
  const gate = deferred();
  const started = deferred();
  const pool = createWorkerPool({
    client: fake.client, workerId: 'w-1', timers: clock, pollIntervalMs: 50,
    handlers: { job: async () => { started.resolve(); await gate.promise; return 'done'; } },
  });
  pool.start();
  await started.promise;
  let stopped = false;
  const stopping = pool.stop({ graceful: true }).then(result => { stopped = true; return result; });
  await ticks();
  assert.equal(stopped, false);
  gate.resolve();
  const stats = await stopping;
  assertFields(stats, { completed: 1, inFlight: 0, lost: 0 });
  assert.equal(fake.calls.complete.length, 1);
  const claims = fake.calls.claim;
  clock.advance(10_000);
  await ticks();
  assert.equal(fake.calls.claim, claims);
  assert.equal(clock.pendingTimers(), 0);
});

test('pool: a hard stop aborts in-flight handlers without reporting them', OPT, async () => {
  const clock = createManualClock(0);
  const fake = fakeClient([fakeTask(1), fakeTask(2)]);
  const signals = [];
  const pool = createWorkerPool({
    client: fake.client, workerId: 'w-1', timers: clock, concurrency: 2,
    handlers: { job: (params, ctx) => { signals.push(ctx.signal); return new Promise(resolve => ctx.signal.addEventListener('abort', () => resolve('x'))); } },
  });
  pool.start();
  await until(() => signals.length === 2);
  assert.equal(pool.stats().inFlight, 2);
  const stats = await pool.stop({ graceful: false });
  await ticks();
  assert.ok(signals.every(sig => sig.aborted));
  assertFields(stats, { completed: 0, failed: 0, claimed: 2, maxInFlight: 2 });
  assert.equal(fake.calls.complete.length, 0);
  assert.equal(fake.calls.fail.length, 0);
  assert.equal(clock.pendingTimers(), 0);
});

test('pool: runUntilIdle waits for in-flight tasks before rejecting a claim error', OPT, async () => {
  const fake = fakeClient([fakeTask(1)]);
  const boom = new RateLimitError('slow down');
  let claims = 0;
  fake.client.claim = async () => {
    claims += 1;
    if (claims === 1) return fakeTask(1);
    throw boom;
  };
  const gate = deferred();
  const started = deferred();
  const pool = createWorkerPool({
    client: fake.client, workerId: 'w-1', timers: createManualClock(0), concurrency: 2,
    handlers: { job: async () => { started.resolve(); await gate.promise; return 1; } },
  });
  let settled = false;
  const done = pool.runUntilIdle();
  done.then(() => { settled = true; }, () => { settled = true; });
  await started.promise;
  await until(() => claims === 2);
  await ticks();
  assert.equal(settled, false);
  gate.resolve();
  await assert.rejects(done, e => e === boom);
  assert.equal(fake.calls.complete.length, 1);
});

test('pool: concurrent claims respect tenant and global lease capacity', OPT, async t => {
  const s = await stack(t, { leaseOpts: { maxConcurrentWorkers: 3 } });
  await s.ledger.createTenant({ tenantId: 'acme', name: 'Acme', maxConcurrentLeases: 2 });
  await s.ledger.createTenant({ tenantId: 'beta', name: 'Beta', maxConcurrentLeases: 4 });
  const nodes = ['n0', 'n1', 'n2', 'n3', 'n4'].map(id => job(id));
  await s.scheduler.createWorkflow('acme', { workflowId: 'wf', nodes });
  await s.scheduler.createWorkflow('beta', { workflowId: 'wf', nodes });
  await s.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' });
  await s.scheduler.submitRun({ tenantId: 'beta', workflowId: 'wf' });
  const acme = (await Promise.all(Array.from({ length: 5 }, (_, i) => s.leases.claim({ tenantId: 'acme', workerId: `w-${i}` })))).filter(Boolean);
  assert.deepEqual(acme.map(c => [c.lease.leaseId, c.task.nodeId]), [['lse-000001', 'n0'], ['lse-000002', 'n1']]);
  const beta = (await Promise.all(Array.from({ length: 3 }, (_, i) => s.leases.claim({ tenantId: 'beta', workerId: `b-${i}` })))).filter(Boolean);
  assert.deepEqual(beta.map(c => c.task.nodeId), ['n0']);
  assert.equal(s.leases.listLeases({ status: 'ACTIVE' }).length, 3);
  await s.leases.complete({ tenantId: 'acme', leaseId: 'lse-000001', workerId: 'w-0', epoch: 1 });
  const more = await s.leases.claim({ tenantId: 'beta', workerId: 'b-9' });
  assert.equal(more.task.nodeId, 'n1');
  assert.equal(await s.leases.claim({ tenantId: 'beta', workerId: 'b-9' }), null);
  assert.equal(verifySystemIntegrity(s.engine.getState(), { lastLsn: s.engine.getLastLsn() }).ok, true);
});

// ======================================================================
// HTTP, SSE with Last-Event-ID, graceful close (14)
// ======================================================================

async function appFixture(t, { defaults = {}, server = true, serverOpts = {} } = {}) {
  const { root, dataDir, onClose } = tempRoot(t);
  const clock = createManualClock(T0);
  const app = await createChronoMeshApp({ dataDir, masterKeys: KEYS, activeKid: 'k1', clock, timers: clock, defaults: { fsync: false, ...defaults } });
  onClose(() => app.close());
  const fx = { root, dataDir, onClose, clock, app, url: null, http: null, closed: false };
  if (server) {
    fx.http = createHttpServer(app, serverOpts);
    const { url, port } = await fx.http.listen(0, '127.0.0.1');
    assert.equal(url, `http://127.0.0.1:${port}`);
    fx.url = url;
    onClose(async () => { if (!fx.closed) await fx.http.close(); });
  }
  return fx;
}

async function seed(app) {
  await app.ledger.createTenant({ tenantId: 'acme', name: 'Acme' });
  await app.ledger.createTenant({ tenantId: 'beta', name: 'Beta' });
  await app.ledger.topUp({ tenantId: 'acme', amountMicros: 1_000_000 });
  const issue = (sub, tenantId, role) => app.tokens.issue({ sub, tenantId, role });
  return {
    root: await issue('root', '*', 'sysadmin'),
    owner: await issue('ann', 'acme', 'owner'),
    viewer: await issue('vic', 'acme', 'viewer'),
    worker: await issue('wes', 'acme', 'worker'),
    betaOwner: await issue('bob', 'beta', 'owner'),
  };
}

async function call(url, method, p, { token, body, raw, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  let payload;
  if (raw !== undefined) payload = raw;
  else if (body !== undefined) {
    payload = JSON.stringify(body);
    h['content-type'] = 'application/json';
  }
  const res = await fetch(`${url}${p}`, { method, headers: h, body: payload });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, headers: res.headers, json, text };
}

function parseSse(text) {
  const events = [];
  for (const block of text.split('\n\n')) {
    const lines = block.split('\n');
    if (!lines[0].startsWith('id: ')) continue;
    const field = name => lines.find(l => l.startsWith(`${name}: `))?.slice(name.length + 2);
    events.push({ id: Number(field('id')), event: field('event'), data: JSON.parse(field('data')) });
  }
  return events;
}

// Opens an SSE stream; waitFor resolves once the predicate holds on the received text (a Promise barrier, no sleeps).
function sse(url, p, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${url}${p}`, { headers, agent: false }, res => {
      res.setEncoding('utf8');
      const client = { req, res, status: res.statusCode, headers: res.headers, text: '', ended: false, waiters: [] };
      const check = () => {
        client.waiters = client.waiters.filter(w => {
          if (w.pred(client)) { w.resolve(); return false; }
          if (client.ended) { w.reject(new Error(`stream ended: ${client.text.slice(0, 200)}`)); return false; }
          return true;
        });
      };
      client.waitFor = pred => new Promise((ok, fail) => { client.waiters.push({ pred, resolve: ok, reject: fail }); check(); });
      client.events = () => parseSse(client.text);
      client.close = () => req.destroy();
      res.on('data', chunk => { client.text += chunk; check(); });
      res.on('end', () => { client.ended = true; check(); });
      res.on('close', () => { client.ended = true; check(); });
      res.on('error', () => {});
      resolve(client);
    });
    req.on('error', reject);
  });
}

test('http: the router matches decoded params, strict paths and reports allowed methods', () => {
  const router = createRouter();
  const handler = () => {};
  router.add('GET', '/v1/runs', handler, { permission: 'run:read' });
  router.add('POST', '/v1/runs', handler);
  router.add('POST', '/v1/runs/:runId/cancel', handler);
  const m = router.match('POST', '/v1/runs/run%2D1%20x/cancel');
  assert.equal(m.status, 'ok');
  assert.deepEqual(m.params, { runId: 'run-1 x' });
  assertFields(m.route, { method: 'POST', pattern: '/v1/runs/:runId/cancel', handler, meta: {} });
  assert.deepEqual(router.match('GET', '/v1/runs').route.meta, { permission: 'run:read' });
  for (const p of ['/v1/runs/', '/v1/runs/x/cancel/', '/v1/runs//cancel', '/v1/runs/%E0%A4%A/cancel', '/nope']) {
    assert.deepEqual(router.match('POST', p), { status: 'not_found' }, p);
  }
  assert.deepEqual(router.match('DELETE', '/v1/runs'), { status: 'method_not_allowed', allow: ['GET', 'POST'] });
  assert.deepEqual(router.match('GET', '/v1/runs/x/cancel'), { status: 'method_not_allowed', allow: ['POST'] });
});

test('http: readJsonBody enforces limits and JSON objects; sendJson and sendError shape responses', OPT, async t => {
  const fakeReq = (chunks, headers = {}) => Object.assign(Readable.from(chunks.map(c => Buffer.from(c))), { headers });
  assert.deepEqual(await readJsonBody(fakeReq(['{"a":', '1}'])), { a: 1 });
  assert.deepEqual(await readJsonBody(fakeReq([])), {});
  await assert.rejects(readJsonBody(fakeReq(['x'], { 'content-length': '2000' }), { limit: 1000 }), PayloadTooLargeError);
  await assert.rejects(readJsonBody(fakeReq(['x'.repeat(600), 'y'.repeat(600)]), { limit: 1000 }), PayloadTooLargeError);
  await assert.rejects(readJsonBody(fakeReq(['[1]'])), isErr(ValidationError, 'INVALID_JSON', e => assert.equal(e.details.field, 'body')));
  await assert.rejects(readJsonBody(fakeReq(['nope'])), isErr(ValidationError, 'INVALID_JSON'));
  const server = http.createServer((req, res) => {
    if (req.url === '/json') sendJson(res, 201, { ok: true }, { 'x-extra': '1' });
    else if (req.url === '/rate') sendError(res, new RateLimitError('slow', { details: { bucket: 'api', limit: 5, remaining: 0, retryAfterMs: 1500 } }));
    else if (req.url === '/conflict') sendError(res, new ConflictError('dup', { code: 'TENANT_EXISTS' }));
    else sendError(res, new Error('secret'));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const url = `http://127.0.0.1:${server.address().port}`;
  const json = await call(url, 'GET', '/json');
  assert.equal(json.status, 201);
  assert.equal(json.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(json.headers.get('x-extra'), '1');
  assert.deepEqual(json.json, { ok: true });
  const rate = await call(url, 'GET', '/rate');
  assert.equal(rate.status, 429);
  assert.equal(rate.headers.get('retry-after'), '2');
  assert.equal(rate.headers.get('x-ratelimit-limit'), '5');
  assert.equal(rate.headers.get('x-ratelimit-remaining'), '0');
  assert.deepEqual(rate.json, { error: { code: 'RATE_LIMITED', message: 'slow', details: { bucket: 'api', limit: 5, remaining: 0, retryAfterMs: 1500 } } });
  const conflict = await call(url, 'GET', '/conflict');
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.json, { error: { code: 'TENANT_EXISTS', message: 'dup', details: null } });
  const boom = await call(url, 'GET', '/boom');
  assert.equal(boom.status, 500);
  assert.deepEqual(boom.json, { error: { code: 'INTERNAL_ERROR', message: 'internal error', details: null } });
});

test('http: health is public; unknown routes are 404 and wrong methods 405 with Allow', OPT, async t => {
  const fx = await appFixture(t);
  await seed(fx.app);
  const health = await call(fx.url, 'GET', '/v1/health');
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.deepEqual(health.json, { ok: true, lastLsn: fx.app.engine.getLastLsn(), lastEventId: fx.app.events.lastEventId() });
  const missing = await call(fx.url, 'GET', '/v1/nope');
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'ROUTE_NOT_FOUND');
  assert.equal((await call(fx.url, 'GET', '/v1/health/')).status, 404);
  const wrong = await call(fx.url, 'DELETE', '/v1/runs');
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get('allow'), 'GET, POST');
  assertFields(wrong.json.error, { code: 'METHOD_NOT_ALLOWED', details: { allow: ['GET', 'POST'] } });
  const post = await call(fx.url, 'POST', '/v1/health');
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET');
});

test('http: authentication rejects missing, malformed, forged, revoked and expired tokens', OPT, async t => {
  const fx = await appFixture(t);
  const tk = await seed(fx.app);
  const expectAuth = (res, code) => {
    assert.equal(res.status, 401);
    assert.equal(res.json.error.code, code);
    assert.ok('message' in res.json.error && 'details' in res.json.error);
  };
  expectAuth(await call(fx.url, 'GET', '/v1/billing/balance'), 'UNAUTHORIZED');
  expectAuth(await call(fx.url, 'GET', '/v1/billing/balance', { headers: { authorization: 'Basic abc' } }), 'TOKEN_MALFORMED');
  const [h, p, sig] = tk.owner.token.split('.');
  const forged = `${h}.${b64(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url').toString()), tid: 'beta' }))}.${sig}`;
  expectAuth(await call(fx.url, 'GET', '/v1/billing/balance', { token: forged }), 'TOKEN_INVALID_SIGNATURE');
  const ok = await call(fx.url, 'GET', '/v1/billing/balance', { token: tk.owner.token });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, { tenantId: 'acme', availableMicros: 1_000_000, heldMicros: 0 });
  const revoked = await call(fx.url, 'POST', '/v1/tokens/revoke', { token: tk.owner.token, body: { jti: tk.viewer.jti } });
  assert.equal(revoked.status, 200);
  assert.deepEqual(revoked.json, { jti: tk.viewer.jti, revokedAt: fx.clock.now() });
  expectAuth(await call(fx.url, 'GET', '/v1/billing/balance', { token: tk.viewer.token }), 'TOKEN_REVOKED');
  fx.clock.advance(3_600_000);
  expectAuth(await call(fx.url, 'GET', '/v1/billing/balance', { token: tk.owner.token }), 'TOKEN_EXPIRED');
});

test('http: roles are enforced, tenants come only from the token and foreign ids are 404', OPT, async t => {
  const fx = await appFixture(t);
  const tk = await seed(fx.app);
  const code = res => [res.status, res.json?.error?.code];
  assert.deepEqual(code(await call(fx.url, 'POST', '/v1/billing/topup', { token: tk.viewer.token, body: { amountMicros: 5 } })), [403, 'FORBIDDEN']);
  assert.deepEqual(code(await call(fx.url, 'POST', '/v1/billing/topup', { token: tk.viewer.token, raw: 'not json' })), [403, 'FORBIDDEN']);
  assert.deepEqual(code(await call(fx.url, 'GET', '/v1/billing/balance?tenantId=beta', { token: tk.viewer.token })), [403, 'CROSS_TENANT_FORBIDDEN']);
  assert.equal((await call(fx.url, 'GET', '/v1/billing/balance?tenantId=acme', { token: tk.viewer.token })).status, 200);
  assert.deepEqual(code(await call(fx.url, 'GET', '/v1/runs', { token: tk.worker.token })), [403, 'FORBIDDEN']);
  assert.deepEqual(code(await call(fx.url, 'GET', '/v1/billing/balance', { token: tk.root.token })), [403, 'FORBIDDEN']);
  const topup = await call(fx.url, 'POST', '/v1/billing/topup', { token: tk.owner.token, body: { amountMicros: 500, tenantId: 'beta' } });
  assert.equal(topup.status, 201);
  assertFields(topup.json, { tenantId: 'acme', kind: 'TOPUP', amountMicros: 500 });
  assert.equal(fx.app.ledger.getBalance('beta').availableMicros, 0);
  await fx.app.scheduler.createWorkflow('beta', { workflowId: 'wf', nodes: [job('a')] });
  await fx.app.scheduler.createWorkflow('acme', { workflowId: 'wf', nodes: [job('a')] });
  const betaRun = await fx.app.scheduler.submitRun({ tenantId: 'beta', workflowId: 'wf' });
  const acmeRun = await fx.app.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' });
  assert.deepEqual(code(await call(fx.url, 'GET', `/v1/runs/${betaRun.runId}`, { token: tk.owner.token })), [404, 'NOT_FOUND']);
  assert.deepEqual(code(await call(fx.url, 'POST', `/v1/runs/${betaRun.runId}/cancel`, { token: tk.owner.token, body: {} })), [404, 'NOT_FOUND']);
  const list = await call(fx.url, 'GET', '/v1/runs', { token: tk.owner.token });
  assert.deepEqual(list.json.items.map(r => r.runId), [acmeRun.runId]);
  assert.deepEqual(code(await call(fx.url, 'POST', '/v1/tokens/revoke', { token: tk.owner.token, body: { jti: tk.betaOwner.jti } })), [404, 'NOT_FOUND']);
  assert.equal((await call(fx.url, 'POST', '/v1/tokens/revoke', { token: tk.root.token, body: { jti: tk.betaOwner.jti } })).status, 200);
});

test('http: the api bucket limits per tenant with retry-after and rate headers on later responses', OPT, async t => {
  const fx = await appFixture(t, { defaults: { rateLimits: { api: { capacity: 2, refillPerSec: 1 }, submit: { capacity: 1, refillPerSec: 1 } } } });
  const tk = await seed(fx.app);
  const first = await call(fx.url, 'GET', '/v1/billing/balance', { token: tk.owner.token });
  assert.equal(first.headers.get('x-ratelimit-limit'), '2');
  assert.equal(first.headers.get('x-ratelimit-remaining'), '1');
  const second = await call(fx.url, 'GET', '/v1/billing/balance', { token: tk.owner.token });
  assert.equal(second.headers.get('x-ratelimit-remaining'), '0');
  const limited = await call(fx.url, 'GET', '/v1/billing/balance', { token: tk.owner.token });
  assert.equal(limited.status, 429);
  assert.equal(limited.json.error.code, 'RATE_LIMITED');
  assert.equal(limited.json.error.details.retryAfterMs, 1000);
  assert.equal(limited.headers.get('retry-after'), '1');
  assert.equal(limited.headers.get('x-ratelimit-limit'), '2');
  assert.equal(limited.headers.get('x-ratelimit-remaining'), '0');
  assert.equal((await call(fx.url, 'POST', '/v1/billing/topup', { token: tk.owner.token, raw: 'bad json' })).status, 429);
  assert.equal((await call(fx.url, 'GET', '/v1/billing/balance', { token: tk.viewer.token })).status, 429);
  assert.equal((await call(fx.url, 'GET', '/v1/billing/balance', { token: tk.betaOwner.token })).status, 200);
  assert.equal((await call(fx.url, 'GET', '/v1/billing/balance')).status, 401);
  fx.clock.advance(1000);
  const later = await call(fx.url, 'GET', '/v1/runs/run-999999', { token: tk.owner.token });
  assert.equal(later.status, 404);
  assert.equal(later.headers.get('x-ratelimit-limit'), '2');
  assert.equal(later.headers.get('x-ratelimit-remaining'), '0');
});

test('http: POST /v1/runs also spends the submit bucket after the api bucket', OPT, async t => {
  const fx = await appFixture(t, { defaults: { rateLimits: { api: { capacity: 10, refillPerSec: 1 }, submit: { capacity: 1, refillPerSec: 1 } } } });
  const tk = await seed(fx.app);
  await fx.app.scheduler.createWorkflow('acme', { workflowId: 'wf', nodes: [job('a')] });
  const created = await call(fx.url, 'POST', '/v1/runs', { token: tk.owner.token, body: { workflowId: 'wf' } });
  assert.equal(created.status, 201);
  assertFields(created.json, { status: 'RUNNING', workflowId: 'wf', tenantId: 'acme' });
  assert.equal(created.headers.get('x-ratelimit-remaining'), '9');
  const limited = await call(fx.url, 'POST', '/v1/runs', { token: tk.owner.token, body: { workflowId: 'wf' } });
  assert.equal(limited.status, 429);
  assert.equal(limited.json.error.details.bucket, 'submit');
  assert.equal(limited.headers.get('retry-after'), '1');
  const after = await call(fx.url, 'GET', '/v1/billing/balance', { token: tk.owner.token });
  assert.equal(after.headers.get('x-ratelimit-remaining'), '7');
  assert.equal(fx.app.scheduler.listRuns({ tenantId: 'acme' }).items.length, 1);
});

test('http: bodies over the limit are 413 before invalid JSON is 400', OPT, async t => {
  assert.equal(BODY_LIMIT_BYTES, 1_048_576);
  const fx = await appFixture(t, { serverOpts: { bodyLimitBytes: 1024 } });
  const tk = await seed(fx.app);
  const post = raw => call(fx.url, 'POST', '/v1/billing/topup', { token: tk.owner.token, raw, headers: { 'content-type': 'application/json' } });
  const big = await post(JSON.stringify({ amountMicros: 5, memo: 'x'.repeat(2000) }));
  assert.deepEqual([big.status, big.json.error.code], [413, 'PAYLOAD_TOO_LARGE']);
  assert.equal((await post('x'.repeat(2000))).status, 413);
  const arr = await post('[1,2]');
  assert.deepEqual([arr.status, arr.json.error.code], [400, 'INVALID_JSON']);
  assert.equal((await post('{bad')).json.error.code, 'INVALID_JSON');
  const empty = await post('');
  assert.deepEqual([empty.status, empty.json.error.code], [400, 'VALIDATION_ERROR']);
  assert.equal((await post(JSON.stringify({ amountMicros: 5 }))).status, 201);
});

test('http: an end-to-end tenant, token, workflow, run and lease flow over /v1', OPT, async t => {
  const fx = await appFixture(t);
  const tk = await seed(fx.app);
  const root = tk.root.token;
  const tenant = await call(fx.url, 'POST', '/v1/admin/tenants', { token: root, body: { tenantId: 'gamma', name: 'Gamma', maxConcurrentLeases: 2 } });
  assert.equal(tenant.status, 201);
  assertFields(tenant.json, { tenantId: 'gamma', name: 'Gamma', maxConcurrentLeases: 2 });
  assert.equal((await call(fx.url, 'POST', '/v1/admin/tenants', { token: tk.owner.token, body: { tenantId: 'delta', name: 'D' } })).status, 403);
  const ownerRes = await call(fx.url, 'POST', '/v1/admin/tokens', { token: root, body: { sub: 'gina', tenantId: 'gamma', role: 'owner' } });
  assert.equal(ownerRes.status, 201);
  assertFields(ownerRes.json, { sub: 'gina', tenantId: 'gamma', role: 'owner' });
  const owner = ownerRes.json.token;
  const worker = (await call(fx.url, 'POST', '/v1/admin/tokens', { token: root, body: { sub: 'wes', tenantId: 'gamma', role: 'worker' } })).json.token;
  const topup = await call(fx.url, 'POST', '/v1/billing/topup', { token: owner, body: { amountMicros: 10_000, idempotencyKey: 't1' } });
  assert.equal(topup.status, 201);
  assert.equal((await call(fx.url, 'POST', '/v1/billing/topup', { token: owner, body: { amountMicros: 10_000, idempotencyKey: 't1' } })).json.txId, topup.json.txId);
  const spec = { workflowId: 'wf', nodes: [{ id: 'a', handler: 'job', pricing: { baseMicros: 100 } }] };
  const wf = await call(fx.url, 'POST', '/v1/workflows', { token: owner, body: spec });
  assert.equal(wf.status, 201);
  assertFields(wf.json, { workflowId: 'wf', tenantId: 'gamma' });
  assert.deepEqual([(await call(fx.url, 'POST', '/v1/workflows', { token: owner, body: spec })).json.error.code], ['WORKFLOW_EXISTS']);
  assert.deepEqual((await call(fx.url, 'GET', '/v1/workflows', { token: owner })).json.items.map(w => w.workflowId), ['wf']);
  assert.equal((await call(fx.url, 'GET', '/v1/workflows/wf', { token: owner })).status, 200);
  assert.equal((await call(fx.url, 'GET', '/v1/workflows/nope', { token: owner })).status, 404);
  const run = await call(fx.url, 'POST', '/v1/runs', { token: owner, body: { workflowId: 'wf', input: { n: 1 } } });
  assert.equal(run.status, 201);
  assertFields(run.json, { status: 'RUNNING', heldMicros: 100, input: { n: 1 } });
  const claim = await call(fx.url, 'POST', '/v1/leases/claim', { token: worker, body: { workerId: 'w-1' } });
  assert.equal(claim.status, 200);
  assertFields(claim.json.task, { nodeId: 'a', runId: run.json.runId, attempt: 1, epoch: 1 });
  const complete = await call(fx.url, 'POST', `/v1/leases/${claim.json.lease.leaseId}/complete`, { token: worker, body: { workerId: 'w-1', epoch: 1, output: { ok: true } } });
  assert.equal(complete.status, 200);
  assert.equal(complete.json.status, 'COMPLETED');
  assert.deepEqual((await call(fx.url, 'POST', '/v1/leases/claim', { token: worker, body: { workerId: 'w-1' } })).json, { lease: null, task: null });
  assertFields((await call(fx.url, 'GET', `/v1/runs/${run.json.runId}`, { token: owner })).json, { status: 'SUCCEEDED', costMicros: 100 });
  assert.deepEqual((await call(fx.url, 'GET', '/v1/billing/balance', { token: owner })).json, { tenantId: 'gamma', availableMicros: 9_900, heldMicros: 0 });
  assert.equal((await call(fx.url, 'GET', '/v1/billing/ledger?kind=SETTLE', { token: owner })).json.items.length, 1);
  const page = await call(fx.url, 'GET', '/v1/billing/ledger?limit=1', { token: owner });
  assert.equal(page.json.items.length, 1);
  assert.equal(page.json.nextCursor, page.json.items[0].txId);
  const bad = await call(fx.url, 'GET', '/v1/runs?limit=0', { token: owner });
  assert.deepEqual([bad.status, bad.json.error.details.field], [400, 'limit']);
  for (const q of ['limit=abc', 'limit=501', 'status=BOGUS']) assert.equal((await call(fx.url, 'GET', `/v1/runs?${q}`, { token: owner })).status, 400, q);
  assert.equal((await call(fx.url, 'GET', '/v1/runs?status=SUCCEEDED', { token: owner })).json.items.length, 1);
});

test('http: admin compaction and verify, cancel, fencing, DLQ replay and reversal routes', OPT, async t => {
  const fx = await appFixture(t);
  const tk = await seed(fx.app);
  const owner = tk.owner.token;
  assert.equal((await call(fx.url, 'POST', '/v1/admin/compact', { token: owner })).status, 403);
  const compact = await call(fx.url, 'POST', '/v1/admin/compact', { token: tk.root.token });
  assert.equal(compact.status, 200);
  assert.deepEqual(compact.json, { lastLsn: fx.app.engine.getLastLsn() });
  assert.deepEqual(fs.readdirSync(fx.dataDir).sort(), ['snapshot.json', 'wal.log']);
  const verify = await call(fx.url, 'GET', '/v1/admin/verify', { token: tk.root.token });
  assertFields(verify.json, { ok: true, issues: [] });
  assert.equal((await call(fx.url, 'POST', '/v1/workflows', { token: owner, body: { workflowId: 'wf', nodes: [{ id: 'a', handler: 'job' }] } })).status, 201);
  const run1 = (await call(fx.url, 'POST', '/v1/runs', { token: owner, body: { workflowId: 'wf' } })).json;
  const cancelled = await call(fx.url, 'POST', `/v1/runs/${run1.runId}/cancel`, { token: owner, body: { reason: 'stop' } });
  assert.equal(cancelled.status, 200);
  assertFields(cancelled.json, { status: 'CANCELLED', cancelReason: 'stop' });
  const again = await call(fx.url, 'POST', `/v1/runs/${run1.runId}/cancel`, { token: owner, body: {} });
  assert.deepEqual([again.status, again.json.error.code], [422, 'RUN_NOT_RUNNING']);
  const run2 = (await call(fx.url, 'POST', '/v1/runs', { token: owner, body: { workflowId: 'wf' } })).json;
  const claim = (await call(fx.url, 'POST', '/v1/leases/claim', { token: tk.worker.token, body: { workerId: 'w-1' } })).json;
  assert.equal(claim.task.runId, run2.runId);
  const stale = await call(fx.url, 'POST', `/v1/leases/${claim.lease.leaseId}/heartbeat`, { token: tk.worker.token, body: { workerId: 'w-1', epoch: 2 } });
  assert.deepEqual([stale.status, stale.json.error.code], [409, 'LEASE_FENCING_MISMATCH']);
  const failed = await call(fx.url, 'POST', `/v1/leases/${claim.lease.leaseId}/fail`, {
    token: tk.worker.token, body: { workerId: 'w-1', epoch: 1, error: { code: 'BAD', retryable: false } },
  });
  assert.deepEqual([failed.status, failed.json.status], [200, 'FAILED']);
  const dlq = (await call(fx.url, 'GET', '/v1/dlq', { token: owner })).json.items;
  assert.equal(dlq.length, 1);
  assertFields(dlq[0], { status: 'OPEN', runId: run2.runId, nodeId: 'a' });
  const replay = await call(fx.url, 'POST', `/v1/dlq/${dlq[0].dlqId}/replay`, { token: owner, body: { extraRetries: 0 } });
  assert.deepEqual([replay.status, replay.json.status], [200, 'RUNNING']);
  assert.equal((await call(fx.url, 'GET', '/v1/dlq?status=REPLAYED', { token: owner })).json.items.length, 1);
  assert.equal((await call(fx.url, 'GET', '/v1/dlq?status=NOPE', { token: owner })).status, 400);
  const topup = (await call(fx.url, 'POST', '/v1/billing/topup', { token: owner, body: { amountMicros: 50 } })).json;
  assert.equal((await call(fx.url, 'POST', `/v1/billing/tx/${topup.txId}/reverse`, { token: tk.betaOwner.token, body: {} })).status, 404);
  const reversed = await call(fx.url, 'POST', `/v1/billing/tx/${topup.txId}/reverse`, { token: owner, body: {} });
  assert.equal(reversed.status, 201);
  assertFields(reversed.json, { kind: 'REVERSAL', refTxId: topup.txId });
});

test('http: SSE replays after Last-Event-ID (over the query) then streams live tenant events', OPT, async t => {
  const fx = await appFixture(t);
  const tk = await seed(fx.app);
  const acme = fx.app.events.list({ tenantId: 'acme' });
  const k = acme[1].eventId;
  const expected = acme.filter(e => e.eventId > k);
  const client = await sse(fx.url, '/v1/events/stream?lastEventId=0', { authorization: `Bearer ${tk.owner.token}`, 'last-event-id': String(k) });
  fx.onClose(() => client.close());
  assert.equal(client.status, 200);
  assert.equal(client.headers['content-type'], 'text/event-stream; charset=utf-8');
  assert.equal(client.headers['cache-control'], 'no-cache');
  await client.waitFor(c => c.events().length >= expected.length);
  assert.ok(client.text.startsWith(': connected\n\n'));
  assert.deepEqual(client.events().map(e => e.id), expected.map(e => e.eventId));
  client.events().forEach((e, i) => {
    assert.equal(e.event, expected[i].type);
    assert.deepEqual(e.data, expected[i]);
  });
  await fx.app.ledger.topUp({ tenantId: 'beta', amountMicros: 5 });
  await fx.app.ledger.topUp({ tenantId: 'acme', amountMicros: 7 });
  const lastId = fx.app.events.lastEventId();
  await client.waitFor(c => c.events().some(e => e.id === lastId));
  assert.deepEqual(client.events().map(e => e.id), [...expected.map(e => e.eventId), lastId]);
  assert.ok(client.events().every(e => e.data.tenantId === 'acme'));
  const liveEvent = fx.app.events.list({ afterEventId: lastId - 1 })[0];
  assert.ok(client.text.includes(`id: ${lastId}\nevent: billing.topup\ndata: ${JSON.stringify(liveEvent)}\n\n`));
});

test('http: SSE filters by runId and rejects malformed event ids; parse and format helpers', OPT, async t => {
  const fx = await appFixture(t);
  const tk = await seed(fx.app);
  const auth = { authorization: `Bearer ${tk.owner.token}` };
  await fx.app.scheduler.createWorkflow('acme', { workflowId: 'wf', nodes: [job('a')] });
  const r1 = await fx.app.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' });
  const r2 = await fx.app.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' });
  const client = await sse(fx.url, `/v1/events/stream?runId=${r2.runId}&lastEventId=0`, auth);
  fx.onClose(() => client.close());
  const first = fx.app.events.list({ tenantId: 'acme', runId: r2.runId });
  await client.waitFor(c => c.events().length >= first.length);
  await fx.app.scheduler.cancelRun({ tenantId: 'acme', runId: r1.runId });
  await fx.app.scheduler.cancelRun({ tenantId: 'acme', runId: r2.runId });
  const all = fx.app.events.list({ tenantId: 'acme', runId: r2.runId });
  await client.waitFor(c => c.events().length >= all.length);
  assert.deepEqual(client.events().map(e => e.id), all.map(e => e.eventId));
  assert.ok(client.events().every(e => e.data.runId === r2.runId));
  client.close();
  for (const [p, headers] of [['/v1/events/stream', { 'last-event-id': '01' }], ['/v1/events/stream?lastEventId=-1', {}], ['/v1/events/stream?lastEventId=abc', {}]]) {
    const res = await call(fx.url, 'GET', p, { token: tk.owner.token, headers });
    assert.deepEqual([res.status, res.json.error.code], [400, 'INVALID_LAST_EVENT_ID'], p);
  }
  const preferHeader = await sse(fx.url, '/v1/events/stream?lastEventId=abc', { ...auth, 'last-event-id': '0' });
  fx.onClose(() => preferHeader.close());
  assert.equal(preferHeader.status, 200);
  preferHeader.close();
  assert.equal(parseLastEventId(undefined, '5'), 5);
  assert.equal(parseLastEventId('3', '5'), 3);
  assert.equal(parseLastEventId('0', undefined), 0);
  assert.equal(parseLastEventId(undefined, undefined), null);
  for (const [hv, qv] of [['', '5'], ['01', undefined], [undefined, '-1'], [undefined, '1.5'], ['9007199254740992', undefined]]) {
    assert.throws(() => parseLastEventId(hv, qv), isErr(ValidationError, 'INVALID_LAST_EVENT_ID', e => assert.equal(e.details.field, 'lastEventId')));
  }
  const event = { eventId: 7, lsn: 3, at: 1, tenantId: 'acme', type: 'run.created', runId: 'run-000001', nodeId: null, data: { heldMicros: 0 } };
  assert.equal(formatSseEvent(event), `id: 7\nevent: run.created\ndata: ${JSON.stringify(event)}\n\n`);
});

test('http: the SSE hub never repeats an event across the replay boundary, pings and closes cleanly', OPT, async t => {
  const clock = createManualClock(0);
  const ev = (eventId, tenantId) => ({ eventId, lsn: eventId, at: 0, tenantId, type: 'billing.topup', runId: null, nodeId: null, data: { n: eventId } });
  const store = [ev(1, 'acme'), ev(2, 'beta'), ev(3, 'acme')];
  const listeners = new Set();
  const matches = (f, e) => (f?.tenantId == null || f.tenantId === e.tenantId) && (f?.runId == null || f.runId === e.runId);
  const emit = e => { for (const entry of [...listeners]) if (matches(entry.filter, e)) entry.listener(structuredClone(e)); };
  let injected = false;
  const eventBus = {
    subscribe(filter, listener) {
      const entry = { filter, listener };
      listeners.add(entry);
      return () => listeners.delete(entry);
    },
    list({ tenantId = null, runId = null, afterEventId = 0, limit = 1000 } = {}) {
      if (!injected) {
        injected = true;
        const live = ev(4, 'acme');
        store.push(live);
        emit(live);
      }
      return store.filter(e => e.eventId > afterEventId && matches({ tenantId, runId }, e)).slice(0, limit).map(e => structuredClone(e));
    },
    lastEventId: () => store.length,
  };
  const hub = createSseHub({ eventBus, timers: clock, heartbeatMs: 1000 });
  const server = http.createServer((req, res) => hub.open(res, { tenantId: 'acme', lastEventId: 0, headers: { 'x-test': '1' } }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    try { hub.close(); } catch { /* already closed */ }
    server.closeAllConnections();
    server.close(resolve);
  }));
  const client = await sse(`http://127.0.0.1:${server.address().port}`, '/');
  assert.equal(client.headers['x-test'], '1');
  assert.equal(client.headers['content-type'], 'text/event-stream; charset=utf-8');
  await client.waitFor(c => c.events().length >= 3);
  assert.deepEqual(client.events().map(e => e.id), [1, 3, 4]);
  assert.equal(hub.size(), 1);
  emit(ev(5, 'beta'));
  emit(ev(6, 'acme'));
  emit(ev(6, 'acme'));
  emit(ev(3, 'acme'));
  await client.waitFor(c => c.events().some(e => e.id === 6));
  clock.advance(1000);
  await client.waitFor(c => c.text.includes(': ping\n\n'));
  assert.deepEqual(client.events().map(e => e.id), [1, 3, 4, 6]);
  hub.close();
  await client.waitFor(c => c.ended);
  assert.equal(hub.size(), 0);
  assert.equal(listeners.size, 0);
  assert.equal(clock.pendingTimers(), 0);
});

test('http: close() ends SSE streams and the listener but leaves the app open', OPT, async t => {
  const fx = await appFixture(t);
  const tk = await seed(fx.app);
  const client = await sse(fx.url, '/v1/events/stream', { authorization: `Bearer ${tk.owner.token}` });
  await client.waitFor(c => c.text.startsWith(': connected\n\n'));
  assert.equal((await call(fx.url, 'GET', '/v1/health')).status, 200);
  fx.closed = true;
  await fx.http.close();
  await client.waitFor(c => c.ended);
  assert.equal(fx.http.server.listening, false);
  await assert.rejects(fetch(`${fx.url}/v1/health`));
  assert.equal(fx.app.engine.isOpen(), true);
  assert.equal((await fx.app.ledger.topUp({ tenantId: 'acme', amountMicros: 1 })).kind, 'TOPUP');
});

// ======================================================================
// CLI, the six integrity checks and cross-layer power-loss recovery (12)
// ======================================================================

function ledgerState() {
  const state = createInitialState();
  state.tenants.acme = { tenantId: 'acme', name: 'Acme', maxConcurrentLeases: 4, createdAt: 0 };
  state.billing.accounts['SYS:CLEARING'] = { debit: 100, credit: 0 };
  state.billing.accounts[AV('acme')] = { debit: 0, credit: 100 };
  state.billing.accounts[HD('acme')] = { debit: 0, credit: 0 };
  state.billing.txs.push({
    txId: 'tx-000001', tenantId: 'acme', kind: 'TOPUP', lines: [line('SYS:CLEARING', 'DEBIT', 100), line(AV('acme'), 'CREDIT', 100)],
    amountMicros: 100, holdId: null, runId: null, refTxId: null, reversedBy: null, idempotencyKey: null, memo: '', at: 0,
  });
  state.counters.tx = 1;
  return state;
}

const issuesOf = report => report.issues.map(i => [i.code, i.details]);
const integrityEvent = (eventId, lsn) => ({ eventId, lsn, at: 0, tenantId: 'acme', type: 'tenant.created', runId: null, nodeId: null, data: {} });

async function cli(argv, io) {
  const out = sink();
  const err = sink();
  const code = await runCli(argv, { ...io, stdout: out, stderr: err });
  return { code, out: out.text(), err: err.text() };
}

function cliEnv(t) {
  const { root, dataDir, onClose } = tempRoot(t);
  return { root, dataDir, onClose, io: { dataDir, masterKeys: KEYS, activeKid: 'k1', clock: createManualClock(T0) } };
}

test('integrity: a clean state passes and verification is a pure function', () => {
  assert.deepEqual(INTEGRITY_CODES, ['LEDGER_UNBALANCED', 'NEGATIVE_BALANCE', 'HOLD_MISMATCH', 'LEASE_INCONSISTENT', 'EVENT_SEQUENCE_GAP', 'WAL_LSN_MISMATCH']);
  assert.deepEqual(verifySystemIntegrity(createInitialState()), {
    ok: true, checkedAt: null, issues: [],
    trialBalance: { totalDebit: 0, totalCredit: 0, clearingMicros: 0, availableMicros: 0, heldMicros: 0, revenueMicros: 0, balanced: true },
  });
  const state = ledgerState();
  const copy = structuredClone(state);
  const report = verifySystemIntegrity(state, { lastLsn: 0, now: 5 });
  assertFields(report, { ok: true, checkedAt: 5, issues: [] });
  assert.deepEqual(state, copy);
});

test('integrity: LEDGER_UNBALANCED covers bad transactions, drifted accounts and broken conservation', () => {
  const drifted = ledgerState();
  drifted.billing.accounts[AV('acme')].credit = 90;
  const report = verifySystemIntegrity(drifted);
  assert.equal(report.ok, false);
  assert.deepEqual(issuesOf(report), [
    ['LEDGER_UNBALANCED', { accountId: AV('acme') }],
    ['LEDGER_UNBALANCED', { clearingMicros: 100, availableMicros: 90, heldMicros: 0, revenueMicros: 0 }],
  ]);
  assert.equal(report.trialBalance.balanced, false);
  const badTx = ledgerState();
  badTx.billing.txs[0].lines[1].amount = 90;
  badTx.billing.accounts[AV('acme')].credit = 90;
  assert.deepEqual(issuesOf(verifySystemIntegrity(badTx)), [
    ['LEDGER_UNBALANCED', { txId: 'tx-000001' }],
    ['LEDGER_UNBALANCED', { clearingMicros: 100, availableMicros: 90, heldMicros: 0, revenueMicros: 0 }],
  ]);
});

test('integrity: negative balances and HELD versus open holds are reported per account and tenant', () => {
  const state = ledgerState();
  state.billing.txs.push({
    txId: 'tx-000002', tenantId: 'acme', kind: 'HOLD', lines: [line(HD('acme'), 'DEBIT', 30), line('SYS:CLEARING', 'CREDIT', 30)],
    amountMicros: 30, holdId: null, runId: null, refTxId: null, reversedBy: null, idempotencyKey: null, memo: '', at: 0,
  });
  state.billing.accounts[HD('acme')].debit = 30;
  state.billing.accounts['SYS:CLEARING'].credit = 30;
  const hold = (holdId, tenantId, amountMicros) => ({
    holdId, tenantId, runId: null, amountMicros, status: 'OPEN', actualMicros: null, holdTxId: 'tx-000002', settleTxId: null, createdAt: 0, settledAt: null,
  });
  state.billing.holds['hld-000001'] = hold('hld-000001', 'acme', 20);
  state.billing.holds['hld-000002'] = hold('hld-000002', 'zeta', 5);
  assert.deepEqual(issuesOf(verifySystemIntegrity(state)), [
    ['NEGATIVE_BALANCE', { accountId: HD('acme'), balance: -30 }],
    ['HOLD_MISMATCH', { tenantId: 'acme', heldMicros: -30, openHoldsMicros: 20 }],
    ['HOLD_MISMATCH', { tenantId: 'zeta', heldMicros: 0, openHoldsMicros: 5 }],
  ]);
});

test('integrity: lease, event sequence and WAL LSN inconsistencies are each found', () => {
  const state = createInitialState();
  const runNode = (nodeId, extra = {}) => ({
    nodeId, deps: [], handler: 'job', params: {}, resolvedParams: {}, timeoutMs: 30_000, maxRetries: 0, backoffBaseMs: 1000, backoffFactor: 2,
    maxBackoffMs: 60_000, pricing: { baseMicros: 0, retryMicros: 0, perSecMicros: 0 }, status: 'READY', attempts: 0, leaseEpoch: 0, leaseId: null,
    workerId: null, leaseExpiresAt: null, nextAttemptAt: null, output: null, lastError: null, costMicros: 0, dlqId: null, startedAt: null, finishedAt: null,
    ...extra,
  });
  state.dag.runs['run-000001'] = {
    runId: 'run-000001', tenantId: 'acme', workflowId: 'wf', status: 'RUNNING', onFailure: 'FAIL_RUN', input: {}, topoOrder: ['a', 'b'],
    nodes: { a: runNode('a'), b: runNode('b', { status: 'LEASED', leaseId: 'lse-000009', leaseEpoch: 1, workerId: 'w-1', attempts: 1 }) },
    holdId: null, holdIds: [], heldMicros: 0, costMicros: 0, unsettledMicros: 0, idempotencyKey: null, cancelReason: null, createdAt: 0, updatedAt: 0, finishedAt: null,
  };
  state.dag.leases['lse-000001'] = {
    leaseId: 'lse-000001', tenantId: 'acme', runId: 'run-000001', nodeId: 'a', workerId: 'w-1', epoch: 1, attempt: 1, status: 'ACTIVE',
    ttlMs: 10_000, claimedAt: 0, expiresAt: 10_000, endedAt: null,
  };
  state.events.items = [integrityEvent(1, 1), integrityEvent(3, 5)];
  state.events.lastEventId = 3;
  const leaseIssues = [
    ['LEASE_INCONSISTENT', { leaseId: 'lse-000001', runId: 'run-000001', nodeId: 'a' }],
    ['LEASE_INCONSISTENT', { leaseId: 'lse-000009', runId: 'run-000001', nodeId: 'b' }],
  ];
  assert.deepEqual(issuesOf(verifySystemIntegrity(state)), [...leaseIssues, ['EVENT_SEQUENCE_GAP', { index: 1, expected: 2, actual: 3 }]]);
  assert.deepEqual(issuesOf(verifySystemIntegrity(state, { lastLsn: 4 })), [
    ...leaseIssues, ['EVENT_SEQUENCE_GAP', { index: 1, expected: 2, actual: 3 }], ['WAL_LSN_MISMATCH', { eventId: 3, lsn: 5, lastLsn: 4 }],
  ]);
  const events = createInitialState();
  events.events.items = [integrityEvent(1, 3), integrityEvent(2, 2)];
  events.events.lastEventId = 2;
  assert.deepEqual(issuesOf(verifySystemIntegrity(events, { lastLsn: 10 })), [['WAL_LSN_MISMATCH', { eventId: 2, lsn: 2, lastLsn: 10 }]]);
  events.events.items = [integrityEvent(1, 1)];
  assert.deepEqual(issuesOf(verifySystemIntegrity(events, { lastLsn: 10 })), [['EVENT_SEQUENCE_GAP', { index: null, expected: 1, actual: 2 }]]);
});

test('integrity: a real app stays consistent after work through its worker client', OPT, async t => {
  const fx = await appFixture(t, { server: false });
  await seed(fx.app);
  assert.equal(fx.app.dataDir, path.resolve(fx.dataDir));
  await fx.app.scheduler.createWorkflow('acme', { workflowId: 'wf', nodes: [job('a', PRICED), job('b', { ...PRICED, deps: ['a'] })] });
  const run = await fx.app.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' });
  const client = fx.app.workerClient('acme');
  for (let i = 0; i < 2; i += 1) {
    const { lease } = await client.claim({ workerId: 'w-1' });
    fx.clock.advance(1000);
    await client.complete({ leaseId: lease.leaseId, workerId: 'w-1', epoch: lease.epoch, output: { i } });
  }
  assertFields(fx.app.scheduler.getRun('acme', run.runId), { status: 'SUCCEEDED', costMicros: 220 });
  const report = fx.app.verify();
  assertFields(report, { ok: true, checkedAt: fx.clock.now(), issues: [] });
  assertFields(report.trialBalance, { balanced: true, revenueMicros: 220, heldMicros: 0 });
});

test('cli: usage errors exit 2 with a usage line and never open the data folder', OPT, async t => {
  const { root, dataDir, io } = cliEnv(t);
  const cases = [
    [], ['bogus'], ['tenant', 'explode'], ['tenant', 'list', '--bogus', 'x'], ['tenant', 'create', 'acme', '--name'],
    ['tenant', 'create', '--name', 'Acme'], ['tenant', 'create', 'a', 'b', '--name', 'A'], ['tenant', 'list', '--json', 'extra'],
    ['tenant', 'create', 'acme', '--name', 'A', '--max-leases', 'abc'], ['billing', 'topup', '12a', '--token', 'x'],
    ['run', 'submit', 'wf', '--input', '[1]', '--token', 'x'], ['run', 'submit', 'wf', '--input', '{bad', '--token', 'x'],
    ['workflow', 'create', '--file', path.join(root, 'missing.json'), '--token', 'x'],
  ];
  for (const argv of cases) {
    const res = await cli(argv, io);
    assert.equal(res.code, 2, argv.join(' '));
    assert.match(res.err, /^usage:/, argv.join(' '));
    assert.equal(res.out, '');
  }
  assert.equal((await cli(['tenant', 'list'], { ...io, dataDir: undefined })).code, 2);
  assert.equal((await cli(['tenant', 'list'], { ...io, masterKeys: {} })).code, 2);
  assert.equal(fs.existsSync(dataDir), false);
});

test('cli: local tenant and token commands print text or JSON', OPT, async t => {
  const { io } = cliEnv(t);
  assert.deepEqual(await cli(['tenant', 'list'], io), { code: 0, out: 'no tenants\n', err: '' });
  assert.deepEqual(await cli(['tenant', 'create', 'acme', '--name', 'Acme', '--max-leases', '3'], io), { code: 0, out: 'tenant acme created\n', err: '' });
  const json = await cli(['--json', 'tenant', 'create', 'beta', '--name', 'Beta'], io);
  assert.equal(json.code, 0);
  assertFields(JSON.parse(json.out), { tenantId: 'beta', name: 'Beta', maxConcurrentLeases: 4 });
  assert.ok(json.out.endsWith('\n'));
  await cli(['tenant', 'create', 'gamma', '--name', 'First', '--name', 'Last'], io);
  assert.equal((await cli(['tenant', 'list'], io)).out, 'acme\tAcme\t3\nbeta\tBeta\t4\ngamma\tLast\t4\n');
  const dup = await cli(['tenant', 'create', 'acme', '--name', 'X'], io);
  assert.equal(dup.code, 1);
  assert.match(dup.err, /^error: TENANT_EXISTS: /);
  assert.equal(dup.out, '');
  const token = await cli(['token', 'issue', '--sub', 'ann', '--tenant', 'acme', '--role', 'owner', '--ttl', '600'], io);
  assert.equal(token.code, 0);
  const text = token.out.trim();
  assert.equal(token.out, `${text}\n`);
  const payload = JSON.parse(Buffer.from(text.split('.')[1], 'base64url').toString());
  assertFields(payload, { sub: 'ann', tid: 'acme', role: 'owner' });
  assert.equal(payload.exp - payload.iat, 600);
  const root = JSON.parse((await cli(['token', 'issue', '--sub', 'root', '--tenant', '*', '--role', 'sysadmin', '--json'], io)).out);
  assertFields(root, { tenantId: '*', role: 'sysadmin', jti: 'tok-000002' });
});

test('cli: token-guarded billing commands check auth, permissions and print results', OPT, async t => {
  const { io } = cliEnv(t);
  await cli(['tenant', 'create', 'acme', '--name', 'Acme'], io);
  const owner = (await cli(['token', 'issue', '--sub', 'ann', '--tenant', 'acme', '--role', 'owner'], io)).out.trim();
  const viewerJson = JSON.parse((await cli(['token', 'issue', '--sub', 'vic', '--tenant', 'acme', '--role', 'viewer', '--json'], io)).out);
  const noToken = await cli(['billing', 'balance'], io);
  assert.equal(noToken.code, 1);
  assert.match(noToken.err, /^error: UNAUTHORIZED: /);
  assert.match((await cli(['billing', 'balance', '--token', 'garbage'], io)).err, /^error: TOKEN_MALFORMED: /);
  const forbidden = await cli(['billing', 'topup', '5000', '--token', viewerJson.token], io);
  assert.equal(forbidden.code, 1);
  assert.match(forbidden.err, /^error: FORBIDDEN: /);
  assert.equal(forbidden.out, '');
  assert.deepEqual(await cli(['billing', 'topup', '5000', '--memo', 'hi', '--token', owner], io), { code: 0, out: 'tx-000001 topup 5000\n', err: '' });
  assert.equal((await cli(['--token', owner, 'billing', 'balance'], io)).out, 'available 5000 held 0\n');
  assert.equal((await cli(['billing', 'ledger', '--token', owner], io)).out, 'tx-000001\tTOPUP\t5000\n');
  assert.equal((await cli(['billing', 'reverse', 'tx-000001', '--token', owner], io)).out, 'tx-000002 reverses tx-000001\n');
  assert.deepEqual(JSON.parse((await cli(['billing', 'balance', '--json', '--token', owner], io)).out), { tenantId: 'acme', availableMicros: 0, heldMicros: 0 });
  assert.equal((await cli(['token', 'revoke', viewerJson.jti, '--token', owner], io)).out, `revoked ${viewerJson.jti}\n`);
  assert.match((await cli(['billing', 'balance', '--token', viewerJson.token], io)).err, /^error: TOKEN_REVOKED: /);
});

test('cli: workflow, run, storage and audit commands work end to end', OPT, async t => {
  const { root, dataDir, io } = cliEnv(t);
  await cli(['tenant', 'create', 'acme', '--name', 'Acme'], io);
  const owner = (await cli(['token', 'issue', '--sub', 'ann', '--tenant', 'acme', '--role', 'owner'], io)).out.trim();
  const file = path.join(root, 'wf.json');
  fs.writeFileSync(file, JSON.stringify({ workflowId: 'wf', nodes: [{ id: 'a', handler: 'job', params: { n: '$input.n' } }, { id: 'b', handler: 'job', deps: ['a'] }] }));
  const run = argv => cli([...argv, '--token', owner], io);
  assert.deepEqual(await run(['workflow', 'create', '--file', file]), { code: 0, out: 'workflow wf created (2 nodes)\n', err: '' });
  assert.equal((await run(['workflow', 'list'])).out, 'wf\t2\n');
  assert.equal((await run(['run', 'submit', 'wf', '--input', '{"n":1}'])).out, 'run-000001 RUNNING\n');
  assert.equal((await run(['run', 'show', 'run-000001'])).out, 'run-000001 wf RUNNING cost=0\n  a\tREADY\tattempts=0\n  b\tWAITING\tattempts=0\n');
  assert.equal((await run(['run', 'list'])).out, 'run-000001\twf\tRUNNING\n');
  assert.equal((await run(['run', 'cancel', 'run-000001', '--reason', 'stop'])).out, 'run-000001 CANCELLED\n');
  assert.equal(JSON.parse((await run(['run', 'list', '--status', 'CANCELLED', '--json'])).out).items.length, 1);
  const missing = await run(['run', 'show', 'run-000099']);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /^error: NOT_FOUND: /);
  const compact = await cli(['storage', 'compact'], io);
  assert.equal(compact.code, 0);
  assert.match(compact.out, /^compacted at lsn \d+\n$/);
  assert.deepEqual(fs.readdirSync(dataDir).sort(), ['snapshot.json', 'wal.log']);
  assert.deepEqual(await cli(['audit', 'verify'], io), { code: 0, out: 'integrity ok\n', err: '' });
});

test('cli: audit verify exits 1 listing issues, and a corrupt log is a business error', OPT, async t => {
  const { root, dataDir, io } = cliEnv(t);
  fs.mkdirSync(dataDir, { recursive: true });
  const state = createInitialState();
  state.billing.accounts['SYS:CLEARING'] = { debit: 5, credit: 0 };
  writeSnapshot(dataDir, { lastLsn: 0, state }, { fsync: false });
  const res = await cli(['audit', 'verify'], io);
  assert.equal(res.code, 1);
  const lines = res.out.split('\n').filter(Boolean);
  assert.equal(lines.length, 2);
  assert.ok(lines.every(l => l.startsWith('LEDGER_UNBALANCED\t')));
  const json = await cli(['audit', 'verify', '--json'], io);
  assert.equal(json.code, 1);
  assertFields(JSON.parse(json.out), { ok: false });
  const broken = { ...io, dataDir: path.join(root, 'broken') };
  await cli(['tenant', 'create', 'acme', '--name', 'Acme'], broken);
  await cli(['tenant', 'create', 'beta', '--name', 'Beta'], broken);
  const wal = walBytes(broken.dataDir);
  wal[30] ^= 0xFF;
  fs.writeFileSync(walPath(broken.dataDir), wal);
  const corrupt = await cli(['tenant', 'list'], broken);
  assert.equal(corrupt.code, 1);
  assert.match(corrupt.err, /^error: WAL_CORRUPT: /);
  assert.equal(corrupt.out, '');
});

test('e2e: a torn write after power loss is repaired and every layer resumes consistently', OPT, async t => {
  const { dataDir, onClose } = tempRoot(t);
  const clock = createManualClock(T0);
  const open = (defaults = {}) => createChronoMeshApp({ dataDir, masterKeys: KEYS, activeKid: 'k1', clock, timers: clock, defaults: { fsync: false, ...defaults } });
  const app = await open();
  onClose(() => app.close());
  await app.ledger.createTenant({ tenantId: 'acme', name: 'Acme' });
  await app.ledger.topUp({ tenantId: 'acme', amountMicros: 100_000 });
  const viewer = await app.tokens.issue({ sub: 'vic', tenantId: 'acme', role: 'viewer' });
  await app.tokens.revoke({ jti: viewer.jti });
  await app.scheduler.createWorkflow('acme', { workflowId: 'wf', nodes: [job('a', PRICED), job('b', { ...PRICED, deps: ['a'], maxRetries: 1, backoffBaseMs: 1000 })] });
  const run = await app.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' });
  const a = await app.workerClient('acme').claim({ workerId: 'w-1' });
  clock.advance(500);
  await app.workerClient('acme').complete({ leaseId: a.lease.leaseId, workerId: 'w-1', epoch: a.lease.epoch, output: { v: 1 } });
  const b = await app.leases.claim({ tenantId: 'acme', workerId: 'w-1', leaseTtlMs: 1000 });
  const state = app.engine.getState();
  const lastLsn = app.engine.getLastLsn();
  const intact = walBytes(dataDir);
  await app.close();
  fs.appendFileSync(walPath(dataDir), jsonFrame(lastLsn + 1, 'billing.topup', clock.now(), { tenantId: 'acme', amountMicros: 1 }).subarray(0, 40));
  await assert.rejects(open({ repairTail: false }), isErr(CorruptionError, 'WAL_TORN_TAIL'));
  assert.equal(fs.statSync(walPath(dataDir)).size, intact.length + 40);
  const app2 = await open();
  onClose(() => app2.close());
  assert.deepEqual(walBytes(dataDir), intact);
  assert.deepEqual(app2.engine.getState(), state);
  assert.equal(app2.engine.getLastLsn(), lastLsn);
  assert.equal(app2.verify().ok, true);
  assert.throws(() => app2.authenticate(viewer.token), isErr(AuthenticationError, 'TOKEN_REVOKED'));
  assert.equal((await app2.ledger.topUp({ tenantId: 'acme', amountMicros: 1 })).txId, formatSeqId('tx', state.counters.tx + 1));
  clock.advance(1000);
  assert.deepEqual(await app2.leases.reclaimExpired(), [b.lease.leaseId]);
  clock.advance(1000);
  const b2 = await app2.leases.claim({ tenantId: 'acme', workerId: 'w-2' });
  assertFields(b2.lease, { nodeId: 'b', epoch: 2, attempt: 2, leaseId: formatSeqId('lse', state.counters.lse + 1) });
  await app2.leases.complete({ tenantId: 'acme', leaseId: b2.lease.leaseId, workerId: 'w-2', epoch: 2 });
  assert.equal(app2.scheduler.getRun('acme', run.runId).status, 'SUCCEEDED');
  const report = app2.verify();
  assertFields(report, { ok: true, checkedAt: clock.now() });
  const ids = app2.events.list().map(e => e.eventId);
  assert.deepEqual(ids, ids.map((_, i) => i + 1));
});

test('e2e: compaction, a stale temp file and a restart keep SSE resumable and the audit clean', OPT, async t => {
  const { dataDir, onClose } = tempRoot(t);
  const clock = createManualClock(T0);
  const open = () => createChronoMeshApp({ dataDir, masterKeys: KEYS, activeKid: 'k1', clock, timers: clock, defaults: { fsync: false } });
  const app = await open();
  onClose(() => app.close());
  await app.ledger.createTenant({ tenantId: 'acme', name: 'Acme' });
  await app.ledger.createTenant({ tenantId: 'beta', name: 'Beta' });
  await app.ledger.topUp({ tenantId: 'acme', amountMicros: 1_000 });
  await app.ledger.topUp({ tenantId: 'beta', amountMicros: 5 });
  const owner = await app.tokens.issue({ sub: 'ann', tenantId: 'acme', role: 'owner' });
  await app.compact();
  await app.ledger.topUp({ tenantId: 'acme', amountMicros: 2_000 });
  await app.scheduler.createWorkflow('acme', { workflowId: 'wf', nodes: [job('a')] });
  await app.scheduler.submitRun({ tenantId: 'acme', workflowId: 'wf' });
  const acmeEvents = app.events.list({ tenantId: 'acme' });
  const k = acmeEvents[1].eventId;
  const lastBefore = app.events.lastEventId();
  const state = app.engine.getState();
  await app.close();
  fs.writeFileSync(path.join(dataDir, 'snapshot.json.tmp-4242-1'), 'partial');
  const app2 = await open();
  onClose(() => app2.close());
  assert.deepEqual(fs.readdirSync(dataDir).sort(), ['snapshot.json', 'wal.log']);
  assert.deepEqual(app2.engine.getState(), state);
  const server = createHttpServer(app2);
  const { url } = await server.listen(0, '127.0.0.1');
  let closed = false;
  onClose(async () => { if (!closed) await server.close(); });
  const client = await sse(url, '/v1/events/stream', { authorization: `Bearer ${owner.token}`, 'last-event-id': String(k) });
  const expected = acmeEvents.filter(e => e.eventId > k);
  await client.waitFor(c => c.events().length >= expected.length);
  assert.deepEqual(client.events().map(e => e.data), expected);
  await app2.ledger.topUp({ tenantId: 'acme', amountMicros: 3 });
  await client.waitFor(c => c.events().some(e => e.id === lastBefore + 1));
  assert.deepEqual(client.events().map(e => e.id), [...expected.map(e => e.eventId), lastBefore + 1]);
  client.close();
  closed = true;
  await server.close();
  await app2.close();
  const io = { dataDir, masterKeys: KEYS, activeKid: 'k1', clock };
  assert.deepEqual(await cli(['audit', 'verify'], io), { code: 0, out: 'integrity ok\n', err: '' });
  assert.equal(typeof JSON.parse((await cli(['storage', 'compact', '--json'], io)).out).lastLsn, 'number');
});
