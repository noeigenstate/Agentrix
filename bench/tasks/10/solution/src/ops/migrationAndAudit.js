// Integrity check of a whole data folder, full snapshots (export and replace-import), and migration of version 1 exports.
import { ValidationError } from '../core/errors.js';
import { computeVolume } from '../core/inventoryModel.js';
import { binKey, clock, lotKey, requireObject } from '../core/records.js';
import { COLLECTIONS, COUNTERS, ID_PREFIXES, emptyCounters, formatId } from '../store/jsonStore.js';

const PREFIX_COLLECTION = { LOT: 'lots', RES: 'reservations', ORD: 'orders', TRF: 'transfers', RMA: 'returns', CNT: 'counts' };
const idNumber = id => (typeof id === 'string' && /^[A-Z]{3}-\d+$/.test(id) ? Number(id.slice(4)) : 0);

// The six checks over plain data; returns the issues sorted by check, then entity.
export function findIssues({ collections, journal, counters }) {
  const checks = [[], [], [], [], [], []];
  const add = (index, code, entity, message) => checks[index].push({ code, entity, message });
  const { skus, warehouses, bins, lots, reservations, orders, transfers, returns, counts } = collections;

  const sums = new Map();
  for (const entry of journal) {
    if (entry.binCode === null) continue;
    const key = lotKey(entry.warehouseId, entry.binCode, entry.sku, entry.lotCode);
    sums.set(key, (sums.get(key) ?? 0) + entry.qtyDelta);
  }
  const lotKeys = new Set();
  for (const lot of lots) {
    const key = lotKey(lot.warehouseId, lot.binCode, lot.sku, lot.lotCode);
    lotKeys.add(key);
    const sum = sums.get(key) ?? 0;
    if (sum !== lot.qty) add(0, 'LEDGER_MISMATCH', lot.id, `journal adds up to ${sum}, lot holds ${lot.qty}`);
  }
  for (const [key, sum] of sums) {
    if (!lotKeys.has(key) && sum !== 0) add(0, 'LEDGER_MISMATCH', key, `journal adds up to ${sum} for a lot that does not exist`);
  }

  for (const lot of lots) {
    const active = reservations.filter(item => item.lotId === lot.id && item.status === 'active');
    const reserved = active.reduce((sum, item) => sum + item.qty, 0);
    if (reserved > lot.qty) add(1, 'RESERVATION_EXCEEDS_STOCK', lot.id, `${reserved} reserved of ${lot.qty}`);
    else if (lot.status !== 'active' && active.length) add(1, 'RESERVATION_EXCEEDS_STOCK', lot.id, `${lot.status} lot has active reservations`);
  }

  const volumes = new Map(skus.map(sku => [sku.sku, sku.unitVolume]));
  for (const bin of bins) {
    const used = lots.filter(lot => lot.warehouseId === bin.warehouseId && lot.binCode === bin.binCode)
      .reduce((sum, lot) => sum + computeVolume(lot.qty, volumes.get(lot.sku) ?? 0), 0);
    if (used > bin.maxVolume) add(2, 'BIN_CAPACITY_EXCEEDED', binKey(bin.warehouseId, bin.binCode), `${used} used of ${bin.maxVolume}`);
  }

  const has = {
    warehouse: new Set(warehouses.map(item => item.warehouseId)), sku: new Set(skus.map(item => item.sku)),
    bin: new Set(bins.map(item => binKey(item.warehouseId, item.binCode))), lot: new Set(lots.map(item => item.id)),
    order: new Set(orders.map(item => item.id)),
  };
  const broken = (entity, what) => add(3, 'BROKEN_REFERENCE', entity, `refers to missing ${what}`);
  for (const bin of bins) if (!has.warehouse.has(bin.warehouseId)) broken(binKey(bin.warehouseId, bin.binCode), `warehouse ${bin.warehouseId}`);
  for (const lot of lots) {
    if (!has.warehouse.has(lot.warehouseId)) broken(lot.id, `warehouse ${lot.warehouseId}`);
    else if (!has.bin.has(binKey(lot.warehouseId, lot.binCode))) broken(lot.id, `bin ${lot.binCode}`);
    if (!has.sku.has(lot.sku)) broken(lot.id, `sku ${lot.sku}`);
  }
  for (const item of reservations) {
    if (!has.order.has(item.orderId)) broken(item.id, `order ${item.orderId}`);
    if (!has.lot.has(item.lotId)) broken(item.id, `lot ${item.lotId}`);
  }
  for (const order of orders) {
    if (!has.warehouse.has(order.warehouseId)) broken(order.id, `warehouse ${order.warehouseId}`);
    for (const line of order.lines) if (!has.sku.has(line.sku)) broken(order.id, `sku ${line.sku}`);
  }
  for (const transfer of transfers) {
    for (const wh of [transfer.fromWarehouseId, transfer.toWarehouseId]) if (!has.warehouse.has(wh)) broken(transfer.id, `warehouse ${wh}`);
    for (const line of transfer.lines) if (!has.sku.has(line.sku)) broken(transfer.id, `sku ${line.sku}`);
  }
  for (const item of returns) if (!has.order.has(item.orderId)) broken(item.id, `order ${item.orderId}`);
  for (const sheet of counts) if (!has.warehouse.has(sheet.warehouseId)) broken(sheet.id, `warehouse ${sheet.warehouseId}`);

  for (const order of orders) {
    const bad = order.lines.some(line => !(0 <= line.shippedQty && line.shippedQty <= line.pickedQty && line.pickedQty <= line.orderedQty
      && 0 <= line.allocatedQty && line.allocatedQty <= line.orderedQty));
    if (bad) add(4, 'ORDER_QTY_INVARIANT', order.id, 'line quantities are out of order');
  }

  for (const prefix of ID_PREFIXES) {
    const highest = Math.max(0, ...collections[PREFIX_COLLECTION[prefix]].map(item => idNumber(item.id)));
    if ((counters[prefix] ?? 0) < highest) add(5, 'COUNTER_BEHIND', prefix, `counter ${counters[prefix]} is below ${highest}`);
  }
  const highestSeq = Math.max(0, ...journal.map(entry => entry.seq));
  if ((counters.JRN ?? 0) < highestSeq) add(5, 'COUNTER_BEHIND', 'JRN', `counter ${counters.JRN} is below ${highestSeq}`);

  return checks.flatMap(list => list.sort((a, b) => (a.entity < b.entity ? -1 : a.entity > b.entity ? 1 : 0)));
}

function checkSnapshotShape(snapshot) {
  const fail = message => { throw new ValidationError(message, { issues: [] }); };
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) fail('a snapshot must be an object');
  if (snapshot.schemaVersion !== 2) fail('a snapshot must have schemaVersion 2');
  const counters = snapshot.counters;
  if (!counters || typeof counters !== 'object') fail('a snapshot needs counters');
  for (const name of COUNTERS) if (!Number.isSafeInteger(counters[name]) || counters[name] < 0) fail(`counter ${name} must be a non-negative integer`);
  if (!snapshot.collections || typeof snapshot.collections !== 'object') fail('a snapshot needs collections');
  for (const name of COLLECTIONS) if (!Array.isArray(snapshot.collections[name])) fail(`collection ${name} must be an array`);
  if (!Array.isArray(snapshot.journal)) fail('a snapshot needs a journal array');
}

const v1Array = (v1, name) => {
  const value = v1[name] ?? [];
  if (!Array.isArray(value)) throw new ValidationError(`${name} must be an array`);
  return value;
};

export function createMigrationAndAudit({ store, now = () => new Date() }) {
  const time = clock(now);

  const current = () => ({
    collections: Object.fromEntries(COLLECTIONS.map(name => [name, store.readCollection(name)])),
    journal: store.readJournal(),
    counters: store.readCounters(),
  });

  return {
    verifyIntegrity() {
      const issues = findIssues(current());
      return { ok: issues.length === 0, checkedAt: time.iso(), issues };
    },

    exportSnapshot() {
      const { collections, journal, counters } = current();
      return { schemaVersion: 2, exportedAt: time.iso(), counters: { ...emptyCounters(), ...counters }, collections, journal };
    },

    importSnapshot(snapshot, { mode = 'replace' } = {}) {
      if (mode !== 'replace') throw new ValidationError('mode must be replace', { issues: [] });
      checkSnapshotShape(snapshot);
      const data = structuredClone({ collections: snapshot.collections, journal: snapshot.journal, counters: snapshot.counters });
      const issues = findIssues(data);
      if (issues.length) throw new ValidationError(`snapshot fails ${issues.length} integrity checks`, { issues });
      store.replaceAll(data);
      const counts = Object.fromEntries(COLLECTIONS.map(name => [name, data.collections[name].length]));
      counts.journal = data.journal.length;
      return { ok: true, counts };
    },

    migrateV1Snapshot: v1 => migrateV1(v1, time.iso()),
  };
}

// Turns a version 1 export into a version 2 snapshot stamped with at; reads and writes nothing.
function migrateV1(v1, at) {
  requireObject(v1, 'snapshot');
  const isV1 = v1.version === 1 || (!Object.hasOwn(v1, 'version') && !Object.hasOwn(v1, 'schemaVersion'));
  if (!isV1) throw new ValidationError('not a version 1 export');
  const skus = v1Array(v1, 'skus').map(item => ({
    sku: item.sku, name: item.name, unitVolume: item.unitVolume, reorderPoint: item.reorderPoint ?? 0,
    targetStock: item.targetStock ?? 0, orderMultiple: item.orderMultiple ?? 1, active: true, createdAt: at, updatedAt: at,
  }));
  const warehouses = v1Array(v1, 'warehouses').map(item => ({ warehouseId: item.warehouseId, name: item.name, active: true, createdAt: at }));
  const bins = v1Array(v1, 'bins').map(item => ({
    warehouseId: item.warehouseId, binCode: item.binCode, zone: item.zone, maxVolume: item.maxVolume,
    kind: item.quarantined ? 'quarantine' : 'storage', active: true, createdAt: at,
  }));
  const journal = [];
  const lots = v1Array(v1, 'lots').map((item, index) => {
    const bin = bins.find(row => row.warehouseId === item.warehouseId && row.binCode === item.binCode);
    const lot = {
      id: formatId('LOT', index + 1), warehouseId: item.warehouseId, binCode: item.binCode, sku: item.sku, lotCode: item.lotCode,
      expiresAt: item.expiresAt ?? null, qty: item.qty, status: bin?.kind === 'quarantine' ? 'quarantine' : 'active',
      receivedAt: item.receivedAt ?? at, updatedAt: at,
    };
    if (lot.qty > 0) {
      journal.push({ seq: journal.length + 1, at, type: 'MIGRATION_OPENING', warehouseId: lot.warehouseId, binCode: lot.binCode, sku: lot.sku,
        lotCode: lot.lotCode, qtyDelta: lot.qty, refType: 'migration', refId: lot.id, note: '' });
    }
    return lot;
  });
  const orders = v1Array(v1, 'orders').map(item => {
    if (typeof item.id !== 'string' || !/^ORD-\d{6}$/.test(item.id)) throw new ValidationError(`order id ${item.id} is not valid`);
    if (!['open', 'done'].includes(item.status)) throw new ValidationError(`order ${item.id} has unknown status ${item.status}`);
    const done = item.status === 'done', status = done ? 'shipped' : 'draft';
    return {
      id: item.id, warehouseId: item.warehouseId, customerId: item.customerId, note: '', status,
      lines: item.lines.map(line => ({ sku: line.sku, orderedQty: line.qty, allocatedQty: done ? line.qty : 0,
        pickedQty: done ? line.qty : 0, shippedQty: done ? line.qty : 0 })),
      shortages: [], pickedLots: [], parcels: [], carrier: null, trackingNo: null, cancelReason: null,
      statusHistory: [{ status, at: item.createdAt }], createdAt: item.createdAt, updatedAt: item.createdAt,
    };
  });
  const counters = { ...emptyCounters(), LOT: lots.length, ORD: Math.max(0, ...orders.map(order => idNumber(order.id))), JRN: journal.length };
  return {
    schemaVersion: 2, exportedAt: at, counters,
    collections: { skus, warehouses, bins, lots, reservations: [], orders, transfers: [], returns: [], counts: [] },
    journal,
  };
}
