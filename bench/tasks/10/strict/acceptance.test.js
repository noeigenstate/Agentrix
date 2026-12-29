import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CapacityExceededError, ConflictError, InsufficientStockError, InvalidStateError, NotFoundError, ValidationError,
} from '../src/core/errors.js';
import {
  START, appOn, cli, diskState, lotOf, makeClock, order, picks, readJson, receive, refuses, seeded, ship, stock, survivesEveryFailure, tempDir, writeJson,
} from './fixture.js';
import './known-faults.test.js';

// Stricter acceptance for depotflow. Every test names the part of prompt.md it is taken from.

// ---- Atomicity on a failing disk -------------------------------------------------------------------------------------

test('[原子性, 2] when the final rename of writeCollection fails the old file stays and no temporary file is left', t => {
  survivesEveryFailure(t, seeded(t), 'writeCollection', app => app.store.writeCollection('skus', []), ['rename']);
});

test('[原子性, 2] a disk that fills up half-way through a write leaves no partial or temporary file', t => {
  const base = seeded(t);
  survivesEveryFailure(t, base, 'writeCollection', app => app.store.writeCollection('skus', []), ['write']);
  survivesEveryFailure(t, base, 'nextId', app => app.store.nextId('LOT'), ['write']);
});

// 开头: the program has to run on Windows, where a scanner or reader that has a file open makes one rename over it fail.
for (const renameCode of ['EPERM', 'EBUSY']) {
  test(`[开头, 2, 原子性] a data file held for a moment (${renameCode}) neither loses a save nor leaves it half done`, t => {
    const base = seeded(t);
    receive(base, 'WH1', 'A-01', 'BOLT-10', 'B-1', 5);
    const packed = order(base, { 'BOLT-10': 4 }), { pickList } = base.fulfillment.allocateOrder(packed);
    const snapshot = seeded(t).ops.exportSnapshot();
    const operations = {
      receive: app => receive(app, 'WH1', 'A-02', 'NUT-5', 'N-1', 4),
      pickAndPack: app => app.fulfillment.pickAndPack(packed, picks(pickList), { maxBoxVolume: 50 }),
      importSnapshot: app => app.ops.importSnapshot(snapshot),
      writeCollection: app => app.store.writeCollection('skus', []),
    };
    for (const [name, run] of Object.entries(operations)) survivesEveryFailure(t, base, name, run, ['rename'], { renameCode, mustRecover: true });
  });
}

// ---- Shared rules ----------------------------------------------------------------------------------------------------

test('[错误类] a badly formed argument is reported before a missing record, whatever order the arguments come in', t => {
  const s = seeded(t), bad = { sku: 'bolt', lotCode: 'B-1', binCode: 'A-01', qty: 1 };
  const cases = {
    getStockSummary: () => s.allocation.getStockSummary({ warehouseId: 'WH9', sku: 'bolt' }),
    receive: () => s.inbound.receive({ warehouseId: 'WH9', sku: 'bolt', lotCode: 'B-1', allocations: [{ binCode: 'A-01', qty: 1 }] }),
    createBin: () => s.catalog.createBin({ warehouseId: 'WH9', binCode: 'A-03', zone: 'A', maxVolume: 1.5 }),
    createOrder: () => s.orders.createOrder({ warehouseId: 'WH9', customerId: 'ACME', lines: [{ sku: 'BOLT-10', qty: '1' }] }),
    updateDraftLines: () => s.orders.updateDraftLines('ORD-000009', [{ sku: 'BOLT-10', qty: 0 }]),
    reserveForOrder: () => s.allocation.reserveForOrder({ orderId: 'ORD-000009', warehouseId: 'wh1', lines: [{ sku: 'BOLT-10', qty: 1 }] }),
    scrapLot: () => s.inbound.scrapLot('LOT-000009', { reason: ' ' }),
    pickAndPack: () => s.fulfillment.pickAndPack('ORD-000009', [bad], { maxBoxVolume: 10 }),
    getExpiringSoonReport: () => s.analytics.getExpiringSoonReport('WH9', { withinDays: -1 }),
  };
  for (const [name, run] of Object.entries(cases)) refuses(s.dir, run, ValidationError, name);
  refuses(s.dir, () => s.allocation.getStockSummary({ warehouseId: 'WH9', sku: 'BOLT-10' }), NotFoundError);
});

test('[时间] stock changes from available to expired at UTC midnight with no sweep, and no operation treats it as good any more', t => {
  const s = seeded(t);
  const lot = receive(s, 'WH1', 'A-01', 'BOLT-10', 'B-1', 10, '2025-03-10');
  const transfer = s.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2', lines: [{ sku: 'BOLT-10', lotCode: 'B-1', fromBinCode: 'A-01', qty: 1 }] });
  const id = order(s, { 'BOLT-10': 4 });
  const { pickList } = s.fulfillment.allocateOrder(id, { ttlMinutes: 9999 });
  s.now.set('2025-03-10T23:59:59.999Z');
  assert.deepEqual(stock(s, 'WH1', 'BOLT-10'), [10, 6, 4, 0, 0]);
  s.now.set('2025-03-11T00:00:00.000Z');
  assert.deepEqual(stock(s, 'WH1', 'BOLT-10'), [10, 0, 0, 0, 10]);
  assert.equal(lotOf(s, lot.id).status, 'active');
  refuses(s.dir, () => s.transfers.dispatchTransfer(transfer.id), InvalidStateError, 'dispatch');
  refuses(s.dir, () => s.fulfillment.pickAndPack(id, picks(pickList), { maxBoxVolume: 50 }), InvalidStateError, 'pack');
  refuses(s.dir, () => receive(s, 'WH1', 'A-01', 'BOLT-10', 'B-1', 1, '2025-03-10'), ValidationError, 'receive');
  refuses(s.dir, () => s.allocation.reserveForOrder({ orderId: id, warehouseId: 'WH1', lines: [{ sku: 'BOLT-10', qty: 1 }] }), InsufficientStockError, 'reserve');
});

test('[库存概念] a reservation past its time still holds its stock until it is marked expired', t => {
  const s = seeded(t), lot = receive(s, 'WH1', 'A-01', 'BOLT-10', 'B-1', 10);
  s.fulfillment.allocateOrder(order(s, { 'BOLT-10': 8 }), { ttlMinutes: 1 });
  const transfer = s.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2', lines: [{ sku: 'BOLT-10', lotCode: 'B-1', fromBinCode: 'A-01', qty: 3 }] });
  const sheet = s.stocktake.openCountSheet({ warehouseId: 'WH1', binCodes: ['A-01'] });
  s.stocktake.recordCounts(sheet.id, [{ binCode: 'A-01', sku: 'BOLT-10', lotCode: 'B-1', countedQty: 7 }]);
  s.now.set('2025-03-10T09:00:00.000Z');
  assert.deepEqual(stock(s, 'WH1', 'BOLT-10'), [10, 2, 8, 0, 0]);
  refuses(s.dir, () => s.transfers.dispatchTransfer(transfer.id), InsufficientStockError, 'dispatch');
  refuses(s.dir, () => s.inbound.scrapLot(lot.id, { qty: 3, reason: 'wet' }), InsufficientStockError, 'scrap');
  refuses(s.dir, () => s.stocktake.postCountSheet(sheet.id), InsufficientStockError, 'count');
  assert.equal(s.allocation.expireStaleReservations().expiredCount, 1);
  assert.equal(s.transfers.dispatchTransfer(transfer.id).status, 'in_transit');
});

test('[库存概念, 5] a lot emptied to zero keeps its record: other expiry dates conflict, new stock joins the same record', t => {
  const s = seeded(t), lot = receive(s, 'WH1', 'A-01', 'BOLT-10', 'B-1', 5, '2025-06-01');
  s.inbound.scrapLot(lot.id, { reason: 'wet' });
  s.now.set('2025-03-12T00:00:00.000Z');
  refuses(s.dir, () => receive(s, 'WH2', 'A-01', 'BOLT-10', 'B-1', 5, '2025-06-02'), ConflictError, 'other warehouse');
  refuses(s.dir, () => receive(s, 'WH1', 'A-02', 'BOLT-10', 'B-1', 5), ConflictError, 'no expiry');
  const again = receive(s, 'WH1', 'A-01', 'BOLT-10', 'B-1', 7, '2025-06-01');
  assert.deepEqual([again.id, again.qty, again.receivedAt], [lot.id, 7, START]);
  assert.equal(receive(s, 'WH2', 'A-01', 'BOLT-10', 'B-1', 1, '2025-06-01').id, 'LOT-000002');
});

test('[2, 编号] two apps on one folder see each other between every step and never repeat an id or a journal number', t => {
  const one = seeded(t), two = appOn(one.dir, one.now);
  const lot = receive(one, 'WH1', 'A-01', 'BOLT-10', 'B-1', 10);
  const [a, b] = [order(two, { 'BOLT-10': 6 }), order(one, { 'BOLT-10': 6 })];
  assert.equal(two.fulfillment.allocateOrder(a).order.status, 'allocated');
  assert.equal(one.fulfillment.allocateOrder(b).order.status, 'backordered');
  refuses(one.dir, () => one.inbound.scrapLot(lot.id, { reason: 'wet' }), InsufficientStockError);
  receive(two, 'WH1', 'A-02', 'BOLT-10', 'B-2', 10);
  assert.deepEqual(one.fulfillment.allocateOrder(b).pickList.map(item => [item.lotCode, item.qty]), [['B-1', 4], ['B-2', 2]]);
  two.fulfillment.cancelOrder(a);
  assert.deepEqual(stock(one, 'WH1', 'BOLT-10'), [20, 14, 6, 0, 0]);
  assert.deepEqual([a, b], ['ORD-000001', 'ORD-000002']);
  assert.deepEqual(one.store.readCollection('reservations').map(item => item.id), ['RES-000001', 'RES-000002', 'RES-000003']);
  assert.deepEqual(one.analytics.listMovements().items.map(item => item.seq), [1, 2]);
});

// ---- Reservations and orders -----------------------------------------------------------------------------------------

test('[6, 原子性] reserveForOrder that throws does not even expire the timed-out reservations it met', t => {
  const s = seeded(t);
  receive(s, 'WH1', 'A-01', 'BOLT-10', 'B-1', 10);
  const id = order(s, { 'BOLT-10': 20 }), lines = [{ sku: 'BOLT-10', qty: 6 }];
  s.allocation.reserveForOrder({ orderId: id, warehouseId: 'WH1', lines, ttlMinutes: 30 });
  s.now.set('2025-03-10T08:30:00.000Z');
  refuses(s.dir, () => s.allocation.reserveForOrder({ orderId: id, warehouseId: 'WH1', lines: [{ sku: 'BOLT-10', qty: 11 }] }), InsufficientStockError);
  const { reservations, shortages } = s.allocation.reserveForOrder({ orderId: id, warehouseId: 'WH1', lines: [{ sku: 'BOLT-10', qty: 11 }], allowPartial: true });
  assert.deepEqual([reservations.map(item => item.qty), shortages], [[10], [{ sku: 'BOLT-10', qty: 1 }]]);
  assert.deepEqual(s.store.readCollection('reservations').map(item => item.status), ['expired', 'active']);
});

test('[11] an all_or_nothing top-up that stays short keeps the earlier reservations, adds none and still expires timed-out ones', t => {
  const s = seeded(t);
  receive(s, 'WH1', 'A-01', 'BOLT-10', 'B-1', 10);
  receive(s, 'WH1', 'A-02', 'NUT-5', 'N-1', 5);
  const other = order(s, { 'NUT-5': 3 }), id = order(s, { 'BOLT-10': 12, 'NUT-5': 4 });
  s.fulfillment.allocateOrder(other, { ttlMinutes: 30 });
  assert.deepEqual(s.fulfillment.allocateOrder(id, { mode: 'partial', ttlMinutes: 600 }).shortages, [{ sku: 'BOLT-10', qty: 2 }, { sku: 'NUT-5', qty: 2 }]);
  s.now.set('2025-03-10T08:30:00.000Z');
  const { order: saved, pickList, shortages } = s.fulfillment.allocateOrder(id);
  assert.deepEqual([saved.status, saved.lines.map(line => line.allocatedQty), pickList.length], ['backordered', [10, 2], 2]);
  assert.deepEqual(shortages, [{ sku: 'BOLT-10', qty: 2 }, { sku: 'NUT-5', qty: 2 }]);
  assert.deepEqual(saved.statusHistory.map(item => item.status), ['draft', 'backordered']);
  assert.deepEqual(s.store.readCollection('reservations').map(item => item.status), ['expired', 'active', 'active']);
});

test('[11] pickAndPack accepts reservations until one millisecond before they run out and refuses them at that instant', t => {
  const s = seeded(t);
  receive(s, 'WH1', 'A-01', 'BOLT-10', 'B-1', 10);
  const [first, second] = [order(s, { 'BOLT-10': 2 }), order(s, { 'BOLT-10': 2 })];
  const lists = [first, second].map(id => picks(s.fulfillment.allocateOrder(id, { ttlMinutes: 10 }).pickList));
  s.now.set('2025-03-10T08:09:59.999Z');
  assert.equal(s.fulfillment.pickAndPack(first, lists[0], { maxBoxVolume: 4 }).order.status, 'packed');
  s.now.set('2025-03-10T08:10:00.000Z');
  refuses(s.dir, () => s.fulfillment.pickAndPack(second, lists[1], { maxBoxVolume: 4 }), InvalidStateError);
  const cancelled = s.fulfillment.cancelOrder(second);
  assert.deepEqual([cancelled.status, cancelled.lines[0].allocatedQty, cancelled.shortages], ['cancelled', 0, [{ sku: 'BOLT-10', qty: 2 }]]);
});

test('[11] one lot in two bins stays two picks and two movements but one entry per box, for tens of thousands of units', t => {
  const s = seeded(t);
  for (const binCode of ['H-01', 'H-02']) s.catalog.createBin({ warehouseId: 'WH1', binCode, zone: 'H', maxVolume: 1_000_000 });
  s.inbound.receive({ warehouseId: 'WH1', sku: 'BOLT-10', lotCode: 'B-1', allocations: [{ binCode: 'H-02', qty: 40_000 }, { binCode: 'H-01', qty: 50_500 }] });
  const id = order(s, { 'BOLT-10': 90_007 });
  const list = picks(s.fulfillment.allocateOrder(id).pickList);
  const { order: packed, parcels } = s.fulfillment.pickAndPack(id, [...list].reverse(), { maxBoxVolume: 2001 });
  assert.deepEqual([parcels.length, parcels[0], parcels.at(-1)], [91,
    { boxNo: 1, volume: 2000, items: [{ sku: 'BOLT-10', lotCode: 'B-1', qty: 1000 }] }, { boxNo: 91, volume: 14, items: [{ sku: 'BOLT-10', lotCode: 'B-1', qty: 7 }] }]);
  assert.deepEqual(parcels[50].items, [{ sku: 'BOLT-10', lotCode: 'B-1', qty: 1000 }]);
  assert.deepEqual(packed.pickedLots.map(item => [item.binCode, item.lotId, item.qty]), [['H-01', 'LOT-000002', 50_500], ['H-02', 'LOT-000001', 39_507]]);
  assert.deepEqual(s.analytics.listMovements({ type: 'OUTBOUND' }).items.map(item => [item.binCode, item.qtyDelta]), [['H-01', -50_500], ['H-02', -39_507]]);
  assert.deepEqual(stock(s, 'WH1', 'BOLT-10'), [493, 493, 0, 0, 0]);
});

// ---- Transfers, returns and counts -----------------------------------------------------------------------------------

test('[8] a lot sent from two bins into one becomes a single record with two movements', t => {
  const s = seeded(t);
  s.inbound.receive({ warehouseId: 'WH1', sku: 'BOLT-10', lotCode: 'B-1', allocations: [{ binCode: 'A-01', qty: 20 }, { binCode: 'A-02', qty: 35 }] });
  const lines = [['A-01', 20], ['A-02', 31]].map(([fromBinCode, qty]) => ({ sku: 'BOLT-10', lotCode: 'B-1', fromBinCode, qty }));
  const { id } = s.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2', lines });
  s.transfers.dispatchTransfer(id);
  const into = toBinCode => lines.map(({ sku, lotCode, fromBinCode }) => ({ sku, lotCode, fromBinCode, toBinCode }));
  refuses(s.dir, () => s.transfers.receiveTransfer(id, into('B-01')), CapacityExceededError, '102 into 100');
  s.transfers.receiveTransfer(id, into('A-02'));
  assert.deepEqual(s.allocation.listLots({ warehouseId: 'WH2' }).map(lot => [lot.id, lot.binCode, lot.qty]), [['LOT-000003', 'A-02', 51]]);
  assert.deepEqual(s.analytics.listMovements({ type: 'TRANSFER_IN' }).items.map(item => [item.seq, item.qtyDelta]), [[5, 20], [6, 31]]);
  assert.equal(readJson(s.dir, '_meta.json').counters.LOT, 3);
});

test('[8] goods that expire on the way land as expired; a bin where the lot still counts as active refuses them until the sweep', t => {
  const s = seeded(t);
  receive(s, 'WH1', 'A-01', 'BOLT-10', 'B-1', 10, '2025-03-10');
  receive(s, 'WH2', 'A-01', 'BOLT-10', 'B-1', 3, '2025-03-10');
  const { id } = s.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2', lines: [{ sku: 'BOLT-10', lotCode: 'B-1', fromBinCode: 'A-01', qty: 4 }] });
  s.transfers.dispatchTransfer(id);
  s.now.set('2025-03-11T00:00:00.000Z');
  const place = () => s.transfers.receiveTransfer(id, [{ sku: 'BOLT-10', lotCode: 'B-1', fromBinCode: 'A-01', toBinCode: 'A-01' }]);
  refuses(s.dir, place, ConflictError);
  assert.deepEqual(s.analytics.sweepExpiredLots('WH2').expiredLotIds, ['LOT-000002']);
  assert.equal(place().status, 'received');
  assert.deepEqual([lotOf(s, 'LOT-000002').qty, lotOf(s, 'LOT-000002').status, lotOf(s, 'LOT-000001').status], [7, 'expired', 'active']);
});

test('[9] what can still come back is counted over every earlier return, open ones and scrapped lines included', t => {
  const s = seeded(t);
  s.inbound.receive({ warehouseId: 'WH1', sku: 'BOLT-10', lotCode: 'B-1', allocations: [{ binCode: 'A-01', qty: 4 }, { binCode: 'A-02', qty: 4 }] });
  receive(s, 'WH1', 'A-01', 'NUT-5', 'N-1', 5);
  const id = order(s, { 'BOLT-10': 7, 'NUT-5': 1 });
  ship(s, id);
  const back = (...lines) => s.returns.createReturn({ orderId: id, lines: lines.map(([sku, lotCode, qty]) => ({ sku, lotCode, qty })) });
  const first = back(['BOLT-10', 'B-1', 5]);
  refuses(s.dir, () => back(['NUT-5', 'N-1', 1], ['BOLT-10', 'B-1', 3]), ValidationError, 'open return');
  const closed = s.returns.inspectReturnLine(first.id, { sku: 'BOLT-10', lotCode: 'B-1', disposition: 'scrap' });
  assert.deepEqual([closed.status, closed.closedAt], ['closed', START]);
  refuses(s.dir, () => back(['BOLT-10', 'B-1', 3]), ValidationError, 'scrapped return');
  assert.equal(back(['BOLT-10', 'B-1', 2]).id, 'RMA-000002');
  const [entry] = s.analytics.listMovements({ type: 'RETURN_SCRAP' }).items;
  assert.deepEqual([entry.binCode, entry.qtyDelta, entry.note], [null, 0, 'scrapped 5']);
});

test('[10] posting looks for moved stock on the whole sheet first, then for reservations, then for room in each bin', t => {
  const s = seeded(t);
  receive(s, 'WH1', 'A-01', 'BOLT-10', 'B-1', 10);
  receive(s, 'WH1', 'B-01', 'CRATE', 'C-1', 2);
  const extra = receive(s, 'WH1', 'B-01', 'NUT-5', 'N-1', 20);
  s.fulfillment.allocateOrder(order(s, { 'BOLT-10': 8 }));
  const { id } = s.stocktake.openCountSheet({ warehouseId: 'WH1', maxAutoAdjust: 100 });
  const count = (binCode, sku, lotCode, countedQty) => ({ binCode, sku, lotCode, countedQty });
  s.stocktake.recordCounts(id, [count('A-01', 'BOLT-10', 'B-1', 6), count('B-01', 'CRATE', 'C-1', 3), count('B-01', 'NUT-5', 'N-1', 20)]);
  s.inbound.scrapLot(extra.id, { qty: 1, reason: 'wet' });
  refuses(s.dir, () => s.stocktake.postCountSheet(id), ConflictError, 'the last item moved');
  receive(s, 'WH1', 'B-01', 'NUT-5', 'N-1', 1);
  refuses(s.dir, () => s.stocktake.postCountSheet(id), InsufficientStockError, 'the count matches again');
  s.stocktake.recordCounts(id, [count('A-01', 'BOLT-10', 'B-1', 8)]);
  refuses(s.dir, () => s.stocktake.postCountSheet(id), CapacityExceededError, 'room in A-01 does not help B-01');
  s.stocktake.recordCounts(id, [count('B-01', 'CRATE', 'C-1', 1), count('B-01', 'NUT-5', 'N-1', 60)]);
  assert.equal(s.stocktake.postCountSheet(id).status, 'posted');
  assert.deepEqual(s.ops.verifyIntegrity().issues, []);
});

test('[10] found stock conflicts when the same lot arrived in that bin after the sheet was opened', t => {
  const s = seeded(t);
  const { id } = s.stocktake.openCountSheet({ warehouseId: 'WH1', binCodes: ['A-02', 'A-01'] });
  const found = { binCode: 'A-01', sku: 'BOLT-10', lotCode: 'B-1', countedQty: 3, expiresAt: '2025-05-01' };
  const sheet = s.stocktake.recordCounts(id, [found]);
  assert.deepEqual([sheet.binCodes, sheet.items.map(item => [item.expectedQty, item.variance, item.status])], [['A-01', 'A-02'], [[0, 3, 'active']]]);
  receive(s, 'WH1', 'A-01', 'BOLT-10', 'B-1', 3, '2025-05-01');
  refuses(s.dir, () => s.stocktake.postCountSheet(id), ConflictError);
  s.inbound.scrapLot('LOT-000001', { reason: 'wet' });
  s.stocktake.postCountSheet(id);
  assert.deepEqual(s.allocation.listLots().map(lot => [lot.id, lot.qty]), [['LOT-000001', 3]]);
});

// ---- Analytics and operations ----------------------------------------------------------------------------------------

test('[12] a sweep of one warehouse leaves the others alone, marks empty lots too and has nothing left to do the second time', t => {
  const s = seeded(t);
  const [good, stale, empty, far] = [receive(s, 'WH1', 'A-01', 'BOLT-10', 'B-2', 5), receive(s, 'WH1', 'A-01', 'BOLT-10', 'B-1', 5, '2025-03-10'),
    receive(s, 'WH1', 'A-02', 'NUT-5', 'N-1', 5, '2025-03-10'), receive(s, 'WH2', 'A-01', 'BOLT-10', 'B-1', 5, '2025-03-10')];
  s.inbound.scrapLot(empty.id, { reason: 'wet' });
  const here = order(s, { 'BOLT-10': 8 }), there = order(s, { 'BOLT-10': 5 }, 'WH2');
  for (const id of [here, there]) s.fulfillment.allocateOrder(id, { ttlMinutes: 30 });
  s.now.set('2025-03-11T00:00:00.000Z');
  assert.deepEqual(s.analytics.sweepExpiredLots('WH1'), { expiredLotIds: [stale.id, empty.id], invalidatedReservationIds: ['RES-000001'], revertedOrderIds: [here] });
  const saved = s.orders.getOrder(here);
  assert.deepEqual([saved.status, saved.lines[0].allocatedQty, saved.shortages], ['backordered', 3, [{ sku: 'BOLT-10', qty: 5 }]]);
  assert.deepEqual([good, stale, empty, far].map(lot => lotOf(s, lot.id).status), ['active', 'expired', 'expired', 'active']);
  assert.equal(s.orders.getOrder(there).status, 'allocated');
  const total = s.analytics.listMovements().total;
  assert.deepEqual(s.analytics.sweepExpiredLots('WH1'), { expiredLotIds: [], invalidatedReservationIds: [], revertedOrderIds: [] });
  assert.equal(s.analytics.listMovements().total, total);
});

test('[12, 13] five thousand lots import, page, check, reserve and pack without losing one', t => {
  const s = seeded(t), size = 5000, snapshot = s.ops.exportSnapshot();
  snapshot.collections.bins[0].maxVolume = size * 10;
  for (let n = 1; n <= size; n += 1) {
    const id = `LOT-${String(n).padStart(6, '0')}`, at = new Date(Date.parse(START) + n).toISOString();
    const where = { warehouseId: 'WH1', binCode: 'A-01', sku: 'BOLT-10', lotCode: `L-${n}` };
    snapshot.collections.lots.push({ id, ...where, expiresAt: null, qty: 3, status: 'active', receivedAt: at, updatedAt: at });
    snapshot.journal.push({ seq: n, at, type: 'INBOUND', ...where, qtyDelta: 3, refType: 'inbound', refId: id, note: '' });
  }
  Object.assign(snapshot.counters, { LOT: size, JRN: size });
  assert.equal(s.ops.importSnapshot(snapshot).counts.lots, size);
  const page = s.analytics.listMovements({ limit: 1000, offset: 4500 });
  assert.deepEqual([page.total, page.items.length, page.items[0].seq], [size, 500, 4501]);
  assert.deepEqual(s.analytics.listMovements({ offset: size }), { total: size, limit: 100, offset: size, items: [] });
  assert.throws(() => s.analytics.listMovements({ limit: 1001 }), ValidationError);
  const id = order(s, { 'BOLT-10': 2999 });
  const { pickList } = s.fulfillment.allocateOrder(id);
  assert.deepEqual([pickList.length, pickList.reduce((sum, item) => sum + item.qty, 0)], [1000, 2999]);
  s.fulfillment.pickAndPack(id, picks(pickList), { maxBoxVolume: 200 });
  assert.deepEqual(stock(s, 'WH1', 'BOLT-10'), [12_001, 12_001, 0, 0, 0]);
  assert.deepEqual(s.ops.verifyIntegrity().issues, []);
});

test('[13] issues come in the order of the six checks and by entity inside one check', t => {
  const s = seeded(t), lots = ['B-1', 'B-2', 'B-3'].map(code => receive(s, 'WH1', 'A-01', 'BOLT-10', code, 10));
  s.fulfillment.allocateOrder(order(s, { 'BOLT-10': 6 }));
  s.fulfillment.allocateOrder(order(s, { 'BOLT-10': 6 }));
  const damaged = readJson(s.dir, 'lots.json').filter(lot => lot.id !== lots[1].id).map(lot => ({ ...lot, qty: lot.id === lots[0].id ? 9 : 999 }));
  writeJson(s.dir, 'lots.json', damaged.reverse());
  const meta = readJson(s.dir, '_meta.json');
  Object.assign(meta.counters, { RES: 1, JRN: 2, ORD: 0 });
  writeJson(s.dir, '_meta.json', meta);
  const { ok, issues } = s.ops.verifyIntegrity();
  assert.equal(ok, false);
  assert.deepEqual(issues.map(issue => `${issue.code} ${issue.entity}`), ['LEDGER_MISMATCH LOT-000001', 'LEDGER_MISMATCH LOT-000003',
    'LEDGER_MISMATCH WH1/A-01/BOLT-10/B-2', 'RESERVATION_EXCEEDS_STOCK LOT-000001', 'BIN_CAPACITY_EXCEEDED WH1/A-01',
    'BROKEN_REFERENCE RES-000003', 'COUNTER_BEHIND JRN', 'COUNTER_BEHIND ORD', 'COUNTER_BEHIND RES']);
});

test('[13] importSnapshot refuses every broken shape with empty issues and does not create the folder', t => {
  const good = seeded(t).ops.exportSnapshot(), empty = appOn(tempDir(t), makeClock());
  const { LOT, ...sixCounters } = good.counters, { lots, ...eightCollections } = good.collections;
  const broken = { null: null, version: { ...good, schemaVersion: '2' }, missing: { ...good, counters: sixCounters }, negative: { ...good, counters: { ...good.counters, JRN: -1 } },
    fraction: { ...good, counters: { ...good.counters, RES: 1.5 } }, collection: { ...good, collections: eightCollections },
    object: { ...good, collections: { ...good.collections, skus: {} } }, journal: { ...good, journal: '' } };
  for (const [name, snapshot] of Object.entries(broken)) {
    refuses(empty.dir, () => empty.ops.importSnapshot(snapshot), ValidationError, name);
    assert.throws(() => empty.ops.importSnapshot(snapshot), error => { assert.deepEqual(error.details, { issues: [] }, name); return true; });
  }
  refuses(empty.dir, () => empty.ops.importSnapshot(good, { mode: 'merge' }), ValidationError, 'mode');
  assert.equal(empty.ops.importSnapshot(good).ok, true);
  assert.deepEqual(empty.ops.exportSnapshot(), good);
});

test('[13] migration goes by the version keys, numbers empty lots without a movement and leaves its input alone', t => {
  const ops = appOn(tempDir(t), makeClock()).ops, at = '2024-01-01T00:00:00.000Z';
  const old = { version: 1, schemaVersion: 2, skus: [{ sku: 'BOLT-10', name: 'Bolt', unitVolume: 2 }], warehouses: [{ warehouseId: 'WH1', name: 'Main' }],
    bins: [{ warehouseId: 'WH1', binCode: 'Q-01', zone: 'Q', maxVolume: 50, quarantined: true }],
    lots: [0, 4].map((qty, i) => ({ warehouseId: 'WH1', binCode: 'Q-01', sku: 'BOLT-10', lotCode: `B-${i}`, expiresAt: null, qty })),
    orders: [{ id: 'ORD-000007', warehouseId: 'WH1', customerId: 'ACME', status: 'done', createdAt: at, lines: [{ sku: 'BOLT-10', qty: 2 }] }] };
  const copy = structuredClone(old), snapshot = ops.migrateV1Snapshot(old);
  assert.deepEqual(old, copy);
  assert.deepEqual(snapshot.collections.lots.map(lot => [lot.id, lot.status, lot.receivedAt]), [['LOT-000001', 'quarantine', START], ['LOT-000002', 'quarantine', START]]);
  assert.deepEqual(snapshot.journal.map(entry => [entry.seq, entry.refId, entry.qtyDelta]), [[1, 'LOT-000002', 4]]);
  assert.deepEqual(snapshot.counters, { LOT: 2, RES: 0, ORD: 7, TRF: 0, RMA: 0, CNT: 0, JRN: 1 });
  assert.equal(ops.importSnapshot(snapshot).ok, true);
  assert.deepEqual(ops.migrateV1Snapshot({}).collections.orders, []);
  for (const wrong of [{ ...old, version: 2 }, { schemaVersion: 1 }, { version: '1' }]) assert.throws(() => ops.migrateV1Snapshot(wrong), ValidationError);
});

// ---- Command line ----------------------------------------------------------------------------------------------------

test('[15] every failure is exactly one line on stderr with an empty stdout, files that are broken, missing or unwritable included', async t => {
  const s = seeded(t), file = path.join(path.dirname(s.dir), 'broken.json'), before = diskState(s.dir);
  fs.writeFileSync(file, '{\n  "schemaVersion": 2,\n  oops\n}\n');
  const cases = [['import', file], ['import', `${file}.none`], ['export', path.join(file, 'x.json')], ['stock', 'show', 'WH1', 'bolt'],
    ['order', 'ship', 'ORD-9', '--carrier', 'UPS', '--tracking', '1'], ['sku', 'add', 'PIN', '--name', '', '--volume', '1', '--json']];
  for (const argv of cases) {
    const { code, out, err } = await cli(s.dir, s.now, ...argv);
    assert.deepEqual([code, out], [1, ''], argv.join(' '));
    assert.match(err, /^error: [^\r\n]+\n$/, argv.join(' '));
  }
  assert.deepEqual(diskState(s.dir), before);
});

test('[15] usage errors exit 2 and touch nothing; digit strings that break a business rule exit 1', async t => {
  const s = seeded(t), nowhere = tempDir(t, 'unborn');
  const add = (...volume) => ['sku', 'add', 'PIN', '--name', 'Pin', '--volume', ...volume];
  const usage = [add('-5'), add('1.5'), add('1e3'), add('+5'), add(''), add('0x10'), add('5', '--volume', '5'), add('5', '--bin', 'A-01'), [...add('5'), 'extra'],
    ['sku', 'add', 'PIN', '--name', 'Pin'], add(), ['sku'], ['sku', 'drop'], ['order', 'create', 'WH1', 'ACME', '--line', 'BOLT-10:1:2'], ['doctor', '--data-dir', nowhere, '--data-dir', nowhere]];
  for (const argv of usage) {
    const { code, out, err } = await cli(nowhere, s.now, ...argv);
    assert.deepEqual([code, out, /^error: .+\n$/.test(err)], [2, '', true], argv.join(' '));
  }
  assert.equal(fs.existsSync(nowhere), false);
  assert.equal((await cli(undefined, s.now, 'doctor')).code, 2);
  for (const volume of ['0', '99999999999999999999']) assert.equal((await cli(s.dir, s.now, ...add(volume))).code, 1, volume);
  const placed = await cli(s.dir, s.now, '--volume', '007', 'sku', '--name', 'Pin', 'add', '--json', 'PIN');
  assert.deepEqual([placed.code, JSON.parse(placed.out).unitVolume], [0, 7]);
});

test('[15] the real program reads DEPOTFLOW_DATA_DIR, lets --data-dir win and passes the exit code on', t => {
  const root = path.dirname(tempDir(t)), bin = fileURLToPath(new URL('../bin/depotflow.js', import.meta.url));
  const [fromEnv, given, old, fresh] = ['env', 'given', 'old.json', 'new.json'].map(name => path.join(root, name));
  const run = (folder, ...argv) => {
    const { DEPOTFLOW_DATA_DIR, ...env } = process.env;
    const result = spawnSync(process.execPath, [bin, ...argv], { encoding: 'utf8', timeout: 30_000, windowsHide: true, env: folder ? { ...env, DEPOTFLOW_DATA_DIR: folder } : env });
    return [result.status, result.stdout, result.stderr === ''];
  };
  assert.deepEqual(run(fromEnv, 'warehouse', 'add', 'WH1', '--name', 'Main'), [0, 'warehouse WH1 created\n', true]);
  assert.deepEqual(run(fromEnv, 'warehouse', 'add', 'WH1', '--name', 'Main', '--data-dir', given), [0, 'warehouse WH1 created\n', true]);
  assert.deepEqual(run(fromEnv, 'warehouse', 'add', 'WH1', '--name', 'Main'), [1, '', false]);
  assert.deepEqual(run(null, 'doctor'), [2, '', false]);
  fs.writeFileSync(old, '{}');
  assert.deepEqual(run(null, 'migrate-v1', old, fresh, '--json'), [0, JSON.stringify({ ok: true, file: fresh }) + '\n', true]);
  assert.equal(readJson(root, 'new.json').schemaVersion, 2);
  assert.deepEqual(readJson(given, 'warehouses.json').map(item => item.warehouseId), ['WH1']);
});
