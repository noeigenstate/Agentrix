// Receiving goods into bins (all or nothing), releasing quarantined lots into storage, and scrapping lots.
import { ConflictError, InsufficientStockError, InvalidStateError, NotFoundError, ValidationError } from '../core/errors.js';
import { computeVolume, isLotExpired } from '../core/inventoryModel.js';
import {
  checkCapacity, clock, findBin, findSku, findWarehouse, journal, knownExpiry, optionalDate, optionalNote, putStock, requireArray,
  requireObject, reservedQty, unitVolumes, validateBinCode, validateLotCode, validateNonEmptyString, validatePositiveInt, validateSku,
  validateWarehouseId,
} from '../core/records.js';

export function createInboundService(store, { now = () => new Date() } = {}) {
  const time = clock(now);
  return { ...receiveMethods(store, time), ...lotMethods(store, time) };
}

function findLot(lots, lotId) {
  const lot = lots.find(item => item.id === lotId);
  if (!lot) throw new NotFoundError(`lot ${lotId} not found`);
  return lot;
}

function receiveMethods(store, time) {
  return {
    receive(input) {
      const { warehouseId, sku, lotCode, expiresAt = null, allocations, quarantineIfExpired = false, note = '' } = requireObject(input, 'receipt');
      const wh = validateWarehouseId(warehouseId), skuCode = validateSku(sku);
      const code = validateLotCode(lotCode), expiry = optionalDate(expiresAt), text = optionalNote(note);
      const wanted = requireArray(allocations, 'allocations').map(item => ({
        binCode: validateBinCode(item.binCode), qty: validatePositiveInt(item.qty, 'qty'),
      }));
      if (new Set(wanted.map(item => item.binCode)).size !== wanted.length) throw new ValidationError('allocations repeat a bin');
      if (typeof quarantineIfExpired !== 'boolean') throw new ValidationError('quarantineIfExpired must be a boolean');
      return store.transaction(() => {
        findWarehouse(store, wh, { active: true });
        const skus = store.readCollection('skus'), item = findSku(store, skuCode, { active: true, skus });
        const bins = store.readCollection('bins'), lots = store.readCollection('lots');
        const targets = wanted.map(entry => findBin(bins, wh, entry.binCode));
        const known = knownExpiry(lots, item.sku, code);
        if (known !== undefined && known !== expiry) throw new ConflictError(`lot ${code} already has expiry ${known}`);
        const expired = isLotExpired({ expiresAt: expiry }, time.today());
        if (expired && !quarantineIfExpired) throw new ValidationError(`lot ${code} expired on ${expiry}`);
        const kind = expired ? 'quarantine' : 'storage';
        for (const bin of targets) if (bin.kind !== kind) throw new ValidationError(`bin ${bin.binCode} is not a ${kind} bin`);
        for (const entry of wanted) {
          const existing = lots.find(lot => lot.warehouseId === wh && lot.binCode === entry.binCode && lot.sku === item.sku && lot.lotCode === code);
          if (existing?.status === 'expired') throw new ConflictError(`lot ${code} in ${entry.binCode} is expired`);
        }
        checkCapacity(bins, lots, unitVolumes(skus), wh, wanted.map(entry => [entry.binCode, computeVolume(entry.qty, item.unitVolume)]));
        const at = time.iso();
        const written = wanted.map(entry => {
          const lot = putStock(store, lots, {
            warehouseId: wh, binCode: entry.binCode, sku: item.sku, lotCode: code, expiresAt: expiry, qty: entry.qty,
            status: expired ? 'quarantine' : 'active', receivedAt: at, at,
          });
          journal(store, at, { type: 'INBOUND', warehouseId: wh, binCode: entry.binCode, sku: item.sku, lotCode: code,
            qtyDelta: entry.qty, refType: 'inbound', refId: lot.id, note: text });
          return lot;
        });
        store.writeCollection('lots', lots);
        return { lots: structuredClone(written), totalQty: wanted.reduce((sum, entry) => sum + entry.qty, 0) };
      });
    },
  };
}

function lotMethods(store, time) {
  return {
    releaseQuarantine(lotId, options) {
      const { targetBinCode, qty, note = '' } = requireObject(options, 'options');
      const target = validateBinCode(targetBinCode), text = optionalNote(note);
      if (qty !== undefined) validatePositiveInt(qty, 'qty');
      return store.transaction(() => {
        const lots = store.readCollection('lots'), source = findLot(lots, lotId);
        if (source.status !== 'quarantine') throw new InvalidStateError(`lot ${lotId} is not in quarantine`);
        if (isLotExpired(source, time.today())) throw new InvalidStateError(`lot ${lotId} has expired`);
        const amount = qty ?? validatePositiveInt(source.qty, 'qty');
        if (amount > source.qty) throw new InsufficientStockError(`lot ${lotId} has only ${source.qty}`);
        const skus = store.readCollection('skus'), bins = store.readCollection('bins');
        findBin(bins, source.warehouseId, target, { kind: 'storage' });
        const unit = skus.find(item => item.sku === source.sku).unitVolume;
        checkCapacity(bins, lots, unitVolumes(skus), source.warehouseId, [[target, computeVolume(amount, unit)]]);
        const at = time.iso();
        source.qty -= amount;
        source.updatedAt = at;
        const placed = putStock(store, lots, {
          warehouseId: source.warehouseId, binCode: target, sku: source.sku, lotCode: source.lotCode, expiresAt: source.expiresAt,
          qty: amount, status: 'active', receivedAt: source.receivedAt, at,
        });
        const base = { type: 'QUARANTINE_RELEASE', warehouseId: source.warehouseId, sku: source.sku, lotCode: source.lotCode,
          refType: 'lot', refId: source.id, note: text };
        journal(store, at, { ...base, binCode: source.binCode, qtyDelta: -amount });
        journal(store, at, { ...base, binCode: target, qtyDelta: amount });
        store.writeCollection('lots', lots);
        return { sourceLot: structuredClone(source), targetLot: structuredClone(placed) };
      });
    },

    scrapLot(lotId, options) {
      const { qty, reason } = requireObject(options, 'options');
      const why = validateNonEmptyString(reason, 'reason');
      if (qty !== undefined) validatePositiveInt(qty, 'qty');
      return store.transaction(() => {
        const lots = store.readCollection('lots'), lot = findLot(lots, lotId);
        const amount = qty ?? validatePositiveInt(lot.qty, 'qty');
        if (amount > lot.qty) throw new InsufficientStockError(`lot ${lotId} has only ${lot.qty}`);
        const reserved = reservedQty(store.readCollection('reservations'), lot.id);
        if (lot.qty - amount < reserved) throw new InsufficientStockError(`lot ${lotId} has ${reserved} reserved`);
        const at = time.iso();
        lot.qty -= amount;
        lot.updatedAt = at;
        journal(store, at, { type: 'SCRAP', warehouseId: lot.warehouseId, binCode: lot.binCode, sku: lot.sku, lotCode: lot.lotCode,
          qtyDelta: -amount, refType: 'lot', refId: lot.id, note: why });
        store.writeCollection('lots', lots);
        return structuredClone(lot);
      });
    },
  };
}
