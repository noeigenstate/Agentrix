import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDepotApp } from '../src/app.js';

function makeApp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depotflow-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = createDepotApp({ dataDir: path.join(root, 'data'), now: () => new Date('2026-04-01T09:00:00.000Z') });
  app.catalog.createSku({ sku: 'PEN-1', name: 'Pen', unitVolume: 3, reorderPoint: 10, targetStock: 15, orderMultiple: 4 });
  app.catalog.createWarehouse({ warehouseId: 'EAST', name: 'East' });
  app.catalog.createBin({ warehouseId: 'EAST', binCode: 'R-01', zone: 'R', maxVolume: 60 });
  app.inbound.receive({ warehouseId: 'EAST', sku: 'PEN-1', lotCode: 'P1', expiresAt: '2026-04-20', allocations: [{ binCode: 'R-01', qty: 8 }] });
  return app;
}

test('an order is allocated, packed into boxes and shipped', t => {
  const app = makeApp(t);
  const order = app.orders.createOrder({ warehouseId: 'EAST', customerId: 'SHOP', lines: [{ sku: 'PEN-1', qty: 5 }] });
  const { order: allocated, pickList } = app.fulfillment.allocateOrder(order.id);
  assert.equal(allocated.status, 'allocated');
  const picked = pickList.map(item => ({ sku: item.sku, lotCode: item.lotCode, binCode: item.binCode, qty: item.qty }));
  const { parcels } = app.fulfillment.pickAndPack(order.id, picked, { maxBoxVolume: 9 });
  assert.deepEqual(parcels.map(parcel => parcel.volume), [9, 6]);
  assert.equal(app.fulfillment.shipOrder(order.id, { carrier: 'UPS', trackingNo: 'Z1' }).status, 'shipped');
});

test('analytics report expiring lots and replenishment', t => {
  const app = makeApp(t);
  assert.deepEqual(app.analytics.getExpiringSoonReport('EAST', { withinDays: 30 }).map(item => item.daysLeft), [19]);
  const [plan] = app.analytics.planReplenishment('EAST');
  assert.deepEqual([plan.sku, plan.netQty, plan.suggestedQty], ['PEN-1', 8, 8]);
});
