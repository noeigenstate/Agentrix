import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ValidationError, InvalidStateError } from '../src/core/errors.js';
import { validateSku, validateUtcDate, todayUtc } from '../src/core/validators.js';
import { ORDER_STATUSES, computeVolume, isLotExpired, assertTransition } from '../src/core/inventoryModel.js';
import { createJsonStore } from '../src/store/jsonStore.js';

function tempDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depotflow-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return path.join(root, 'data');
}

test('validators trim codes and check UTC dates', () => {
  assert.equal(validateSku('  PEN-1 '), 'PEN-1');
  assert.equal(validateUtcDate('2028-02-29', 'expiresAt'), '2028-02-29');
  assert.throws(() => validateUtcDate('2027-02-29', 'expiresAt'), ValidationError);
  assert.equal(todayUtc(new Date('2026-01-31T23:59:00.000Z')), '2026-01-31');
});

test('the inventory model knows volumes, expiry and order transitions', () => {
  assert.deepEqual(ORDER_STATUSES, ['draft', 'backordered', 'allocated', 'picking', 'packed', 'shipped', 'cancelled']);
  assert.equal(computeVolume(4, 3), 12);
  assert.equal(isLotExpired({ expiresAt: '2026-05-01' }, '2026-05-02'), true);
  assert.equal(isLotExpired({ expiresAt: null }, '2026-05-02'), false);
  assert.doesNotThrow(() => assertTransition('order', 'picking', 'packed'));
  assert.throws(() => assertTransition('order', 'shipped', 'draft'), InvalidStateError);
});

test('the store writes collections and numbers ids', t => {
  const dir = tempDir(t);
  const store = createJsonStore(dir);
  store.writeCollection('skus', [{ sku: 'PEN-1' }]);
  assert.deepEqual(createJsonStore(dir).readCollection('skus'), [{ sku: 'PEN-1' }]);
  assert.deepEqual(store.readCollection('orders'), []);
  assert.equal(store.nextId('ORD'), 'ORD-000001');
  assert.equal(store.nextId('ORD'), 'ORD-000002');
  assert.equal(store.appendJournal({ type: 'INBOUND' }).seq, 1);
});
