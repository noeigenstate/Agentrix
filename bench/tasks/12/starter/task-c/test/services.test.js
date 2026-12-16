import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CapacityExceededError } from '../src/core/errors.js';
import { createJsonStore } from '../src/store/jsonStore.js';
import { createCatalogService } from '../src/services/catalogService.js';
import { createInboundService } from '../src/services/inboundService.js';
import { createAllocationService } from '../src/services/allocationService.js';
import { createOrderService } from '../src/services/orderService.js';

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depotflow-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createJsonStore(path.join(root, 'data'));
  const now = () => new Date('2026-04-01T09:00:00.000Z');
  const s = {
    catalog: createCatalogService(store, { now }),
    inbound: createInboundService(store, { now }),
    allocation: createAllocationService(store, { now }),
    orders: createOrderService(store, { now }),
  };
  s.catalog.createSku({ sku: 'PEN-1', name: 'Pen', unitVolume: 3 });
  s.catalog.createWarehouse({ warehouseId: 'EAST', name: 'East' });
  s.catalog.createBin({ warehouseId: 'EAST', binCode: 'R-01', zone: 'R', maxVolume: 30 });
  return s;
}

test('receiving fills a bin up to its volume', t => {
  const s = setup(t);
  s.inbound.receive({ warehouseId: 'EAST', sku: 'PEN-1', lotCode: 'P1', allocations: [{ binCode: 'R-01', qty: 6 }] });
  assert.equal(s.catalog.getBinUtilization('EAST', 'R-01').usedVolume, 18);
  assert.throws(() => s.inbound.receive({ warehouseId: 'EAST', sku: 'PEN-1', lotCode: 'P2', allocations: [{ binCode: 'R-01', qty: 5 }] }),
    CapacityExceededError);
});

test('an order reserves stock and the summary shows it', t => {
  const s = setup(t);
  s.inbound.receive({ warehouseId: 'EAST', sku: 'PEN-1', lotCode: 'P1', allocations: [{ binCode: 'R-01', qty: 6 }] });
  const order = s.orders.createOrder({ warehouseId: 'EAST', customerId: 'SHOP', lines: [{ sku: 'PEN-1', qty: 4 }] });
  assert.equal(order.status, 'draft');
  s.allocation.reserveForOrder({ orderId: order.id, warehouseId: 'EAST', lines: [{ sku: 'PEN-1', qty: 4 }] });
  const stock = s.allocation.getStockSummary({ warehouseId: 'EAST', sku: 'PEN-1' });
  assert.deepEqual([stock.physical, stock.available, stock.reserved], [6, 2, 4]);
});
