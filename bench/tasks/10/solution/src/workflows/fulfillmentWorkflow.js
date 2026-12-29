// Order fulfilment: allocating (topping up only what is missing), picking and packing into boxes, shipping, cancelling.
import { InvalidStateError, ValidationError } from '../core/errors.js';
import { assertTransition, computeVolume } from '../core/inventoryModel.js';
import {
  byKeys, clock, findById, isTimedOut, isUsable, journal, requireArray, requireObject, validateBinCode, validateLotCode,
  validateNonEmptyString, validatePositiveInt, validateSku, optionalNote,
} from '../core/records.js';
import { expireTimedOut, makeReservation, planReservations } from '../services/allocationService.js';

const MODES = ['all_or_nothing', 'partial'];
const pickKey = item => `${item.sku}|${item.lotCode}|${item.binCode}`;
const pickOrder = byKeys('sku', 'lotCode', 'binCode');

// Recomputes each line's allocatedQty (active plus consumed reservations) and the order's shortages.
export function refreshAllocation(order, reservations) {
  for (const line of order.lines) {
    line.allocatedQty = reservations
      .filter(item => item.orderId === order.id && item.sku === line.sku && ['active', 'consumed'].includes(item.status))
      .reduce((sum, item) => sum + item.qty, 0);
  }
  order.shortages = order.lines.filter(line => line.allocatedQty < line.orderedQty)
    .map(line => ({ sku: line.sku, qty: line.orderedQty - line.allocatedQty }));
  return order;
}

export function moveOrder(order, status, at) {
  assertTransition('order', order.status, status);
  order.status = status;
  order.statusHistory.push({ status, at });
  order.updatedAt = at;
}

// Items merged by (sku, lotCode, binCode) with their quantities added, sorted.
function mergeItems(items) {
  const merged = new Map();
  for (const item of items) {
    const key = pickKey(item);
    if (merged.has(key)) merged.get(key).qty += item.qty;
    else merged.set(key, { ...item });
  }
  return [...merged.values()].sort(pickOrder);
}

// Packs units one by one in (sku, lotCode, binCode) order into boxes of at most maxBoxVolume.
function pack(items, volumes, maxBoxVolume) {
  const parcels = [];
  let box = null;
  for (const item of items) {
    const unit = volumes.get(item.sku);
    if (unit > maxBoxVolume) throw new ValidationError(`one ${item.sku} (${unit}) does not fit a box of ${maxBoxVolume}`);
    let left = item.qty;
    while (left > 0) {
      if (!box || box.volume + unit > maxBoxVolume) {
        box = { boxNo: parcels.length + 1, volume: 0, items: [] };
        parcels.push(box);
      }
      const fits = Math.min(left, Math.floor((maxBoxVolume - box.volume) / unit));
      let entry = box.items.find(row => row.sku === item.sku && row.lotCode === item.lotCode);
      if (!entry) box.items.push(entry = { sku: item.sku, lotCode: item.lotCode, qty: 0 });
      entry.qty += fits;
      box.volume += computeVolume(fits, unit);
      left -= fits;
    }
  }
  return parcels;
}

export function createFulfillmentWorkflow({ store, catalogService, allocationService, orderService, now = () => new Date() }) {
  const time = clock(now);
  return { ...allocateMethods(store, time), ...packMethods(store, time), ...closeMethods(store, time) };
}

function load(store, orderId, statuses) {
  const order = findById(store, 'orders', orderId, 'order');
  if (!statuses.includes(order.status)) throw new InvalidStateError(`order ${order.id} is ${order.status}`);
  return order;
}

function save(store, order) {
  store.writeCollection('orders', store.readCollection('orders').map(item => (item.id === order.id ? order : item)));
  return structuredClone(order);
}

function pickList(store, order, reservations) {
  const bins = store.readCollection('bins');
  return reservations.filter(item => item.orderId === order.id && item.status === 'active')
    .map(item => ({
      reservationId: item.id,
      zone: bins.find(bin => bin.warehouseId === item.warehouseId && bin.binCode === item.binCode)?.zone ?? null,
      binCode: item.binCode, sku: item.sku, lotId: item.lotId, lotCode: item.lotCode, qty: item.qty,
    }))
    .sort(byKeys('zone', 'binCode', 'sku', 'lotCode', 'reservationId'));
}

function allocateMethods(store, time) {
  return {
    allocateOrder(orderId, { mode = 'all_or_nothing', ttlMinutes = 120 } = {}) {
      if (!MODES.includes(mode)) throw new ValidationError(`mode must be one of ${MODES.join(', ')}`);
      validatePositiveInt(ttlMinutes, 'ttlMinutes');
      return store.transaction(() => {
        const order = load(store, orderId,['draft', 'backordered']);
        const reservations = store.readCollection('reservations'), ms = time.ms(), at = time.iso();
        expireTimedOut(reservations, ms);
        const missing = order.lines.map(line => ({
          sku: line.sku,
          qty: line.orderedQty - reservations.filter(item => item.orderId === order.id && item.sku === line.sku && item.status === 'active')
            .reduce((sum, item) => sum + item.qty, 0),
        })).filter(line => line.qty > 0);
        const { plans, shortages } = planReservations({
          lots: store.readCollection('lots'), reservations, warehouseId: order.warehouseId, lines: missing, today: time.today(),
        });
        if (mode === 'partial' || shortages.length === 0) {
          for (const plan of plans) reservations.push(makeReservation(store, { ...plan, orderId: order.id, createdAt: at, ttlMinutes, ms }));
        }
        store.writeCollection('reservations', reservations);
        refreshAllocation(order, reservations);
        const status = order.shortages.length ? 'backordered' : 'allocated';
        if (status !== order.status) moveOrder(order, status, at);
        else order.updatedAt = at;
        const saved = save(store, order);
        return { order: saved, pickList: pickList(store, order, reservations), shortages: saved.shortages };
      });
    },
  };
}

function packMethods(store, time) {
  return {
    pickAndPack(orderId, pickedItems, { maxBoxVolume } = {}) {
      validatePositiveInt(maxBoxVolume, 'maxBoxVolume');
      const picked = mergeItems(requireArray(pickedItems, 'pickedItems').map(item => ({
        sku: validateSku(item.sku), lotCode: validateLotCode(item.lotCode), binCode: validateBinCode(item.binCode),
        qty: validatePositiveInt(item.qty, 'qty'),
      })));
      return store.transaction(() => {
        const order = load(store, orderId,['allocated']);
        const reservations = store.readCollection('reservations'), lots = store.readCollection('lots');
        const ms = time.ms(), today = time.today();
        const active = reservations.filter(item => item.orderId === order.id && item.status === 'active');
        // A picked item names no warehouse, so all of them come from the order's own.
        if (active.some(item => item.warehouseId !== order.warehouseId)) throw new InvalidStateError(`order ${order.id} holds stock of another warehouse`);
        for (const line of order.lines) {
          const valid = active.filter(item => item.sku === line.sku && !isTimedOut(item, ms)
            && isUsable(lots.find(lot => lot.id === item.lotId) ?? { status: 'missing' }, today));
          if (valid.reduce((sum, item) => sum + item.qty, 0) !== line.orderedQty) {
            throw new InvalidStateError(`order ${order.id} no longer holds valid stock for ${line.sku}`);
          }
        }
        const expected = mergeItems(active.map(item => ({ sku: item.sku, lotCode: item.lotCode, binCode: item.binCode, qty: item.qty })));
        if (JSON.stringify(picked) !== JSON.stringify(expected)) throw new ValidationError(`picked items do not match order ${order.id}`);
        const volumes = new Map(store.readCollection('skus').map(item => [item.sku, item.unitVolume]));
        const parcels = pack(picked, volumes, maxBoxVolume);
        const at = time.iso();
        order.pickedLots = picked.map(item => {
          const lot = lots.find(row => row.warehouseId === order.warehouseId && row.binCode === item.binCode && row.sku === item.sku
            && row.lotCode === item.lotCode);
          lot.qty -= item.qty;
          lot.updatedAt = at;
          journal(store, at, { type: 'OUTBOUND', warehouseId: order.warehouseId, binCode: item.binCode, sku: item.sku, lotCode: item.lotCode,
            qtyDelta: -item.qty, refType: 'order', refId: order.id });
          return { sku: item.sku, lotCode: item.lotCode, binCode: item.binCode, lotId: lot.id, qty: item.qty };
        });
        for (const item of active) item.status = 'consumed';
        order.parcels = parcels;
        for (const line of order.lines) line.pickedQty = line.orderedQty;
        refreshAllocation(order, reservations);
        moveOrder(order, 'picking', at);
        moveOrder(order, 'packed', at);
        store.writeCollection('lots', lots);
        store.writeCollection('reservations', reservations);
        const saved = save(store, order);
        return { order: saved, parcels: saved.parcels };
      });
    },
  };
}

function closeMethods(store, time) {
  return {
    shipOrder(orderId, input) {
      const { carrier, trackingNo } = requireObject(input, 'shipment');
      const name = validateNonEmptyString(carrier, 'carrier', 64), tracking = validateNonEmptyString(trackingNo, 'trackingNo', 64);
      return store.transaction(() => {
        const order = load(store, orderId,['packed']);
        order.carrier = name;
        order.trackingNo = tracking;
        for (const line of order.lines) line.shippedQty = line.pickedQty;
        moveOrder(order, 'shipped', time.iso());
        return save(store, order);
      });
    },

    cancelOrder(orderId, { reason = '' } = {}) {
      const why = optionalNote(reason, 'reason');
      return store.transaction(() => {
        const order = load(store, orderId,['draft', 'backordered', 'allocated']);
        const reservations = store.readCollection('reservations');
        for (const item of reservations) if (item.orderId === order.id && item.status === 'active') item.status = 'released';
        store.writeCollection('reservations', reservations);
        refreshAllocation(order, reservations);
        order.cancelReason = why;
        moveOrder(order, 'cancelled', time.iso());
        return save(store, order);
      });
    },
  };
}
