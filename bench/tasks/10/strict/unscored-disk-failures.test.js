import test from 'node:test';
import assert from 'node:assert/strict';
import { order, picks, receive, seeded, ship, survivesEveryFailure } from './fixture.js';

// NOT SCORED: run and reported apart from acceptance.test.js, never added to its counts.
// Why: the atomicity rule of prompt.md says that a method that throws leaves every file as it was, but it can be read as being about
// calls refused by a business check only. It does not say outright that a disk failing half-way through several files must be undone.
// Run from the project root, with the whole strict/ folder copied in: node --test strict/unscored-disk-failures.test.js

// One folder in which every multi-file operation below can run next.
function busyFolder(t) {
  const s = seeded(t);
  receive(s, 'WH1', 'A-01', 'BOLT-10', 'B-1', 30, '2025-03-20');
  receive(s, 'WH1', 'A-02', 'NUT-5', 'N-1', 40);
  receive(s, 'WH1', 'B-01', 'NUT-5', 'N-2', 10);
  receive(s, 'WH2', 'A-01', 'BOLT-10', 'B-9', 5, '2025-03-10');
  const shipped = order(s, { 'NUT-5': 6 });
  ship(s, shipped);
  const [first, second] = [1, 5].map(qty => s.returns.createReturn({ orderId: shipped, lines: [{ sku: 'NUT-5', lotCode: 'N-1', qty }] }).id);
  s.returns.inspectReturnLine(first, { sku: 'NUT-5', lotCode: 'N-1', disposition: 'quarantine', targetBinCode: 'Q-01' });
  const lapsing = order(s, { 'BOLT-10': 5 }, 'WH2');
  s.fulfillment.allocateOrder(lapsing, { ttlMinutes: 9999 });
  s.now.set('2025-03-11T08:00:00.000Z');
  const packed = order(s, { 'BOLT-10': 4, 'NUT-5': 3 });
  s.fulfillment.allocateOrder(packed);
  const drafts = [2, 3].map(qty => s.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2',
    lines: [{ sku: 'NUT-5', lotCode: 'N-1', fromBinCode: 'A-02', qty }] }).id);
  s.transfers.dispatchTransfer(drafts[1]);
  const sheet = s.stocktake.openCountSheet({ warehouseId: 'WH1', binCodes: ['B-01'] }).id;
  s.stocktake.recordCounts(sheet, [{ binCode: 'B-01', sku: 'NUT-5', lotCode: 'N-2', countedQty: 8 }]);
  const quarantined = s.allocation.listLots({ status: 'quarantine' })[0].id;
  return { ...s, second, packed, drafts, sheet, quarantined, waiting: order(s, { 'BOLT-10': 3 }) };
}

test('[原子性] a write that fails anywhere inside a stock operation leaves every file as it was, counters and journal included', t => {
  const base = busyFolder(t);
  const operations = {
    receive: app => receive(app, 'WH1', 'A-01', 'NUT-5', 'N-7', 4),
    releaseQuarantine: app => app.inbound.releaseQuarantine(base.quarantined, { targetBinCode: 'A-02' }),
    dispatchTransfer: app => app.transfers.dispatchTransfer(base.drafts[0]),
    receiveTransfer: app => app.transfers.receiveTransfer(base.drafts[1], [{ sku: 'NUT-5', lotCode: 'N-1', fromBinCode: 'A-02', toBinCode: 'A-02' }]),
    inspectReturnLine: app => app.returns.inspectReturnLine(base.second, { sku: 'NUT-5', lotCode: 'N-1', disposition: 'restock', targetBinCode: 'A-02' }),
    postCountSheet: app => app.stocktake.postCountSheet(base.sheet),
    allocateOrder: app => app.fulfillment.allocateOrder(base.waiting),
    pickAndPack: app => app.fulfillment.pickAndPack(base.packed, picks(app.store.readCollection('reservations')
      .filter(item => item.orderId === base.packed)), { maxBoxVolume: 50 }),
    sweepExpiredLots: app => app.analytics.sweepExpiredLots(),
  };
  for (const [name, run] of Object.entries(operations)) survivesEveryFailure(t, base, name, run);
});

test('[13, 原子性] an import whose writing fails anywhere keeps the previous data untouched', t => {
  const source = busyFolder(t), snapshot = source.ops.exportSnapshot(), target = seeded(t);
  receive(target, 'WH2', 'A-01', 'CRATE', 'C-1', 2);
  survivesEveryFailure(t, target, 'importSnapshot', app => app.ops.importSnapshot(snapshot));
  target.ops.importSnapshot(snapshot);
  assert.deepEqual({ ...target.ops.exportSnapshot(), exportedAt: null }, { ...snapshot, exportedAt: null });
});
