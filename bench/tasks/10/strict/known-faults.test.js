import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DepotError } from '../src/core/errors.js';
import { cli, diskState, lotOf, order, picks, receive, seeded } from './fixture.js';

// Faults that finished projects have had; acceptance.test.js imports this file, so they count.

// 库存概念: a lot is one (仓库, 库位, SKU, 批号), and 6 lets an order hold stock of a warehouse that is not its own. Packing such
// an order may be refused or may take each unit from the lot that holds it; no lot may give more than it has.
test('[库存概念, 6, 11] picks with the same bin and lot code in two warehouses never take a lot below zero', t => {
  const s = seeded(t);
  const [near, far] = ['WH1', 'WH2'].map(warehouseId => receive(s, warehouseId, 'A-01', 'BOLT-10', 'B-1', 5).id);
  const id = order(s, { 'BOLT-10': 10 });
  s.allocation.reserveForOrder({ orderId: id, warehouseId: 'WH2', lines: [{ sku: 'BOLT-10', qty: 5 }] });
  const { order: allocated, pickList } = s.fulfillment.allocateOrder(id);
  assert.equal(allocated.status, 'allocated');
  const before = diskState(s.dir);
  let refusal = null;
  try { s.fulfillment.pickAndPack(id, picks(pickList), { maxBoxVolume: 100 }); } catch (error) { refusal = error; }
  if (refusal) {
    assert.ok(refusal instanceof DepotError, `got ${refusal.name}: ${refusal.message}`);
    assert.deepEqual(diskState(s.dir), before);
  } else assert.deepEqual([near, far].map(lot => lotOf(s, lot).qty), [0, 0]);
  assert.deepEqual(s.ops.verifyIntegrity().issues, []);
});

// 磁盘格式: the eleven files of the data folder are the program's own, each in its own format; a snapshot is none of them.
test('[磁盘格式, 15] export refuses to write its snapshot over a file the program keeps its data in', async t => {
  const s = seeded(t);
  receive(s, 'WH1', 'A-01', 'BOLT-10', 'B-1', 5);
  s.store.nextId('CNT');
  for (const name of ['reservations', 'orders', 'transfers', 'returns', 'counts']) s.store.writeCollection(name, []);
  const before = diskState(s.dir), names = Object.keys(before);
  assert.equal(names.length, 11);
  const roundabout = [s.dir, '..', path.basename(s.dir), 'lots.json'].join('/');
  for (const file of [...names.map(name => path.join(s.dir, name)), roundabout]) {
    const { code, out, err } = await cli(s.dir, s.now, 'export', file);
    assert.deepEqual(diskState(s.dir), before, file);
    assert.notEqual(code, 0, file);
    assert.deepEqual([out, /^error: [^\r\n]+\n$/.test(err)], ['', true], file);
  }
  const outside = path.join(path.dirname(s.dir), 'lots.json');
  assert.equal((await cli(s.dir, s.now, 'export', outside)).code, 0);
  assert.equal(JSON.parse(fs.readFileSync(outside, 'utf8')).schemaVersion, 2);
});
