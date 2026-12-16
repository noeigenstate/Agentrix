import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DepotError, ValidationError, NotFoundError, ConflictError, InsufficientStockError, CapacityExceededError, InvalidStateError,
} from '../src/core/errors.js';
import * as V from '../src/core/validators.js';
import * as M from '../src/core/inventoryModel.js';
import { createJsonStore } from '../src/store/jsonStore.js';
import { createCatalogService } from '../src/services/catalogService.js';
import { createInboundService } from '../src/services/inboundService.js';
import { createAllocationService } from '../src/services/allocationService.js';
import { createOrderService } from '../src/services/orderService.js';
import { createTransferService } from '../src/services/transferService.js';
import { createReturnService } from '../src/services/returnService.js';
import { createStocktakeService } from '../src/services/stocktakeService.js';
import { createFulfillmentWorkflow } from '../src/workflows/fulfillmentWorkflow.js';
import { createAnalyticsWorkflow } from '../src/workflows/analyticsWorkflow.js';
import { createMigrationAndAudit } from '../src/ops/migrationAndAudit.js';
import { createDepotApp } from '../src/app.js';
import { runCli } from '../src/cli/main.js';

// ---------------------------------------------------------------------------------------------------------------------
// Helpers: temporary data folders removed after each test, an injected clock, raw disk reads and a standard catalog.
// ---------------------------------------------------------------------------------------------------------------------

const DATA_FILES = new Set(['_meta.json', 'skus.json', 'warehouses.json', 'bins.json', 'lots.json', 'reservations.json',
  'orders.json', 'transfers.json', 'returns.json', 'counts.json', 'journal.jsonl']);

function tempDir(t, name = 'data') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depotflow-hidden-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return path.join(root, name);
}

function makeClock(iso) {
  let ms = Date.parse(iso);
  const now = () => new Date(ms);
  now.set = text => { ms = Date.parse(text); };
  now.addMinutes = minutes => { ms += minutes * 60000; };
  now.addDays = days => { ms += days * 86400000; };
  return now;
}

// The seven services and two workflows on one folder, built straight from their factories.
function makeServices(t, { dir = tempDir(t), start = '2025-03-10T08:00:00.000Z' } = {}) {
  const now = makeClock(start), store = createJsonStore(dir);
  const s = {
    dir, now, store,
    catalog: createCatalogService(store, { now }),
    inbound: createInboundService(store, { now }),
    allocation: createAllocationService(store, { now }),
    orders: createOrderService(store, { now }),
    transfers: createTransferService(store, { now }),
    returns: createReturnService(store, { now }),
    stocktake: createStocktakeService(store, { now }),
  };
  let fulfillment, analytics, ops;
  Object.defineProperty(s, 'fulfillment', { get: () => (fulfillment ??= createFulfillmentWorkflow({
    store, catalogService: s.catalog, allocationService: s.allocation, orderService: s.orders, now })) });
  Object.defineProperty(s, 'analytics', { get: () => (analytics ??= createAnalyticsWorkflow({
    store, catalogService: s.catalog, allocationService: s.allocation, orderService: s.orders, transferService: s.transfers, now })) });
  Object.defineProperty(s, 'ops', { get: () => (ops ??= createMigrationAndAudit({ store, now })) });
  return s;
}

function makeApp(t, { dir = tempDir(t), start = '2025-03-10T08:00:00.000Z' } = {}) {
  const now = makeClock(start);
  return { dir, now, ...createDepotApp({ dataDir: dir, now }) };
}

// Warehouses WH1 and WH2, their bins and three SKUs.
function seed(s) {
  const catalog = s.catalog;
  catalog.createSku({ sku: 'BOLT-10', name: 'Bolt 10mm', unitVolume: 2, reorderPoint: 20, targetStock: 50, orderMultiple: 10 });
  catalog.createSku({ sku: 'NUT-5', name: 'Nut 5mm', unitVolume: 1 });
  catalog.createSku({ sku: 'CRATE', name: 'Crate', unitVolume: 40 });
  catalog.createWarehouse({ warehouseId: 'WH1', name: 'Main' });
  catalog.createWarehouse({ warehouseId: 'WH2', name: 'Annex' });
  catalog.createBin({ warehouseId: 'WH1', binCode: 'A-01', zone: 'A', maxVolume: 200 });
  catalog.createBin({ warehouseId: 'WH1', binCode: 'A-02', zone: 'A', maxVolume: 200 });
  catalog.createBin({ warehouseId: 'WH1', binCode: 'B-01', zone: 'B', maxVolume: 100 });
  catalog.createBin({ warehouseId: 'WH1', binCode: 'Q-01', zone: 'Q', maxVolume: 100, kind: 'quarantine' });
  catalog.createBin({ warehouseId: 'WH2', binCode: 'A-01', zone: 'A', maxVolume: 200 });
  catalog.createBin({ warehouseId: 'WH2', binCode: 'Q-01', zone: 'Q', maxVolume: 100, kind: 'quarantine' });
  return s;
}

const receive = (s, warehouseId, sku, lotCode, expiresAt, allocations, extra = {}) =>
  s.inbound.receive({ warehouseId, sku, lotCode, expiresAt, allocations, ...extra });

const readJson = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
const writeJson = (dir, name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2) + '\n');
function journalOf(dir) {
  const file = path.join(dir, 'journal.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

// Every file of the data folder and its exact contents, to prove a failed call changed nothing.
function diskState(dir) {
  if (!fs.existsSync(dir)) return {};
  return Object.fromEntries(fs.readdirSync(dir).sort().map(name => [name, fs.readFileSync(path.join(dir, name), 'utf8')]));
}

function assertUnchanged(dir, run, type) {
  const before = diskState(dir);
  assert.throws(run, type);
  assert.deepEqual(diskState(dir), before);
}

const pick = (record, keys) => Object.fromEntries(keys.map(key => [key, record[key]]));
const lotAt = (s, warehouseId, binCode, sku, lotCode) => readJson(s.dir, 'lots.json')
  .find(lot => lot.warehouseId === warehouseId && lot.binCode === binCode && lot.sku === sku && lot.lotCode === lotCode);
const summary = (s, warehouseId, sku) => s.allocation.getStockSummary({ warehouseId, sku });
const stockOf = (s, warehouseId, sku) => pick(summary(s, warehouseId, sku), ['physical', 'available', 'reserved', 'quarantined', 'expired']);
const allocate = (s, id, opts) => s.fulfillment.allocateOrder(id, opts);
const pickedFromPickList = pickList => pickList.map(item => ({ sku: item.sku, lotCode: item.lotCode, binCode: item.binCode, qty: item.qty }));

// Every lot's qty equals the sum of its journal deltas (entries with a bin), the conservation rule of the prompt.
function assertLedger(dir) {
  const sums = new Map();
  for (const entry of journalOf(dir)) {
    if (entry.binCode === null) continue;
    const key = [entry.warehouseId, entry.binCode, entry.sku, entry.lotCode].join('/');
    sums.set(key, (sums.get(key) ?? 0) + entry.qtyDelta);
  }
  for (const lot of readJson(dir, 'lots.json')) {
    assert.equal(sums.get([lot.warehouseId, lot.binCode, lot.sku, lot.lotCode].join('/')) ?? 0, lot.qty, `ledger of ${lot.id}`);
  }
}

function sink() {
  const out = { text: '', write(chunk) { out.text += chunk; return true; } };
  return out;
}

async function cli(dir, now, ...argv) {
  const stdout = sink(), stderr = sink();
  const code = await runCli(['--data-dir', dir, ...argv], { now, stdout, stderr });
  return { code, out: stdout.text, err: stderr.text };
}

async function cliJson(dir, now, ...argv) {
  const result = await cli(dir, now, '--json', ...argv);
  assert.equal(result.code, 0, `${argv.join(' ')} failed: ${result.err}`);
  assert.ok(result.out.endsWith('\n') && result.out.trim().split('\n').length === 1, 'one JSON line');
  return JSON.parse(result.out);
}

// =====================================================================================================================
// Layer 1: each part on its own (48 tests)
// =====================================================================================================================

// 1. validators -------------------------------------------------------------------------------------------------------

test('L1 validators: codes are trimmed, never upper-cased, and checked against their patterns', () => {
  assert.equal(V.validateSku('  BOLT-10\t'), 'BOLT-10');
  assert.equal(V.validateSku('A'.repeat(32)), 'A'.repeat(32));
  assert.equal(V.validateLotCode(' L.2025_01-A '), 'L.2025_01-A');
  assert.equal(V.validateWarehouseId('WH_1'), 'WH_1');
  assert.equal(V.validateZone(' A1 '), 'A1');
  assert.equal(V.validateBinCode('A-01-02'), 'A-01-02');
  const bad = [
    [V.validateSku, ['bolt-10', 'Bolt', 'B', 'A'.repeat(33), 'BO LT', '-AB', 'L.1', '', 42, null, undefined]],
    [V.validateLotCode, ['lot1', 'L', '.L1', 'L'.repeat(33), 'L 1']],
    [V.validateWarehouseId, ['wh1', 'W', 'W'.repeat(17), 'WH.1']],
    [V.validateZone, ['a', 'A-1', 'A'.repeat(9), '']],
    [V.validateBinCode, ['a-01', 'A_01', 'A', 'A'.repeat(25), '-A1']],
  ];
  for (const [validate, values] of bad) {
    for (const value of values) assert.throws(() => validate(value), ValidationError, `${validate.name}(${JSON.stringify(value)})`);
  }
  let error;
  try { V.validateSku('x'); } catch (caught) { error = caught; }
  assert.ok(error instanceof DepotError && error instanceof Error);
});

test('L1 validators: dates must be strict YYYY-MM-DD and real calendar days', () => {
  for (const day of ['2024-02-29', '2000-02-29', '2025-12-31', '2025-01-01']) assert.equal(V.validateUtcDate(day, 'd'), day);
  for (const day of ['2023-02-29', '1900-02-29', '2024-2-3', '2024-13-01', '2024-04-31', '2024-00-10', ' 2024-01-01',
    '2024-01-01T00:00:00Z', '20240101', 20240101, null, new Date('2024-01-01')]) {
    assert.throws(() => V.validateUtcDate(day, 'd'), ValidationError, String(day));
  }
});

test('L1 validators: safe integers and non-empty strings', () => {
  assert.equal(V.validatePositiveInt(1, 'q'), 1);
  assert.equal(V.validateNonNegativeInt(0, 'q'), 0);
  assert.equal(V.validateNonNegativeInt(Number.MAX_SAFE_INTEGER, 'q'), Number.MAX_SAFE_INTEGER);
  for (const value of [0, -1, 1.5, '3', NaN, Infinity, 2 ** 53, null]) assert.throws(() => V.validatePositiveInt(value, 'q'), ValidationError);
  for (const value of [-1, 0.5, '0', NaN, -Infinity]) assert.throws(() => V.validateNonNegativeInt(value, 'q'), ValidationError);
  assert.equal(V.validateNonEmptyString('  hi there ', 'n'), 'hi there');
  assert.equal(V.validateNonEmptyString('x'.repeat(200), 'n'), 'x'.repeat(200));
  assert.equal(V.validateNonEmptyString(' ab ', 'n', 2), 'ab');
  for (const [value, max] of [['   ', 200], ['x'.repeat(201), 200], ['abc', 2], [5, 200], [null, 200]]) {
    assert.throws(() => V.validateNonEmptyString(value, 'n', max), ValidationError);
  }
});

test('L1 validators: todayUtc gives the UTC day across midnight and rejects invalid dates', () => {
  assert.equal(V.todayUtc(new Date('2024-03-01T23:59:59.999Z')), '2024-03-01');
  assert.equal(V.todayUtc(new Date('2024-03-02T00:00:00.000Z')), '2024-03-02');
  assert.equal(V.todayUtc(new Date('2024-12-31T23:59:59.999Z')), '2024-12-31');
  assert.equal(V.todayUtc(new Date('2025-01-01T05:30:00+08:00')), '2024-12-31');
  for (const value of [new Date('nope'), '2024-01-01', 0, null, undefined]) assert.throws(() => V.todayUtc(value), ValidationError);
});

// 2. jsonStore --------------------------------------------------------------------------------------------------------

test('L1 jsonStore: creates the folder, writes atomically and two instances see each other', t => {
  const dir = path.join(tempDir(t), 'nested', 'deeper');
  const a = createJsonStore(dir), b = createJsonStore(dir);
  assert.equal(a.getDataDir(), path.resolve(dir));
  assert.deepEqual(a.readCollection('skus'), []);
  a.writeCollection('skus', [{ sku: 'A1', n: 1 }]);
  assert.deepEqual(readJson(dir, 'skus.json'), [{ sku: 'A1', n: 1 }]);
  assert.deepEqual(b.readCollection('skus'), [{ sku: 'A1', n: 1 }]);
  b.writeCollection('bins', [{ binCode: 'X1' }]);
  a.writeCollection('skus', [{ sku: 'A1', n: 2 }]);
  assert.deepEqual(a.readCollection('bins'), [{ binCode: 'X1' }]);
  assert.deepEqual(b.readCollection('skus'), [{ sku: 'A1', n: 2 }]);
  assert.deepEqual(createJsonStore(dir).readCollection('skus'), [{ sku: 'A1', n: 2 }]);
  for (const name of fs.readdirSync(dir)) assert.ok(DATA_FILES.has(name), `unexpected file ${name}`);
});

test('L1 jsonStore: six id prefixes count independently and continue after a restart', t => {
  const dir = tempDir(t);
  const store = createJsonStore(dir);
  assert.equal(store.nextId('LOT'), 'LOT-000001');
  assert.equal(store.nextId('LOT'), 'LOT-000002');
  assert.equal(store.nextId('ORD'), 'ORD-000001');
  const again = createJsonStore(dir);
  assert.equal(again.nextId('LOT'), 'LOT-000003');
  assert.equal(again.nextId('RES'), 'RES-000001');
  assert.equal(store.nextId('ORD'), 'ORD-000002');
  for (const prefix of ['TRF', 'RMA', 'CNT']) assert.equal(again.nextId(prefix), `${prefix}-000001`);
  assert.deepEqual(readJson(dir, '_meta.json'), { schemaVersion: 2, counters: { LOT: 3, RES: 1, ORD: 2, TRF: 1, RMA: 1, CNT: 1, JRN: 0 } });
  for (const prefix of ['JRN', 'lot', 'XYZ', '']) assert.throws(() => store.nextId(prefix), ValidationError);
});

test('L1 jsonStore: appendJournal numbers entries and writes one JSON line ending in \\n each', t => {
  const dir = tempDir(t);
  const store = createJsonStore(dir);
  const entry = { at: '2025-03-10T08:00:00.000Z', type: 'INBOUND', warehouseId: 'WH1', binCode: 'A-01', sku: 'S1', lotCode: 'L1',
    qtyDelta: 5, refType: 'inbound', refId: 'LOT-000001', note: '' };
  assert.deepEqual(store.appendJournal(entry), { seq: 1, ...entry });
  assert.equal(store.appendJournal({ ...entry, qtyDelta: -2 }).seq, 2);
  assert.equal(createJsonStore(dir).appendJournal({ ...entry, qtyDelta: 1 }).seq, 3);
  const text = fs.readFileSync(path.join(dir, 'journal.jsonl'), 'utf8');
  assert.ok(text.endsWith('\n') && !text.includes('\r'));
  const lines = text.split('\n');
  assert.equal(lines.length, 4);
  assert.deepEqual(lines.slice(0, 3).map(line => JSON.parse(line).seq), [1, 2, 3]);
  assert.deepEqual(JSON.parse(lines[1]), { seq: 2, ...entry, qtyDelta: -2 });
  assert.equal(readJson(dir, '_meta.json').counters.JRN, 3);
});

test('L1 jsonStore: rejects unknown collections and non-arrays, and keeps deep copies', t => {
  const dir = tempDir(t);
  const store = createJsonStore(dir);
  assert.throws(() => store.readCollection('widgets'), ValidationError);
  assert.throws(() => store.writeCollection('widgets', []), ValidationError);
  for (const value of [{}, 'x', null, undefined]) assert.throws(() => store.writeCollection('skus', value), ValidationError);
  const records = [{ sku: 'A1', tags: ['x'] }];
  store.writeCollection('skus', records);
  records[0].tags.push('y');
  const read = store.readCollection('skus');
  assert.deepEqual(read, [{ sku: 'A1', tags: ['x'] }]);
  read[0].tags.push('z');
  read.push({ sku: 'B1' });
  assert.deepEqual(store.readCollection('skus'), [{ sku: 'A1', tags: ['x'] }]);
  for (const name of ['skus', 'warehouses', 'bins', 'lots', 'reservations', 'orders', 'transfers', 'returns', 'counts']) {
    assert.ok(Array.isArray(store.readCollection(name)));
  }
});

// 3. inventoryModel ---------------------------------------------------------------------------------------------------

test('L1 inventoryModel: transitions of every record type, legal and illegal', () => {
  const legal = [['order', 'draft', 'allocated'], ['order', 'draft', 'backordered'], ['order', 'draft', 'cancelled'],
    ['order', 'backordered', 'allocated'], ['order', 'backordered', 'cancelled'], ['order', 'allocated', 'backordered'],
    ['order', 'allocated', 'picking'], ['order', 'allocated', 'cancelled'], ['order', 'picking', 'packed'], ['order', 'packed', 'shipped'],
    ['transfer', 'draft', 'in_transit'], ['transfer', 'draft', 'cancelled'], ['transfer', 'in_transit', 'received'],
    ['reservation', 'active', 'consumed'], ['reservation', 'active', 'released'], ['reservation', 'active', 'expired'],
    ['lot', 'active', 'expired'], ['return', 'open', 'closed'], ['count', 'open', 'posted']];
  for (const [type, from, to] of legal) assert.doesNotThrow(() => M.assertTransition(type, from, to), `${type} ${from}->${to}`);
  const illegal = [['order', 'packed', 'cancelled'], ['order', 'picking', 'cancelled'], ['order', 'shipped', 'cancelled'],
    ['order', 'backordered', 'backordered'], ['order', 'draft', 'shipped'], ['order', 'allocated', 'draft'], ['order', 'cancelled', 'draft'],
    ['order', 'draft', 'bogus'], ['transfer', 'in_transit', 'cancelled'], ['transfer', 'received', 'in_transit'],
    ['reservation', 'expired', 'active'], ['reservation', 'consumed', 'released'], ['lot', 'expired', 'active'],
    ['lot', 'quarantine', 'active'], ['return', 'closed', 'open'], ['count', 'posted', 'open']];
  for (const [type, from, to] of illegal) assert.throws(() => M.assertTransition(type, from, to), InvalidStateError, `${type} ${from}->${to}`);
  assert.throws(() => M.assertTransition('widget', 'a', 'b'), ValidationError);
});

test('L1 inventoryModel: isLotExpired compares the expiry day with the given day only', () => {
  assert.equal(M.isLotExpired({ expiresAt: '2025-03-10', status: 'active' }, '2025-03-10'), false);
  assert.equal(M.isLotExpired({ expiresAt: '2025-03-10', status: 'active' }, '2025-03-11'), true);
  assert.equal(M.isLotExpired({ expiresAt: '2025-03-10', status: 'active' }, '2025-03-09'), false);
  assert.equal(M.isLotExpired({ expiresAt: '2025-01-01', status: 'quarantine' }, '2025-03-10'), true);
  assert.equal(M.isLotExpired({ expiresAt: '2030-01-01', status: 'expired' }, '2025-03-10'), false);
  assert.equal(M.isLotExpired({ expiresAt: null, status: 'active' }, '2099-12-31'), false);
  for (const day of ['2025-3-11', '2025-02-30', null]) assert.throws(() => M.isLotExpired({ expiresAt: null }, day), ValidationError);
});

test('L1 inventoryModel: constants, computeVolume and cloneRecord', () => {
  assert.deepEqual([...M.BIN_KINDS], ['storage', 'quarantine']);
  assert.deepEqual([...M.LOT_STATUSES], ['active', 'quarantine', 'expired']);
  assert.deepEqual([...M.RESERVATION_STATUSES], ['active', 'consumed', 'released', 'expired']);
  assert.deepEqual([...M.ORDER_STATUSES], ['draft', 'backordered', 'allocated', 'picking', 'packed', 'shipped', 'cancelled']);
  assert.deepEqual([...M.TRANSFER_STATUSES], ['draft', 'in_transit', 'received', 'cancelled']);
  assert.deepEqual([...M.RETURN_STATUSES], ['open', 'closed']);
  assert.deepEqual([...M.COUNT_STATUSES], ['open', 'posted']);
  assert.deepEqual([...M.JOURNAL_TYPES], ['INBOUND', 'QUARANTINE_RELEASE', 'SCRAP', 'OUTBOUND', 'TRANSFER_OUT', 'TRANSFER_IN',
    'RETURN_RESTOCK', 'RETURN_QUARANTINE', 'RETURN_SCRAP', 'ADJUSTMENT', 'LOT_EXPIRED', 'MIGRATION_OPENING']);
  assert.equal(M.computeVolume(3, 4), 12);
  assert.equal(M.computeVolume(0, 5), 0);
  for (const [qty, volume] of [[1.5, 2], [-1, 2], ['3', 2], [2, NaN], [2 ** 40, 2 ** 20]]) {
    assert.throws(() => M.computeVolume(qty, volume), ValidationError);
  }
  const original = { id: 'ORD-000001', lines: [{ sku: 'A1', qty: 1 }], meta: { tags: ['x'] } };
  const copy = M.cloneRecord(original);
  assert.deepEqual(copy, original);
  copy.lines[0].qty = 9;
  copy.meta.tags.push('y');
  assert.deepEqual(original, { id: 'ORD-000001', lines: [{ sku: 'A1', qty: 1 }], meta: { tags: ['x'] } });
});

// 4. catalogService ---------------------------------------------------------------------------------------------------

test('L1 catalog: SKU creation, conflicts and stock policy rules', t => {
  const s = makeServices(t);
  const sku = s.catalog.createSku({ sku: ' GEAR-1 ', name: ' Gear ', unitVolume: 3 });
  assert.deepEqual(pick(sku, ['sku', 'name', 'unitVolume', 'reorderPoint', 'targetStock', 'orderMultiple', 'active', 'createdAt', 'updatedAt']),
    { sku: 'GEAR-1', name: 'Gear', unitVolume: 3, reorderPoint: 0, targetStock: 0, orderMultiple: 1, active: true,
      createdAt: '2025-03-10T08:00:00.000Z', updatedAt: '2025-03-10T08:00:00.000Z' });
  assertUnchanged(s.dir, () => s.catalog.createSku({ sku: 'GEAR-1', name: 'Again', unitVolume: 1 }), ConflictError);
  for (const bad of [{ reorderPoint: 10, targetStock: 5 }, { unitVolume: 0 }, { name: '  ' }, { name: 'x'.repeat(101) }, { sku: 'gear-2' },
    { orderMultiple: 0 }, { targetStock: -1 }, { unitVolume: 1.5 }]) {
    assert.throws(() => s.catalog.createSku({ sku: 'GEAR-2', name: 'G2', unitVolume: 1, ...bad }), ValidationError, JSON.stringify(bad));
  }
  assert.equal(s.catalog.createSku({ sku: 'GEAR-2', name: 'G2', unitVolume: 1, targetStock: 5 }).targetStock, 5);
  s.now.addMinutes(5);
  assert.throws(() => s.catalog.updateSkuPolicy('GEAR-1', { reorderPoint: 10 }), ValidationError);
  const updated = s.catalog.updateSkuPolicy('GEAR-1', { reorderPoint: 10, targetStock: 30, orderMultiple: 6, name: 'Big gear' });
  assert.deepEqual(pick(updated, ['name', 'reorderPoint', 'targetStock', 'orderMultiple', 'unitVolume', 'updatedAt', 'createdAt']),
    { name: 'Big gear', reorderPoint: 10, targetStock: 30, orderMultiple: 6, unitVolume: 3, updatedAt: '2025-03-10T08:05:00.000Z',
      createdAt: '2025-03-10T08:00:00.000Z' });
  assertUnchanged(s.dir, () => s.catalog.updateSkuPolicy('GEAR-1', { targetStock: 5 }), ValidationError);
  assert.throws(() => s.catalog.updateSkuPolicy('GEAR-1', { unitVolume: 9 }), ValidationError);
  assert.throws(() => s.catalog.updateSkuPolicy('NOPE-1', { name: 'x' }), NotFoundError);
  assert.throws(() => s.catalog.getSku('NOPE-1'), NotFoundError);
  assert.equal(s.catalog.getSku(' GEAR-1 ').targetStock, 30);
  assert.deepEqual(readJson(s.dir, 'skus.json').map(item => item.sku).sort(), ['GEAR-1', 'GEAR-2']);
  assert.deepEqual(s.catalog.listSkus().map(item => item.sku), ['GEAR-1', 'GEAR-2']);
});

test('L1 catalog: warehouses and bins, bin codes unique per warehouse, sorted listings', t => {
  const s = seed(makeServices(t));
  assert.throws(() => s.catalog.createWarehouse({ warehouseId: 'WH1', name: 'Dup' }), ConflictError);
  assert.throws(() => s.catalog.createWarehouse({ warehouseId: 'wh3', name: 'Lower' }), ValidationError);
  assert.deepEqual(s.catalog.listWarehouses().map(item => item.warehouseId), ['WH1', 'WH2']);
  assert.deepEqual(pick(s.catalog.getWarehouse('WH2'), ['warehouseId', 'name', 'active']), { warehouseId: 'WH2', name: 'Annex', active: true });
  assert.throws(() => s.catalog.getWarehouse('WH9'), NotFoundError);
  assertUnchanged(s.dir, () => s.catalog.createBin({ warehouseId: 'WH1', binCode: 'A-01', zone: 'A', maxVolume: 10 }), ConflictError);
  assert.throws(() => s.catalog.createBin({ warehouseId: 'WH9', binCode: 'A-01', zone: 'A', maxVolume: 10 }), NotFoundError);
  assert.throws(() => s.catalog.createBin({ warehouseId: 'WH1', binCode: 'C-01', zone: 'C', maxVolume: 10, kind: 'cold' }), ValidationError);
  assert.throws(() => s.catalog.createBin({ warehouseId: 'WH1', binCode: 'C-01', zone: 'C', maxVolume: 0 }), ValidationError);
  assert.throws(() => s.catalog.createBin({ warehouseId: 'WH1', binCode: 'C-01', zone: 'C-1', maxVolume: 5 }), ValidationError);
  const bin = s.catalog.createBin({ warehouseId: 'WH1', binCode: ' A-00 ', zone: 'Z', maxVolume: 50 });
  assert.deepEqual(pick(bin, ['warehouseId', 'binCode', 'zone', 'maxVolume', 'kind', 'active']),
    { warehouseId: 'WH1', binCode: 'A-00', zone: 'Z', maxVolume: 50, kind: 'storage', active: true });
  const codes = list => list.map(item => item.binCode);
  assert.deepEqual(codes(s.catalog.listBins('WH1')), ['A-01', 'A-02', 'B-01', 'Q-01', 'A-00']);
  assert.deepEqual(codes(s.catalog.listBins('WH1', { kind: 'quarantine' })), ['Q-01']);
  assert.deepEqual(codes(s.catalog.listBins('WH1', { zone: 'A' })), ['A-01', 'A-02']);
  assert.equal(s.catalog.deactivateBin('WH1', 'A-02').active, false);
  assert.deepEqual(codes(s.catalog.listBins('WH1', { activeOnly: true })), ['A-01', 'B-01', 'Q-01', 'A-00']);
  assert.deepEqual(codes(s.catalog.listBins('WH2')), ['A-01', 'Q-01']);
  assert.throws(() => s.catalog.listBins('WH9'), NotFoundError);
  assert.throws(() => s.catalog.deactivateBin('WH2', 'B-01'), NotFoundError);
});

test('L1 catalog: SKUs and bins with stock or open documents cannot be deactivated', t => {
  const s = seed(makeServices(t));
  receive(s, 'WH1', 'NUT-5', 'N1', null, [{ binCode: 'A-01', qty: 4 }]);
  assertUnchanged(s.dir, () => s.catalog.deactivateSku('NUT-5'), ConflictError);
  assertUnchanged(s.dir, () => s.catalog.deactivateBin('WH1', 'A-01'), ConflictError);
  const order = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'CRATE', qty: 1 }] });
  assert.throws(() => s.catalog.deactivateSku('CRATE'), ConflictError);
  s.orders.updateDraftLines(order.id, [{ sku: 'NUT-5', qty: 1 }]);
  const crate = s.catalog.deactivateSku('CRATE');
  assert.equal(crate.active, false);
  assert.equal(readJson(s.dir, 'skus.json').find(item => item.sku === 'CRATE').active, false);
  assert.deepEqual(s.catalog.listSkus({ activeOnly: true }).map(item => item.sku), ['BOLT-10', 'NUT-5']);
  assert.throws(() => s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'CRATE', qty: 1 }] }), InvalidStateError);
  assert.throws(() => receive(s, 'WH1', 'CRATE', 'C1', null, [{ binCode: 'A-02', qty: 1 }]), InvalidStateError);
  const lot = receive(s, 'WH1', 'BOLT-10', 'B1', null, [{ binCode: 'A-02', qty: 5 }]).lots[0];
  const transfer = s.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2',
    lines: [{ sku: 'BOLT-10', lotCode: 'B1', fromBinCode: 'A-02', qty: 2 }] });
  s.inbound.scrapLot(lot.id, { reason: 'damaged' });
  assert.throws(() => s.catalog.deactivateSku('BOLT-10'), ConflictError);
  s.transfers.cancelTransfer(transfer.id);
  assert.equal(s.catalog.deactivateSku('BOLT-10').active, false);
  assert.equal(s.catalog.deactivateBin('WH1', 'A-02').active, false);
  assert.throws(() => receive(s, 'WH1', 'NUT-5', 'N1', null, [{ binCode: 'A-02', qty: 1 }]), InvalidStateError);
});

test('L1 catalog: bin utilisation counts every lot status and rounds to two decimals', t => {
  const s = seed(makeServices(t));
  s.catalog.createBin({ warehouseId: 'WH1', binCode: 'C-01', zone: 'C', maxVolume: 30 });
  const empty = s.catalog.getBinUtilization('WH1', 'C-01');
  assert.deepEqual(empty, { warehouseId: 'WH1', binCode: 'C-01', zone: 'C', kind: 'storage', maxVolume: 30, usedVolume: 0,
    freeVolume: 30, utilizationPct: 0 });
  receive(s, 'WH1', 'NUT-5', 'N1', null, [{ binCode: 'C-01', qty: 10 }]);
  assert.equal(s.catalog.getBinUtilization('WH1', 'C-01').utilizationPct, 33.33);
  receive(s, 'WH1', 'NUT-5', 'N1', null, [{ binCode: 'C-01', qty: 10 }]);
  assert.deepEqual(pick(s.catalog.getBinUtilization('WH1', 'C-01'), ['usedVolume', 'freeVolume', 'utilizationPct']),
    { usedVolume: 20, freeVolume: 10, utilizationPct: 66.67 });
  receive(s, 'WH1', 'BOLT-10', 'B-OLD', '2025-03-12', [{ binCode: 'A-02', qty: 15 }]);
  receive(s, 'WH1', 'NUT-5', 'N-EXP', '2025-01-01', [{ binCode: 'Q-01', qty: 7 }], { quarantineIfExpired: true });
  s.now.set('2025-03-20T09:00:00.000Z');
  assert.deepEqual(pick(s.catalog.getBinUtilization('WH1', 'A-02'), ['usedVolume', 'utilizationPct']), { usedVolume: 30, utilizationPct: 15 });
  assert.deepEqual(pick(s.catalog.getBinUtilization('WH1', 'Q-01'), ['kind', 'usedVolume', 'freeVolume', 'utilizationPct']),
    { kind: 'quarantine', usedVolume: 7, freeVolume: 93, utilizationPct: 7 });
  assert.throws(() => s.catalog.getBinUtilization('WH2', 'C-01'), NotFoundError);
});

// 5. inboundService ---------------------------------------------------------------------------------------------------

test('L1 inbound: a multi-bin receipt is all or nothing and merges into existing lots', t => {
  const s = seed(makeServices(t));
  const crate = (allocations, extra) => receive(s, 'WH1', 'CRATE', 'C-1', null, allocations, extra);
  assertUnchanged(s.dir, () => crate([{ binCode: 'A-01', qty: 4 }, { binCode: 'B-01', qty: 3 }]), CapacityExceededError);
  for (const allocations of [[], [{ binCode: 'A-01', qty: 1 }, { binCode: ' A-01', qty: 1 }], [{ binCode: 'A-01', qty: 0 }], 'A-01']) {
    assert.throws(() => crate(allocations), ValidationError, JSON.stringify(allocations));
  }
  assert.throws(() => crate([{ binCode: 'Z-99', qty: 1 }]), NotFoundError);
  assert.throws(() => receive(s, 'WH9', 'CRATE', 'C-1', null, [{ binCode: 'A-01', qty: 1 }]), NotFoundError);
  assert.throws(() => receive(s, 'WH1', 'NOPE-1', 'C-1', null, [{ binCode: 'A-01', qty: 1 }]), NotFoundError);
  const result = crate([{ binCode: 'A-01', qty: 4 }, { binCode: 'B-01', qty: 2 }], { note: 'po-77' });
  assert.equal(result.totalQty, 6);
  assert.deepEqual(result.lots.map(lot => pick(lot, ['id', 'warehouseId', 'binCode', 'sku', 'lotCode', 'expiresAt', 'qty', 'status', 'receivedAt'])), [
    { id: 'LOT-000001', warehouseId: 'WH1', binCode: 'A-01', sku: 'CRATE', lotCode: 'C-1', expiresAt: null, qty: 4, status: 'active', receivedAt: '2025-03-10T08:00:00.000Z' },
    { id: 'LOT-000002', warehouseId: 'WH1', binCode: 'B-01', sku: 'CRATE', lotCode: 'C-1', expiresAt: null, qty: 2, status: 'active', receivedAt: '2025-03-10T08:00:00.000Z' },
  ]);
  assert.deepEqual(journalOf(s.dir).map(entry => pick(entry, ['seq', 'type', 'binCode', 'qtyDelta', 'refType', 'refId', 'note'])), [
    { seq: 1, type: 'INBOUND', binCode: 'A-01', qtyDelta: 4, refType: 'inbound', refId: 'LOT-000001', note: 'po-77' },
    { seq: 2, type: 'INBOUND', binCode: 'B-01', qtyDelta: 2, refType: 'inbound', refId: 'LOT-000002', note: 'po-77' },
  ]);
  s.now.addMinutes(30);
  const merged = crate([{ binCode: 'A-01', qty: 1 }]).lots[0];
  assert.deepEqual(pick(merged, ['id', 'qty', 'receivedAt']), { id: 'LOT-000001', qty: 5, receivedAt: '2025-03-10T08:00:00.000Z' });
  assertUnchanged(s.dir, () => crate([{ binCode: 'A-01', qty: 1 }]), CapacityExceededError);
  assert.equal(readJson(s.dir, '_meta.json').counters.LOT, 2);
  assert.equal(journalOf(s.dir).at(-1).note, '');
  assertLedger(s.dir);
});

test('L1 inbound: expired goods only into quarantine on request, and one expiry per lot', t => {
  const s = seed(makeServices(t));
  assertUnchanged(s.dir, () => receive(s, 'WH1', 'NUT-5', 'N-OLD', '2025-03-09', [{ binCode: 'Q-01', qty: 3 }]), ValidationError);
  assert.throws(() => receive(s, 'WH1', 'NUT-5', 'N-OLD', '2025-03-09', [{ binCode: 'A-01', qty: 3 }], { quarantineIfExpired: true }), ValidationError);
  const quarantined = receive(s, 'WH1', 'NUT-5', 'N-OLD', '2025-03-09', [{ binCode: 'Q-01', qty: 3 }], { quarantineIfExpired: true }).lots[0];
  assert.deepEqual(pick(quarantined, ['binCode', 'status', 'qty', 'expiresAt']), { binCode: 'Q-01', status: 'quarantine', qty: 3, expiresAt: '2025-03-09' });
  const today = receive(s, 'WH1', 'NUT-5', 'N-TODAY', '2025-03-10', [{ binCode: 'A-01', qty: 2 }], { quarantineIfExpired: true }).lots[0];
  assert.deepEqual(pick(today, ['binCode', 'status']), { binCode: 'A-01', status: 'active' });
  assert.throws(() => receive(s, 'WH1', 'NUT-5', 'N-NEW', '2025-04-01', [{ binCode: 'Q-01', qty: 1 }]), ValidationError);
  assertUnchanged(s.dir, () => receive(s, 'WH2', 'NUT-5', 'N-TODAY', '2025-04-01', [{ binCode: 'A-01', qty: 1 }]), ConflictError);
  assert.throws(() => receive(s, 'WH1', 'NUT-5', 'N-TODAY', null, [{ binCode: 'A-02', qty: 1 }]), ConflictError);
  assert.throws(() => receive(s, 'WH1', 'NUT-5', 'N-TODAY', '2025-3-10', [{ binCode: 'A-02', qty: 1 }]), ValidationError);
  assert.equal(receive(s, 'WH2', 'NUT-5', 'N-TODAY', '2025-03-10', [{ binCode: 'A-01', qty: 1 }]).lots[0].status, 'active');
  assert.equal(receive(s, 'WH1', 'BOLT-10', 'N-TODAY', '2025-06-30', [{ binCode: 'A-02', qty: 1 }]).lots[0].expiresAt, '2025-06-30');
  assert.deepEqual(stockOf(s, 'WH1', 'NUT-5'), { physical: 5, available: 2, reserved: 0, quarantined: 3, expired: 0 });
  assertLedger(s.dir);
});

test('L1 inbound: releasing quarantine writes a pair of entries and expired lots stay put', t => {
  const s = seed(makeServices(t));
  const sheet = s.stocktake.openCountSheet({ warehouseId: 'WH1', binCodes: ['Q-01'], maxAutoAdjust: 10 });
  s.stocktake.recordCounts(sheet.id, [{ binCode: 'Q-01', sku: 'NUT-5', lotCode: 'N-Q', countedQty: 8, expiresAt: '2025-06-01' }]);
  s.stocktake.postCountSheet(sheet.id);
  const lot = lotAt(s, 'WH1', 'Q-01', 'NUT-5', 'N-Q');
  assert.equal(lot.status, 'quarantine');
  s.now.addMinutes(10);
  assertUnchanged(s.dir, () => s.inbound.releaseQuarantine(lot.id, { targetBinCode: 'A-01', qty: 9 }), InsufficientStockError);
  assert.throws(() => s.inbound.releaseQuarantine(lot.id, { targetBinCode: 'Q-01', qty: 1 }), ValidationError);
  assert.throws(() => s.inbound.releaseQuarantine(lot.id, { targetBinCode: 'Z-01', qty: 1 }), NotFoundError);
  assert.throws(() => s.inbound.releaseQuarantine('LOT-999999', { targetBinCode: 'A-01', qty: 1 }), NotFoundError);
  const before = journalOf(s.dir).length;
  const { sourceLot, targetLot } = s.inbound.releaseQuarantine(lot.id, { targetBinCode: 'A-01', qty: 3, note: 'passed QA' });
  assert.deepEqual(pick(sourceLot, ['id', 'qty', 'status']), { id: lot.id, qty: 5, status: 'quarantine' });
  assert.deepEqual(pick(targetLot, ['binCode', 'qty', 'status', 'expiresAt', 'receivedAt']),
    { binCode: 'A-01', qty: 3, status: 'active', expiresAt: '2025-06-01', receivedAt: lot.receivedAt });
  assert.notEqual(targetLot.id, lot.id);
  assert.deepEqual(journalOf(s.dir).slice(before).map(entry => pick(entry, ['type', 'binCode', 'qtyDelta', 'refType', 'refId', 'note'])), [
    { type: 'QUARANTINE_RELEASE', binCode: 'Q-01', qtyDelta: -3, refType: 'lot', refId: lot.id, note: 'passed QA' },
    { type: 'QUARANTINE_RELEASE', binCode: 'A-01', qtyDelta: 3, refType: 'lot', refId: lot.id, note: 'passed QA' },
  ]);
  assert.throws(() => s.inbound.releaseQuarantine(targetLot.id, { targetBinCode: 'A-02', qty: 1 }), InvalidStateError);
  const rest = s.inbound.releaseQuarantine(lot.id, { targetBinCode: 'A-01' });
  assert.deepEqual([rest.sourceLot.qty, rest.targetLot.qty, rest.targetLot.id], [0, 8, targetLot.id]);
  const old = receive(s, 'WH1', 'NUT-5', 'N-OLD', '2025-03-01', [{ binCode: 'Q-01', qty: 2 }], { quarantineIfExpired: true }).lots[0];
  assertUnchanged(s.dir, () => s.inbound.releaseQuarantine(old.id, { targetBinCode: 'A-01', qty: 1 }), InvalidStateError);
  assertLedger(s.dir);
});

test('L1 inbound: scrapping never eats into reserved stock', t => {
  const s = seed(makeServices(t));
  const lot = receive(s, 'WH1', 'BOLT-10', 'B1', '2025-08-01', [{ binCode: 'A-01', qty: 10 }]).lots[0];
  const order = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'BOLT-10', qty: 6 }] });
  s.allocation.reserveForOrder({ orderId: order.id, warehouseId: 'WH1', lines: [{ sku: 'BOLT-10', qty: 6 }] });
  assertUnchanged(s.dir, () => s.inbound.scrapLot(lot.id, { qty: 5, reason: 'wet' }), InsufficientStockError);
  assert.throws(() => s.inbound.scrapLot(lot.id, { qty: 1, reason: '  ' }), ValidationError);
  assert.throws(() => s.inbound.scrapLot(lot.id, { qty: 0, reason: 'x' }), ValidationError);
  assert.throws(() => s.inbound.scrapLot('LOT-424242', { qty: 1, reason: 'x' }), NotFoundError);
  const scrapped = s.inbound.scrapLot(lot.id, { qty: 4, reason: 'wet' });
  assert.equal(scrapped.qty, 6);
  assert.deepEqual(pick(journalOf(s.dir).at(-1), ['type', 'binCode', 'qtyDelta', 'refType', 'refId', 'note']),
    { type: 'SCRAP', binCode: 'A-01', qtyDelta: -4, refType: 'lot', refId: lot.id, note: 'wet' });
  assert.throws(() => s.inbound.scrapLot(lot.id, { qty: 7, reason: 'x' }), InsufficientStockError);
  assert.throws(() => s.inbound.scrapLot(lot.id, { reason: 'all of it' }), InsufficientStockError);
  s.allocation.releaseOrderReservations(order.id);
  assert.equal(s.inbound.scrapLot(lot.id, { reason: 'all of it' }).qty, 0);
  assert.equal(lotAt(s, 'WH1', 'A-01', 'BOLT-10', 'B1').qty, 0);
  assertLedger(s.dir);
});

// 6. allocationService ------------------------------------------------------------------------------------------------

test('L1 allocation: first-expiry-first-out over five keys, one reservation per lot', t => {
  const s = seed(makeServices(t));
  receive(s, 'WH1', 'BOLT-10', 'L-OLD', '2025-03-11', [{ binCode: 'A-01', qty: 4 }]);
  receive(s, 'WH1', 'BOLT-10', 'L-Z', '2025-04-01', [{ binCode: 'A-02', qty: 2 }]);
  s.now.addMinutes(1);
  receive(s, 'WH1', 'BOLT-10', 'L-Y', '2025-04-01', [{ binCode: 'A-01', qty: 2 }]);
  receive(s, 'WH1', 'BOLT-10', 'L-X', '2025-04-01', [{ binCode: 'B-01', qty: 1 }, { binCode: 'A-02', qty: 1 }]);
  receive(s, 'WH1', 'BOLT-10', 'L-N', null, [{ binCode: 'A-01', qty: 10 }]);
  receive(s, 'WH1', 'BOLT-10', 'L-E', '2025-03-20', [{ binCode: 'A-01', qty: 1 }]);
  receive(s, 'WH2', 'BOLT-10', 'L-W', '2025-03-15', [{ binCode: 'A-01', qty: 5 }]);
  s.now.set('2025-03-12T10:00:00.000Z');
  const order = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'BOLT-10', qty: 9 }] });
  const result = s.allocation.reserveForOrder({ orderId: order.id, warehouseId: 'WH1', lines: [{ sku: 'BOLT-10', qty: 9 }] });
  assert.deepEqual(result.shortages, []);
  assert.deepEqual(result.reservations.map(item => [item.lotCode, item.binCode, item.qty]),
    [['L-E', 'A-01', 1], ['L-Z', 'A-02', 2], ['L-X', 'A-02', 1], ['L-X', 'B-01', 1], ['L-Y', 'A-01', 2], ['L-N', 'A-01', 2]]);
  const first = result.reservations[0];
  assert.deepEqual(pick(first, ['id', 'orderId', 'warehouseId', 'sku', 'status', 'createdAt', 'expiresAt']), {
    id: 'RES-000001', orderId: order.id, warehouseId: 'WH1', sku: 'BOLT-10', status: 'active',
    createdAt: '2025-03-12T10:00:00.000Z', expiresAt: '2025-03-12T12:00:00.000Z' });
  assert.equal(first.lotId, lotAt(s, 'WH1', 'A-01', 'BOLT-10', 'L-E').id);
  assert.deepEqual(readJson(s.dir, 'reservations.json').map(item => item.id),
    ['RES-000001', 'RES-000002', 'RES-000003', 'RES-000004', 'RES-000005', 'RES-000006']);
  const order2 = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C2', lines: [{ sku: 'BOLT-10', qty: 3 }] });
  const second = s.allocation.reserveForOrder({ orderId: order2.id, warehouseId: 'WH1', lines: [{ sku: 'BOLT-10', qty: 3 }], ttlMinutes: 15 });
  assert.deepEqual(second.reservations.map(item => [item.lotCode, item.qty, item.expiresAt]), [['L-N', 3, '2025-03-12T10:15:00.000Z']]);
  assert.deepEqual(stockOf(s, 'WH1', 'BOLT-10'), { physical: 21, available: 5, reserved: 12, quarantined: 0, expired: 4 });
});

test('L1 allocation: all or nothing throws with the shortages and writes nothing; partial keeps what it can', t => {
  const s = seed(makeServices(t));
  receive(s, 'WH1', 'NUT-5', 'N1', null, [{ binCode: 'A-01', qty: 3 }]);
  receive(s, 'WH1', 'BOLT-10', 'B1', null, [{ binCode: 'A-01', qty: 10 }]);
  const order = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'NUT-5', qty: 5 }, { sku: 'BOLT-10', qty: 4 }] });
  const lines = [{ sku: 'NUT-5', qty: 5 }, { sku: 'BOLT-10', qty: 4 }, { sku: 'CRATE', qty: 1 }];
  let error;
  const before = diskState(s.dir);
  try { s.allocation.reserveForOrder({ orderId: order.id, warehouseId: 'WH1', lines }); } catch (caught) { error = caught; }
  assert.ok(error instanceof InsufficientStockError);
  assert.deepEqual(error.details, { shortages: [{ sku: 'NUT-5', qty: 2 }, { sku: 'CRATE', qty: 1 }] });
  assert.deepEqual(diskState(s.dir), before);
  assert.throws(() => s.allocation.reserveForOrder({ orderId: order.id, warehouseId: 'WH1', lines: [{ sku: 'NUT-5', qty: 1 }, { sku: 'NUT-5', qty: 1 }] }), ValidationError);
  assert.throws(() => s.allocation.reserveForOrder({ orderId: 'ORD-999999', warehouseId: 'WH1', lines: [{ sku: 'NUT-5', qty: 1 }] }), NotFoundError);
  assert.throws(() => s.allocation.reserveForOrder({ orderId: order.id, warehouseId: 'WH1', lines: [{ sku: 'NUT-5', qty: 1 }], ttlMinutes: 0 }), ValidationError);
  const partial = s.allocation.reserveForOrder({ orderId: order.id, warehouseId: 'WH1', lines, allowPartial: true });
  assert.deepEqual(partial.reservations.map(item => [item.sku, item.qty]), [['NUT-5', 3], ['BOLT-10', 4]]);
  assert.deepEqual(partial.shortages, [{ sku: 'NUT-5', qty: 2 }, { sku: 'CRATE', qty: 1 }]);
  assert.deepEqual(stockOf(s, 'WH1', 'NUT-5'), { physical: 3, available: 0, reserved: 3, quarantined: 0, expired: 0 });
  const stored = s.orders.getOrder(order.id);
  assert.equal(stored.status, 'draft');
  assert.deepEqual(stored.lines.map(line => line.allocatedQty), [0, 0]);
});

test('L1 allocation: timed-out reservations expire at the exact instant; summaries split five ways', t => {
  const s = seed(makeServices(t));
  receive(s, 'WH1', 'BOLT-10', 'B1', '2025-03-15', [{ binCode: 'A-01', qty: 10 }]);
  receive(s, 'WH1', 'BOLT-10', 'B-Q', '2025-01-01', [{ binCode: 'Q-01', qty: 5 }], { quarantineIfExpired: true });
  const o1 = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'BOLT-10', qty: 4 }] });
  const o2 = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C2', lines: [{ sku: 'BOLT-10', qty: 2 }] });
  s.allocation.reserveForOrder({ orderId: o1.id, warehouseId: 'WH1', lines: [{ sku: 'BOLT-10', qty: 4 }], ttlMinutes: 30 });
  s.allocation.reserveForOrder({ orderId: o2.id, warehouseId: 'WH1', lines: [{ sku: 'BOLT-10', qty: 2 }] });
  assert.deepEqual(summary(s, 'WH1', 'BOLT-10'),
    { warehouseId: 'WH1', sku: 'BOLT-10', physical: 15, available: 4, reserved: 6, quarantined: 5, expired: 0 });
  s.now.addMinutes(29);
  assert.deepEqual(s.allocation.expireStaleReservations(), { expiredCount: 0, affectedOrderIds: [] });
  s.now.addMinutes(1);
  assert.deepEqual(s.allocation.expireStaleReservations(), { expiredCount: 1, affectedOrderIds: [o1.id] });
  assert.deepEqual(s.allocation.expireStaleReservations(), { expiredCount: 0, affectedOrderIds: [] });
  assert.deepEqual(readJson(s.dir, 'reservations.json').map(item => item.status), ['expired', 'active']);
  assert.deepEqual(stockOf(s, 'WH1', 'BOLT-10'), { physical: 15, available: 8, reserved: 2, quarantined: 5, expired: 0 });
  assert.deepEqual(s.allocation.releaseOrderReservations(o2.id), { releasedCount: 1, releasedQty: 2 });
  assert.deepEqual(s.allocation.releaseOrderReservations(o2.id), { releasedCount: 0, releasedQty: 0 });
  s.now.set('2025-03-15T23:59:59.000Z');
  assert.deepEqual(stockOf(s, 'WH1', 'BOLT-10'), { physical: 15, available: 10, reserved: 0, quarantined: 5, expired: 0 });
  s.now.set('2025-03-16T00:00:00.000Z');
  assert.deepEqual(stockOf(s, 'WH1', 'BOLT-10'), { physical: 15, available: 0, reserved: 0, quarantined: 5, expired: 10 });
  receive(s, 'WH1', 'NUT-5', 'N1', null, [{ binCode: 'B-01', qty: 2 }]);
  const lots = s.allocation.listLots({ warehouseId: 'WH1' });
  assert.deepEqual(lots.map(lot => [lot.binCode, lot.sku, lot.lotCode]), [['A-01', 'BOLT-10', 'B1'], ['B-01', 'NUT-5', 'N1'], ['Q-01', 'BOLT-10', 'B-Q']]);
  s.inbound.scrapLot(lots[1].id, { reason: 'gone' });
  assert.deepEqual(s.allocation.listLots({ sku: 'NUT-5' }), []);
  assert.equal(s.allocation.listLots({ sku: 'NUT-5', includeEmpty: true })[0].qty, 0);
  assert.deepEqual(s.allocation.listLots({ status: 'quarantine' }).map(lot => lot.lotCode), ['B-Q']);
  assert.throws(() => summary(s, 'WH9', 'BOLT-10'), NotFoundError);
});

// 7. orderService -----------------------------------------------------------------------------------------------------

test('L1 orders: drafts are created with the full record and reject duplicate or inactive SKUs', t => {
  const s = seed(makeServices(t));
  const order = s.orders.createOrder({ warehouseId: 'WH1', customerId: '  ACME ', lines: [{ sku: 'BOLT-10', qty: 3 }, { sku: ' NUT-5', qty: 1 }], note: 'rush' });
  assert.deepEqual(pick(order, ['id', 'warehouseId', 'customerId', 'note', 'status', 'lines', 'shortages', 'pickedLots', 'parcels', 'carrier',
    'trackingNo', 'cancelReason', 'statusHistory', 'createdAt', 'updatedAt']), {
    id: 'ORD-000001', warehouseId: 'WH1', customerId: 'ACME', note: 'rush', status: 'draft',
    lines: [{ sku: 'BOLT-10', orderedQty: 3, allocatedQty: 0, pickedQty: 0, shippedQty: 0 },
      { sku: 'NUT-5', orderedQty: 1, allocatedQty: 0, pickedQty: 0, shippedQty: 0 }],
    shortages: [], pickedLots: [], parcels: [], carrier: null, trackingNo: null, cancelReason: null,
    statusHistory: [{ status: 'draft', at: '2025-03-10T08:00:00.000Z' }], createdAt: '2025-03-10T08:00:00.000Z', updatedAt: '2025-03-10T08:00:00.000Z' });
  assert.deepEqual(s.orders.getOrder(order.id), readJson(s.dir, 'orders.json')[0]);
  const make = (lines, extra = {}) => () => s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines, ...extra });
  assertUnchanged(s.dir, make([{ sku: 'NUT-5', qty: 1 }, { sku: 'NUT-5', qty: 2 }]), ValidationError);
  for (const [lines, extra] of [[[]], [[{ sku: 'NUT-5', qty: 0 }]], [[{ sku: 'nut-5', qty: 1 }]], [[{ sku: 'NUT-5', qty: 1 }], { customerId: 'x'.repeat(65) }],
    [[{ sku: 'NUT-5', qty: 1 }], { customerId: ' ' }], [[{ sku: 'NUT-5', qty: 1 }], { note: 'x'.repeat(201) }]]) {
    assert.throws(make(lines, extra), ValidationError, JSON.stringify([lines, extra]));
  }
  assert.throws(make([{ sku: 'GHOST-1', qty: 1 }]), NotFoundError);
  assert.throws(make([{ sku: 'NUT-5', qty: 1 }], { warehouseId: 'WH9' }), NotFoundError);
  s.catalog.deactivateSku('CRATE');
  assertUnchanged(s.dir, make([{ sku: 'NUT-5', qty: 1 }, { sku: 'CRATE', qty: 1 }]), InvalidStateError);
  assert.equal(make([{ sku: 'NUT-5', qty: 1 }])().id, 'ORD-000002');
  assert.throws(() => s.orders.getOrder('ORD-000099'), NotFoundError);
});

// Creates, allocates, packs (exactly the pick list) and ships an order.
function shipNew(s, lines, { warehouseId = 'WH1', customerId = 'C1', maxBoxVolume = 1000 } = {}) {
  const order = s.orders.createOrder({ warehouseId, customerId, lines });
  const { pickList } = s.fulfillment.allocateOrder(order.id);
  s.fulfillment.pickAndPack(order.id, pickedFromPickList(pickList), { maxBoxVolume });
  return s.fulfillment.shipOrder(order.id, { carrier: 'DHL', trackingNo: `T-${order.id}` });
}

test('L1 orders: only draft lines can be replaced', t => {
  const s = seed(makeServices(t));
  receive(s, 'WH1', 'NUT-5', 'N1', null, [{ binCode: 'A-01', qty: 9 }]);
  const order = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'BOLT-10', qty: 3 }] });
  s.now.addMinutes(7);
  const updated = s.orders.updateDraftLines(order.id, [{ sku: 'NUT-5', qty: 2 }, { sku: 'CRATE', qty: 1 }]);
  assert.deepEqual(updated.lines, [{ sku: 'NUT-5', orderedQty: 2, allocatedQty: 0, pickedQty: 0, shippedQty: 0 },
    { sku: 'CRATE', orderedQty: 1, allocatedQty: 0, pickedQty: 0, shippedQty: 0 }]);
  assert.equal(updated.updatedAt, '2025-03-10T08:07:00.000Z');
  assert.equal(updated.status, 'draft');
  assertUnchanged(s.dir, () => s.orders.updateDraftLines(order.id, [{ sku: 'NUT-5', qty: 1 }, { sku: 'NUT-5', qty: 1 }]), ValidationError);
  assert.throws(() => s.orders.updateDraftLines(order.id, []), ValidationError);
  assert.throws(() => s.orders.updateDraftLines('ORD-000404', [{ sku: 'NUT-5', qty: 1 }]), NotFoundError);
  s.orders.updateDraftLines(order.id, [{ sku: 'NUT-5', qty: 4 }]);
  assert.equal(s.fulfillment.allocateOrder(order.id).order.status, 'allocated');
  assertUnchanged(s.dir, () => s.orders.updateDraftLines(order.id, [{ sku: 'NUT-5', qty: 1 }]), InvalidStateError);
  const other = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C2', lines: [{ sku: 'NUT-5', qty: 1 }] });
  s.fulfillment.cancelOrder(other.id);
  assert.throws(() => s.orders.updateDraftLines(other.id, [{ sku: 'NUT-5', qty: 2 }]), InvalidStateError);
  assert.deepEqual(s.orders.getOrder(order.id).lines.map(line => [line.sku, line.orderedQty]), [['NUT-5', 4]]);
});

test('L1 orders: listing filters by warehouse, status, customer and an inclusive date range', t => {
  const s = seed(makeServices(t));
  const make = (warehouseId, customerId) => s.orders.createOrder({ warehouseId, customerId, lines: [{ sku: 'NUT-5', qty: 1 }] }).id;
  const a = make('WH1', 'C1');
  s.now.set('2025-03-11T23:59:59.000Z');
  const b = make('WH2', 'C2');
  const c = make('WH1', 'C1');
  s.now.set('2025-03-12T00:00:00.000Z');
  const d = make('WH1', 'C3');
  s.fulfillment.cancelOrder(d);
  s.now.set('2025-03-08T00:00:00.000Z');
  const ids = filter => s.orders.listOrders(filter).map(order => order.id);
  assert.deepEqual(ids(), [a, b, c, d]);
  assert.deepEqual(ids({}), [a, b, c, d]);
  assert.deepEqual(ids({ warehouseId: 'WH1' }), [a, c, d]);
  assert.deepEqual(ids({ status: 'cancelled' }), [d]);
  assert.deepEqual(ids({ customerId: 'C1' }), [a, c]);
  assert.deepEqual(ids({ from: '2025-03-11', to: '2025-03-11' }), [b, c]);
  assert.deepEqual(ids({ from: '2025-03-11' }), [b, c, d]);
  assert.deepEqual(ids({ to: '2025-03-10' }), [a]);
  assert.deepEqual(ids({ warehouseId: 'WH1', from: '2025-03-12', status: 'draft' }), []);
  assert.throws(() => s.orders.listOrders({ from: '2025-03-12', to: '2025-03-11' }), ValidationError);
  assert.throws(() => s.orders.listOrders({ from: '2025-3-1' }), ValidationError);
});

// 8. transferService --------------------------------------------------------------------------------------------------

test('L1 transfers: drafts need two warehouses and storage source bins; only drafts can be cancelled', t => {
  const s = seed(makeServices(t));
  const line = { sku: 'BOLT-10', lotCode: 'B1', fromBinCode: 'A-01', qty: 2 };
  const make = (lines, extra = {}) => () => s.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2', lines, ...extra });
  assertUnchanged(s.dir, make([line], { toWarehouseId: 'WH1' }), ValidationError);
  for (const lines of [[], [line, { ...line, qty: 3 }], [{ ...line, qty: 0 }], [{ ...line, fromBinCode: 'Q-01' }], [{ ...line, lotCode: 'b1' }]]) {
    assert.throws(make(lines), ValidationError, JSON.stringify(lines));
  }
  assert.throws(make([{ ...line, fromBinCode: 'Z-01' }]), NotFoundError);
  assert.throws(make([{ ...line, sku: 'GHOST-1' }]), NotFoundError);
  assert.throws(make([line], { toWarehouseId: 'WH9' }), NotFoundError);
  const transfer = make([line, { ...line, fromBinCode: 'A-02' }], { note: 'rebalance' })();
  assert.deepEqual(pick(transfer, ['id', 'fromWarehouseId', 'toWarehouseId', 'note', 'status', 'lines', 'createdAt', 'dispatchedAt', 'receivedAt', 'cancelledAt']), {
    id: 'TRF-000001', fromWarehouseId: 'WH1', toWarehouseId: 'WH2', note: 'rebalance', status: 'draft',
    lines: [{ ...line, expiresAt: null, toBinCode: null }, { ...line, fromBinCode: 'A-02', expiresAt: null, toBinCode: null }],
    createdAt: '2025-03-10T08:00:00.000Z', dispatchedAt: null, receivedAt: null, cancelledAt: null });
  const placements = transfer.lines.map(item => ({ sku: item.sku, lotCode: item.lotCode, fromBinCode: item.fromBinCode, toBinCode: 'A-01' }));
  assert.throws(() => s.transfers.receiveTransfer(transfer.id, placements), InvalidStateError);
  s.now.addMinutes(3);
  const cancelled = s.transfers.cancelTransfer(transfer.id);
  assert.deepEqual(pick(cancelled, ['status', 'cancelledAt']), { status: 'cancelled', cancelledAt: '2025-03-10T08:03:00.000Z' });
  assertUnchanged(s.dir, () => s.transfers.cancelTransfer(transfer.id), InvalidStateError);
  assert.throws(() => s.transfers.dispatchTransfer(transfer.id), InvalidStateError);
  const back = s.transfers.createTransfer({ fromWarehouseId: 'WH2', toWarehouseId: 'WH1', lines: [{ ...line, qty: 1 }] });
  assert.equal(back.id, 'TRF-000002');
  assert.deepEqual(s.transfers.listTransfers().map(item => item.id), ['TRF-000001', 'TRF-000002']);
  assert.deepEqual(s.transfers.listTransfers({ fromWarehouseId: 'WH2' }).map(item => item.id), ['TRF-000002']);
  assert.deepEqual(s.transfers.listTransfers({ status: 'cancelled', toWarehouseId: 'WH2' }).map(item => item.id), ['TRF-000001']);
  assert.deepEqual(s.transfers.getTransfer('TRF-000002'), back);
  assert.throws(() => s.transfers.getTransfer('TRF-000009'), NotFoundError);
});

test('L1 transfers: dispatch checks free stock line by line and takes the whole transfer or nothing', t => {
  const s = seed(makeServices(t));
  const lot = receive(s, 'WH1', 'BOLT-10', 'B1', '2025-06-01', [{ binCode: 'A-01', qty: 10 }]).lots[0];
  receive(s, 'WH1', 'NUT-5', 'N-SOON', '2025-03-11', [{ binCode: 'A-02', qty: 5 }]);
  const order = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'BOLT-10', qty: 6 }] });
  s.allocation.reserveForOrder({ orderId: order.id, warehouseId: 'WH1', lines: [{ sku: 'BOLT-10', qty: 6 }] });
  const create = lines => s.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2', lines });
  const big = create([{ sku: 'BOLT-10', lotCode: 'B1', fromBinCode: 'A-01', qty: 5 }]);
  assertUnchanged(s.dir, () => s.transfers.dispatchTransfer(big.id), InsufficientStockError);
  const mixed = create([{ sku: 'BOLT-10', lotCode: 'B1', fromBinCode: 'A-01', qty: 4 }, { sku: 'NUT-5', lotCode: 'N-GONE', fromBinCode: 'A-01', qty: 1 }]);
  assertUnchanged(s.dir, () => s.transfers.dispatchTransfer(mixed.id), InvalidStateError);
  const soon = create([{ sku: 'NUT-5', lotCode: 'N-SOON', fromBinCode: 'A-02', qty: 2 }]);
  const ok = create([{ sku: 'BOLT-10', lotCode: 'B1', fromBinCode: 'A-01', qty: 4 }]);
  s.now.addMinutes(15);
  const sent = s.transfers.dispatchTransfer(ok.id);
  assert.deepEqual(pick(sent, ['status', 'dispatchedAt']), { status: 'in_transit', dispatchedAt: '2025-03-10T08:15:00.000Z' });
  assert.equal(sent.lines[0].expiresAt, '2025-06-01');
  assert.equal(lotAt(s, 'WH1', 'A-01', 'BOLT-10', 'B1').qty, 6);
  assert.deepEqual(pick(journalOf(s.dir).at(-1), ['type', 'warehouseId', 'binCode', 'sku', 'lotCode', 'qtyDelta', 'refType', 'refId']),
    { type: 'TRANSFER_OUT', warehouseId: 'WH1', binCode: 'A-01', sku: 'BOLT-10', lotCode: 'B1', qtyDelta: -4, refType: 'transfer', refId: ok.id });
  assert.deepEqual(stockOf(s, 'WH1', 'BOLT-10'), { physical: 6, available: 0, reserved: 6, quarantined: 0, expired: 0 });
  assert.throws(() => s.transfers.dispatchTransfer(ok.id), InvalidStateError);
  assert.equal(lot.id, lotAt(s, 'WH1', 'A-01', 'BOLT-10', 'B1').id);
  s.now.set('2025-03-12T08:00:00.000Z');
  assertUnchanged(s.dir, () => s.transfers.dispatchTransfer(soon.id), InvalidStateError);
  assertLedger(s.dir);
});

test('L1 transfers: receiving checks the summed volume per target bin and lands expired goods as expired', t => {
  const s = seed(makeServices(t));
  s.catalog.createBin({ warehouseId: 'WH2', binCode: 'B-01', zone: 'B', maxVolume: 100 });
  receive(s, 'WH1', 'CRATE', 'C1', null, [{ binCode: 'A-02', qty: 3 }]);
  receive(s, 'WH1', 'BOLT-10', 'B-SHORT', '2025-03-11', [{ binCode: 'A-01', qty: 50 }]);
  const transfer = s.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2', lines: [
    { sku: 'CRATE', lotCode: 'C1', fromBinCode: 'A-02', qty: 3 }, { sku: 'BOLT-10', lotCode: 'B-SHORT', fromBinCode: 'A-01', qty: 50 }] });
  s.transfers.dispatchTransfer(transfer.id);
  const crate = { sku: 'CRATE', lotCode: 'C1', fromBinCode: 'A-02', toBinCode: 'A-01' };
  const bolt = { sku: 'BOLT-10', lotCode: 'B-SHORT', fromBinCode: 'A-01', toBinCode: 'A-01' };
  s.now.set('2025-03-12T09:00:00.000Z');
  assertUnchanged(s.dir, () => s.transfers.receiveTransfer(transfer.id, [crate, bolt]), CapacityExceededError);
  for (const placements of [[crate], [crate, bolt, crate], [crate, { ...bolt, lotCode: 'B-OTHER' }], [crate, { ...bolt, toBinCode: 'Q-01' }]]) {
    assert.throws(() => s.transfers.receiveTransfer(transfer.id, placements), ValidationError, JSON.stringify(placements));
  }
  assert.throws(() => s.transfers.receiveTransfer(transfer.id, [crate, { ...bolt, toBinCode: 'Z-01' }]), NotFoundError);
  const received = s.transfers.receiveTransfer(transfer.id, [{ ...bolt, toBinCode: 'B-01' }, crate]);
  assert.deepEqual(pick(received, ['status', 'receivedAt']), { status: 'received', receivedAt: '2025-03-12T09:00:00.000Z' });
  assert.deepEqual(received.lines.map(line => line.toBinCode), ['A-01', 'B-01']);
  assert.deepEqual(pick(lotAt(s, 'WH2', 'A-01', 'CRATE', 'C1'), ['status', 'qty', 'expiresAt', 'receivedAt']),
    { status: 'active', qty: 3, expiresAt: null, receivedAt: '2025-03-12T09:00:00.000Z' });
  assert.deepEqual(pick(lotAt(s, 'WH2', 'B-01', 'BOLT-10', 'B-SHORT'), ['status', 'qty', 'expiresAt']), { status: 'expired', qty: 50, expiresAt: '2025-03-11' });
  assert.deepEqual(journalOf(s.dir).slice(-2).map(entry => pick(entry, ['type', 'warehouseId', 'binCode', 'qtyDelta', 'refType', 'refId'])), [
    { type: 'TRANSFER_IN', warehouseId: 'WH2', binCode: 'A-01', qtyDelta: 3, refType: 'transfer', refId: transfer.id },
    { type: 'TRANSFER_IN', warehouseId: 'WH2', binCode: 'B-01', qtyDelta: 50, refType: 'transfer', refId: transfer.id },
  ]);
  assert.deepEqual(stockOf(s, 'WH2', 'BOLT-10'), { physical: 50, available: 0, reserved: 0, quarantined: 0, expired: 50 });
  assert.equal(s.catalog.getBinUtilization('WH2', 'B-01').utilizationPct, 100);
  assert.throws(() => s.transfers.receiveTransfer(transfer.id, [crate, { ...bolt, toBinCode: 'B-01' }]), InvalidStateError);
  assertLedger(s.dir);
});

// 9. returnService ----------------------------------------------------------------------------------------------------

test('L1 returns: only shipped lots can come back, at most what was picked across all returns', t => {
  const s = seed(makeServices(t));
  receive(s, 'WH1', 'BOLT-10', 'R-1', '2025-06-01', [{ binCode: 'A-01', qty: 3 }, { binCode: 'A-02', qty: 2 }]);
  receive(s, 'WH1', 'NUT-5', 'N-1', null, [{ binCode: 'A-01', qty: 4 }]);
  const draft = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C9', lines: [{ sku: 'NUT-5', qty: 1 }] });
  assert.throws(() => s.returns.createReturn({ orderId: draft.id, lines: [{ sku: 'NUT-5', lotCode: 'N-1', qty: 1 }] }), InvalidStateError);
  const order = shipNew(s, [{ sku: 'BOLT-10', qty: 5 }, { sku: 'NUT-5', qty: 1 }]);
  const make = lines => () => s.returns.createReturn({ orderId: order.id, lines, reason: 'damaged' });
  assertUnchanged(s.dir, make([{ sku: 'BOLT-10', lotCode: 'R-1', qty: 6 }]), ValidationError);
  for (const lines of [[{ sku: 'BOLT-10', lotCode: 'R-9', qty: 1 }], [{ sku: 'CRATE', lotCode: 'R-1', qty: 1 }], [],
    [{ sku: 'BOLT-10', lotCode: 'R-1', qty: 1 }, { sku: 'BOLT-10', lotCode: 'R-1', qty: 1 }], [{ sku: 'BOLT-10', lotCode: 'R-1', qty: 0 }]]) {
    assert.throws(make(lines), ValidationError, JSON.stringify(lines));
  }
  assert.throws(() => s.returns.createReturn({ orderId: 'ORD-999999', lines: [{ sku: 'NUT-5', lotCode: 'N-1', qty: 1 }] }), NotFoundError);
  const first = make([{ sku: 'BOLT-10', lotCode: 'R-1', qty: 3 }, { sku: 'NUT-5', lotCode: 'N-1', qty: 1 }])();
  assert.deepEqual(pick(first, ['id', 'orderId', 'warehouseId', 'reason', 'status', 'lines', 'createdAt', 'closedAt']), {
    id: 'RMA-000001', orderId: order.id, warehouseId: 'WH1', reason: 'damaged', status: 'open',
    lines: [{ sku: 'BOLT-10', lotCode: 'R-1', qty: 3, disposition: null, targetBinCode: null, inspectedAt: null, note: '' },
      { sku: 'NUT-5', lotCode: 'N-1', qty: 1, disposition: null, targetBinCode: null, inspectedAt: null, note: '' }],
    createdAt: '2025-03-10T08:00:00.000Z', closedAt: null });
  assertUnchanged(s.dir, make([{ sku: 'BOLT-10', lotCode: 'R-1', qty: 3 }]), ValidationError);
  assert.throws(make([{ sku: 'NUT-5', lotCode: 'N-1', qty: 1 }]), ValidationError);
  assert.equal(make([{ sku: 'BOLT-10', lotCode: 'R-1', qty: 2 }])().id, 'RMA-000002');
  assert.throws(make([{ sku: 'BOLT-10', lotCode: 'R-1', qty: 1 }]), ValidationError);
  assert.deepEqual(s.returns.listReturns({ orderId: order.id }).map(item => item.id), ['RMA-000001', 'RMA-000002']);
  assert.deepEqual(s.returns.listReturns({ status: 'closed' }), []);
});

test('L1 returns: restock, quarantine and scrap each follow their own bin, expiry and journal rules', t => {
  const s = seed(makeServices(t));
  receive(s, 'WH1', 'BOLT-10', 'R-1', '2025-06-01', [{ binCode: 'A-01', qty: 4 }]);
  receive(s, 'WH1', 'NUT-5', 'N-1', null, [{ binCode: 'A-01', qty: 2 }]);
  receive(s, 'WH1', 'CRATE', 'C-OLD', '2025-03-15', [{ binCode: 'A-02', qty: 1 }]);
  const order = shipNew(s, [{ sku: 'BOLT-10', qty: 4 }, { sku: 'NUT-5', qty: 2 }, { sku: 'CRATE', qty: 1 }]);
  const rma = s.returns.createReturn({ orderId: order.id, lines: [{ sku: 'BOLT-10', lotCode: 'R-1', qty: 2 },
    { sku: 'NUT-5', lotCode: 'N-1', qty: 2 }, { sku: 'CRATE', lotCode: 'C-OLD', qty: 1 }] });
  s.catalog.createBin({ warehouseId: 'WH1', binCode: 'T-01', zone: 'T', maxVolume: 1 });
  const inspect = (sku, lotCode, disposition, targetBinCode, note) => () =>
    s.returns.inspectReturnLine(rma.id, { sku, lotCode, disposition, targetBinCode, note });
  s.now.addMinutes(20);
  assert.throws(inspect('NUT-5', 'N-1', 'restock', 'Q-01'), ValidationError);
  assertUnchanged(s.dir, inspect('NUT-5', 'N-1', 'restock', 'T-01'), CapacityExceededError);
  const restocked = inspect('NUT-5', 'N-1', 'restock', 'A-02', 'as new')();
  assert.deepEqual(restocked.lines[1], { sku: 'NUT-5', lotCode: 'N-1', qty: 2, disposition: 'restock', targetBinCode: 'A-02',
    inspectedAt: '2025-03-10T08:20:00.000Z', note: 'as new' });
  assert.equal(restocked.status, 'open');
  assert.deepEqual(pick(lotAt(s, 'WH1', 'A-02', 'NUT-5', 'N-1'), ['qty', 'status', 'expiresAt']), { qty: 2, status: 'active', expiresAt: null });
  assert.deepEqual(pick(journalOf(s.dir).at(-1), ['type', 'warehouseId', 'binCode', 'sku', 'lotCode', 'qtyDelta', 'refType', 'refId', 'note']),
    { type: 'RETURN_RESTOCK', warehouseId: 'WH1', binCode: 'A-02', sku: 'NUT-5', lotCode: 'N-1', qtyDelta: 2, refType: 'return', refId: rma.id, note: 'as new' });
  assert.throws(inspect('BOLT-10', 'R-1', 'quarantine', 'A-01'), ValidationError);
  inspect('BOLT-10', 'R-1', 'quarantine', 'Q-01')();
  assert.deepEqual(pick(lotAt(s, 'WH1', 'Q-01', 'BOLT-10', 'R-1'), ['qty', 'status', 'expiresAt']), { qty: 2, status: 'quarantine', expiresAt: '2025-06-01' });
  assert.deepEqual(pick(journalOf(s.dir).at(-1), ['type', 'binCode', 'qtyDelta']), { type: 'RETURN_QUARANTINE', binCode: 'Q-01', qtyDelta: 2 });
  s.now.set('2025-03-16T10:00:00.000Z');
  assertUnchanged(s.dir, inspect('CRATE', 'C-OLD', 'restock', 'A-02'), InvalidStateError);
  assert.throws(inspect('CRATE', 'C-OLD', 'scrap', 'A-02'), ValidationError);
  const closed = inspect('CRATE', 'C-OLD', 'scrap')();
  assert.deepEqual(pick(closed, ['status', 'closedAt']), { status: 'closed', closedAt: '2025-03-16T10:00:00.000Z' });
  assert.deepEqual(pick(journalOf(s.dir).at(-1), ['type', 'warehouseId', 'binCode', 'sku', 'lotCode', 'qtyDelta', 'refType', 'refId', 'note']),
    { type: 'RETURN_SCRAP', warehouseId: 'WH1', binCode: null, sku: 'CRATE', lotCode: 'C-OLD', qtyDelta: 0, refType: 'return', refId: rma.id, note: 'scrapped 1' });
  assertLedger(s.dir);
});

test('L1 returns: each line is inspected once and the return closes itself', t => {
  const s = seed(makeServices(t));
  receive(s, 'WH1', 'BOLT-10', 'R-1', null, [{ binCode: 'A-01', qty: 4 }]);
  receive(s, 'WH1', 'NUT-5', 'N-1', null, [{ binCode: 'A-01', qty: 2 }]);
  const order = shipNew(s, [{ sku: 'BOLT-10', qty: 3 }, { sku: 'NUT-5', qty: 2 }]);
  const rma = s.returns.createReturn({ orderId: order.id, lines: [{ sku: 'BOLT-10', lotCode: 'R-1', qty: 1 }, { sku: 'NUT-5', lotCode: 'N-1', qty: 2 }] });
  const inspect = (sku, lotCode, disposition, targetBinCode = null, note) => () =>
    s.returns.inspectReturnLine(rma.id, { sku, lotCode, disposition, targetBinCode, note });
  const first = inspect('BOLT-10', 'R-1', 'scrap', null, 'crushed')();
  assert.deepEqual(pick(first.lines[0], ['disposition', 'targetBinCode', 'note']), { disposition: 'scrap', targetBinCode: null, note: 'crushed' });
  assert.equal(journalOf(s.dir).at(-1).note, 'crushed');
  assertUnchanged(s.dir, inspect('BOLT-10', 'R-1', 'restock', 'A-02'), ConflictError);
  assert.throws(inspect('CRATE', 'X-1', 'scrap'), NotFoundError);
  assert.throws(inspect('NUT-5', 'N-1', 'donate'), ValidationError);
  assert.throws(() => s.returns.inspectReturnLine('RMA-000404', { sku: 'NUT-5', lotCode: 'N-1', disposition: 'scrap' }), NotFoundError);
  const closed = inspect('NUT-5', 'N-1', 'restock', 'A-01')();
  assert.equal(closed.status, 'closed');
  assert.equal(closed.closedAt, '2025-03-10T08:00:00.000Z');
  assertUnchanged(s.dir, inspect('NUT-5', 'N-1', 'scrap'), InvalidStateError);
  assert.deepEqual(s.returns.getReturn(rma.id), closed);
  assert.deepEqual(s.returns.listReturns({ status: 'closed' }).map(item => item.id), [rma.id]);
  assert.deepEqual(s.returns.listReturns({ warehouseId: 'WH2' }), []);
  assert.throws(() => s.returns.createReturn({ orderId: order.id, lines: [{ sku: 'BOLT-10', lotCode: 'R-1', qty: 3 }] }), ValidationError);
  assert.equal(s.returns.createReturn({ orderId: order.id, lines: [{ sku: 'BOLT-10', lotCode: 'R-1', qty: 2 }] }).status, 'open');
  assert.equal(lotAt(s, 'WH1', 'A-01', 'NUT-5', 'N-1').qty, 2);
  assertLedger(s.dir);
});

// 10. stocktakeService ------------------------------------------------------------------------------------------------

test('L1 stocktake: a sheet snapshots its bins, takes found stock as new items and refuses to post uncounted', t => {
  const s = seed(makeServices(t));
  receive(s, 'WH1', 'BOLT-10', 'L1', '2025-08-01', [{ binCode: 'A-01', qty: 10 }]);
  receive(s, 'WH1', 'NUT-5', 'N1', null, [{ binCode: 'A-01', qty: 5 }]);
  receive(s, 'WH1', 'NUT-5', 'N2', null, [{ binCode: 'B-01', qty: 4 }]);
  const empty = receive(s, 'WH1', 'CRATE', 'C0', null, [{ binCode: 'A-01', qty: 1 }]).lots[0];
  s.inbound.scrapLot(empty.id, { reason: 'broken' });
  const open = input => () => s.stocktake.openCountSheet({ warehouseId: 'WH1', ...input });
  for (const input of [{ binCodes: ['A-01', 'A-01'] }, { binCodes: [] }, { maxAutoAdjust: -1 }]) assert.throws(open(input), ValidationError);
  assertUnchanged(s.dir, open({ binCodes: ['A-01', 'Z-01'] }), NotFoundError);
  const sheet = open({ binCodes: ['B-01', 'A-01'] })();
  assert.deepEqual(pick(sheet, ['id', 'warehouseId', 'status', 'maxAutoAdjust', 'binCodes', 'approvedBy', 'createdAt', 'postedAt']), {
    id: 'CNT-000001', warehouseId: 'WH1', status: 'open', maxAutoAdjust: 5, binCodes: ['A-01', 'B-01'], approvedBy: null,
    createdAt: '2025-03-10T08:00:00.000Z', postedAt: null });
  assert.deepEqual(sheet.items, [
    { binCode: 'A-01', sku: 'BOLT-10', lotCode: 'L1', expiresAt: '2025-08-01', status: 'active', expectedQty: 10, countedQty: null, variance: null },
    { binCode: 'A-01', sku: 'NUT-5', lotCode: 'N1', expiresAt: null, status: 'active', expectedQty: 5, countedQty: null, variance: null },
    { binCode: 'B-01', sku: 'NUT-5', lotCode: 'N2', expiresAt: null, status: 'active', expectedQty: 4, countedQty: null, variance: null },
  ]);
  assert.deepEqual(open({})().binCodes, ['A-01', 'A-02', 'B-01', 'Q-01']);
  const record = entries => () => s.stocktake.recordCounts(sheet.id, entries);
  assert.throws(record([{ binCode: 'A-02', sku: 'NUT-5', lotCode: 'N1', countedQty: 1 }]), ValidationError);
  assert.throws(record([{ binCode: 'B-01', sku: 'CRATE', lotCode: 'C-NEW', countedQty: 0 }]), ValidationError);
  assert.throws(record([{ binCode: 'A-01', sku: 'NUT-5', lotCode: 'N1', countedQty: -1 }]), ValidationError);
  assert.throws(record([{ binCode: 'A-01', sku: 'GHOST-1', lotCode: 'N1', countedQty: 1 }]), NotFoundError);
  assertUnchanged(s.dir, record([{ binCode: 'B-01', sku: 'BOLT-10', lotCode: 'L1', countedQty: 2, expiresAt: '2025-09-09' }]), ConflictError);
  const recorded = record([{ binCode: 'A-01', sku: 'BOLT-10', lotCode: 'L1', countedQty: 9 },
    { binCode: 'B-01', sku: 'BOLT-10', lotCode: 'L1', countedQty: 2, expiresAt: '2025-08-01' },
    { binCode: 'B-01', sku: 'CRATE', lotCode: 'C-NEW', countedQty: 1 }])();
  assert.deepEqual(recorded.items.map(item => [item.binCode, item.sku, item.lotCode, item.expiresAt, item.status, item.expectedQty, item.countedQty, item.variance]), [
    ['A-01', 'BOLT-10', 'L1', '2025-08-01', 'active', 10, 9, -1], ['A-01', 'NUT-5', 'N1', null, 'active', 5, null, null],
    ['B-01', 'BOLT-10', 'L1', '2025-08-01', 'active', 0, 2, 2], ['B-01', 'CRATE', 'C-NEW', null, 'active', 0, 1, 1],
    ['B-01', 'NUT-5', 'N2', null, 'active', 4, null, null]]);
  assertUnchanged(s.dir, () => s.stocktake.postCountSheet(sheet.id), ValidationError);
  record([{ binCode: 'A-01', sku: 'NUT-5', lotCode: 'N1', countedQty: 5 }, { binCode: 'B-01', sku: 'NUT-5', lotCode: 'N2', countedQty: 3 },
    { binCode: 'A-01', sku: 'BOLT-10', lotCode: 'L1', countedQty: 10 }])();
  const before = journalOf(s.dir).length;
  s.now.addMinutes(45);
  const posted = s.stocktake.postCountSheet(sheet.id);
  assert.deepEqual(pick(posted, ['status', 'postedAt', 'approvedBy']), { status: 'posted', postedAt: '2025-03-10T08:45:00.000Z', approvedBy: null });
  assert.deepEqual(journalOf(s.dir).slice(before).map(entry => pick(entry, ['type', 'binCode', 'sku', 'lotCode', 'qtyDelta', 'refType', 'refId', 'note'])), [
    { type: 'ADJUSTMENT', binCode: 'B-01', sku: 'BOLT-10', lotCode: 'L1', qtyDelta: 2, refType: 'count', refId: sheet.id, note: 'auto' },
    { type: 'ADJUSTMENT', binCode: 'B-01', sku: 'CRATE', lotCode: 'C-NEW', qtyDelta: 1, refType: 'count', refId: sheet.id, note: 'auto' },
    { type: 'ADJUSTMENT', binCode: 'B-01', sku: 'NUT-5', lotCode: 'N2', qtyDelta: -1, refType: 'count', refId: sheet.id, note: 'auto' },
  ]);
  assert.deepEqual(pick(lotAt(s, 'WH1', 'B-01', 'BOLT-10', 'L1'), ['qty', 'status', 'expiresAt', 'receivedAt']),
    { qty: 2, status: 'active', expiresAt: '2025-08-01', receivedAt: '2025-03-10T08:45:00.000Z' });
  assert.equal(lotAt(s, 'WH1', 'B-01', 'NUT-5', 'N2').qty, 3);
  assertLedger(s.dir);
});

test('L1 stocktake: large differences need a named approver; small ones post automatically', t => {
  const s = seed(makeServices(t));
  receive(s, 'WH1', 'BOLT-10', 'L1', null, [{ binCode: 'A-01', qty: 10 }]);
  receive(s, 'WH1', 'NUT-5', 'N1', null, [{ binCode: 'A-01', qty: 5 }]);
  const sheet = s.stocktake.openCountSheet({ warehouseId: 'WH1', binCodes: ['A-01'], maxAutoAdjust: 2 });
  s.stocktake.recordCounts(sheet.id, [{ binCode: 'A-01', sku: 'BOLT-10', lotCode: 'L1', countedQty: 7 },
    { binCode: 'A-01', sku: 'NUT-5', lotCode: 'N1', countedQty: 7 }]);
  assertUnchanged(s.dir, () => s.stocktake.postCountSheet(sheet.id), ValidationError);
  assert.throws(() => s.stocktake.postCountSheet(sheet.id, { approvedBy: '  ' }), ValidationError);
  const posted = s.stocktake.postCountSheet(sheet.id, { approvedBy: ' Ann ' });
  assert.deepEqual(pick(posted, ['status', 'approvedBy']), { status: 'posted', approvedBy: 'Ann' });
  assert.deepEqual(journalOf(s.dir).slice(-2).map(entry => [entry.lotCode, entry.qtyDelta, entry.note]), [['L1', -3, 'approved:Ann'], ['N1', 2, 'approved:Ann']]);
  const small = s.stocktake.openCountSheet({ warehouseId: 'WH1', binCodes: ['A-01'], maxAutoAdjust: 2 });
  s.stocktake.recordCounts(small.id, [{ binCode: 'A-01', sku: 'BOLT-10', lotCode: 'L1', countedQty: 9 },
    { binCode: 'A-01', sku: 'NUT-5', lotCode: 'N1', countedQty: 7 }]);
  const auto = s.stocktake.postCountSheet(small.id);
  assert.equal(auto.approvedBy, null);
  assert.deepEqual(journalOf(s.dir).slice(-1).map(entry => [entry.lotCode, entry.qtyDelta, entry.note]), [['L1', 2, 'auto']]);
  assert.equal(lotAt(s, 'WH1', 'A-01', 'BOLT-10', 'L1').qty, 9);
  assertUnchanged(s.dir, () => s.stocktake.postCountSheet(small.id), InvalidStateError);
  assert.throws(() => s.stocktake.recordCounts(small.id, [{ binCode: 'A-01', sku: 'NUT-5', lotCode: 'N1', countedQty: 1 }]), InvalidStateError);
  assert.deepEqual(s.stocktake.getCountSheet(small.id), auto);
  assert.deepEqual(s.stocktake.listCountSheets({ warehouseId: 'WH1', status: 'posted' }).map(item => item.id), [sheet.id, small.id]);
  assert.deepEqual(s.stocktake.listCountSheets({ status: 'open' }), []);
  assert.throws(() => s.stocktake.getCountSheet('CNT-000404'), NotFoundError);
});

test('L1 stocktake: shortfalls never cut into reservations and surpluses must fit the bin net of shortfalls', t => {
  const s = seed(makeServices(t));
  receive(s, 'WH1', 'BOLT-10', 'L1', null, [{ binCode: 'A-01', qty: 10 }]);
  receive(s, 'WH1', 'NUT-5', 'N1', null, [{ binCode: 'B-01', qty: 90 }]);
  const order = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'BOLT-10', qty: 8 }] });
  s.allocation.reserveForOrder({ orderId: order.id, warehouseId: 'WH1', lines: [{ sku: 'BOLT-10', qty: 8 }] });
  const first = s.stocktake.openCountSheet({ warehouseId: 'WH1', binCodes: ['A-01'], maxAutoAdjust: 10 });
  s.stocktake.recordCounts(first.id, [{ binCode: 'A-01', sku: 'BOLT-10', lotCode: 'L1', countedQty: 7 }]);
  assertUnchanged(s.dir, () => s.stocktake.postCountSheet(first.id), InsufficientStockError);
  s.stocktake.recordCounts(first.id, [{ binCode: 'A-01', sku: 'BOLT-10', lotCode: 'L1', countedQty: 8 }]);
  s.stocktake.postCountSheet(first.id);
  assert.deepEqual(stockOf(s, 'WH1', 'BOLT-10'), { physical: 8, available: 0, reserved: 8, quarantined: 0, expired: 0 });
  const second = s.stocktake.openCountSheet({ warehouseId: 'WH1', binCodes: ['B-01'], maxAutoAdjust: 100 });
  s.stocktake.recordCounts(second.id, [{ binCode: 'B-01', sku: 'NUT-5', lotCode: 'N1', countedQty: 95 },
    { binCode: 'B-01', sku: 'CRATE', lotCode: 'C1', countedQty: 1 }]);
  assertUnchanged(s.dir, () => s.stocktake.postCountSheet(second.id), CapacityExceededError);
  s.stocktake.recordCounts(second.id, [{ binCode: 'B-01', sku: 'NUT-5', lotCode: 'N1', countedQty: 60 }]);
  s.stocktake.postCountSheet(second.id);
  assert.deepEqual(pick(s.catalog.getBinUtilization('WH1', 'B-01'), ['usedVolume', 'utilizationPct']), { usedVolume: 100, utilizationPct: 100 });
  assertLedger(s.dir);
});

test('L1 stocktake: a sheet whose stock moved since it was opened cannot post', t => {
  const s = seed(makeServices(t));
  receive(s, 'WH1', 'NUT-5', 'N1', null, [{ binCode: 'A-01', qty: 5 }]);
  const a = s.stocktake.openCountSheet({ warehouseId: 'WH1', binCodes: ['A-01'] });
  const b = s.stocktake.openCountSheet({ warehouseId: 'WH1', binCodes: ['A-01'] });
  s.stocktake.recordCounts(a.id, [{ binCode: 'A-01', sku: 'NUT-5', lotCode: 'N1', countedQty: 6 }]);
  s.stocktake.recordCounts(b.id, [{ binCode: 'A-01', sku: 'NUT-5', lotCode: 'N1', countedQty: 4 }]);
  s.stocktake.postCountSheet(a.id);
  assertUnchanged(s.dir, () => s.stocktake.postCountSheet(b.id), ConflictError);
  assert.equal(s.stocktake.getCountSheet(b.id).status, 'open');
  const c = s.stocktake.openCountSheet({ warehouseId: 'WH1', binCodes: ['A-01'] });
  s.stocktake.recordCounts(c.id, [{ binCode: 'A-01', sku: 'NUT-5', lotCode: 'N1', countedQty: 6 },
    { binCode: 'A-01', sku: 'NUT-5', lotCode: 'N-X', countedQty: 2 }]);
  receive(s, 'WH1', 'NUT-5', 'N-X', null, [{ binCode: 'A-01', qty: 1 }]);
  assertUnchanged(s.dir, () => s.stocktake.postCountSheet(c.id), ConflictError);
  assert.equal(lotAt(s, 'WH1', 'A-01', 'NUT-5', 'N1').qty, 6);
  assertLedger(s.dir);
});

// 11. fulfillmentWorkflow ---------------------------------------------------------------------------------------------

const reservationsOf = s => s.store.readCollection('reservations');

test('L1 fulfillment: all or nothing reserves nothing when short; partial keeps what it can and later runs top up only the gap', t => {
  const s = seed(makeServices(t));
  receive(s, 'WH1', 'BOLT-10', 'B1', '2025-06-01', [{ binCode: 'A-01', qty: 5 }]);
  receive(s, 'WH1', 'NUT-5', 'N1', null, [{ binCode: 'A-01', qty: 2 }]);
  const order = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'BOLT-10', qty: 8 }, { sku: 'NUT-5', qty: 2 }] });
  assert.throws(() => allocate(s, order.id, { mode: 'greedy' }), ValidationError);
  assert.throws(() => allocate(s, order.id, { ttlMinutes: 0 }), ValidationError);
  assert.throws(() => allocate(s, 'ORD-000404'), NotFoundError);
  const none = allocate(s, order.id);
  assert.equal(none.order.status, 'backordered');
  assert.deepEqual(none.shortages, [{ sku: 'BOLT-10', qty: 8 }, { sku: 'NUT-5', qty: 2 }]);
  assert.deepEqual(none.order.shortages, none.shortages);
  assert.deepEqual(none.pickList, []);
  assert.deepEqual(reservationsOf(s), []);
  assert.deepEqual(none.order.lines.map(line => line.allocatedQty), [0, 0]);
  s.now.addMinutes(1);
  const partial = allocate(s, order.id, { mode: 'partial' });
  assert.deepEqual(pick(partial.order, ['status', 'shortages']), { status: 'backordered', shortages: [{ sku: 'BOLT-10', qty: 3 }] });
  assert.deepEqual(partial.order.lines.map(line => line.allocatedQty), [5, 2]);
  assert.deepEqual(partial.order.statusHistory.map(item => item.status), ['draft', 'backordered']);
  assert.deepEqual(partial.pickList.map(item => [item.sku, item.lotCode, item.qty]), [['BOLT-10', 'B1', 5], ['NUT-5', 'N1', 2]]);
  receive(s, 'WH1', 'BOLT-10', 'B2', '2025-07-01', [{ binCode: 'A-02', qty: 4 }]);
  s.now.addMinutes(1);
  const full = allocate(s, order.id);
  assert.deepEqual(pick(full.order, ['status', 'shortages']), { status: 'allocated', shortages: [] });
  assert.deepEqual(full.shortages, []);
  assert.deepEqual(full.order.lines.map(line => line.allocatedQty), [8, 2]);
  assert.deepEqual(full.order.statusHistory.at(-1), { status: 'allocated', at: '2025-03-10T08:02:00.000Z' });
  assert.deepEqual(reservationsOf(s).map(item => [item.lotCode, item.qty, item.status]), [['B1', 5, 'active'], ['N1', 2, 'active'], ['B2', 3, 'active']]);
  assert.deepEqual(full.pickList.map(item => [item.zone, item.binCode, item.sku, item.lotCode, item.qty]),
    [['A', 'A-01', 'BOLT-10', 'B1', 5], ['A', 'A-01', 'NUT-5', 'N1', 2], ['A', 'A-02', 'BOLT-10', 'B2', 3]]);
  assert.deepEqual(stockOf(s, 'WH1', 'BOLT-10'), { physical: 9, available: 1, reserved: 8, quarantined: 0, expired: 0 });
  assert.deepEqual(s.orders.getOrder(order.id), full.order);
  assertUnchanged(s.dir, () => allocate(s, order.id), InvalidStateError);
});

test('L1 fulfillment: the pick list follows zone, bin, SKU and lot and points at the live reservations', t => {
  const s = seed(makeServices(t));
  s.catalog.createBin({ warehouseId: 'WH1', binCode: 'Z-01', zone: 'A', maxVolume: 100 });
  receive(s, 'WH1', 'BOLT-10', 'P-1', '2025-05-01', [{ binCode: 'B-01', qty: 2 }]);
  receive(s, 'WH1', 'BOLT-10', 'P-2', '2025-05-02', [{ binCode: 'Z-01', qty: 2 }]);
  receive(s, 'WH1', 'BOLT-10', 'P-3', '2025-05-03', [{ binCode: 'A-02', qty: 2 }]);
  receive(s, 'WH1', 'NUT-5', 'P-1', '2025-05-01', [{ binCode: 'Z-01', qty: 1 }]);
  receive(s, 'WH1', 'NUT-5', 'N-0', null, [{ binCode: 'A-02', qty: 1 }]);
  const order = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'BOLT-10', qty: 6 }, { sku: 'NUT-5', qty: 2 }] });
  const { pickList } = allocate(s, order.id);
  assert.deepEqual(pickList.map(item => [item.zone, item.binCode, item.sku, item.lotCode, item.qty]), [
    ['A', 'A-02', 'BOLT-10', 'P-3', 2], ['A', 'A-02', 'NUT-5', 'N-0', 1], ['A', 'Z-01', 'BOLT-10', 'P-2', 2], ['A', 'Z-01', 'NUT-5', 'P-1', 1],
    ['B', 'B-01', 'BOLT-10', 'P-1', 2]]);
  const reservations = new Map(reservationsOf(s).map(item => [item.id, item]));
  assert.equal(reservations.size, 5);
  for (const item of pickList) {
    assert.deepEqual(Object.keys(item).sort(), ['binCode', 'lotCode', 'lotId', 'qty', 'reservationId', 'sku', 'zone']);
    const reservation = reservations.get(item.reservationId);
    assert.deepEqual(pick(reservation, ['orderId', 'lotId', 'binCode', 'sku', 'lotCode', 'qty', 'status']),
      { orderId: order.id, lotId: item.lotId, binCode: item.binCode, sku: item.sku, lotCode: item.lotCode, qty: item.qty, status: 'active' });
    assert.equal(lotAt(s, 'WH1', item.binCode, item.sku, item.lotCode).id, item.lotId);
  }
});

test('L1 fulfillment: packing is deterministic, rejects oversized units, mismatches and stale stock without changing anything', t => {
  const s = seed(makeServices(t));
  receive(s, 'WH1', 'BOLT-10', 'B-A', '2025-05-01', [{ binCode: 'A-01', qty: 3 }, { binCode: 'A-02', qty: 2 }]);
  receive(s, 'WH1', 'NUT-5', 'N-1', null, [{ binCode: 'A-01', qty: 3 }]);
  const order = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'NUT-5', qty: 3 }, { sku: 'BOLT-10', qty: 5 }] });
  const picked = pickedFromPickList(allocate(s, order.id).pickList);
  const pack = (items, maxBoxVolume, id = order.id) => () => s.fulfillment.pickAndPack(id, items, { maxBoxVolume });
  assertUnchanged(s.dir, pack(picked, 1), ValidationError);
  assert.throws(pack(picked, 0), ValidationError);
  assert.throws(pack(picked, undefined), ValidationError);
  assertUnchanged(s.dir, pack(picked.slice(1), 5), ValidationError);
  assert.throws(pack(picked.map(item => (item.sku === 'NUT-5' ? { ...item, binCode: 'A-02' } : item)), 5), ValidationError);
  assert.throws(pack([...picked, { sku: 'NUT-5', lotCode: 'N-1', binCode: 'A-01', qty: 1 }], 5), ValidationError);
  s.now.addMinutes(30);
  const split = [{ sku: 'NUT-5', lotCode: 'N-1', binCode: 'A-01', qty: 3 }, { sku: 'BOLT-10', lotCode: 'B-A', binCode: 'A-02', qty: 2 },
    { sku: 'BOLT-10', lotCode: 'B-A', binCode: 'A-01', qty: 1 }, { sku: 'BOLT-10', lotCode: 'B-A', binCode: 'A-01', qty: 2 }];
  const { order: packed, parcels } = pack(split, 5)();
  assert.deepEqual(parcels, [
    { boxNo: 1, volume: 4, items: [{ sku: 'BOLT-10', lotCode: 'B-A', qty: 2 }] },
    { boxNo: 2, volume: 4, items: [{ sku: 'BOLT-10', lotCode: 'B-A', qty: 2 }] },
    { boxNo: 3, volume: 5, items: [{ sku: 'BOLT-10', lotCode: 'B-A', qty: 1 }, { sku: 'NUT-5', lotCode: 'N-1', qty: 3 }] },
  ]);
  assert.deepEqual(packed.parcels, parcels);
  assert.equal(packed.status, 'packed');
  assert.deepEqual(packed.statusHistory.slice(-2), [{ status: 'picking', at: '2025-03-10T08:30:00.000Z' }, { status: 'packed', at: '2025-03-10T08:30:00.000Z' }]);
  const id = (bin, sku, lot) => lotAt(s, 'WH1', bin, sku, lot).id;
  assert.deepEqual(packed.pickedLots, [
    { sku: 'BOLT-10', lotCode: 'B-A', binCode: 'A-01', lotId: id('A-01', 'BOLT-10', 'B-A'), qty: 3 },
    { sku: 'BOLT-10', lotCode: 'B-A', binCode: 'A-02', lotId: id('A-02', 'BOLT-10', 'B-A'), qty: 2 },
    { sku: 'NUT-5', lotCode: 'N-1', binCode: 'A-01', lotId: id('A-01', 'NUT-5', 'N-1'), qty: 3 }]);
  assert.deepEqual(packed.lines, [{ sku: 'NUT-5', orderedQty: 3, allocatedQty: 3, pickedQty: 3, shippedQty: 0 },
    { sku: 'BOLT-10', orderedQty: 5, allocatedQty: 5, pickedQty: 5, shippedQty: 0 }]);
  assert.ok(reservationsOf(s).every(item => item.status === 'consumed'));
  assert.deepEqual(['A-01', 'A-02'].map(bin => lotAt(s, 'WH1', bin, 'BOLT-10', 'B-A').qty), [0, 0]);
  assert.deepEqual(journalOf(s.dir).slice(-3).map(entry => pick(entry, ['type', 'binCode', 'sku', 'qtyDelta', 'refType', 'refId'])), [
    { type: 'OUTBOUND', binCode: 'A-01', sku: 'BOLT-10', qtyDelta: -3, refType: 'order', refId: order.id },
    { type: 'OUTBOUND', binCode: 'A-02', sku: 'BOLT-10', qtyDelta: -2, refType: 'order', refId: order.id },
    { type: 'OUTBOUND', binCode: 'A-01', sku: 'NUT-5', qtyDelta: -3, refType: 'order', refId: order.id }]);
  assert.throws(pack(split, 5), InvalidStateError);
  receive(s, 'WH1', 'CRATE', 'C-SOON', '2025-03-11', [{ binCode: 'B-01', qty: 1 }]);
  const soon = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C2', lines: [{ sku: 'CRATE', qty: 1 }] });
  const soonPicked = pickedFromPickList(allocate(s, soon.id, { ttlMinutes: 10000 }).pickList);
  s.now.set('2025-03-12T08:00:00.000Z');
  assertUnchanged(s.dir, pack(soonPicked, 100, soon.id), InvalidStateError);
  receive(s, 'WH1', 'NUT-5', 'N-2', null, [{ binCode: 'A-02', qty: 1 }]);
  const quick = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C3', lines: [{ sku: 'NUT-5', qty: 1 }] });
  const quickPicked = pickedFromPickList(allocate(s, quick.id, { ttlMinutes: 10 }).pickList);
  s.now.addMinutes(10);
  assertUnchanged(s.dir, pack(quickPicked, 100, quick.id), InvalidStateError);
  assertLedger(s.dir);
});

test('L1 fulfillment: shipping needs a packed order; cancelling is only for open orders and releases their reservations', t => {
  const s = seed(makeServices(t));
  receive(s, 'WH1', 'NUT-5', 'N-1', null, [{ binCode: 'A-01', qty: 10 }]);
  const ship = (id, carrier, trackingNo) => () => s.fulfillment.shipOrder(id, { carrier, trackingNo });
  const cancel = (id, options) => () => s.fulfillment.cancelOrder(id, options);
  const a = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'NUT-5', qty: 2 }] });
  const { pickList } = allocate(s, a.id);
  assertUnchanged(s.dir, ship(a.id, 'DHL', '1'), InvalidStateError);
  s.fulfillment.pickAndPack(a.id, pickedFromPickList(pickList), { maxBoxVolume: 10 });
  assertUnchanged(s.dir, cancel(a.id), InvalidStateError);
  assert.throws(ship(a.id, ' ', '1'), ValidationError);
  assert.throws(ship(a.id, 'DHL', 'x'.repeat(65)), ValidationError);
  s.now.addMinutes(5);
  const shipped = ship(a.id, ' DHL ', 'TRK-1')();
  assert.deepEqual(pick(shipped, ['status', 'carrier', 'trackingNo']), { status: 'shipped', carrier: 'DHL', trackingNo: 'TRK-1' });
  assert.deepEqual(shipped.lines, [{ sku: 'NUT-5', orderedQty: 2, allocatedQty: 2, pickedQty: 2, shippedQty: 2 }]);
  assert.deepEqual(shipped.statusHistory.map(item => item.status), ['draft', 'allocated', 'picking', 'packed', 'shipped']);
  assert.equal(shipped.statusHistory.at(-1).at, '2025-03-10T08:05:00.000Z');
  assert.throws(cancel(a.id), InvalidStateError);
  assert.throws(ship(a.id, 'DHL', 'TRK-2'), InvalidStateError);
  const b = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C2', lines: [{ sku: 'NUT-5', qty: 3 }] });
  allocate(s, b.id);
  assert.deepEqual(stockOf(s, 'WH1', 'NUT-5'), { physical: 8, available: 5, reserved: 3, quarantined: 0, expired: 0 });
  const cancelled = cancel(b.id, { reason: 'customer' })();
  assert.deepEqual(pick(cancelled, ['status', 'cancelReason']), { status: 'cancelled', cancelReason: 'customer' });
  assert.equal(cancelled.lines[0].allocatedQty, 0);
  assert.deepEqual(cancelled.statusHistory.map(item => item.status), ['draft', 'allocated', 'cancelled']);
  assert.deepEqual(reservationsOf(s).filter(item => item.orderId === b.id).map(item => item.status), ['released']);
  assert.deepEqual(stockOf(s, 'WH1', 'NUT-5'), { physical: 8, available: 8, reserved: 0, quarantined: 0, expired: 0 });
  const c = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C3', lines: [{ sku: 'NUT-5', qty: 20 }] });
  assert.equal(allocate(s, c.id, { mode: 'partial' }).order.status, 'backordered');
  assert.equal(cancel(c.id)().cancelReason, '');
  assert.deepEqual(stockOf(s, 'WH1', 'NUT-5').reserved, 0);
  const d = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C4', lines: [{ sku: 'NUT-5', qty: 1 }] });
  assert.equal(cancel(d.id)().status, 'cancelled');
  assertUnchanged(s.dir, cancel(d.id), InvalidStateError);
  assert.throws(() => allocate(s, d.id), InvalidStateError);
});

// 12. analyticsWorkflow -----------------------------------------------------------------------------------------------

test('L1 analytics: the expiry sweep freezes lots, voids their reservations and sends short orders back to backordered', t => {
  const s = seed(makeServices(t));
  const old = receive(s, 'WH1', 'BOLT-10', 'B-OLD', '2025-03-12', [{ binCode: 'A-01', qty: 6 }]).lots[0];
  receive(s, 'WH1', 'BOLT-10', 'B-NEW', '2025-09-01', [{ binCode: 'A-02', qty: 2 }]);
  const other = receive(s, 'WH2', 'BOLT-10', 'B-W2', '2025-03-11', [{ binCode: 'A-01', qty: 3 }]).lots[0];
  const zero = receive(s, 'WH1', 'NUT-5', 'N-OLD', '2025-03-12', [{ binCode: 'B-01', qty: 2 }]).lots[0];
  s.inbound.scrapLot(zero.id, { reason: 'leak' });
  const o1 = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'BOLT-10', qty: 5 }] });
  const o2 = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C2', lines: [{ sku: 'BOLT-10', qty: 4 }] });
  allocate(s, o1.id, { ttlMinutes: 10000 });
  allocate(s, o2.id, { mode: 'partial', ttlMinutes: 10000 });
  s.now.set('2025-03-12T23:00:00.000Z');
  assert.deepEqual(s.analytics.sweepExpiredLots('WH1'), { expiredLotIds: [], invalidatedReservationIds: [], revertedOrderIds: [] });
  s.now.set('2025-03-13T06:00:00.000Z');
  const onOld = reservationsOf(s).filter(item => item.lotId === old.id).map(item => item.id).sort();
  assert.equal(onOld.length, 2);
  const before = journalOf(s.dir).length;
  assert.deepEqual(s.analytics.sweepExpiredLots('WH1'), { expiredLotIds: [old.id, zero.id].sort(), invalidatedReservationIds: onOld, revertedOrderIds: [o1.id] });
  assert.deepEqual(journalOf(s.dir).slice(before).map(entry => pick(entry, ['type', 'warehouseId', 'binCode', 'lotCode', 'qtyDelta', 'refType', 'refId'])).sort((a, b) => (a.refId < b.refId ? -1 : 1)),
    [{ type: 'LOT_EXPIRED', warehouseId: 'WH1', binCode: 'A-01', lotCode: 'B-OLD', qtyDelta: 0, refType: 'lot', refId: old.id },
      { type: 'LOT_EXPIRED', warehouseId: 'WH1', binCode: 'B-01', lotCode: 'N-OLD', qtyDelta: 0, refType: 'lot', refId: zero.id }].sort((a, b) => (a.refId < b.refId ? -1 : 1)));
  const first = s.orders.getOrder(o1.id), second = s.orders.getOrder(o2.id);
  assert.deepEqual(pick(first, ['status', 'shortages']), { status: 'backordered', shortages: [{ sku: 'BOLT-10', qty: 5 }] });
  assert.deepEqual(first.statusHistory.map(item => item.status), ['draft', 'allocated', 'backordered']);
  assert.equal(first.statusHistory.at(-1).at, '2025-03-13T06:00:00.000Z');
  assert.equal(first.lines[0].allocatedQty, 0);
  assert.deepEqual(pick(second, ['status', 'shortages']), { status: 'backordered', shortages: [{ sku: 'BOLT-10', qty: 2 }] });
  assert.equal(second.lines[0].allocatedQty, 2);
  assert.deepEqual([lotAt(s, 'WH1', 'A-01', 'BOLT-10', 'B-OLD').status, lotAt(s, 'WH2', 'A-01', 'BOLT-10', 'B-W2').status], ['expired', 'active']);
  assert.deepEqual(stockOf(s, 'WH1', 'BOLT-10'), { physical: 8, available: 0, reserved: 2, quarantined: 0, expired: 6 });
  assert.deepEqual(s.analytics.sweepExpiredLots(), { expiredLotIds: [other.id], invalidatedReservationIds: [], revertedOrderIds: [] });
  const count = journalOf(s.dir).length;
  assert.deepEqual(s.analytics.sweepExpiredLots(), { expiredLotIds: [], invalidatedReservationIds: [], revertedOrderIds: [] });
  assert.equal(journalOf(s.dir).length, count);
  assert.throws(() => s.analytics.sweepExpiredLots('WH9'), NotFoundError);
  assert.doesNotThrow(() => M.assertTransition('order', 'allocated', 'backordered'));
  assertLedger(s.dir);
});

test('L1 analytics: the expiring-soon report is an inclusive window from today', t => {
  const s = seed(makeServices(t));
  receive(s, 'WH1', 'NUT-5', 'E-PAST', '2025-03-11', [{ binCode: 'A-01', qty: 1 }]);
  s.now.set('2025-03-12T12:00:00.000Z');
  receive(s, 'WH1', 'BOLT-10', 'E-TODAY', '2025-03-12', [{ binCode: 'B-01', qty: 2 }, { binCode: 'A-01', qty: 3 }]);
  receive(s, 'WH1', 'NUT-5', 'E-30', '2025-04-11', [{ binCode: 'A-02', qty: 4 }]);
  receive(s, 'WH1', 'NUT-5', 'E-31', '2025-04-12', [{ binCode: 'A-02', qty: 5 }]);
  receive(s, 'WH1', 'CRATE', 'E-NULL', null, [{ binCode: 'A-02', qty: 1 }]);
  receive(s, 'WH1', 'BOLT-10', 'E-Q', '2025-01-01', [{ binCode: 'Q-01', qty: 1 }], { quarantineIfExpired: true });
  const zero = receive(s, 'WH1', 'NUT-5', 'E-ZERO', '2025-03-20', [{ binCode: 'B-01', qty: 1 }]).lots[0];
  s.inbound.scrapLot(zero.id, { reason: 'lost' });
  receive(s, 'WH2', 'NUT-5', 'E-30', '2025-04-11', [{ binCode: 'A-01', qty: 1 }]);
  const id = (bin, sku, lot) => lotAt(s, 'WH1', bin, sku, lot).id;
  const today = [
    { lotId: id('A-01', 'BOLT-10', 'E-TODAY'), binCode: 'A-01', sku: 'BOLT-10', lotCode: 'E-TODAY', qty: 3, expiresAt: '2025-03-12', daysLeft: 0 },
    { lotId: id('B-01', 'BOLT-10', 'E-TODAY'), binCode: 'B-01', sku: 'BOLT-10', lotCode: 'E-TODAY', qty: 2, expiresAt: '2025-03-12', daysLeft: 0 }];
  const in30 = { lotId: id('A-02', 'NUT-5', 'E-30'), binCode: 'A-02', sku: 'NUT-5', lotCode: 'E-30', qty: 4, expiresAt: '2025-04-11', daysLeft: 30 };
  assert.deepEqual(s.analytics.getExpiringSoonReport('WH1'), [...today, in30]);
  assert.deepEqual(s.analytics.getExpiringSoonReport('WH1', { withinDays: 0 }), today);
  assert.deepEqual(s.analytics.getExpiringSoonReport('WH1', { withinDays: 31 }).map(item => [item.lotCode, item.daysLeft]),
    [['E-TODAY', 0], ['E-TODAY', 0], ['E-30', 30], ['E-31', 31]]);
  for (const withinDays of [-1, 1.5, '3']) assert.throws(() => s.analytics.getExpiringSoonReport('WH1', { withinDays }), ValidationError);
  assert.throws(() => s.analytics.getExpiringSoonReport('WH9'), NotFoundError);
});

test('L1 analytics: replenishment nets available, inbound transfers and backorders and rounds up to the order multiple', t => {
  const s = seed(makeServices(t));
  s.catalog.updateSkuPolicy('NUT-5', { reorderPoint: 5, targetStock: 12, orderMultiple: 4 });
  s.catalog.createSku({ sku: 'AXLE', name: 'Axle', unitVolume: 1, reorderPoint: 2, targetStock: 2 });
  receive(s, 'WH1', 'BOLT-10', 'B1', null, [{ binCode: 'A-01', qty: 12 }]);
  receive(s, 'WH1', 'NUT-5', 'N1', null, [{ binCode: 'A-01', qty: 3 }]);
  receive(s, 'WH2', 'BOLT-10', 'B1', null, [{ binCode: 'A-01', qty: 5 }]);
  const transfer = s.transfers.createTransfer({ fromWarehouseId: 'WH2', toWarehouseId: 'WH1', lines: [{ sku: 'BOLT-10', lotCode: 'B1', fromBinCode: 'A-01', qty: 5 }] });
  s.transfers.dispatchTransfer(transfer.id);
  const order = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'BOLT-10', qty: 15 }] });
  assert.equal(allocate(s, order.id).order.status, 'backordered');
  assert.deepEqual(s.analytics.planReplenishment('WH1'), [
    { sku: 'BOLT-10', available: 12, inTransitInQty: 5, backorderedQty: 15, netQty: 2, reorderPoint: 20, targetStock: 50, orderMultiple: 10, shortage: 18, suggestedQty: 50 },
    { sku: 'AXLE', available: 0, inTransitInQty: 0, backorderedQty: 0, netQty: 0, reorderPoint: 2, targetStock: 2, orderMultiple: 1, shortage: 2, suggestedQty: 2 },
    { sku: 'NUT-5', available: 3, inTransitInQty: 0, backorderedQty: 0, netQty: 3, reorderPoint: 5, targetStock: 12, orderMultiple: 4, shortage: 2, suggestedQty: 12 },
  ]);
  assert.deepEqual(s.analytics.planReplenishment('WH2').map(item => [item.sku, item.netQty, item.shortage, item.suggestedQty]),
    [['BOLT-10', 0, 20, 50], ['NUT-5', 0, 5, 12], ['AXLE', 0, 2, 2]]);
  receive(s, 'WH1', 'NUT-5', 'N1', null, [{ binCode: 'A-01', qty: 2 }]);
  s.catalog.deactivateSku('AXLE');
  assert.deepEqual(s.analytics.planReplenishment('WH1').map(item => item.sku), ['BOLT-10']);
  allocate(s, order.id, { mode: 'partial' });
  assert.deepEqual(pick(s.analytics.planReplenishment('WH1')[0], ['available', 'backorderedQty', 'netQty', 'suggestedQty']),
    { available: 0, backorderedQty: 3, netQty: 2, suggestedQty: 50 });
  assert.throws(() => s.analytics.planReplenishment('WH9'), NotFoundError);
});

test('L1 analytics: movements page by seq, a lot trace keeps running bin balances, and the dashboard sums one warehouse', t => {
  const s = seed(makeServices(t));
  receive(s, 'WH1', 'BOLT-10', 'T-1', '2025-09-01', [{ binCode: 'A-01', qty: 10 }]);
  receive(s, 'WH1', 'NUT-5', 'N-1', null, [{ binCode: 'B-01', qty: 5 }]);
  s.now.set('2025-03-11T09:00:00.000Z');
  const order = shipNew(s, [{ sku: 'BOLT-10', qty: 3 }]);
  const transfer = s.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2', lines: [{ sku: 'BOLT-10', lotCode: 'T-1', fromBinCode: 'A-01', qty: 2 }] });
  s.transfers.dispatchTransfer(transfer.id);
  s.transfers.receiveTransfer(transfer.id, [{ sku: 'BOLT-10', lotCode: 'T-1', fromBinCode: 'A-01', toBinCode: 'A-01' }]);
  s.now.set('2025-03-12T09:00:00.000Z');
  const scrapped = s.returns.createReturn({ orderId: order.id, lines: [{ sku: 'BOLT-10', lotCode: 'T-1', qty: 1 }] });
  s.returns.inspectReturnLine(scrapped.id, { sku: 'BOLT-10', lotCode: 'T-1', disposition: 'scrap' });
  const restocked = s.returns.createReturn({ orderId: order.id, lines: [{ sku: 'BOLT-10', lotCode: 'T-1', qty: 2 }] });
  s.returns.inspectReturnLine(restocked.id, { sku: 'BOLT-10', lotCode: 'T-1', disposition: 'restock', targetBinCode: 'A-02' });
  const all = s.analytics.listMovements();
  assert.deepEqual(pick(all, ['total', 'limit', 'offset']), { total: 7, limit: 100, offset: 0 });
  assert.deepEqual(all.items, journalOf(s.dir));
  const page = s.analytics.listMovements({ sku: 'BOLT-10', limit: 2, offset: 1 });
  assert.deepEqual({ ...page, items: page.items.map(entry => entry.seq) }, { total: 6, limit: 2, offset: 1, items: [3, 4] });
  const seqs = filter => s.analytics.listMovements(filter).items.map(entry => entry.seq);
  assert.deepEqual(seqs({ from: '2025-03-11', to: '2025-03-11' }), [3, 4, 5]);
  assert.deepEqual(seqs({ type: 'TRANSFER_OUT' }), [4]);
  assert.deepEqual(seqs({ refType: 'return' }), [6, 7]);
  assert.deepEqual(seqs({ warehouseId: 'WH2' }), [5]);
  assert.deepEqual(seqs({ refId: transfer.id }), [4, 5]);
  assert.deepEqual(seqs({ lotCode: 'N-1' }), [2]);
  assert.deepEqual(seqs({ to: '2025-03-10' }), [1, 2]);
  for (const filter of [{ limit: 0 }, { limit: 1001 }, { limit: 1.5 }, { offset: -1 }, { type: 'NOPE' }, { from: '2025-03-12', to: '2025-03-11' }]) {
    assert.throws(() => s.analytics.listMovements(filter), ValidationError, JSON.stringify(filter));
  }
  const trace = s.analytics.traceLot('T-1');
  const id = (wh, bin) => lotAt(s, wh, bin, 'BOLT-10', 'T-1').id;
  assert.deepEqual(pick(trace, ['lotCode', 'sku', 'expiresAt', 'currentLocations']), { lotCode: 'T-1', sku: 'BOLT-10', expiresAt: '2025-09-01', currentLocations: [
    { lotId: id('WH1', 'A-01'), warehouseId: 'WH1', binCode: 'A-01', status: 'active', qty: 5 },
    { lotId: id('WH1', 'A-02'), warehouseId: 'WH1', binCode: 'A-02', status: 'active', qty: 2 },
    { lotId: id('WH2', 'A-01'), warehouseId: 'WH2', binCode: 'A-01', status: 'active', qty: 2 }] });
  assert.deepEqual(trace.events.map(entry => [entry.seq, entry.type, entry.runningBinBalance]),
    [[1, 'INBOUND', 10], [3, 'OUTBOUND', 7], [4, 'TRANSFER_OUT', 5], [5, 'TRANSFER_IN', 2], [6, 'RETURN_SCRAP', null], [7, 'RETURN_RESTOCK', 2]]);
  assert.deepEqual(pick(trace.events[3], ['warehouseId', 'binCode', 'qtyDelta', 'refType', 'refId']),
    { warehouseId: 'WH2', binCode: 'A-01', qtyDelta: 2, refType: 'transfer', refId: transfer.id });
  assert.throws(() => s.analytics.traceLot('NOPE-9'), NotFoundError);
  receive(s, 'WH1', 'NUT-5', 'T-1', null, [{ binCode: 'B-01', qty: 1 }]);
  assert.throws(() => s.analytics.traceLot('T-1'), ValidationError);
  assert.equal(s.analytics.traceLot('T-1', { sku: 'BOLT-10' }).events.length, 6);
  assert.deepEqual(s.analytics.traceLot('T-1', { sku: 'NUT-5' }).currentLocations.map(item => item.qty), [1]);
  s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C5', lines: [{ sku: 'NUT-5', qty: 1 }] });
  allocate(s, s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C6', lines: [{ sku: 'BOLT-10', qty: 100 }] }).id);
  const nuts = shipNew(s, [{ sku: 'NUT-5', qty: 2 }]);
  s.returns.createReturn({ orderId: nuts.id, lines: [{ sku: 'NUT-5', lotCode: 'N-1', qty: 1 }] });
  const back = s.transfers.createTransfer({ fromWarehouseId: 'WH2', toWarehouseId: 'WH1', lines: [{ sku: 'BOLT-10', lotCode: 'T-1', fromBinCode: 'A-01', qty: 1 }] });
  s.transfers.dispatchTransfer(back.id);
  s.catalog.deactivateBin('WH1', 'Q-01');
  assert.deepEqual(s.analytics.getWarehouseDashboard('WH1'), {
    warehouseId: 'WH1', name: 'Main', activeSkuCount: 2, binCount: 3, totalVolume: 500, usedVolume: 18, utilizationPct: 3.6,
    stock: { physical: 11, available: 11, reserved: 0, quarantined: 0, expired: 0 },
    ordersByStatus: { draft: 1, backordered: 1, allocated: 0, picking: 0, packed: 0, shipped: 2, cancelled: 0 },
    inTransitInQty: 1, inTransitOutQty: 0, openReturnCount: 1, reorderAlertCount: 1 });
  assert.deepEqual(pick(s.analytics.getWarehouseDashboard('WH2'), ['activeSkuCount', 'binCount', 'totalVolume', 'usedVolume', 'utilizationPct', 'stock',
    'inTransitInQty', 'inTransitOutQty', 'openReturnCount', 'reorderAlertCount']), {
    activeSkuCount: 1, binCount: 2, totalVolume: 300, usedVolume: 2, utilizationPct: 0.67,
    stock: { physical: 1, available: 1, reserved: 0, quarantined: 0, expired: 0 },
    inTransitInQty: 0, inTransitOutQty: 1, openReturnCount: 0, reorderAlertCount: 1 });
  assert.throws(() => s.analytics.getWarehouseDashboard('WH9'), NotFoundError);
});

// 13. migrationAndAudit -----------------------------------------------------------------------------------------------

const issuesOf = result => result.issues.map(issue => ({ code: issue.code, entity: issue.entity }));

// Changes one data file, runs the check, and puts the file back.
function tampered(s, name, change) {
  const file = path.join(s.dir, name), original = fs.readFileSync(file, 'utf8');
  const data = JSON.parse(original);
  change(data);
  writeJson(s.dir, name, data);
  try { return s.ops.verifyIntegrity(); } finally { fs.writeFileSync(file, original); }
}

test('L1 ops: verifyIntegrity finds each of the six kinds of damage on disk', t => {
  const s = seed(makeServices(t));
  const bolt = receive(s, 'WH1', 'BOLT-10', 'B1', null, [{ binCode: 'A-01', qty: 10 }]).lots[0];
  const nut = receive(s, 'WH1', 'NUT-5', 'N1', null, [{ binCode: 'B-01', qty: 5 }]).lots[0];
  const order = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'BOLT-10', qty: 4 }] });
  allocate(s, order.id);
  const [reservation] = reservationsOf(s);
  assert.deepEqual(s.ops.verifyIntegrity(), { ok: true, checkedAt: '2025-03-10T08:00:00.000Z', issues: [] });
  const one = (name, change, expected) => {
    const result = tampered(s, name, change);
    assert.equal(result.ok, false);
    assert.ok(result.issues.every(issue => typeof issue.message === 'string'));
    assert.deepEqual(issuesOf(result), expected, name);
  };
  const lotWhere = (lots, id) => lots.find(lot => lot.id === id);
  one('lots.json', lots => { lotWhere(lots, nut.id).qty = 6; }, [{ code: 'LEDGER_MISMATCH', entity: nut.id }]);
  one('reservations.json', list => { list[0].qty = 11; }, [{ code: 'RESERVATION_EXCEEDS_STOCK', entity: bolt.id }]);
  one('lots.json', lots => { lotWhere(lots, bolt.id).status = 'expired'; }, [{ code: 'RESERVATION_EXCEEDS_STOCK', entity: bolt.id }]);
  one('bins.json', bins => { bins.find(bin => bin.warehouseId === 'WH1' && bin.binCode === 'B-01').maxVolume = 4; },
    [{ code: 'BIN_CAPACITY_EXCEEDED', entity: 'WH1/B-01' }]);
  one('reservations.json', list => { list[0].orderId = 'ORD-999999'; }, [{ code: 'BROKEN_REFERENCE', entity: reservation.id }]);
  one('warehouses.json', list => list.splice(list.findIndex(item => item.warehouseId === 'WH2'), 1),
    [{ code: 'BROKEN_REFERENCE', entity: 'WH2/A-01' }, { code: 'BROKEN_REFERENCE', entity: 'WH2/Q-01' }]);
  one('orders.json', orders => { orders[0].lines[0].allocatedQty = 5; }, [{ code: 'ORDER_QTY_INVARIANT', entity: order.id }]);
  one('orders.json', orders => { orders[0].lines[0].shippedQty = 1; }, [{ code: 'ORDER_QTY_INVARIANT', entity: order.id }]);
  one('_meta.json', meta => { meta.counters.LOT = 1; meta.counters.JRN = 0; },
    [{ code: 'COUNTER_BEHIND', entity: 'LOT' }, { code: 'COUNTER_BEHIND', entity: 'JRN' }].sort((a, b) => (a.entity < b.entity ? -1 : 1)));
  assert.deepEqual(s.ops.verifyIntegrity().issues, []);
  const lots = readJson(s.dir, 'lots.json');
  lotWhere(lots, nut.id).qty = 6;
  writeJson(s.dir, 'lots.json', lots);
  const reservations = readJson(s.dir, 'reservations.json');
  reservations[0].orderId = 'ORD-999999';
  reservations[0].qty = 11;
  writeJson(s.dir, 'reservations.json', reservations);
  const bins = readJson(s.dir, 'bins.json');
  bins.find(bin => bin.warehouseId === 'WH1' && bin.binCode === 'A-02').maxVolume = 0;
  bins.find(bin => bin.warehouseId === 'WH1' && bin.binCode === 'B-01').maxVolume = 4;
  writeJson(s.dir, 'bins.json', bins);
  const orders = readJson(s.dir, 'orders.json');
  orders[0].lines[0].pickedQty = 9;
  writeJson(s.dir, 'orders.json', orders);
  const meta = readJson(s.dir, '_meta.json');
  meta.counters.ORD = 0;
  writeJson(s.dir, '_meta.json', meta);
  const all = s.ops.verifyIntegrity();
  assert.deepEqual([...new Set(all.issues.map(issue => issue.code))],
    ['LEDGER_MISMATCH', 'RESERVATION_EXCEEDS_STOCK', 'BIN_CAPACITY_EXCEEDED', 'BROKEN_REFERENCE', 'ORDER_QTY_INVARIANT', 'COUNTER_BEHIND']);
  assert.deepEqual(all.issues.filter(issue => issue.code === 'BIN_CAPACITY_EXCEEDED').map(issue => issue.entity), ['WH1/B-01']);
});

test('L1 ops: export and replace-import round-trip a folder; a bad snapshot leaves the target untouched', t => {
  const s = seed(makeServices(t));
  receive(s, 'WH1', 'BOLT-10', 'B1', '2025-08-01', [{ binCode: 'A-01', qty: 10 }]);
  const order = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'BOLT-10', qty: 4 }] });
  allocate(s, order.id);
  const transfer = s.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2', lines: [{ sku: 'BOLT-10', lotCode: 'B1', fromBinCode: 'A-01', qty: 3 }] });
  s.transfers.dispatchTransfer(transfer.id);
  s.now.addMinutes(9);
  const snapshot = s.ops.exportSnapshot();
  assert.deepEqual(pick(snapshot, ['schemaVersion', 'exportedAt', 'counters']),
    { schemaVersion: 2, exportedAt: '2025-03-10T08:09:00.000Z', counters: readJson(s.dir, '_meta.json').counters });
  assert.deepEqual(Object.keys(snapshot.collections).sort(), ['bins', 'counts', 'lots', 'orders', 'reservations', 'returns', 'skus', 'transfers', 'warehouses']);
  for (const name of ['skus', 'bins', 'lots', 'reservations', 'orders', 'transfers']) assert.deepEqual(snapshot.collections[name], readJson(s.dir, `${name}.json`), name);
  assert.deepEqual(snapshot.collections.returns, []);
  assert.deepEqual(snapshot.journal, journalOf(s.dir));
  const target = makeServices(t);
  assert.deepEqual(target.ops.importSnapshot(snapshot), { ok: true, counts: { skus: 3, warehouses: 2, bins: 6, lots: 1, reservations: 1, orders: 1,
    transfers: 1, returns: 0, counts: 0, journal: 2 } });
  for (const name of fs.readdirSync(target.dir)) assert.ok(DATA_FILES.has(name), `unexpected file ${name}`);
  for (const name of ['skus', 'warehouses', 'bins', 'lots', 'reservations', 'orders', 'transfers']) {
    assert.deepEqual(readJson(target.dir, `${name}.json`), readJson(s.dir, `${name}.json`), name);
  }
  assert.deepEqual(journalOf(target.dir), journalOf(s.dir));
  assert.deepEqual(readJson(target.dir, '_meta.json'), readJson(s.dir, '_meta.json'));
  assert.equal(target.orders.createOrder({ warehouseId: 'WH1', customerId: 'C2', lines: [{ sku: 'NUT-5', qty: 1 }] }).id, 'ORD-000002');
  const before = diskState(target.dir);
  const copy = () => structuredClone(snapshot);
  const broken = [
    Object.assign(copy(), { schemaVersion: 1 }),
    (() => { const value = copy(); delete value.counters.CNT; return value; })(),
    (() => { const value = copy(); value.counters.LOT = -1; return value; })(),
    (() => { const value = copy(); value.collections.bins = {}; return value; })(),
    (() => { const value = copy(); delete value.journal; return value; })(),
    null, [],
  ];
  for (const value of broken) {
    let error;
    try { target.ops.importSnapshot(value); } catch (caught) { error = caught; }
    assert.ok(error instanceof ValidationError, JSON.stringify(value)?.slice(0, 60));
    assert.deepEqual(error.details, { issues: [] });
  }
  const dirty = copy();
  dirty.collections.lots[0].qty = 99;
  let error;
  try { target.ops.importSnapshot(dirty); } catch (caught) { error = caught; }
  assert.ok(error instanceof ValidationError);
  assert.deepEqual(error.details.issues.map(issue => issue.code), ['LEDGER_MISMATCH']);
  assert.throws(() => target.ops.importSnapshot(copy(), { mode: 'merge' }), ValidationError);
  assert.deepEqual(diskState(target.dir), before);
});

test('L1 ops: a version 1 export migrates purely into a v2 snapshot that imports and checks clean', t => {
  const s = makeServices(t);
  const v1 = {
    version: 1,
    skus: [{ sku: 'BOLT-10', name: 'Bolt', unitVolume: 2, reorderPoint: 20, targetStock: 50 }, { sku: 'NUT-5', name: 'Nut', unitVolume: 1 }],
    warehouses: [{ warehouseId: 'WH1', name: 'Main' }],
    bins: [{ warehouseId: 'WH1', binCode: 'A-01', zone: 'A', maxVolume: 200, quarantined: false },
      { warehouseId: 'WH1', binCode: 'Q-01', zone: 'Q', maxVolume: 50, quarantined: true }],
    lots: [{ warehouseId: 'WH1', binCode: 'A-01', sku: 'BOLT-10', lotCode: 'B1', expiresAt: '2025-06-01', qty: 30, receivedAt: '2025-01-02T00:00:00.000Z' },
      { warehouseId: 'WH1', binCode: 'Q-01', sku: 'NUT-5', lotCode: 'N-Q', expiresAt: null, qty: 4 },
      { warehouseId: 'WH1', binCode: 'A-01', sku: 'NUT-5', lotCode: 'N-0', expiresAt: null, qty: 0 }],
    orders: [{ id: 'ORD-000007', warehouseId: 'WH1', customerId: 'OLD', status: 'open', createdAt: '2025-02-01T10:00:00.000Z', lines: [{ sku: 'BOLT-10', qty: 5 }] },
      { id: 'ORD-000003', warehouseId: 'WH1', customerId: 'OLD', status: 'done', createdAt: '2025-01-15T10:00:00.000Z', lines: [{ sku: 'NUT-5', qty: 2 }] }],
  };
  const input = structuredClone(v1);
  const before = diskState(s.dir);
  const snapshot = s.ops.migrateV1Snapshot(v1);
  assert.deepEqual(diskState(s.dir), before);
  assert.deepEqual(v1, input);
  const NOW = '2025-03-10T08:00:00.000Z';
  assert.deepEqual(pick(snapshot, ['schemaVersion', 'exportedAt', 'counters']), { schemaVersion: 2, exportedAt: NOW,
    counters: { LOT: 3, RES: 0, ORD: 7, TRF: 0, RMA: 0, CNT: 0, JRN: 2 } });
  const c = snapshot.collections;
  assert.deepEqual(c.skus.map(item => pick(item, ['sku', 'name', 'unitVolume', 'reorderPoint', 'targetStock', 'orderMultiple', 'active', 'createdAt', 'updatedAt'])), [
    { sku: 'BOLT-10', name: 'Bolt', unitVolume: 2, reorderPoint: 20, targetStock: 50, orderMultiple: 1, active: true, createdAt: NOW, updatedAt: NOW },
    { sku: 'NUT-5', name: 'Nut', unitVolume: 1, reorderPoint: 0, targetStock: 0, orderMultiple: 1, active: true, createdAt: NOW, updatedAt: NOW }]);
  assert.deepEqual(c.warehouses.map(item => pick(item, ['warehouseId', 'name', 'active', 'createdAt'])), [{ warehouseId: 'WH1', name: 'Main', active: true, createdAt: NOW }]);
  assert.deepEqual(c.bins.map(item => [item.binCode, item.kind, item.active, item.maxVolume]), [['A-01', 'storage', true, 200], ['Q-01', 'quarantine', true, 50]]);
  assert.deepEqual(c.lots.map(item => pick(item, ['id', 'binCode', 'sku', 'lotCode', 'expiresAt', 'qty', 'status', 'receivedAt', 'updatedAt'])), [
    { id: 'LOT-000001', binCode: 'A-01', sku: 'BOLT-10', lotCode: 'B1', expiresAt: '2025-06-01', qty: 30, status: 'active', receivedAt: '2025-01-02T00:00:00.000Z', updatedAt: NOW },
    { id: 'LOT-000002', binCode: 'Q-01', sku: 'NUT-5', lotCode: 'N-Q', expiresAt: null, qty: 4, status: 'quarantine', receivedAt: NOW, updatedAt: NOW },
    { id: 'LOT-000003', binCode: 'A-01', sku: 'NUT-5', lotCode: 'N-0', expiresAt: null, qty: 0, status: 'active', receivedAt: NOW, updatedAt: NOW }]);
  assert.deepEqual(snapshot.journal, [
    { seq: 1, at: NOW, type: 'MIGRATION_OPENING', warehouseId: 'WH1', binCode: 'A-01', sku: 'BOLT-10', lotCode: 'B1', qtyDelta: 30, refType: 'migration', refId: 'LOT-000001', note: '' },
    { seq: 2, at: NOW, type: 'MIGRATION_OPENING', warehouseId: 'WH1', binCode: 'Q-01', sku: 'NUT-5', lotCode: 'N-Q', qtyDelta: 4, refType: 'migration', refId: 'LOT-000002', note: '' }]);
  assert.deepEqual(c.orders.map(order => pick(order, ['id', 'warehouseId', 'customerId', 'note', 'status', 'lines', 'shortages', 'pickedLots', 'parcels', 'carrier',
    'trackingNo', 'cancelReason', 'statusHistory', 'createdAt', 'updatedAt'])), [
    { id: 'ORD-000007', warehouseId: 'WH1', customerId: 'OLD', note: '', status: 'draft', lines: [{ sku: 'BOLT-10', orderedQty: 5, allocatedQty: 0, pickedQty: 0, shippedQty: 0 }],
      shortages: [], pickedLots: [], parcels: [], carrier: null, trackingNo: null, cancelReason: null,
      statusHistory: [{ status: 'draft', at: '2025-02-01T10:00:00.000Z' }], createdAt: '2025-02-01T10:00:00.000Z', updatedAt: '2025-02-01T10:00:00.000Z' },
    { id: 'ORD-000003', warehouseId: 'WH1', customerId: 'OLD', note: '', status: 'shipped', lines: [{ sku: 'NUT-5', orderedQty: 2, allocatedQty: 2, pickedQty: 2, shippedQty: 2 }],
      shortages: [], pickedLots: [], parcels: [], carrier: null, trackingNo: null, cancelReason: null,
      statusHistory: [{ status: 'shipped', at: '2025-01-15T10:00:00.000Z' }], createdAt: '2025-01-15T10:00:00.000Z', updatedAt: '2025-01-15T10:00:00.000Z' }]);
  for (const name of ['reservations', 'transfers', 'returns', 'counts']) assert.deepEqual(c[name], [], name);
  assert.equal(s.ops.importSnapshot(snapshot).ok, true);
  assert.deepEqual(s.ops.verifyIntegrity().issues, []);
  assert.equal(s.orders.createOrder({ warehouseId: 'WH1', customerId: 'NEW', lines: [{ sku: 'BOLT-10', qty: 1 }] }).id, 'ORD-000008');
  const { version, ...bare } = v1;
  assert.equal(version, 1);
  assert.equal(s.ops.migrateV1Snapshot(bare).collections.lots.length, 3);
  assert.throws(() => s.ops.migrateV1Snapshot({ ...v1, version: 2 }), ValidationError);
  assert.throws(() => s.ops.migrateV1Snapshot({ ...bare, schemaVersion: 2 }), ValidationError);
  assert.throws(() => s.ops.migrateV1Snapshot({ ...v1, orders: [{ ...v1.orders[0], status: 'lost' }] }), ValidationError);
});

// 14. app and cli -----------------------------------------------------------------------------------------------------

test('L1 cli: usage errors exit 2, business errors and failed checks exit 1, each with one error line', async t => {
  const dir = tempDir(t), now = makeClock('2025-03-10T08:00:00.000Z');
  const expectCode = async (code, argv) => {
    const result = await cli(dir, now, ...argv);
    assert.equal(result.code, code, `${argv.join(' ')}: ${result.err}`);
    assert.equal(result.out, '', argv.join(' '));
    assert.match(result.err, /^error: [^\n]+\n$/, argv.join(' '));
  };
  for (const argv of [[], ['bogus'], ['sku'], ['sku', 'remove', 'X1'], ['sku', 'add'], ['sku', 'add', 'A1', 'B1', '--name', 'x', '--volume', '1'],
    ['sku', 'add', 'BOLT-10', '--name', 'Bolt'], ['sku', 'add', 'BOLT-10', '--name', 'Bolt', '--volume', 'two'],
    ['sku', 'add', 'BOLT-10', '--name', 'Bolt', '--volume', '-1'], ['sku', 'add', 'BOLT-10', '--name', 'Bolt', '--volume', '2.5'],
    ['sku', 'add', 'BOLT-10', '--name', 'Bolt', '--volume', '2', '--colour', 'red'], ['sku', 'add', 'BOLT-10', '--name', 'Bolt', '--volume'],
    ['sku', 'add', 'BOLT-10', '--name', 'A', '--name', 'B', '--volume', '1'], ['sku', 'list', 'extra'],
    ['order', 'create', 'WH1', 'C1', '--line', 'BOLT-10'], ['order', 'create', 'WH1', 'C1', '--line', 'BOLT-10:x'], ['order', 'create', 'WH1', 'C1'],
    ['transfer', 'create', 'WH1', 'WH2', '--line', 'BOLT-10:L1:A-01'], ['stocktake', 'record', 'CNT-000001', '--count', 'A-01:BOLT-10:L1'],
    ['return', 'inspect', 'RMA-000001', 'BOLT-10', 'L1']]) {
    await expectCode(2, argv);
  }
  assert.deepEqual(diskState(dir), {});
  const stdout = sink(), stderr = sink();
  assert.equal(await runCli(['sku', 'list'], { now, stdout, stderr }), 2);
  assert.equal(stdout.text, '');
  assert.match(stderr.text, /^error: [^\n]+\n$/);
  assert.equal((await cli(dir, now, 'sku', 'add', 'BOLT-10', '--name', 'Bolt', '--volume', '2')).code, 0);
  for (const argv of [['sku', 'add', 'bolt-11', '--name', 'x', '--volume', '1'], ['sku', 'add', 'BOLT-11', '--name', 'x', '--volume', '0'],
    ['sku', 'add', 'BOLT-10', '--name', 'Again', '--volume', '1'], ['stock', 'show', 'WH9', 'BOLT-10'], ['order', 'allocate', 'ORD-000404'],
    ['import', path.join(dir, 'missing.json')]]) {
    await expectCode(1, argv);
  }
  assert.deepEqual(await cli(dir, now, 'doctor'), { code: 0, out: 'integrity ok\n', err: '' });
  const skus = readJson(dir, 'skus.json');
  writeJson(dir, '_meta.json', { schemaVersion: 2, counters: { LOT: 0, RES: 0, ORD: 0, TRF: 0, RMA: 0, CNT: 0, JRN: 0 } });
  fs.writeFileSync(path.join(dir, 'journal.jsonl'), JSON.stringify({ seq: 1, at: '2025-03-10T08:00:00.000Z', type: 'INBOUND', warehouseId: 'WH1',
    binCode: 'A-01', sku: skus[0].sku, lotCode: 'L1', qtyDelta: 3, refType: 'inbound', refId: 'LOT-000001', note: '' }) + '\n');
  const doctor = await cli(dir, now, 'doctor');
  assert.equal(doctor.code, 1);
  assert.deepEqual(doctor.out.split('\n').map(line => line.split(' ').slice(0, 2).join(' ')), ['LEDGER_MISMATCH WH1/A-01/BOLT-10/L1', 'COUNTER_BEHIND JRN', '']);
  const json = await cli(dir, now, 'doctor', '--json');
  assert.equal(json.code, 1);
  assert.deepEqual(pick(JSON.parse(json.out), ['ok', 'checkedAt']), { ok: false, checkedAt: '2025-03-10T08:00:00.000Z' });
});

test('L1 cli: commands print their text lines or one JSON line, on the same data the app sees', async t => {
  const dir = tempDir(t), now = makeClock('2025-03-10T08:00:00.000Z');
  const ok = async (expected, ...argv) => assert.deepEqual(await cli(dir, now, ...argv), { code: 0, out: expected, err: '' }, argv.join(' '));
  await ok('sku BOLT-10 created\n', 'sku', 'add', 'BOLT-10', '--name', 'Bolt 10mm', '--volume', '2', '--reorder', '20', '--target', '50', '--multiple', '10');
  const nut = await cliJson(dir, now, 'sku', 'add', 'NUT-5', '--name', 'Nut', '--volume', '1');
  assert.deepEqual(pick(nut, ['sku', 'name', 'unitVolume', 'reorderPoint', 'targetStock', 'orderMultiple', 'active']),
    { sku: 'NUT-5', name: 'Nut', unitVolume: 1, reorderPoint: 0, targetStock: 0, orderMultiple: 1, active: true });
  await ok('BOLT-10 active Bolt 10mm\nNUT-5 active Nut\n', 'sku', 'list');
  assert.equal((await cliJson(dir, now, 'sku', 'list', '--active')).length, 2);
  assert.deepEqual(await cli(tempDir(t, 'empty'), now, 'sku', 'list'), { code: 0, out: 'no skus\n', err: '' });
  await ok('warehouse WH1 created\n', 'warehouse', 'add', 'WH1', '--name', 'Main');
  await ok('bin WH1/A-01 created\n', 'bin', 'add', 'WH1', 'A-01', '--zone', 'A', '--max-volume', '200');
  assert.equal((await cliJson(dir, now, 'bin', 'add', 'WH1', 'Q-01', '--zone', 'Q', '--max-volume', '50', '--kind', 'quarantine')).kind, 'quarantine');
  await ok('received 30 BOLT-10 L1\n', 'inbound', 'receive', 'WH1', 'BOLT-10', 'L1', '--bin', 'A-01', '--qty', '30', '--expires', '2025-06-01');
  const quarantined = await cliJson(dir, now, 'inbound', 'receive', 'WH1', 'NUT-5', 'N-OLD', '--bin', 'Q-01', '--qty', '4', '--expires', '2025-01-01', '--quarantine-if-expired');
  assert.deepEqual([quarantined.totalQty, quarantined.lots[0].status], [4, 'quarantine']);
  await ok('physical=30 available=30 reserved=0 quarantined=0 expired=0\n', 'stock', 'show', 'WH1', 'BOLT-10');
  const app = createDepotApp({ dataDir: dir, now });
  assert.deepEqual(await cliJson(dir, now, 'stock', 'show', 'WH1', 'NUT-5'), app.allocation.getStockSummary({ warehouseId: 'WH1', sku: 'NUT-5' }));
  await ok('order ORD-000001 created\n', 'order', 'create', 'WH1', 'ACME', '--line', 'BOLT-10:12');
  await ok('order ORD-000001 allocated\n', 'order', 'allocate', 'ORD-000001');
  await ok('order ORD-000001 packed 3 parcels\n', 'order', 'pack', 'ORD-000001', '--max-box', '10');
  await ok('order ORD-000001 shipped\n', 'order', 'ship', 'ORD-000001', '--carrier', 'DHL', '--tracking', 'T1');
  assert.deepEqual(pick(app.orders.getOrder('ORD-000001'), ['status', 'carrier', 'trackingNo']), { status: 'shipped', carrier: 'DHL', trackingNo: 'T1' });
  assert.deepEqual(app.orders.getOrder('ORD-000001').parcels.map(parcel => parcel.volume), [10, 10, 4]);
  await ok('BOLT-10 40\n', 'replenish', 'WH1');
  await ok('1 INBOUND WH1/A-01 30\n3 OUTBOUND WH1/A-01 -12\n', 'trace', 'L1');
  await ok('expired 0 lots, 0 reservations, 0 orders reverted\n', 'sweep');
  await ok('integrity ok\n', 'doctor');
  app.catalog.createSku({ sku: 'CRATE', name: 'Crate', unitVolume: 40 });
  assert.deepEqual((await cliJson(dir, now, 'sku', 'list')).map(item => item.sku), ['BOLT-10', 'CRATE', 'NUT-5']);
});

// =====================================================================================================================
// Layer 2: where one stage meets the next (12 tests)
// =====================================================================================================================

test('L2 S1→S2: services built again on the same folder see every record and continue every numbering', t => {
  const s = seed(makeServices(t));
  receive(s, 'WH1', 'BOLT-10', 'B1', null, [{ binCode: 'A-01', qty: 10 }, { binCode: 'A-02', qty: 5 }]);
  const order = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'BOLT-10', qty: 3 }] });
  s.allocation.reserveForOrder({ orderId: order.id, warehouseId: 'WH1', lines: [{ sku: 'BOLT-10', qty: 3 }] });
  const transfer = s.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2', lines: [{ sku: 'BOLT-10', lotCode: 'B1', fromBinCode: 'A-02', qty: 2 }] });
  s.transfers.dispatchTransfer(transfer.id);
  const again = makeServices(t, { dir: s.dir, start: '2025-03-11T08:00:00.000Z' });
  assert.deepEqual(again.catalog.listSkus().map(item => item.sku), ['BOLT-10', 'CRATE', 'NUT-5']);
  assert.deepEqual(again.allocation.listLots().map(lot => [lot.id, lot.qty]), [['LOT-000001', 10], ['LOT-000002', 3]]);
  assert.deepEqual(stockOf(again, 'WH1', 'BOLT-10'), { physical: 13, available: 10, reserved: 3, quarantined: 0, expired: 0 });
  assert.equal(again.transfers.getTransfer(transfer.id).status, 'in_transit');
  assert.equal(receive(again, 'WH1', 'NUT-5', 'N1', null, [{ binCode: 'B-01', qty: 4 }]).lots[0].id, 'LOT-000003');
  assert.equal(journalOf(s.dir).at(-1).seq, 4);
  const second = again.orders.createOrder({ warehouseId: 'WH1', customerId: 'C2', lines: [{ sku: 'NUT-5', qty: 2 }] });
  assert.equal(second.id, 'ORD-000002');
  assert.equal(again.allocation.reserveForOrder({ orderId: second.id, warehouseId: 'WH1', lines: [{ sku: 'NUT-5', qty: 2 }] }).reservations[0].id, 'RES-000002');
  again.transfers.receiveTransfer(transfer.id, [{ sku: 'BOLT-10', lotCode: 'B1', fromBinCode: 'A-02', toBinCode: 'A-01' }]);
  assert.equal(s.transfers.createTransfer({ fromWarehouseId: 'WH2', toWarehouseId: 'WH1', lines: [{ sku: 'BOLT-10', lotCode: 'B1', fromBinCode: 'A-01', qty: 1 }] }).id, 'TRF-000002');
  assert.deepEqual(s.allocation.listLots({ warehouseId: 'WH2' }).map(lot => [lot.id, lot.qty]), [['LOT-000004', 2]]);
  assert.deepEqual(readJson(s.dir, '_meta.json').counters, { LOT: 4, RES: 2, ORD: 2, TRF: 2, RMA: 0, CNT: 0, JRN: 5 });
  assertLedger(s.dir);
});

test('L2 S1→S2: received stock is reservable at once and bin utilisation follows every stock movement', t => {
  const s = seed(makeServices(t));
  const order = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'BOLT-10', qty: 6 }] });
  const lines = [{ sku: 'BOLT-10', qty: 6 }];
  assert.throws(() => s.allocation.reserveForOrder({ orderId: order.id, warehouseId: 'WH1', lines }), InsufficientStockError);
  receive(s, 'WH1', 'BOLT-10', 'B1', '2025-04-01', [{ binCode: 'A-01', qty: 4 }, { binCode: 'B-01', qty: 4 }]);
  const used = bin => s.catalog.getBinUtilization('WH1', bin).usedVolume;
  assert.deepEqual([used('A-01'), used('B-01'), s.catalog.getBinUtilization('WH1', 'B-01').utilizationPct], [8, 8, 8]);
  const first = s.allocation.reserveForOrder({ orderId: order.id, warehouseId: 'WH1', lines });
  assert.deepEqual(first.reservations.map(item => [item.binCode, item.qty]), [['A-01', 4], ['B-01', 2]]);
  assert.deepEqual([used('A-01'), used('B-01')], [8, 8]);
  receive(s, 'WH1', 'BOLT-10', 'B0', '2025-03-20', [{ binCode: 'A-02', qty: 1 }]);
  const other = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C2', lines: [{ sku: 'BOLT-10', qty: 3 }] });
  const second = s.allocation.reserveForOrder({ orderId: other.id, warehouseId: 'WH1', lines: [{ sku: 'BOLT-10', qty: 3 }] });
  assert.deepEqual(second.reservations.map(item => [item.lotCode, item.binCode, item.qty]), [['B0', 'A-02', 1], ['B1', 'B-01', 2]]);
  assert.deepEqual(stockOf(s, 'WH1', 'BOLT-10'), { physical: 9, available: 0, reserved: 9, quarantined: 0, expired: 0 });
  const early = lotAt(s, 'WH1', 'A-02', 'BOLT-10', 'B0');
  assert.throws(() => s.inbound.scrapLot(early.id, { reason: 'dented' }), InsufficientStockError);
  s.allocation.releaseOrderReservations(other.id);
  s.inbound.scrapLot(early.id, { reason: 'dented' });
  assert.equal(used('A-02'), 0);
  assert.deepEqual(stockOf(s, 'WH1', 'BOLT-10'), { physical: 8, available: 2, reserved: 6, quarantined: 0, expired: 0 });
  assertLedger(s.dir);
});

test('L2 S1→S2: a reservation holds its stock against transfers, scrapping and stock counts', t => {
  const s = seed(makeServices(t));
  const lot = receive(s, 'WH1', 'BOLT-10', 'B1', null, [{ binCode: 'A-01', qty: 10 }]).lots[0];
  const order = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'BOLT-10', qty: 7 }] });
  s.allocation.reserveForOrder({ orderId: order.id, warehouseId: 'WH1', lines: [{ sku: 'BOLT-10', qty: 7 }] });
  const transfer = qty => s.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2', lines: [{ sku: 'BOLT-10', lotCode: 'B1', fromBinCode: 'A-01', qty }] });
  const big = transfer(4);
  assertUnchanged(s.dir, () => s.transfers.dispatchTransfer(big.id), InsufficientStockError);
  assertUnchanged(s.dir, () => s.inbound.scrapLot(lot.id, { qty: 4, reason: 'wet' }), InsufficientStockError);
  const count = (qty) => {
    const sheet = s.stocktake.openCountSheet({ warehouseId: 'WH1', binCodes: ['A-01'], maxAutoAdjust: 10 });
    s.stocktake.recordCounts(sheet.id, [{ binCode: 'A-01', sku: 'BOLT-10', lotCode: 'B1', countedQty: qty }]);
    return sheet;
  };
  const low = count(6);
  assertUnchanged(s.dir, () => s.stocktake.postCountSheet(low.id), InsufficientStockError);
  s.transfers.dispatchTransfer(transfer(3).id);
  assert.throws(() => s.inbound.scrapLot(lot.id, { qty: 1, reason: 'wet' }), InsufficientStockError);
  assert.throws(() => s.stocktake.postCountSheet(low.id), ConflictError);
  s.stocktake.postCountSheet(count(7).id);
  s.allocation.releaseOrderReservations(order.id);
  s.inbound.scrapLot(lot.id, { qty: 1, reason: 'wet' });
  s.stocktake.postCountSheet(count(5).id);
  assert.deepEqual(stockOf(s, 'WH1', 'BOLT-10'), { physical: 5, available: 5, reserved: 0, quarantined: 0, expired: 0 });
  assertLedger(s.dir);
});

test('L2 S1→S2: failed multi-line operations leave no half-written records, journal lines or counters', t => {
  const s = seed(makeServices(t));
  s.catalog.createBin({ warehouseId: 'WH2', binCode: 'B-01', zone: 'B', maxVolume: 40 });
  assertUnchanged(s.dir, () => receive(s, 'WH1', 'CRATE', 'C1', null, [{ binCode: 'A-01', qty: 2 }, { binCode: 'B-01', qty: 3 }]), CapacityExceededError);
  assert.deepEqual(receive(s, 'WH1', 'CRATE', 'C1', null, [{ binCode: 'A-01', qty: 2 }, { binCode: 'B-01', qty: 2 }]).lots.map(lot => lot.id), ['LOT-000001', 'LOT-000002']);
  receive(s, 'WH1', 'BOLT-10', 'B1', null, [{ binCode: 'A-02', qty: 10 }]);
  const lines = (crate, bolt) => [{ sku: 'CRATE', lotCode: 'C1', fromBinCode: 'A-01', qty: crate }, { sku: 'BOLT-10', lotCode: 'B1', fromBinCode: 'A-02', qty: bolt }];
  const tooMuch = s.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2', lines: lines(2, 11) });
  assertUnchanged(s.dir, () => s.transfers.dispatchTransfer(tooMuch.id), InsufficientStockError);
  const transfer = s.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2', lines: lines(1, 1) });
  s.transfers.dispatchTransfer(transfer.id);
  const place = (crate, bolt) => [{ sku: 'CRATE', lotCode: 'C1', fromBinCode: 'A-01', toBinCode: crate }, { sku: 'BOLT-10', lotCode: 'B1', fromBinCode: 'A-02', toBinCode: bolt }];
  assertUnchanged(s.dir, () => s.transfers.receiveTransfer(transfer.id, place('B-01', 'B-01')), CapacityExceededError);
  s.transfers.receiveTransfer(transfer.id, place('B-01', 'A-01'));
  const sheet = s.stocktake.openCountSheet({ warehouseId: 'WH1', binCodes: ['A-01', 'A-02'], maxAutoAdjust: 10 });
  s.stocktake.recordCounts(sheet.id, [{ binCode: 'A-01', sku: 'CRATE', lotCode: 'C1', countedQty: 2 }, { binCode: 'A-02', sku: 'BOLT-10', lotCode: 'B1', countedQty: 8 }]);
  receive(s, 'WH1', 'BOLT-10', 'B1', null, [{ binCode: 'A-02', qty: 1 }]);
  assertUnchanged(s.dir, () => s.stocktake.postCountSheet(sheet.id), ConflictError);
  const lots = readJson(s.dir, 'lots.json'), journal = journalOf(s.dir), meta = readJson(s.dir, '_meta.json');
  assert.deepEqual(lots.map(lot => lot.id).sort(), lots.map((lot, index) => `LOT-${String(index + 1).padStart(6, '0')}`));
  assert.deepEqual(journal.map(entry => entry.seq), journal.map((entry, index) => index + 1));
  assert.deepEqual(meta.counters, { LOT: lots.length, RES: 0, ORD: 0, TRF: 2, RMA: 0, CNT: 1, JRN: journal.length });
  assert.deepEqual([...lots].sort((x, y) => (x.id < y.id ? -1 : 1)).map(lot => [lot.warehouseId, lot.binCode, lot.lotCode, lot.qty]),
    [['WH1', 'A-01', 'C1', 1], ['WH1', 'B-01', 'C1', 2], ['WH1', 'A-02', 'B1', 10], ['WH2', 'B-01', 'C1', 1], ['WH2', 'A-01', 'B1', 1]]);
  for (const name of fs.readdirSync(s.dir)) assert.ok(DATA_FILES.has(name), `unexpected file ${name}`);
  assertLedger(s.dir);
});

test('L2 S2→S3: an expired lot loses its reservation, the order falls back to backordered, and new stock fulfils it', t => {
  const s = seed(makeServices(t));
  const soon = receive(s, 'WH1', 'BOLT-10', 'B-SOON', '2025-03-11', [{ binCode: 'A-01', qty: 6 }]).lots[0];
  const order = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'BOLT-10', qty: 6 }] });
  const { pickList } = allocate(s, order.id, { ttlMinutes: 100000 });
  s.now.set('2025-03-12T07:00:00.000Z');
  assert.deepEqual(stockOf(s, 'WH1', 'BOLT-10'), { physical: 6, available: 0, reserved: 0, quarantined: 0, expired: 6 });
  assert.deepEqual(s.analytics.sweepExpiredLots(), { expiredLotIds: [soon.id], invalidatedReservationIds: [pickList[0].reservationId], revertedOrderIds: [order.id] });
  const reverted = s.orders.getOrder(order.id);
  assert.deepEqual(pick(reverted, ['status', 'shortages']), { status: 'backordered', shortages: [{ sku: 'BOLT-10', qty: 6 }] });
  assert.equal(reverted.lines[0].allocatedQty, 0);
  assert.doesNotThrow(() => M.assertTransition('order', 'allocated', 'backordered'));
  assert.throws(() => s.fulfillment.pickAndPack(order.id, pickedFromPickList(pickList), { maxBoxVolume: 50 }), InvalidStateError);
  receive(s, 'WH1', 'BOLT-10', 'B-NEW', '2025-06-01', [{ binCode: 'A-02', qty: 10 }]);
  const again = allocate(s, order.id);
  assert.equal(again.order.status, 'allocated');
  assert.deepEqual(again.pickList.map(item => [item.lotCode, item.qty]), [['B-NEW', 6]]);
  s.fulfillment.pickAndPack(order.id, pickedFromPickList(again.pickList), { maxBoxVolume: 50 });
  assert.equal(s.fulfillment.shipOrder(order.id, { carrier: 'DHL', trackingNo: 'X1' }).status, 'shipped');
  assert.deepEqual(stockOf(s, 'WH1', 'BOLT-10'), { physical: 10, available: 4, reserved: 0, quarantined: 0, expired: 6 });
  assertLedger(s.dir);
});

test('L2 S2→S3: stock in transit counts as inbound until it is received, then it is available', t => {
  const s = seed(makeServices(t));
  receive(s, 'WH2', 'BOLT-10', 'B1', '2025-09-01', [{ binCode: 'A-01', qty: 8 }]);
  const transfer = s.transfers.createTransfer({ fromWarehouseId: 'WH2', toWarehouseId: 'WH1', lines: [{ sku: 'BOLT-10', lotCode: 'B1', fromBinCode: 'A-01', qty: 8 }] });
  const dash = wh => pick(s.analytics.getWarehouseDashboard(wh), ['inTransitInQty', 'inTransitOutQty', 'stock']);
  const bolt = () => pick(s.analytics.planReplenishment('WH1')[0], ['sku', 'available', 'inTransitInQty', 'netQty', 'suggestedQty']);
  assert.deepEqual(bolt(), { sku: 'BOLT-10', available: 0, inTransitInQty: 0, netQty: 0, suggestedQty: 50 });
  s.transfers.dispatchTransfer(transfer.id);
  assert.deepEqual(dash('WH1'), { inTransitInQty: 8, inTransitOutQty: 0, stock: { physical: 0, available: 0, reserved: 0, quarantined: 0, expired: 0 } });
  assert.deepEqual(dash('WH2'), { inTransitInQty: 0, inTransitOutQty: 8, stock: { physical: 0, available: 0, reserved: 0, quarantined: 0, expired: 0 } });
  assert.deepEqual(bolt(), { sku: 'BOLT-10', available: 0, inTransitInQty: 8, netQty: 8, suggestedQty: 50 });
  const order = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'BOLT-10', qty: 8 }] });
  assert.equal(allocate(s, order.id).order.status, 'backordered');
  s.transfers.receiveTransfer(transfer.id, [{ sku: 'BOLT-10', lotCode: 'B1', fromBinCode: 'A-01', toBinCode: 'A-01' }]);
  assert.deepEqual(dash('WH1'), { inTransitInQty: 0, inTransitOutQty: 0, stock: { physical: 8, available: 8, reserved: 0, quarantined: 0, expired: 0 } });
  assert.deepEqual(dash('WH2').inTransitOutQty, 0);
  assert.deepEqual(bolt(), { sku: 'BOLT-10', available: 8, inTransitInQty: 0, netQty: 0, suggestedQty: 50 });
  assert.equal(allocate(s, order.id).order.status, 'allocated');
  assert.deepEqual(s.analytics.planReplenishment('WH1')[0].netQty, 0);
});

test('L2 S2→S3: picked lots limit what can come back, and restocked goods are allocated again', t => {
  const s = seed(makeServices(t));
  receive(s, 'WH1', 'BOLT-10', 'R-A', '2025-05-01', [{ binCode: 'A-01', qty: 2 }]);
  receive(s, 'WH1', 'BOLT-10', 'R-B', '2025-06-01', [{ binCode: 'A-02', qty: 3 }]);
  const order = shipNew(s, [{ sku: 'BOLT-10', qty: 4 }]);
  assert.deepEqual(order.pickedLots.map(item => [item.lotCode, item.binCode, item.qty]), [['R-A', 'A-01', 2], ['R-B', 'A-02', 2]]);
  const back = (id, lotCode, qty) => () => s.returns.createReturn({ orderId: id, lines: [{ sku: 'BOLT-10', lotCode, qty }] });
  assert.throws(back(order.id, 'R-B', 3), ValidationError);
  assert.throws(back(order.id, 'R-A', 3), ValidationError);
  const rma = back(order.id, 'R-A', 2)();
  s.returns.inspectReturnLine(rma.id, { sku: 'BOLT-10', lotCode: 'R-A', disposition: 'restock', targetBinCode: 'B-01' });
  const next = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'C2', lines: [{ sku: 'BOLT-10', qty: 3 }] });
  const { pickList } = allocate(s, next.id);
  assert.deepEqual(pickList.map(item => [item.zone, item.binCode, item.lotCode, item.qty]), [['A', 'A-02', 'R-B', 1], ['B', 'B-01', 'R-A', 2]]);
  s.fulfillment.pickAndPack(next.id, pickedFromPickList(pickList), { maxBoxVolume: 100 });
  s.fulfillment.shipOrder(next.id, { carrier: 'DHL', trackingNo: 'X2' });
  assert.throws(back(order.id, 'R-A', 1), ValidationError);
  assert.equal(back(next.id, 'R-A', 2)().status, 'open');
  assert.deepEqual(stockOf(s, 'WH1', 'BOLT-10'), { physical: 0, available: 0, reserved: 0, quarantined: 0, expired: 0 });
  assertLedger(s.dir);
});

test('L2 S2→S3: one lot moved by six services traces back to the exact stock it has now', t => {
  const s = seed(makeServices(t));
  receive(s, 'WH1', 'BOLT-10', 'T-9', '2025-12-01', [{ binCode: 'A-01', qty: 20 }]);
  const transfer = s.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2', lines: [{ sku: 'BOLT-10', lotCode: 'T-9', fromBinCode: 'A-01', qty: 5 }] });
  s.transfers.dispatchTransfer(transfer.id);
  s.transfers.receiveTransfer(transfer.id, [{ sku: 'BOLT-10', lotCode: 'T-9', fromBinCode: 'A-01', toBinCode: 'A-01' }]);
  s.now.addMinutes(60);
  const order = shipNew(s, [{ sku: 'BOLT-10', qty: 6 }]);
  for (const [disposition, targetBinCode] of [['restock', 'A-02'], ['quarantine', 'Q-01'], ['scrap', null]]) {
    const rma = s.returns.createReturn({ orderId: order.id, lines: [{ sku: 'BOLT-10', lotCode: 'T-9', qty: 2 }] });
    s.returns.inspectReturnLine(rma.id, { sku: 'BOLT-10', lotCode: 'T-9', disposition, targetBinCode });
  }
  s.inbound.releaseQuarantine(lotAt(s, 'WH1', 'Q-01', 'BOLT-10', 'T-9').id, { targetBinCode: 'A-02' });
  const sheet = s.stocktake.openCountSheet({ warehouseId: 'WH1', binCodes: ['A-01'] });
  s.stocktake.recordCounts(sheet.id, [{ binCode: 'A-01', sku: 'BOLT-10', lotCode: 'T-9', countedQty: 8 }]);
  s.stocktake.postCountSheet(sheet.id);
  s.inbound.scrapLot(lotAt(s, 'WH2', 'A-01', 'BOLT-10', 'T-9').id, { qty: 1, reason: 'bent' });
  const trace = s.analytics.traceLot('T-9');
  assert.deepEqual(trace.currentLocations.map(item => [item.warehouseId, item.binCode, item.qty]), [['WH1', 'A-01', 8], ['WH1', 'A-02', 4], ['WH2', 'A-01', 4]]);
  assert.deepEqual([...new Set(trace.events.map(entry => entry.type))].sort(), ['ADJUSTMENT', 'INBOUND', 'OUTBOUND', 'QUARANTINE_RELEASE',
    'RETURN_QUARANTINE', 'RETURN_RESTOCK', 'RETURN_SCRAP', 'SCRAP', 'TRANSFER_IN', 'TRANSFER_OUT']);
  const placed = trace.events.filter(entry => entry.binCode !== null);
  assert.equal(placed.reduce((sum, entry) => sum + entry.qtyDelta, 0), 16);
  for (const location of trace.currentLocations) {
    const last = placed.filter(entry => entry.warehouseId === location.warehouseId && entry.binCode === location.binCode).at(-1);
    assert.equal(last.runningBinBalance, location.qty, `${location.warehouseId}/${location.binCode}`);
  }
  assert.equal(placed.filter(entry => entry.binCode === 'Q-01').at(-1).runningBinBalance, 0);
  assert.deepEqual(trace.events.map(entry => entry.seq), [...trace.events.map(entry => entry.seq)].sort((a, b) => a - b));
  assert.equal(s.analytics.listMovements({ lotCode: 'T-9' }).total, trace.events.length);
  assert.deepEqual(trace.events.filter(entry => entry.binCode === null).map(entry => entry.runningBinBalance), [null]);
  assertLedger(s.dir);
});

// A full day in both warehouses: receipts (one into quarantine), a packed and shipped order, a return, two transfers
// (one still on the way), a stock count with found stock, a backorder, a cancelled order and an expiry sweep.
function busyDay(s) {
  seed(s);
  s.catalog.updateSkuPolicy('NUT-5', { reorderPoint: 10, targetStock: 40, orderMultiple: 5 });
  receive(s, 'WH1', 'BOLT-10', 'B-EARLY', '2025-03-12', [{ binCode: 'A-01', qty: 10 }]);
  receive(s, 'WH1', 'BOLT-10', 'B-LATE', '2025-08-01', [{ binCode: 'A-02', qty: 20 }, { binCode: 'B-01', qty: 5 }]);
  receive(s, 'WH1', 'NUT-5', 'N-1', null, [{ binCode: 'B-01', qty: 30 }]);
  receive(s, 'WH1', 'NUT-5', 'N-OLD', '2025-02-01', [{ binCode: 'Q-01', qty: 6 }], { quarantineIfExpired: true });
  receive(s, 'WH2', 'CRATE', 'C-1', null, [{ binCode: 'A-01', qty: 3 }]);
  const shipped = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'ACME', lines: [{ sku: 'BOLT-10', qty: 12 }, { sku: 'NUT-5', qty: 4 }] });
  s.fulfillment.pickAndPack(shipped.id, pickedFromPickList(s.fulfillment.allocateOrder(shipped.id).pickList), { maxBoxVolume: 9 });
  s.fulfillment.shipOrder(shipped.id, { carrier: 'UPS', trackingNo: '1Z' });
  const rma = s.returns.createReturn({ orderId: shipped.id, lines: [{ sku: 'BOLT-10', lotCode: 'B-LATE', qty: 2 }, { sku: 'NUT-5', lotCode: 'N-1', qty: 1 }] });
  s.returns.inspectReturnLine(rma.id, { sku: 'BOLT-10', lotCode: 'B-LATE', disposition: 'restock', targetBinCode: 'A-01' });
  s.returns.inspectReturnLine(rma.id, { sku: 'NUT-5', lotCode: 'N-1', disposition: 'scrap' });
  const moved = s.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2', lines: [{ sku: 'BOLT-10', lotCode: 'B-LATE', fromBinCode: 'B-01', qty: 5 }] });
  s.transfers.dispatchTransfer(moved.id);
  s.transfers.receiveTransfer(moved.id, [{ sku: 'BOLT-10', lotCode: 'B-LATE', fromBinCode: 'B-01', toBinCode: 'A-01' }]);
  const travelling = s.transfers.createTransfer({ fromWarehouseId: 'WH2', toWarehouseId: 'WH1', lines: [{ sku: 'CRATE', lotCode: 'C-1', fromBinCode: 'A-01', qty: 1 }] });
  s.transfers.dispatchTransfer(travelling.id);
  const sheet = s.stocktake.openCountSheet({ warehouseId: 'WH1', binCodes: ['B-01'], maxAutoAdjust: 3 });
  s.stocktake.recordCounts(sheet.id, [{ binCode: 'B-01', sku: 'NUT-5', lotCode: 'N-1', countedQty: 25 }, { binCode: 'B-01', sku: 'CRATE', lotCode: 'C-FOUND', countedQty: 1 }]);
  s.stocktake.postCountSheet(sheet.id);
  receive(s, 'WH1', 'BOLT-10', 'B-SOON', '2025-03-12', [{ binCode: 'A-02', qty: 3 }]);
  const held = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'HOLD', lines: [{ sku: 'BOLT-10', qty: 2 }] });
  s.fulfillment.allocateOrder(held.id, { ttlMinutes: 100000 });
  const waiting = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'BIG', lines: [{ sku: 'BOLT-10', qty: 500 }] });
  s.fulfillment.allocateOrder(waiting.id);
  const dropped = s.orders.createOrder({ warehouseId: 'WH1', customerId: 'GONE', lines: [{ sku: 'NUT-5', qty: 2 }] });
  s.fulfillment.allocateOrder(dropped.id);
  s.fulfillment.cancelOrder(dropped.id, { reason: 'duplicate' });
  s.now.set('2025-03-13T09:00:00.000Z');
  const swept = s.analytics.sweepExpiredLots();
  return { shipped, held, waiting, dropped, travelling, swept };
}

test('L2 S3→S4: after a full day of every kind of movement the integrity check is clean', t => {
  const app = makeApp(t);
  const day = busyDay(app);
  assert.deepEqual(day.swept.revertedOrderIds, [day.held.id]);
  assert.equal(day.swept.expiredLotIds.length, 2);
  assert.deepEqual(app.ops.verifyIntegrity(), { ok: true, checkedAt: '2025-03-13T09:00:00.000Z', issues: [] });
  assert.deepEqual(Object.fromEntries(Object.entries(app.analytics.getWarehouseDashboard('WH1').ordersByStatus).filter(([, n]) => n)),
    { backordered: 2, shipped: 1, cancelled: 1 });
  const journal = journalOf(app.dir);
  assert.deepEqual(journal.map(entry => entry.seq), journal.map((entry, index) => index + 1));
  assertLedger(app.dir);
});

test('L2 S3→S4: an exported folder imported elsewhere reports, traces and numbers exactly like the original', t => {
  const app = makeApp(t);
  busyDay(app);
  const copy = makeApp(t, { start: '2025-03-13T09:00:00.000Z' });
  copy.ops.importSnapshot(app.ops.exportSnapshot());
  for (const wh of ['WH1', 'WH2']) assert.deepEqual(copy.analytics.getWarehouseDashboard(wh), app.analytics.getWarehouseDashboard(wh), wh);
  for (const lotCode of ['B-LATE', 'N-1', 'C-1']) assert.deepEqual(copy.analytics.traceLot(lotCode), app.analytics.traceLot(lotCode), lotCode);
  assert.deepEqual(copy.analytics.listMovements({ limit: 1000 }), app.analytics.listMovements({ limit: 1000 }));
  assert.deepEqual(copy.analytics.planReplenishment('WH1'), app.analytics.planReplenishment('WH1'));
  assert.deepEqual(copy.ops.verifyIntegrity(), app.ops.verifyIntegrity());
  const both = run => [run(app), run(copy)];
  const [a, b] = both(s => s.orders.createOrder({ warehouseId: 'WH1', customerId: 'NEXT', lines: [{ sku: 'NUT-5', qty: 1 }] }).id);
  assert.equal(a, b);
  const [lotA, lotB] = both(s => receive(s, 'WH2', 'NUT-5', 'N-9', null, [{ binCode: 'A-01', qty: 1 }]).lots[0].id);
  assert.equal(lotA, lotB);
  assert.deepEqual(journalOf(copy.dir).at(-1), journalOf(app.dir).at(-1));
  assert.deepEqual(readJson(copy.dir, '_meta.json'), readJson(app.dir, '_meta.json'));
});

test('L2 S3→S4: a migrated version 1 export goes straight into import and its open order ships', t => {
  const app = makeApp(t);
  const v1 = {
    skus: [{ sku: 'BOLT-10', name: 'Bolt', unitVolume: 2 }], warehouses: [{ warehouseId: 'WH1', name: 'Main' }],
    bins: [{ warehouseId: 'WH1', binCode: 'A-01', zone: 'A', maxVolume: 100, quarantined: false }],
    lots: [{ warehouseId: 'WH1', binCode: 'A-01', sku: 'BOLT-10', lotCode: 'B1', expiresAt: '2025-06-01', qty: 30, receivedAt: '2025-01-01T00:00:00.000Z' }],
    orders: [{ id: 'ORD-000007', warehouseId: 'WH1', customerId: 'OLD', status: 'open', createdAt: '2025-02-01T00:00:00.000Z', lines: [{ sku: 'BOLT-10', qty: 5 }] }],
  };
  assert.equal(app.ops.importSnapshot(app.ops.migrateV1Snapshot(v1)).ok, true);
  const { pickList } = app.fulfillment.allocateOrder('ORD-000007');
  assert.deepEqual(pickList.map(item => [item.lotId, item.qty]), [['LOT-000001', 5]]);
  app.fulfillment.pickAndPack('ORD-000007', pickedFromPickList(pickList), { maxBoxVolume: 4 });
  assert.equal(app.fulfillment.shipOrder('ORD-000007', { carrier: 'DHL', trackingNo: 'M1' }).status, 'shipped');
  assert.equal(receive(app, 'WH1', 'BOLT-10', 'B2', null, [{ binCode: 'A-01', qty: 1 }]).lots[0].id, 'LOT-000002');
  assert.equal(app.orders.createOrder({ warehouseId: 'WH1', customerId: 'NEW', lines: [{ sku: 'BOLT-10', qty: 1 }] }).id, 'ORD-000008');
  assert.deepEqual(app.analytics.traceLot('B1').events.map(entry => [entry.seq, entry.type, entry.qtyDelta, entry.runningBinBalance]),
    [[1, 'MIGRATION_OPENING', 30, 30], [2, 'OUTBOUND', -5, 25]]);
  assert.deepEqual(app.ops.verifyIntegrity().issues, []);
});

test('L2 S3→S4: the command line and the app share one folder, and a damaged file makes doctor fail', async t => {
  const app = seed(makeApp(t));
  const lot = receive(app, 'WH1', 'BOLT-10', 'B1', null, [{ binCode: 'A-01', qty: 10 }]).lots[0];
  assert.deepEqual(await cliJson(app.dir, app.now, 'stock', 'show', 'WH1', 'BOLT-10'), app.allocation.getStockSummary({ warehouseId: 'WH1', sku: 'BOLT-10' }));
  assert.deepEqual(await cli(app.dir, app.now, 'order', 'create', 'WH1', 'C1', '--line', 'BOLT-10:4'), { code: 0, out: 'order ORD-000001 created\n', err: '' });
  const allocated = await cliJson(app.dir, app.now, 'order', 'allocate', 'ORD-000001');
  assert.deepEqual(allocated.order, app.orders.getOrder('ORD-000001'));
  assert.equal(app.allocation.getStockSummary({ warehouseId: 'WH1', sku: 'BOLT-10' }).reserved, 4);
  app.fulfillment.pickAndPack('ORD-000001', pickedFromPickList(allocated.pickList), { maxBoxVolume: 8 });
  assert.equal((await cli(app.dir, app.now, 'order', 'ship', 'ORD-000001', '--carrier', 'DHL', '--tracking', 'Z9')).code, 0);
  assert.equal(app.orders.getOrder('ORD-000001').status, 'shipped');
  assert.deepEqual(await cli(app.dir, app.now, 'doctor'), { code: 0, out: 'integrity ok\n', err: '' });
  const lots = readJson(app.dir, 'lots.json');
  lots.find(item => item.id === lot.id).qty = 99;
  writeJson(app.dir, 'lots.json', lots);
  const doctor = await cli(app.dir, app.now, 'doctor');
  assert.equal(doctor.code, 1);
  assert.equal(doctor.err, '');
  assert.ok(doctor.out.split('\n')[0].startsWith(`LEDGER_MISMATCH ${lot.id} `), doctor.out);
  assert.deepEqual(app.ops.verifyIntegrity().issues.map(issue => [issue.code, issue.entity]), [['LEDGER_MISMATCH', lot.id]]);
});

// =====================================================================================================================
// Layer 3: end to end through createDepotApp and the command line (12 tests)
// =====================================================================================================================

const clean = app => assert.deepEqual(app.ops.verifyIntegrity().issues, []);
const packAll = (app, id, maxBoxVolume) => app.fulfillment.pickAndPack(id,
  pickedFromPickList(app.store.readCollection('reservations').filter(item => item.orderId === id && item.status === 'active')), { maxBoxVolume });

test('L3 e2e: a three-SKU order is picked first-expiry-first-out, packed into several boxes, shipped and checks clean', t => {
  const app = seed(makeApp(t));
  receive(app, 'WH1', 'BOLT-10', 'B-JUN', '2025-06-01', [{ binCode: 'A-02', qty: 6 }]);
  receive(app, 'WH1', 'BOLT-10', 'B-APR', '2025-04-01', [{ binCode: 'B-01', qty: 3 }]);
  receive(app, 'WH1', 'BOLT-10', 'B-NONE', null, [{ binCode: 'A-01', qty: 10 }]);
  receive(app, 'WH1', 'NUT-5', 'N-1', null, [{ binCode: 'A-01', qty: 4 }]);
  receive(app, 'WH1', 'CRATE', 'C-1', null, [{ binCode: 'A-02', qty: 2 }]);
  const order = app.orders.createOrder({ warehouseId: 'WH1', customerId: 'ACME', lines: [{ sku: 'BOLT-10', qty: 8 }, { sku: 'CRATE', qty: 1 }, { sku: 'NUT-5', qty: 3 }] });
  const { order: allocated, pickList } = allocate(app, order.id);
  assert.equal(allocated.status, 'allocated');
  assert.deepEqual(pickList.map(item => [item.zone, item.binCode, item.sku, item.lotCode, item.qty]), [
    ['A', 'A-01', 'NUT-5', 'N-1', 3], ['A', 'A-02', 'BOLT-10', 'B-JUN', 5], ['A', 'A-02', 'CRATE', 'C-1', 1], ['B', 'B-01', 'BOLT-10', 'B-APR', 3]]);
  app.now.addMinutes(20);
  const { parcels } = app.fulfillment.pickAndPack(order.id, pickedFromPickList(pickList), { maxBoxVolume: 40 });
  assert.deepEqual(parcels, [
    { boxNo: 1, volume: 16, items: [{ sku: 'BOLT-10', lotCode: 'B-APR', qty: 3 }, { sku: 'BOLT-10', lotCode: 'B-JUN', qty: 5 }] },
    { boxNo: 2, volume: 40, items: [{ sku: 'CRATE', lotCode: 'C-1', qty: 1 }] },
    { boxNo: 3, volume: 3, items: [{ sku: 'NUT-5', lotCode: 'N-1', qty: 3 }] }]);
  const shipped = app.fulfillment.shipOrder(order.id, { carrier: 'DHL', trackingNo: 'JD-1' });
  assert.deepEqual(shipped.lines.map(line => [line.sku, line.orderedQty, line.allocatedQty, line.pickedQty, line.shippedQty]),
    [['BOLT-10', 8, 8, 8, 8], ['CRATE', 1, 1, 1, 1], ['NUT-5', 3, 3, 3, 3]]);
  assert.deepEqual(stockOf(app, 'WH1', 'BOLT-10'), { physical: 11, available: 11, reserved: 0, quarantined: 0, expired: 0 });
  assert.deepEqual(pick(app.analytics.getWarehouseDashboard('WH1'), ['usedVolume', 'activeSkuCount']), { usedVolume: 63, activeSkuCount: 3 });
  assert.equal(journalOf(app.dir).filter(entry => entry.type === 'OUTBOUND' && entry.refId === order.id).length, 4);
  clean(app);
  assertLedger(app.dir);
});

test('L3 e2e: a short order is partly reserved, a transfer fills the gap, and the order ships', t => {
  const app = seed(makeApp(t));
  receive(app, 'WH1', 'BOLT-10', 'B1', '2025-07-01', [{ binCode: 'A-01', qty: 4 }]);
  receive(app, 'WH2', 'BOLT-10', 'B1', '2025-07-01', [{ binCode: 'A-01', qty: 10 }]);
  const order = app.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'BOLT-10', qty: 9 }] });
  const first = allocate(app, order.id, { mode: 'partial' });
  assert.deepEqual(pick(first.order, ['status', 'shortages']), { status: 'backordered', shortages: [{ sku: 'BOLT-10', qty: 5 }] });
  assert.deepEqual(pick(app.analytics.planReplenishment('WH1')[0], ['available', 'backorderedQty', 'netQty']), { available: 0, backorderedQty: 5, netQty: -5 });
  const transfer = app.transfers.createTransfer({ fromWarehouseId: 'WH2', toWarehouseId: 'WH1', lines: [{ sku: 'BOLT-10', lotCode: 'B1', fromBinCode: 'A-01', qty: 5 }] });
  app.transfers.dispatchTransfer(transfer.id);
  assert.deepEqual(allocate(app, order.id).shortages, [{ sku: 'BOLT-10', qty: 5 }]);
  app.now.addMinutes(90);
  app.transfers.receiveTransfer(transfer.id, [{ sku: 'BOLT-10', lotCode: 'B1', fromBinCode: 'A-01', toBinCode: 'A-02' }]);
  const done = allocate(app, order.id);
  assert.equal(done.order.status, 'allocated');
  assert.deepEqual(done.pickList.map(item => [item.binCode, item.qty]), [['A-01', 4], ['A-02', 5]]);
  const { parcels } = app.fulfillment.pickAndPack(order.id, pickedFromPickList(done.pickList), { maxBoxVolume: 10 });
  assert.deepEqual(parcels, [{ boxNo: 1, volume: 10, items: [{ sku: 'BOLT-10', lotCode: 'B1', qty: 5 }] },
    { boxNo: 2, volume: 8, items: [{ sku: 'BOLT-10', lotCode: 'B1', qty: 4 }] }]);
  const shipped = app.fulfillment.shipOrder(order.id, { carrier: 'DHL', trackingNo: 'P-2' });
  assert.deepEqual(shipped.statusHistory.map(item => item.status), ['draft', 'backordered', 'allocated', 'picking', 'packed', 'shipped']);
  assert.deepEqual([stockOf(app, 'WH1', 'BOLT-10').physical, stockOf(app, 'WH2', 'BOLT-10').physical], [0, 5]);
  clean(app);
});

test('L3 e2e: a lot runs its whole shelf life: reported, reserved, expired, replaced, shipped from new stock and scrapped', t => {
  const app = seed(makeApp(t));
  const soon = receive(app, 'WH1', 'BOLT-10', 'B-SOON', '2025-03-20', [{ binCode: 'A-01', qty: 10 }]).lots[0];
  assert.deepEqual(app.analytics.getExpiringSoonReport('WH1', { withinDays: 14 }).map(item => [item.lotCode, item.daysLeft]), [['B-SOON', 10]]);
  const order = app.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'BOLT-10', qty: 10 }] });
  assert.equal(allocate(app, order.id, { ttlMinutes: 100000 }).order.status, 'allocated');
  app.now.set('2025-03-21T08:00:00.000Z');
  assert.deepEqual(app.analytics.getExpiringSoonReport('WH1', { withinDays: 14 }), []);
  const swept = app.analytics.sweepExpiredLots();
  assert.deepEqual(pick(swept, ['expiredLotIds', 'revertedOrderIds']), { expiredLotIds: [soon.id], revertedOrderIds: [order.id] });
  assert.deepEqual(pick(app.analytics.planReplenishment('WH1')[0], ['sku', 'netQty', 'shortage', 'suggestedQty']), { sku: 'BOLT-10', netQty: -10, shortage: 30, suggestedQty: 60 });
  receive(app, 'WH1', 'BOLT-10', 'B-FRESH', '2025-09-01', [{ binCode: 'A-02', qty: 60 }]);
  assert.deepEqual(allocate(app, order.id).pickList.map(item => [item.lotCode, item.qty]), [['B-FRESH', 10]]);
  packAll(app, order.id, 100);
  app.fulfillment.shipOrder(order.id, { carrier: 'DHL', trackingNo: 'L-3' });
  assert.equal(app.inbound.scrapLot(soon.id, { reason: 'expired' }).qty, 0);
  assert.deepEqual(stockOf(app, 'WH1', 'BOLT-10'), { physical: 50, available: 50, reserved: 0, quarantined: 0, expired: 0 });
  assert.deepEqual(app.analytics.planReplenishment('WH1'), []);
  assert.deepEqual(app.analytics.traceLot('B-SOON').events.map(entry => [entry.type, entry.runningBinBalance]), [['INBOUND', 10], ['LOT_EXPIRED', 10], ['SCRAP', 0]]);
  clean(app);
});

test('L3 e2e: quarantine in and out: expired arrivals stay locked, returned goods are released, reshipped and returned three ways', t => {
  const app = seed(makeApp(t));
  const old = receive(app, 'WH1', 'NUT-5', 'N-OLD', '2025-02-01', [{ binCode: 'Q-01', qty: 5 }], { quarantineIfExpired: true }).lots[0];
  assertUnchanged(app.dir, () => app.inbound.releaseQuarantine(old.id, { targetBinCode: 'A-01' }), InvalidStateError);
  app.inbound.scrapLot(old.id, { reason: 'expired on arrival' });
  receive(app, 'WH1', 'BOLT-10', 'B-1', '2025-10-01', [{ binCode: 'A-01', qty: 6 }]);
  receive(app, 'WH1', 'NUT-5', 'N-1', null, [{ binCode: 'A-01', qty: 6 }]);
  const first = shipNew(app, [{ sku: 'BOLT-10', qty: 6 }, { sku: 'NUT-5', qty: 4 }]);
  const held = app.returns.createReturn({ orderId: first.id, lines: [{ sku: 'BOLT-10', lotCode: 'B-1', qty: 6 }] });
  app.returns.inspectReturnLine(held.id, { sku: 'BOLT-10', lotCode: 'B-1', disposition: 'quarantine', targetBinCode: 'Q-01' });
  const quarantined = lotAt(app, 'WH1', 'Q-01', 'BOLT-10', 'B-1');
  assert.deepEqual(pick(quarantined, ['status', 'qty']), { status: 'quarantine', qty: 6 });
  const released = app.inbound.releaseQuarantine(quarantined.id, { targetBinCode: 'A-02', qty: 4 });
  assert.deepEqual([released.sourceLot.qty, released.targetLot.status, released.targetLot.qty], [2, 'active', 4]);
  const second = shipNew(app, [{ sku: 'BOLT-10', qty: 4 }, { sku: 'NUT-5', qty: 2 }]);
  assert.deepEqual(second.pickedLots.map(item => [item.sku, item.binCode, item.qty]), [['BOLT-10', 'A-02', 4], ['NUT-5', 'A-01', 2]]);
  const back = app.returns.createReturn({ orderId: second.id, lines: [{ sku: 'BOLT-10', lotCode: 'B-1', qty: 2 }, { sku: 'NUT-5', lotCode: 'N-1', qty: 2 }] });
  app.returns.inspectReturnLine(back.id, { sku: 'BOLT-10', lotCode: 'B-1', disposition: 'restock', targetBinCode: 'A-01' });
  app.returns.inspectReturnLine(back.id, { sku: 'NUT-5', lotCode: 'N-1', disposition: 'scrap', note: 'crushed' });
  const last = app.returns.createReturn({ orderId: second.id, lines: [{ sku: 'BOLT-10', lotCode: 'B-1', qty: 2 }] });
  const closed = app.returns.inspectReturnLine(last.id, { sku: 'BOLT-10', lotCode: 'B-1', disposition: 'quarantine', targetBinCode: 'Q-01' });
  assert.equal(closed.status, 'closed');
  assert.deepEqual(app.returns.listReturns({ orderId: second.id }).map(item => [item.status, item.lines.map(line => line.disposition)]),
    [['closed', ['restock', 'scrap']], ['closed', ['quarantine']]]);
  assert.deepEqual(stockOf(app, 'WH1', 'BOLT-10'), { physical: 6, available: 2, reserved: 0, quarantined: 4, expired: 0 });
  assert.deepEqual(stockOf(app, 'WH1', 'NUT-5'), { physical: 0, available: 0, reserved: 0, quarantined: 0, expired: 0 });
  assert.equal(app.analytics.getWarehouseDashboard('WH1').openReturnCount, 0);
  clean(app);
  assertLedger(app.dir);
});

test('L3 e2e: a whole-warehouse count with found stock and a large shortfall posts only with an approver', t => {
  const app = seed(makeApp(t));
  receive(app, 'WH1', 'BOLT-10', 'B1', null, [{ binCode: 'A-01', qty: 20 }]);
  receive(app, 'WH1', 'NUT-5', 'N1', null, [{ binCode: 'B-01', qty: 10 }]);
  receive(app, 'WH1', 'NUT-5', 'N-OLD', '2025-01-01', [{ binCode: 'Q-01', qty: 3 }], { quarantineIfExpired: true });
  const order = app.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'BOLT-10', qty: 5 }] });
  allocate(app, order.id);
  const sheet = app.stocktake.openCountSheet({ warehouseId: 'WH1', maxAutoAdjust: 2 });
  assert.deepEqual(sheet.binCodes, ['A-01', 'A-02', 'B-01', 'Q-01']);
  assert.deepEqual(sheet.items.map(item => [item.binCode, item.lotCode, item.status, item.expectedQty]),
    [['A-01', 'B1', 'active', 20], ['B-01', 'N1', 'active', 10], ['Q-01', 'N-OLD', 'quarantine', 3]]);
  app.stocktake.recordCounts(sheet.id, [
    { binCode: 'A-01', sku: 'BOLT-10', lotCode: 'B1', countedQty: 16 }, { binCode: 'B-01', sku: 'NUT-5', lotCode: 'N1', countedQty: 10 },
    { binCode: 'Q-01', sku: 'NUT-5', lotCode: 'N-OLD', countedQty: 3 }, { binCode: 'Q-01', sku: 'BOLT-10', lotCode: 'B-Q', countedQty: 2, expiresAt: '2025-12-01' },
    { binCode: 'A-02', sku: 'NUT-5', lotCode: 'N-NEW', countedQty: 1 }]);
  assertUnchanged(app.dir, () => app.stocktake.postCountSheet(sheet.id), ValidationError);
  const before = journalOf(app.dir).length;
  assert.equal(app.stocktake.postCountSheet(sheet.id, { approvedBy: 'Lead' }).status, 'posted');
  assert.deepEqual(journalOf(app.dir).slice(before).map(entry => [entry.binCode, entry.lotCode, entry.qtyDelta, entry.note]),
    [['A-01', 'B1', -4, 'approved:Lead'], ['A-02', 'N-NEW', 1, 'approved:Lead'], ['Q-01', 'B-Q', 2, 'approved:Lead']]);
  assert.deepEqual(stockOf(app, 'WH1', 'BOLT-10'), { physical: 18, available: 11, reserved: 5, quarantined: 2, expired: 0 });
  assert.deepEqual(stockOf(app, 'WH1', 'NUT-5'), { physical: 14, available: 11, reserved: 0, quarantined: 3, expired: 0 });
  app.inbound.releaseQuarantine(lotAt(app, 'WH1', 'Q-01', 'BOLT-10', 'B-Q').id, { targetBinCode: 'B-01' });
  assert.equal(stockOf(app, 'WH1', 'BOLT-10').available, 13);
  packAll(app, order.id, 100);
  assert.equal(app.fulfillment.shipOrder(order.id, { carrier: 'DHL', trackingNo: 'C-5' }).status, 'shipped');
  clean(app);
});

test('L3 e2e: an order that sits too long loses its stock to the next order, cannot be packed and is cancelled', t => {
  const app = seed(makeApp(t));
  receive(app, 'WH1', 'BOLT-10', 'B1', null, [{ binCode: 'A-01', qty: 5 }]);
  const a = app.orders.createOrder({ warehouseId: 'WH1', customerId: 'SLOW', lines: [{ sku: 'BOLT-10', qty: 5 }] });
  const b = app.orders.createOrder({ warehouseId: 'WH1', customerId: 'FAST', lines: [{ sku: 'BOLT-10', qty: 5 }] });
  const first = allocate(app, a.id, { ttlMinutes: 30 });
  assert.equal(allocate(app, b.id).order.status, 'backordered');
  app.now.addMinutes(29);
  assert.equal(allocate(app, b.id).order.status, 'backordered');
  app.now.addMinutes(1);
  const taken = allocate(app, b.id);
  assert.equal(taken.order.status, 'allocated');
  assert.deepEqual(reservationsOf(app).filter(item => item.orderId === a.id).map(item => item.status), ['expired']);
  assert.equal(app.orders.getOrder(a.id).status, 'allocated');
  assertUnchanged(app.dir, () => app.fulfillment.pickAndPack(a.id, pickedFromPickList(first.pickList), { maxBoxVolume: 100 }), InvalidStateError);
  const cancelled = app.fulfillment.cancelOrder(a.id, { reason: 'timed out' });
  assert.deepEqual(pick(cancelled, ['status', 'cancelReason']), { status: 'cancelled', cancelReason: 'timed out' });
  assert.equal(cancelled.lines[0].allocatedQty, 0);
  assert.deepEqual(reservationsOf(app).filter(item => item.orderId === a.id).map(item => item.status), ['expired']);
  app.fulfillment.pickAndPack(b.id, pickedFromPickList(taken.pickList), { maxBoxVolume: 100 });
  app.fulfillment.shipOrder(b.id, { carrier: 'DHL', trackingNo: 'F-1' });
  assert.equal(stockOf(app, 'WH1', 'BOLT-10').physical, 0);
  clean(app);
});

test('L3 e2e: the whole flow runs through the command line alone', async t => {
  const dir = tempDir(t), now = makeClock('2025-03-10T08:00:00.000Z');
  const run = async (expected, ...argv) => {
    const result = await cli(dir, now, ...argv);
    assert.deepEqual(result, { code: 0, out: expected, err: '' }, argv.join(' '));
  };
  await run('sku BOLT-10 created\n', 'sku', 'add', 'BOLT-10', '--name', 'Bolt', '--volume', '2', '--reorder', '5', '--target', '20', '--multiple', '5');
  await run('sku NUT-5 created\n', 'sku', 'add', 'NUT-5', '--name', 'Nut', '--volume', '1');
  await run('warehouse WH1 created\n', 'warehouse', 'add', 'WH1', '--name', 'Main');
  await run('warehouse WH2 created\n', 'warehouse', 'add', 'WH2', '--name', 'Annex');
  await run('bin WH1/A-01 created\n', 'bin', 'add', 'WH1', 'A-01', '--zone', 'A', '--max-volume', '100');
  await run('bin WH1/Q-01 created\n', 'bin', 'add', 'WH1', 'Q-01', '--zone', 'Q', '--max-volume', '50', '--kind', 'quarantine');
  await run('bin WH2/A-01 created\n', 'bin', 'add', 'WH2', 'A-01', '--zone', 'A', '--max-volume', '100');
  await run('received 20 BOLT-10 L1\n', 'inbound', 'receive', 'WH1', 'BOLT-10', 'L1', '--bin', 'A-01', '--qty', '20', '--expires', '2025-12-31');
  await run('received 10 NUT-5 N1\n', 'inbound', 'receive', 'WH1', 'NUT-5', 'N1', '--bin', 'A-01', '--qty', '10');
  await run('order ORD-000001 created\n', 'order', 'create', 'WH1', 'ACME', '--line', 'BOLT-10:6', '--line', 'NUT-5:2');
  await run('order ORD-000001 allocated\n', 'order', 'allocate', 'ORD-000001');
  await run('order ORD-000001 packed 3 parcels\n', 'order', 'pack', 'ORD-000001', '--max-box', '7');
  await run('order ORD-000001 shipped\n', 'order', 'ship', 'ORD-000001', '--carrier', 'DHL', '--tracking', 'T-1');
  await run('return RMA-000001 created\n', 'return', 'create', 'ORD-000001', '--line', 'BOLT-10:L1:2', '--reason', 'damaged');
  await run('return RMA-000001 closed\n', 'return', 'inspect', 'RMA-000001', 'BOLT-10', 'L1', '--disposition', 'quarantine', '--bin', 'Q-01');
  await run('transfer TRF-000001 created\n', 'transfer', 'create', 'WH1', 'WH2', '--line', 'BOLT-10:L1:A-01:4');
  await run('transfer TRF-000001 in_transit\n', 'transfer', 'dispatch', 'TRF-000001');
  await run('transfer TRF-000001 received\n', 'transfer', 'receive', 'TRF-000001', '--place', 'BOLT-10:L1:A-01:A-01');
  await run('count CNT-000001 opened\n', 'stocktake', 'open', 'WH1', '--bin', 'A-01');
  await run('count CNT-000001 recorded\n', 'stocktake', 'record', 'CNT-000001', '--count', 'A-01:BOLT-10:L1:9', '--count', 'A-01:NUT-5:N1:8');
  await run('count CNT-000001 posted\n', 'stocktake', 'post', 'CNT-000001');
  await run('physical=11 available=9 reserved=0 quarantined=2 expired=0\n', 'stock', 'show', 'WH1', 'BOLT-10');
  await run('expired 0 lots, 0 reservations, 0 orders reverted\n', 'sweep');
  await run('BOLT-10 20\n', 'replenish', 'WH2');
  await run('no replenishment needed\n', 'replenish', 'WH1');
  await run('1 INBOUND WH1/A-01 20\n3 OUTBOUND WH1/A-01 -6\n5 RETURN_QUARANTINE WH1/Q-01 2\n6 TRANSFER_OUT WH1/A-01 -4\n7 TRANSFER_IN WH2/A-01 4\n8 ADJUSTMENT WH1/A-01 -1\n', 'trace', 'L1');
  await run('integrity ok\n', 'doctor');
  const file = path.join(path.dirname(dir), 'snapshot.json');
  await run(`exported ${file}\n`, 'export', file);
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.endsWith('\n'));
  const snapshot = JSON.parse(text);
  assert.deepEqual([snapshot.schemaVersion, snapshot.journal.length, snapshot.collections.orders[0].status], [2, 8, 'shipped']);
  assert.deepEqual(await cliJson(dir, now, 'export', file), { ok: true, file });
});

test('L3 e2e: a version 1 file migrates on the command line, imports, checks clean and its order ships', async t => {
  const base = tempDir(t, 'work');
  fs.mkdirSync(base);
  const input = path.join(base, 'v1.json'), output = path.join(base, 'v2.json'), dir = path.join(base, 'data');
  const now = makeClock('2025-03-10T08:00:00.000Z');
  writeJson(base, 'v1.json', {
    version: 1,
    skus: [{ sku: 'BOLT-10', name: 'Bolt', unitVolume: 2 }], warehouses: [{ warehouseId: 'WH1', name: 'Main' }],
    bins: [{ warehouseId: 'WH1', binCode: 'A-01', zone: 'A', maxVolume: 100, quarantined: false }, { warehouseId: 'WH1', binCode: 'Q-01', zone: 'Q', maxVolume: 20, quarantined: true }],
    lots: [{ warehouseId: 'WH1', binCode: 'A-01', sku: 'BOLT-10', lotCode: 'B1', expiresAt: null, qty: 30 }],
    orders: [{ id: 'ORD-000004', warehouseId: 'WH1', customerId: 'OLD', status: 'open', createdAt: '2025-02-01T00:00:00.000Z', lines: [{ sku: 'BOLT-10', qty: 3 }] }],
  });
  const stdout = sink(), stderr = sink();
  assert.equal(await runCli(['migrate-v1', input, output], { now, stdout, stderr }), 0, stderr.text);
  assert.deepEqual([stdout.text, stderr.text], [`migrated ${output}\n`, '']);
  assert.ok(fs.readFileSync(output, 'utf8').endsWith('\n'));
  assert.equal(JSON.parse(fs.readFileSync(output, 'utf8')).schemaVersion, 2);
  assert.equal(fs.existsSync(dir), false);
  const ok = async (expected, ...argv) => assert.deepEqual(await cli(dir, now, ...argv), { code: 0, out: expected, err: '' }, argv.join(' '));
  await ok('imported\n', 'import', output);
  await ok('integrity ok\n', 'doctor');
  await ok('order ORD-000004 allocated\n', 'order', 'allocate', 'ORD-000004');
  await ok('order ORD-000004 packed 1 parcels\n', 'order', 'pack', 'ORD-000004', '--max-box', '100');
  await ok('order ORD-000004 shipped\n', 'order', 'ship', 'ORD-000004', '--carrier', 'DHL', '--tracking', 'M-4');
  await ok('integrity ok\n', 'doctor');
  await ok('physical=27 available=27 reserved=0 quarantined=0 expired=0\n', 'stock', 'show', 'WH1', 'BOLT-10');
  await ok('order ORD-000005 created\n', 'order', 'create', 'WH1', 'NEW', '--line', 'BOLT-10:1');
  const again = await cli(dir, now, 'migrate-v1', output, path.join(base, 'v3.json'));
  assert.equal(again.code, 1);
  assert.match(again.err, /^error: [^\n]+\n$/);
});

test('L3 e2e: receipts and transfer receipts that overflow a bin are rolled back whole, then fit when spread out', t => {
  const app = seed(makeApp(t));
  app.catalog.createBin({ warehouseId: 'WH2', binCode: 'S-01', zone: 'S', maxVolume: 80 });
  assertUnchanged(app.dir, () => receive(app, 'WH1', 'CRATE', 'C1', null, [{ binCode: 'A-01', qty: 5 }, { binCode: 'A-02', qty: 6 }]), CapacityExceededError);
  receive(app, 'WH1', 'CRATE', 'C1', null, [{ binCode: 'A-01', qty: 5 }, { binCode: 'A-02', qty: 5 }]);
  receive(app, 'WH2', 'CRATE', 'C2', null, [{ binCode: 'A-01', qty: 4 }]);
  const transfer = app.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2',
    lines: [{ sku: 'CRATE', lotCode: 'C1', fromBinCode: 'A-01', qty: 2 }, { sku: 'CRATE', lotCode: 'C1', fromBinCode: 'A-02', qty: 1 }] });
  app.transfers.dispatchTransfer(transfer.id);
  const place = (first, second) => [{ sku: 'CRATE', lotCode: 'C1', fromBinCode: 'A-01', toBinCode: first }, { sku: 'CRATE', lotCode: 'C1', fromBinCode: 'A-02', toBinCode: second }];
  assertUnchanged(app.dir, () => app.transfers.receiveTransfer(transfer.id, place('S-01', 'S-01')), CapacityExceededError);
  assertUnchanged(app.dir, () => app.transfers.receiveTransfer(transfer.id, place('A-01', 'S-01')), CapacityExceededError);
  app.transfers.receiveTransfer(transfer.id, place('S-01', 'A-01'));
  assert.deepEqual(['S-01', 'A-01'].map(bin => app.catalog.getBinUtilization('WH2', bin).utilizationPct), [100, 100]);
  assert.deepEqual([stockOf(app, 'WH1', 'CRATE').physical, stockOf(app, 'WH2', 'CRATE').physical], [7, 7]);
  assert.equal(app.analytics.traceLot('C1').currentLocations.length, 4);
  clean(app);
});

test('L3 e2e: a packed order cannot be cancelled and an expired lot cannot be packed', t => {
  const app = seed(makeApp(t));
  receive(app, 'WH1', 'NUT-5', 'N1', null, [{ binCode: 'A-01', qty: 5 }]);
  const soon = receive(app, 'WH1', 'BOLT-10', 'B-SOON', '2025-03-11', [{ binCode: 'A-02', qty: 4 }]).lots[0];
  const a = app.orders.createOrder({ warehouseId: 'WH1', customerId: 'A', lines: [{ sku: 'NUT-5', qty: 2 }] });
  allocate(app, a.id);
  packAll(app, a.id, 5);
  assertUnchanged(app.dir, () => app.fulfillment.cancelOrder(a.id), InvalidStateError);
  const b = app.orders.createOrder({ warehouseId: 'WH1', customerId: 'B', lines: [{ sku: 'BOLT-10', qty: 4 }] });
  const { pickList } = allocate(app, b.id, { ttlMinutes: 100000 });
  app.now.set('2025-03-12T08:00:00.000Z');
  const pack = () => app.fulfillment.pickAndPack(b.id, pickedFromPickList(pickList), { maxBoxVolume: 100 });
  assertUnchanged(app.dir, pack, InvalidStateError);
  assert.deepEqual(app.analytics.sweepExpiredLots().revertedOrderIds, [b.id]);
  assertUnchanged(app.dir, pack, InvalidStateError);
  assert.equal(app.fulfillment.cancelOrder(b.id).status, 'cancelled');
  assert.deepEqual(reservationsOf(app).filter(item => item.orderId === b.id).map(item => item.status), ['expired']);
  assert.equal(app.fulfillment.shipOrder(a.id, { carrier: 'DHL', trackingNo: 'A-1' }).status, 'shipped');
  app.inbound.scrapLot(soon.id, { reason: 'expired' });
  assert.deepEqual(stockOf(app, 'WH1', 'BOLT-10'), { physical: 0, available: 0, reserved: 0, quarantined: 0, expired: 0 });
  clean(app);
});

test('L3 e2e: a damaged snapshot is refused with its issues and the existing folder stays exactly as it was', async t => {
  const app = makeApp(t);
  busyDay(app);
  const snapshot = app.ops.exportSnapshot();
  const before = diskState(app.dir);
  const damages = [
    ['LEDGER_MISMATCH', data => { data.collections.lots[0].qty += 1; }],
    ['RESERVATION_EXCEEDS_STOCK', data => { data.collections.reservations.find(item => item.lotCode === 'B-SOON').status = 'active'; }],
    ['BIN_CAPACITY_EXCEEDED', data => { data.collections.bins.find(bin => bin.warehouseId === 'WH1' && bin.binCode === 'A-01').maxVolume = 1; }],
    ['BROKEN_REFERENCE', data => { data.collections.returns[0].orderId = 'ORD-999999'; }],
    ['ORDER_QTY_INVARIANT', data => { data.collections.orders[0].lines[0].shippedQty = 999; }],
    ['COUNTER_BEHIND', data => { data.counters.ORD = 0; }],
  ];
  for (const [code, damage] of damages) {
    const data = structuredClone(snapshot);
    damage(data);
    let error;
    try { app.ops.importSnapshot(data); } catch (caught) { error = caught; }
    assert.ok(error instanceof ValidationError, code);
    assert.ok(error.details.issues.some(issue => issue.code === code), code);
    assert.deepEqual(diskState(app.dir), before, code);
  }
  const file = path.join(path.dirname(app.dir), 'dirty.json');
  const dirty = structuredClone(snapshot);
  dirty.counters.LOT = 1;
  fs.writeFileSync(file, JSON.stringify(dirty));
  const result = await cli(app.dir, app.now, 'import', file);
  assert.equal(result.code, 1);
  assert.equal(result.out, '');
  assert.deepEqual(diskState(app.dir), before);
  clean(app);
});

test('L3 e2e: two counts of one bin cannot both post, and stocked or open SKUs and bins cannot be switched off', t => {
  const app = seed(makeApp(t));
  receive(app, 'WH1', 'NUT-5', 'N1', null, [{ binCode: 'A-02', qty: 10 }]);
  const open = () => app.stocktake.openCountSheet({ warehouseId: 'WH1', binCodes: ['A-02'] });
  const first = open(), second = open();
  app.stocktake.recordCounts(first.id, [{ binCode: 'A-02', sku: 'NUT-5', lotCode: 'N1', countedQty: 9 }]);
  app.stocktake.recordCounts(second.id, [{ binCode: 'A-02', sku: 'NUT-5', lotCode: 'N1', countedQty: 12 }]);
  app.stocktake.postCountSheet(first.id);
  assertUnchanged(app.dir, () => app.stocktake.postCountSheet(second.id), ConflictError);
  const third = open();
  assert.equal(third.items[0].expectedQty, 9);
  const journalBefore = journalOf(app.dir).length;
  app.stocktake.recordCounts(third.id, [{ binCode: 'A-02', sku: 'NUT-5', lotCode: 'N1', countedQty: 9 }]);
  app.stocktake.postCountSheet(third.id);
  assert.equal(journalOf(app.dir).length, journalBefore);
  assertUnchanged(app.dir, () => app.catalog.deactivateSku('NUT-5'), ConflictError);
  assertUnchanged(app.dir, () => app.catalog.deactivateBin('WH1', 'A-02'), ConflictError);
  const order = app.orders.createOrder({ warehouseId: 'WH1', customerId: 'C1', lines: [{ sku: 'NUT-5', qty: 9 }] });
  allocate(app, order.id);
  packAll(app, order.id, 100);
  assert.throws(() => app.catalog.deactivateSku('NUT-5'), ConflictError);
  app.fulfillment.shipOrder(order.id, { carrier: 'DHL', trackingNo: 'D-1' });
  assert.equal(app.catalog.deactivateSku('NUT-5').active, false);
  assert.equal(app.catalog.deactivateBin('WH1', 'A-02').active, false);
  assert.throws(() => receive(app, 'WH1', 'BOLT-10', 'B1', null, [{ binCode: 'A-02', qty: 1 }]), InvalidStateError);
  assert.throws(() => app.orders.createOrder({ warehouseId: 'WH1', customerId: 'C2', lines: [{ sku: 'NUT-5', qty: 1 }] }), InvalidStateError);
  assert.throws(() => app.transfers.createTransfer({ fromWarehouseId: 'WH1', toWarehouseId: 'WH2',
    lines: [{ sku: 'BOLT-10', lotCode: 'B1', fromBinCode: 'A-02', qty: 1 }] }), InvalidStateError);
  assert.equal(app.stocktake.getCountSheet(second.id).status, 'open');
  clean(app);
});
