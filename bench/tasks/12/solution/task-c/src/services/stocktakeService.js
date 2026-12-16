// Stock counts: a snapshot of chosen bins, recorded counts (including found stock), and an all-or-nothing posting.
import { ConflictError, InsufficientStockError, InvalidStateError, NotFoundError, ValidationError } from '../core/errors.js';
import { COUNT_STATUSES, computeVolume } from '../core/inventoryModel.js';
import {
  byKeys, checkCapacity, clock, findById, findSku, findWarehouse, journal, knownExpiry, optionalDate, putStock, requireArray,
  requireObject, reservedQty, unitVolumes, validateBinCode, validateLotCode, validateNonEmptyString, validateNonNegativeInt,
  validateSku, validateWarehouseId,
} from '../core/records.js';

const itemOrder = byKeys('binCode', 'sku', 'lotCode');
const itemKey = item => `${item.binCode}|${item.sku}|${item.lotCode}`;

export function createStocktakeService(store, { now = () => new Date() } = {}) {
  const time = clock(now);
  return { ...sheetMethods(store, time), ...postMethods(store, time) };
}

function openSheet(store, countId) {
  const sheet = findById(store, 'counts', countId, 'count sheet');
  if (sheet.status !== 'open') throw new InvalidStateError(`count sheet ${sheet.id} is ${sheet.status}`);
  return sheet;
}

function save(store, sheet) {
  store.writeCollection('counts', store.readCollection('counts').map(item => (item.id === sheet.id ? sheet : item)));
  return structuredClone(sheet);
}

function sheetMethods(store, time) {
  return {
    openCountSheet(input) {
      const { warehouseId, binCodes = null, maxAutoAdjust = 5 } = requireObject(input, 'count sheet');
      validateWarehouseId(warehouseId);
      validateNonNegativeInt(maxAutoAdjust, 'maxAutoAdjust');
      let wanted = null;
      if (binCodes !== null) {
        if (!Array.isArray(binCodes) || binCodes.length === 0) throw new ValidationError('binCodes must be a non-empty array');
        wanted = binCodes.map(code => validateBinCode(code));
        if (new Set(wanted).size !== wanted.length) throw new ValidationError('binCodes repeat a bin');
      }
      return store.transaction(() => {
        const wh = findWarehouse(store, warehouseId, { active: true }).warehouseId;
        const bins = store.readCollection('bins').filter(bin => bin.warehouseId === wh);
        for (const code of wanted ?? []) if (!bins.some(bin => bin.binCode === code)) throw new NotFoundError(`bin ${wh}/${code} not found`);
        const chosen = (wanted ?? bins.map(bin => bin.binCode)).sort();
        const items = store.readCollection('lots')
          .filter(lot => lot.warehouseId === wh && chosen.includes(lot.binCode) && lot.qty > 0)
          .map(lot => ({ binCode: lot.binCode, sku: lot.sku, lotCode: lot.lotCode, expiresAt: lot.expiresAt, status: lot.status,
            expectedQty: lot.qty, countedQty: null, variance: null }))
          .sort(itemOrder);
        const sheet = {
          id: store.nextId('CNT'), warehouseId: wh, status: 'open', maxAutoAdjust, binCodes: chosen, items, approvedBy: null,
          createdAt: time.iso(), postedAt: null,
        };
        store.writeCollection('counts', [...store.readCollection('counts'), sheet]);
        return structuredClone(sheet);
      });
    },

    recordCounts(countId, entries) {
      const wanted = requireArray(entries, 'entries').map(entry => ({
        binCode: validateBinCode(entry.binCode), sku: validateSku(entry.sku), lotCode: validateLotCode(entry.lotCode),
        countedQty: validateNonNegativeInt(entry.countedQty, 'countedQty'), expiresAt: optionalDate(entry.expiresAt),
      }));
      if (new Set(wanted.map(itemKey)).size !== wanted.length) throw new ValidationError('entries repeat a bin, sku and lot');
      return store.transaction(() => {
        const sheet = openSheet(store, countId);
        const skus = store.readCollection('skus'), lots = store.readCollection('lots'), bins = store.readCollection('bins');
        for (const entry of wanted) {
          if (!sheet.binCodes.includes(entry.binCode)) throw new ValidationError(`bin ${entry.binCode} is not on count sheet ${sheet.id}`);
          findSku(store, entry.sku, { skus });
        }
        for (const entry of wanted) {
          const item = sheet.items.find(row => itemKey(row) === itemKey(entry));
          if (item) {
            item.countedQty = entry.countedQty;
            item.variance = entry.countedQty - item.expectedQty;
            continue;
          }
          if (entry.countedQty < 1) throw new ValidationError(`found stock of ${entry.sku} lot ${entry.lotCode} must be at least 1`);
          const known = knownExpiry(lots, entry.sku, entry.lotCode);
          if (known !== undefined && known !== entry.expiresAt) throw new ConflictError(`lot ${entry.lotCode} already has expiry ${known}`);
          const bin = bins.find(row => row.warehouseId === sheet.warehouseId && row.binCode === entry.binCode);
          sheet.items.push({ binCode: entry.binCode, sku: entry.sku, lotCode: entry.lotCode, expiresAt: entry.expiresAt,
            status: bin.kind === 'quarantine' ? 'quarantine' : 'active', expectedQty: 0, countedQty: entry.countedQty,
            variance: entry.countedQty });
        }
        sheet.items.sort(itemOrder);
        return save(store, sheet);
      });
    },

    getCountSheet: countId => findById(store, 'counts', countId, 'count sheet'),

    listCountSheets(filter = {}) {
      const { warehouseId, status } = requireObject(filter, 'filter');
      if (status !== undefined && !COUNT_STATUSES.includes(status)) throw new ValidationError(`unknown count status ${status}`);
      const wh = warehouseId === undefined ? undefined : validateWarehouseId(warehouseId);
      return store.readCollection('counts').filter(item => (wh === undefined || item.warehouseId === wh)
        && (status === undefined || item.status === status)).sort(byKeys('createdAt', 'id'));
    },
  };
}

function postMethods(store, time) {
  return {
    postCountSheet(countId, { approvedBy = null } = {}) {
      const approver = approvedBy === null ? null : validateNonEmptyString(approvedBy, 'approvedBy', 64);
      return store.transaction(() => {
        const sheet = openSheet(store, countId);
        if (sheet.items.some(item => item.countedQty === null)) throw new ValidationError(`count sheet ${sheet.id} has uncounted items`);
        if (!approver && sheet.items.some(item => Math.abs(item.variance) > sheet.maxAutoAdjust)) {
          throw new ValidationError(`count sheet ${sheet.id} needs approvedBy`);
        }
        const wh = sheet.warehouseId, lots = store.readCollection('lots'), reservations = store.readCollection('reservations');
        const skus = store.readCollection('skus'), volumes = unitVolumes(skus);
        const find = item => lots.find(lot => lot.warehouseId === wh && lot.binCode === item.binCode && lot.sku === item.sku
          && lot.lotCode === item.lotCode);
        for (const item of sheet.items) {
          if ((find(item)?.qty ?? 0) !== item.expectedQty) throw new ConflictError(`stock of ${item.sku} lot ${item.lotCode} changed since the count opened`);
        }
        for (const item of sheet.items) {
          const lot = find(item);
          if (item.variance < 0 && item.countedQty < reservedQty(reservations, lot.id)) {
            throw new InsufficientStockError(`lot ${lot.id} has more reserved than counted`);
          }
        }
        const adds = new Map();
        for (const item of sheet.items) {
          const delta = Math.sign(item.variance) * computeVolume(Math.abs(item.variance), volumes.get(item.sku));
          adds.set(item.binCode, (adds.get(item.binCode) ?? 0) + delta);
        }
        checkCapacity(store.readCollection('bins'), lots, volumes, wh, adds);
        const at = time.iso(), note = approver ? `approved:${approver}` : 'auto';
        for (const item of sheet.items) {
          if (item.variance === 0) continue;
          const lot = find(item);
          if (lot) {
            lot.qty = item.countedQty;
            lot.updatedAt = at;
          } else {
            putStock(store, lots, { warehouseId: wh, binCode: item.binCode, sku: item.sku, lotCode: item.lotCode, expiresAt: item.expiresAt,
              qty: item.countedQty, status: item.status, receivedAt: at, at });
          }
          journal(store, at, { type: 'ADJUSTMENT', warehouseId: wh, binCode: item.binCode, sku: item.sku, lotCode: item.lotCode,
            qtyDelta: item.variance, refType: 'count', refId: sheet.id, note });
        }
        Object.assign(sheet, { status: 'posted', postedAt: at, approvedBy: approver });
        store.writeCollection('lots', lots);
        return save(store, sheet);
      });
    },
  };
}
