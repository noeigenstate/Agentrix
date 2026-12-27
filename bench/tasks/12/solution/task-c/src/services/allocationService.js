// Lots, stock summaries and order reservations picked first-expiry-first-out. Changes reservations only, never orders.
import { InsufficientStockError, NotFoundError, ValidationError } from '../core/errors.js';
import { LOT_STATUSES, isLotExpired } from '../core/inventoryModel.js';
import {
  byKeys, clock, findSku, findWarehouse, isTimedOut, isUsable, requireArray, requireId, requireObject, reservedQty, validateBinCode,
  validateLotCode, validatePositiveInt, validateSku, validateWarehouseId,
} from '../core/records.js';

// First-expiry-first-out: lots with an expiry before those without, then expiry, receipt, lot code and bin.
export const fefo = byKeys(lot => (lot.expiresAt === null ? 1 : 0), 'expiresAt', 'receivedAt', 'lotCode', 'binCode');

// Marks timed-out active reservations expired in the given array; returns the ones changed.
export function expireTimedOut(reservations, ms) {
  const changed = reservations.filter(item => item.status === 'active' && isTimedOut(item, ms));
  for (const item of changed) item.status = 'expired';
  return changed;
}

// The reservations that fill `lines` from the warehouse's usable lots, and what is still short.
export function planReservations({ lots, reservations, warehouseId, lines, today }) {
  const plans = [], shortages = [];
  for (const line of lines) {
    let missing = line.qty;
    const candidates = lots.filter(lot => lot.warehouseId === warehouseId && lot.sku === line.sku && isUsable(lot, today))
      .map(lot => ({ lot, free: lot.qty - reservedQty(reservations, lot.id) }))
      .filter(item => item.free > 0)
      .sort((a, b) => fefo(a.lot, b.lot));
    for (const { lot, free } of candidates) {
      if (missing === 0) break;
      const take = Math.min(free, missing);
      plans.push({ lot, qty: take });
      missing -= take;
    }
    if (missing > 0) shortages.push({ sku: line.sku, qty: missing });
  }
  return { plans, shortages };
}

export function makeReservation(store, { lot, qty, orderId, createdAt, ttlMinutes, ms }) {
  return {
    id: store.nextId('RES'), orderId, warehouseId: lot.warehouseId, lotId: lot.id, binCode: lot.binCode, sku: lot.sku,
    lotCode: lot.lotCode, qty, status: 'active', createdAt, expiresAt: new Date(ms + ttlMinutes * 60000).toISOString(),
  };
}

export function stockSummary(lots, reservations, warehouseId, sku, today) {
  const result = { warehouseId, sku, physical: 0, available: 0, reserved: 0, quarantined: 0, expired: 0 };
  for (const lot of lots) {
    if (lot.warehouseId !== warehouseId || lot.sku !== sku) continue;
    result.physical += lot.qty;
    if (lot.status === 'quarantine') result.quarantined += lot.qty;
    else if (lot.status === 'expired' || isLotExpired(lot, today)) result.expired += lot.qty;
    else {
      const reserved = reservedQty(reservations, lot.id);
      result.reserved += reserved;
      result.available += lot.qty - reserved;
    }
  }
  return result;
}

export function createAllocationService(store, { now = () => new Date() } = {}) {
  const time = clock(now);

  return {
    expireStaleReservations() {
      return store.transaction(() => {
        const reservations = store.readCollection('reservations');
        const changed = expireTimedOut(reservations, time.ms());
        if (changed.length) store.writeCollection('reservations', reservations);
        return { expiredCount: changed.length, affectedOrderIds: [...new Set(changed.map(item => item.orderId))].sort() };
      });
    },

    listLots(filter = {}) {
      const { warehouseId, binCode, sku, lotCode, status, includeEmpty = false } = requireObject(filter, 'filter');
      const wanted = {
        warehouseId: warehouseId === undefined ? undefined : validateWarehouseId(warehouseId),
        binCode: binCode === undefined ? undefined : validateBinCode(binCode),
        sku: sku === undefined ? undefined : validateSku(sku),
        lotCode: lotCode === undefined ? undefined : validateLotCode(lotCode),
        status,
      };
      if (status !== undefined && !LOT_STATUSES.includes(status)) throw new ValidationError(`unknown lot status ${status}`);
      return store.readCollection('lots')
        .filter(lot => (includeEmpty || lot.qty > 0)
          && Object.entries(wanted).every(([key, value]) => value === undefined || lot[key] === value))
        .sort(byKeys('warehouseId', 'binCode', 'sku', 'lotCode'));
    },

    getStockSummary(query) {
      const { warehouseId, sku } = requireObject(query, 'query');
      const wh = validateWarehouseId(warehouseId), code = validateSku(sku);
      findWarehouse(store, wh);
      findSku(store, code);
      return stockSummary(store.readCollection('lots'), store.readCollection('reservations'), wh, code, time.today());
    },

    reserveForOrder(input) {
      const { orderId, warehouseId, lines, ttlMinutes = 120, allowPartial = false } = requireObject(input, 'request');
      const id = requireId(orderId, 'orderId'), wh = validateWarehouseId(warehouseId);
      const wanted = requireArray(lines, 'lines').map(line => ({ sku: validateSku(line.sku), qty: validatePositiveInt(line.qty, 'qty') }));
      if (new Set(wanted.map(line => line.sku)).size !== wanted.length) throw new ValidationError('lines repeat a sku');
      validatePositiveInt(ttlMinutes, 'ttlMinutes');
      return store.transaction(() => {
        if (!store.readCollection('orders').some(order => order.id === id)) throw new NotFoundError(`order ${id} not found`);
        findWarehouse(store, wh, { active: true });
        const skus = store.readCollection('skus');
        for (const line of wanted) findSku(store, line.sku, { skus });
        const reservations = store.readCollection('reservations'), ms = time.ms();
        expireTimedOut(reservations, ms);
        const { plans, shortages } = planReservations({
          lots: store.readCollection('lots'), reservations, warehouseId: wh, lines: wanted, today: time.today(),
        });
        if (shortages.length && !allowPartial) {
          throw new InsufficientStockError(`not enough stock for order ${id}`, { shortages });
        }
        const createdAt = time.iso();
        const created = plans.map(plan => makeReservation(store, { ...plan, orderId: id, createdAt, ttlMinutes, ms }));
        store.writeCollection('reservations', [...reservations, ...created]);
        return { reservations: structuredClone(created), shortages };
      });
    },

    releaseOrderReservations(orderId) {
      const id = requireId(orderId, 'orderId');
      return store.transaction(() => {
        const reservations = store.readCollection('reservations');
        const released = reservations.filter(item => item.orderId === id && item.status === 'active');
        for (const item of released) item.status = 'released';
        if (released.length) store.writeCollection('reservations', reservations);
        return { releasedCount: released.length, releasedQty: released.reduce((sum, item) => sum + item.qty, 0) };
      });
    },
  };
}
