// Expiry sweep, expiring-soon report, replenishment plan, movement listing, lot tracing and the warehouse dashboard.
import { NotFoundError, ValidationError } from '../core/errors.js';
import { JOURNAL_TYPES, ORDER_STATUSES, isLotExpired } from '../core/inventoryModel.js';
import {
  byKeys, clock, filterDates, findWarehouse, journal, percent, requireObject, unitVolumes, usedVolume, validateLotCode,
  validateNonNegativeInt, validateSku, validateWarehouseId,
} from '../core/records.js';
import { stockSummary } from '../services/allocationService.js';
import { moveOrder, refreshAllocation } from './fulfillmentWorkflow.js';

const DAY_MS = 86400000;
const dayNumber = day => Date.parse(`${day}T00:00:00Z`) / DAY_MS;
const addDays = (day, days) => new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

export function createAnalyticsWorkflow({ store, catalogService, allocationService, orderService, transferService, now = () => new Date() }) {
  const time = clock(now);
  return { ...expiryMethods(store, time), ...lookupMethods(store, time), ...dashboardMethods(store, time) };
}

function inTransit(store, warehouseId, direction, sku = null) {
  return store.readCollection('transfers')
    .filter(item => item.status === 'in_transit' && item[direction] === warehouseId)
    .flatMap(item => item.lines).filter(line => sku === null || line.sku === sku)
    .reduce((sum, line) => sum + line.qty, 0);
}

function replenishment(store, time, warehouseId) {
  const lots = store.readCollection('lots'), reservations = store.readCollection('reservations'), today = time.today();
  const backordered = store.readCollection('orders').filter(order => order.warehouseId === warehouseId && order.status === 'backordered');
  return store.readCollection('skus').filter(sku => sku.active && sku.reorderPoint > 0).map(sku => {
    const available = stockSummary(lots, reservations, warehouseId, sku.sku, today).available;
    const inTransitInQty = inTransit(store, warehouseId, 'toWarehouseId', sku.sku);
    const backorderedQty = backordered.flatMap(order => order.lines).filter(line => line.sku === sku.sku)
      .reduce((sum, line) => sum + line.orderedQty - line.allocatedQty, 0);
    const netQty = available + inTransitInQty - backorderedQty;
    const need = Math.max(sku.targetStock - netQty, sku.reorderPoint - netQty);
    return {
      sku: sku.sku, available, inTransitInQty, backorderedQty, netQty, reorderPoint: sku.reorderPoint, targetStock: sku.targetStock,
      orderMultiple: sku.orderMultiple, shortage: sku.reorderPoint - netQty,
      suggestedQty: Math.ceil(need / sku.orderMultiple) * sku.orderMultiple,
    };
  }).filter(item => item.netQty < item.reorderPoint)
    .sort((a, b) => b.shortage - a.shortage || (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0));
}

function expiryMethods(store, time) {
  return {
    sweepExpiredLots(warehouseId = null) {
      return store.transaction(() => {
        const wh = warehouseId === null ? null : findWarehouse(store, warehouseId).warehouseId;
        const lots = store.readCollection('lots'), reservations = store.readCollection('reservations');
        const today = time.today(), at = time.iso();
        const expired = lots.filter(lot => (wh === null || lot.warehouseId === wh) && lot.status === 'active' && isLotExpired(lot, today));
        for (const lot of expired) {
          lot.status = 'expired';
          lot.updatedAt = at;
          journal(store, at, { type: 'LOT_EXPIRED', warehouseId: lot.warehouseId, binCode: lot.binCode, sku: lot.sku, lotCode: lot.lotCode,
            qtyDelta: 0, refType: 'lot', refId: lot.id });
        }
        const ids = new Set(expired.map(lot => lot.id));
        const invalidated = reservations.filter(item => item.status === 'active' && ids.has(item.lotId));
        for (const item of invalidated) item.status = 'expired';
        const orders = store.readCollection('orders'), reverted = [];
        for (const order of orders) {
          if ((wh !== null && order.warehouseId !== wh) || !['allocated', 'backordered'].includes(order.status)) continue;
          refreshAllocation(order, reservations);
          if (order.status === 'allocated' && order.shortages.length) {
            moveOrder(order, 'backordered', at);
            reverted.push(order.id);
          }
        }
        store.writeCollection('lots', lots);
        store.writeCollection('reservations', reservations);
        store.writeCollection('orders', orders);
        return {
          expiredLotIds: [...ids].sort(), invalidatedReservationIds: invalidated.map(item => item.id).sort(), revertedOrderIds: reverted.sort(),
        };
      });
    },

    getExpiringSoonReport(warehouseId, { withinDays = 30 } = {}) {
      const wh = validateWarehouseId(warehouseId);
      validateNonNegativeInt(withinDays, 'withinDays');
      findWarehouse(store, wh);
      const today = time.today(), last = addDays(today, withinDays);
      return store.readCollection('lots')
        .filter(lot => lot.warehouseId === wh && lot.status === 'active' && lot.qty > 0 && lot.expiresAt !== null
          && lot.expiresAt >= today && lot.expiresAt <= last)
        .sort(byKeys('expiresAt', 'binCode', 'sku', 'lotCode'))
        .map(lot => ({ lotId: lot.id, binCode: lot.binCode, sku: lot.sku, lotCode: lot.lotCode, qty: lot.qty, expiresAt: lot.expiresAt,
          daysLeft: dayNumber(lot.expiresAt) - dayNumber(today) }));
    },
  };
}

function lookupMethods(store, time) {
  return {
    planReplenishment(warehouseId) {
      return replenishment(store, time, findWarehouse(store, warehouseId).warehouseId);
    },

    listMovements(filter = {}) {
      const { warehouseId, sku, lotCode, type, refType, refId, from, to, limit = 100, offset = 0 } = requireObject(filter, 'filter');
      const wanted = {
        warehouseId: warehouseId === undefined ? undefined : validateWarehouseId(warehouseId),
        sku: sku === undefined ? undefined : validateSku(sku),
        lotCode: lotCode === undefined ? undefined : validateLotCode(lotCode),
        type, refType, refId,
      };
      if (type !== undefined && !JOURNAL_TYPES.includes(type)) throw new ValidationError(`unknown movement type ${type}`);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new ValidationError('limit must be 1-1000');
      validateNonNegativeInt(offset, 'offset');
      const entries = store.readJournal().filter(entry => Object.entries(wanted).every(([key, value]) => value === undefined || entry[key] === value));
      const matched = filterDates(entries, from, to, 'at').sort(byKeys('seq'));
      return { total: matched.length, limit, offset, items: matched.slice(offset, offset + limit) };
    },

    traceLot(lotCode, { sku } = {}) {
      const code = validateLotCode(lotCode), wantedSku = sku === undefined ? undefined : validateSku(sku);
      const records = store.readCollection('lots').filter(lot => lot.lotCode === code && (wantedSku === undefined || lot.sku === wantedSku));
      if (!records.length) throw new NotFoundError(`lot ${code} not found`);
      const skus = [...new Set(records.map(lot => lot.sku))];
      if (skus.length > 1) throw new ValidationError(`lot ${code} belongs to several SKUs: ${skus.sort().join(', ')}`);
      const balances = new Map();
      const events = store.readJournal().filter(entry => entry.lotCode === code && entry.sku === skus[0]).sort(byKeys('seq')).map(entry => {
        if (entry.binCode === null) return { ...entry, runningBinBalance: null };
        const key = `${entry.warehouseId}/${entry.binCode}`;
        balances.set(key, (balances.get(key) ?? 0) + entry.qtyDelta);
        return { ...entry, runningBinBalance: balances.get(key) };
      });
      return {
        lotCode: code, sku: skus[0], expiresAt: records[0].expiresAt,
        currentLocations: records.filter(lot => lot.qty > 0).sort(byKeys('warehouseId', 'binCode'))
          .map(lot => ({ lotId: lot.id, warehouseId: lot.warehouseId, binCode: lot.binCode, status: lot.status, qty: lot.qty })),
        events,
      };
    },
  };
}

function dashboardMethods(store, time) {
  return {
    getWarehouseDashboard(warehouseId) {
      const warehouse = findWarehouse(store, warehouseId), wh = warehouse.warehouseId;
      const lots = store.readCollection('lots').filter(lot => lot.warehouseId === wh);
      const reservations = store.readCollection('reservations'), skus = store.readCollection('skus'), today = time.today();
      const bins = store.readCollection('bins').filter(bin => bin.warehouseId === wh);
      const active = bins.filter(bin => bin.active), volumes = unitVolumes(skus);
      const totalVolume = active.reduce((sum, bin) => sum + bin.maxVolume, 0);
      const used = bins.reduce((sum, bin) => sum + usedVolume(lots, volumes, wh, bin.binCode), 0);
      const stock = { physical: 0, available: 0, reserved: 0, quarantined: 0, expired: 0 };
      for (const sku of new Set(lots.map(lot => lot.sku))) {
        const one = stockSummary(lots, reservations, wh, sku, today);
        for (const key of Object.keys(stock)) stock[key] += one[key];
      }
      const ordersByStatus = Object.fromEntries(ORDER_STATUSES.map(status => [status, 0]));
      for (const order of store.readCollection('orders')) if (order.warehouseId === wh) ordersByStatus[order.status] += 1;
      return {
        warehouseId: wh, name: warehouse.name, activeSkuCount: new Set(lots.filter(lot => lot.qty > 0).map(lot => lot.sku)).size,
        binCount: active.length, totalVolume, usedVolume: used, utilizationPct: percent(used, totalVolume), stock, ordersByStatus,
        inTransitInQty: inTransit(store, wh, 'toWarehouseId'), inTransitOutQty: inTransit(store, wh, 'fromWarehouseId'),
        openReturnCount: store.readCollection('returns').filter(item => item.warehouseId === wh && item.status === 'open').length,
        reorderAlertCount: replenishment(store, time, wh).length,
      };
    },
  };
}
