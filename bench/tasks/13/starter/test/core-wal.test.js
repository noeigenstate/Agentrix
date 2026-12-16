import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { crc32, crc32Hex } from '../src/core/crc32.js';
import { createMutex } from '../src/core/mutex.js';
import { formatSeqId, validateTenantId } from '../src/core/validators.js';
import { encodeFrame, decodeFrame } from '../src/storage/walCodec.js';
import { createWalEngine } from '../src/storage/walEngine.js';

function tempDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chronomesh-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return path.join(root, 'data');
}

test('crc32 and ids follow the contract', () => {
  assert.equal(crc32('123456789'), 0xCBF43926);
  assert.equal(crc32Hex(''), '00000000');
  assert.equal(formatSeqId('run', 7), 'run-000007');
  assert.equal(validateTenantId('  acme '), 'acme');
});

test('the mutex runs tasks one at a time in call order', async () => {
  const mutex = createMutex();
  const order = [];
  await Promise.all([3, 1, 2].map(n => mutex.runExclusive(async () => {
    await new Promise(resolve => setImmediate(resolve));
    order.push(n);
  })));
  assert.deepEqual(order, [3, 1, 2]);
});

test('a WAL frame round-trips', () => {
  const frame = { lsn: 1, op: 'demo.put', at: 5, data: { a: 1 } };
  const buf = encodeFrame(frame);
  assert.equal(buf.subarray(0, 4).toString('latin1'), 'CMWL');
  assert.deepEqual(decodeFrame(buf), { status: 'ok', frame, bytes: buf.length });
});

test('the engine replays committed frames after reopening', async t => {
  const dataDir = tempDir(t);
  const make = () => {
    const engine = createWalEngine({ dataDir, fsync: false, initialState: () => ({ items: [] }) });
    engine.register('demo.put', (draft, data) => draft.items.push(data.v));
    return engine;
  };
  const first = make();
  await first.open();
  assert.equal((await first.commit('demo.put', { v: 'x' })).lsn, 1);
  await first.close();
  const second = make();
  assert.equal((await second.open()).lastLsn, 1);
  assert.deepEqual(second.getState(), { items: ['x'] });
  await second.close();
  assert.deepEqual(fs.readdirSync(dataDir), ['wal.log']);
});
