// Shared lookups and rules the services build on: finding records, stock and volume arithmetic, journal entries and
// list ordering. Every function takes plain arrays read from the store so a caller can work inside one transaction.
import { CapacityExceededError, InvalidStateError, NotFoundError, ValidationError } from './errors.js';
import { BIN_KINDS, computeVolume, isLotExpired } from './inventoryModel.js';
import {
  todayUtc, validateBinCode, validateLotCode, validateNonEmptyString, validateNonNegativeInt, validatePositiveInt,
  validateSku, validateUtcDate, validateWarehouseId,
} from './validators.js';

export function clock(now = () => new Date()) {
  return {
    date: () => now(),
    iso: () => now().toISOString(),
    today: () => todayUtc(now()),
    ms: () => now().getTime(),
  };
}

// Ascending comparator over the given keys (or key functions); null sorts after any value.
export function byKeys(...keys) {
  return (a, b) => {
    for (const key of keys) {
      const x = typeof key === 'function' ? key(a) : a[key], y = typeof key === 'function' ? key(b) : b[key];
      if (x === y) continue;
      if (x === null || x === undefined) return 1;
      if (y === null || y === undefined) return -1;
      return x < y ? -1 : 1;
    }
    return 0;
  };
}

export const lotKey = (warehouseId, binCode, sku, lotCode) => `${warehouseId}/${binCode}/${sku}/${lotCode}`;
export const binKey = (warehouseId, binCode) => `${warehouseId}/${binCode}`;

export function optionalNote(value, field = 'note', max = 200) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.trim().length > max) throw new ValidationError(`${field} must be at most ${max} characters`);
  return value.trim();
}

export function requireArray(value, field) {
  if (!Array.isArray(value) || value.length === 0) throw new ValidationError(`${field} must be a non-empty array`);
  value.forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new ValidationError(`${field}[${index}] must be an object`);
  });
  return value;
}

export function requireObject(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ValidationError(`${field} must be an object`);
  return value;
}

export function optionalDate(value, field = 'expiresAt') {
  return value === undefined || value === null ? null : validateUtcDate(value, field);
}

export function findWarehouse(store, warehouseId, { active = false } = {}) {
  const id = validateWarehouseId(warehouseId);
  const warehouse = store.readCollection('warehouses').find(item => item.warehouseId === id);
  if (!warehouse) throw new NotFoundError(`warehouse ${id} not found`);
  if (active && !warehouse.active) throw new InvalidStateError(`warehouse ${id} is inactive`);
  return warehouse;
}

export function findSku(store, sku, { active = false, skus = store.readCollection('skus') } = {}) {
  const code = validateSku(sku);
  const record = skus.find(item => item.sku === code);
  if (!record) throw new NotFoundError(`sku ${code} not found`);
  if (active && !record.active) throw new InvalidStateError(`sku ${code} is inactive`);
  return record;
}

// A bin of the warehouse that must be active and, when kind is given, of that kind.
export function findBin(bins, warehouseId, binCode, { kind = null } = {}) {
  const code = validateBinCode(binCode);
  const bin = bins.find(item => item.warehouseId === warehouseId && item.binCode === code);
  if (!bin) throw new NotFoundError(`bin ${warehouseId}/${code} not found`);
  if (!bin.active) throw new InvalidStateError(`bin ${warehouseId}/${code} is inactive`);
  if (kind && bin.kind !== kind) throw new ValidationError(`bin ${warehouseId}/${code} is not a ${kind} bin`);
  return bin;
}

export function unitVolumes(skus) {
  return new Map(skus.map(item => [item.sku, item.unitVolume]));
}

export function usedVolume(lots, volumes, warehouseId, binCode) {
  return lots.filter(lot => lot.warehouseId === warehouseId && lot.binCode === binCode)
    .reduce((sum, lot) => sum + computeVolume(lot.qty, volumes.get(lot.sku) ?? 0), 0);
}

// Throws unless every bin in `adds` (binCode -> added volume) still fits.
export function checkCapacity(bins, lots, volumes, warehouseId, adds) {
  for (const [binCode, added] of adds) {
    const bin = bins.find(item => item.warehouseId === warehouseId && item.binCode === binCode);
    const used = usedVolume(lots, volumes, warehouseId, binCode);
    if (added > 0 && used + added > bin.maxVolume) {
      throw new CapacityExceededError(`bin ${warehouseId}/${binCode} has ${bin.maxVolume - used} free, needs ${added}`);
    }
  }
}

export function percent(used, total) {
  return total > 0 ? Math.round(used * 10000 / total) / 100 : 0;
}

export function reservedQty(reservations, lotId) {
  return reservations.filter(item => item.lotId === lotId && item.status === 'active').reduce((sum, item) => sum + item.qty, 0);
}

export const isUsable = (lot, today) => lot.status === 'active' && !isLotExpired(lot, today);
export const isTimedOut = (reservation, ms) => Date.parse(reservation.expiresAt) <= ms;

// The expiry date already recorded for (sku, lotCode), or undefined when the lot is new.
export function knownExpiry(lots, sku, lotCode) {
  const lot = lots.find(item => item.sku === sku && item.lotCode === lotCode);
  return lot ? lot.expiresAt : undefined;
}

// Adds qty to the lot record at (warehouse, bin, sku, lotCode), creating it when missing. Returns the record.
export function putStock(store, lots, { warehouseId, binCode, sku, lotCode, expiresAt, qty, status, receivedAt, at }) {
  let lot = lots.find(item => item.warehouseId === warehouseId && item.binCode === binCode && item.sku === sku && item.lotCode === lotCode);
  if (lot) {
    lot.qty += qty;
    lot.updatedAt = at;
  } else {
    lot = { id: store.nextId('LOT'), warehouseId, binCode, sku, lotCode, expiresAt, qty, status, receivedAt, updatedAt: at };
    lots.push(lot);
  }
  return lot;
}

export function journal(store, at, { type, warehouseId, binCode, sku, lotCode, qtyDelta, refType, refId, note = '' }) {
  return store.appendJournal({ at, type, warehouseId, binCode, sku, lotCode, qtyDelta, refType, refId, note });
}

export function checkKind(kind) {
  if (!BIN_KINDS.includes(kind)) throw new ValidationError(`kind must be one of ${BIN_KINDS.join(', ')}`);
  return kind;
}

export function findById(store, collection, id, label) {
  const record = store.readCollection(collection).find(item => item.id === id);
  if (!record) throw new NotFoundError(`${label} ${id} not found`);
  return record;
}

export function requireId(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw new ValidationError(`${field} must be a non-empty string`);
  return value.trim();
}

export function replaceRecord(list, record) {
  const index = list.findIndex(item => item.id === record.id);
  list[index] = record;
  return list;
}

export function filterDates(items, from, to, field) {
  const start = from === undefined || from === null ? null : validateUtcDate(from, 'from');
  const end = to === undefined || to === null ? null : validateUtcDate(to, 'to');
  if (start && end && start > end) throw new ValidationError('from must not be after to');
  return items.filter(item => {
    const day = item[field].slice(0, 10);
    return (!start || day >= start) && (!end || day <= end);
  });
}

export {
  validateBinCode, validateLotCode, validateNonEmptyString, validateNonNegativeInt, validatePositiveInt, validateSku,
  validateUtcDate, validateWarehouseId,
};
