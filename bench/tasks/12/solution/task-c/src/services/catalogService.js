// SKUs, warehouses and bins: creating them, changing SKU stock policies, deactivating, listing and bin utilisation.
import { ConflictError, NotFoundError, ValidationError } from '../core/errors.js';
import { validateZone } from '../core/validators.js';
import {
  byKeys, checkKind, clock, findSku, findWarehouse, percent, requireObject, unitVolumes, usedVolume, validateBinCode,
  validateNonEmptyString, validateNonNegativeInt, validatePositiveInt, validateSku, validateWarehouseId,
} from '../core/records.js';

const OPEN_ORDER = ['draft', 'backordered', 'allocated', 'picking', 'packed'];
const POLICY_KEYS = ['name', 'reorderPoint', 'targetStock', 'orderMultiple'];

function checkPolicy({ reorderPoint, targetStock }) {
  if (reorderPoint > 0 && targetStock < reorderPoint) throw new ValidationError('targetStock must be at least reorderPoint');
}

export function createCatalogService(store, { now = () => new Date() } = {}) {
  const time = clock(now);
  return { ...skuMethods(store, time), ...placeMethods(store, time) };
}

function skuMethods(store, time) {
  function saveSku(record) {
    const skus = store.readCollection('skus');
    skus[skus.findIndex(item => item.sku === record.sku)] = record;
    store.writeCollection('skus', skus);
    return structuredClone(record);
  }

  return {
    createSku(input) {
      const { sku, name, unitVolume, reorderPoint = 0, targetStock = 0, orderMultiple = 1 } = requireObject(input, 'sku');
      const record = {
        sku: validateSku(sku),
        name: validateNonEmptyString(name, 'name', 100),
        unitVolume: validatePositiveInt(unitVolume, 'unitVolume'),
        reorderPoint: validateNonNegativeInt(reorderPoint, 'reorderPoint'),
        targetStock: validateNonNegativeInt(targetStock, 'targetStock'),
        orderMultiple: validatePositiveInt(orderMultiple, 'orderMultiple'),
        active: true,
        createdAt: time.iso(),
        updatedAt: time.iso(),
      };
      checkPolicy(record);
      const skus = store.readCollection('skus');
      if (skus.some(item => item.sku === record.sku)) throw new ConflictError(`sku ${record.sku} already exists`);
      skus.push(record);
      store.writeCollection('skus', skus);
      return structuredClone(record);
    },

    updateSkuPolicy(sku, patch) {
      const code = validateSku(sku);
      requireObject(patch, 'patch');
      const unknown = Object.keys(patch).filter(key => !POLICY_KEYS.includes(key));
      if (unknown.length) throw new ValidationError(`cannot change ${unknown.join(', ')}`);
      const changes = {};
      if ('name' in patch) changes.name = validateNonEmptyString(patch.name, 'name', 100);
      if ('reorderPoint' in patch) changes.reorderPoint = validateNonNegativeInt(patch.reorderPoint, 'reorderPoint');
      if ('targetStock' in patch) changes.targetStock = validateNonNegativeInt(patch.targetStock, 'targetStock');
      if ('orderMultiple' in patch) changes.orderMultiple = validatePositiveInt(patch.orderMultiple, 'orderMultiple');
      const record = { ...findSku(store, code), ...changes, updatedAt: time.iso() };
      checkPolicy(record);
      return saveSku(record);
    },

    deactivateSku(sku) {
      const record = findSku(store, sku);
      const code = record.sku;
      if (store.readCollection('lots').some(lot => lot.sku === code && lot.qty > 0)) {
        throw new ConflictError(`sku ${code} still has stock`);
      }
      const hasLine = doc => doc.lines.some(line => line.sku === code);
      const open = store.readCollection('orders').some(order => OPEN_ORDER.includes(order.status) && hasLine(order))
        || store.readCollection('transfers').some(item => ['draft', 'in_transit'].includes(item.status) && hasLine(item))
        || store.readCollection('returns').some(item => item.status === 'open' && hasLine(item));
      if (open) throw new ConflictError(`sku ${code} is on open documents`);
      return saveSku({ ...record, active: false, updatedAt: time.iso() });
    },

    getSku: sku => structuredClone(findSku(store, sku)),

    listSkus({ activeOnly = false } = {}) {
      return store.readCollection('skus').filter(item => !activeOnly || item.active).sort(byKeys('sku'));
    },
  };
}

function placeMethods(store, time) {
  function findBinRecord(warehouseId, binCode) {
    const wh = validateWarehouseId(warehouseId), code = validateBinCode(binCode);
    const bins = store.readCollection('bins');
    const bin = bins.find(item => item.warehouseId === wh && item.binCode === code);
    if (!bin) throw new NotFoundError(`bin ${wh}/${code} not found`);
    return { bins, bin };
  }

  return {
    createWarehouse(input) {
      const { warehouseId, name } = requireObject(input, 'warehouse');
      const record = {
        warehouseId: validateWarehouseId(warehouseId), name: validateNonEmptyString(name, 'name', 100), active: true, createdAt: time.iso(),
      };
      const warehouses = store.readCollection('warehouses');
      if (warehouses.some(item => item.warehouseId === record.warehouseId)) {
        throw new ConflictError(`warehouse ${record.warehouseId} already exists`);
      }
      warehouses.push(record);
      store.writeCollection('warehouses', warehouses);
      return structuredClone(record);
    },

    getWarehouse: warehouseId => structuredClone(findWarehouse(store, warehouseId)),

    listWarehouses: () => store.readCollection('warehouses').sort(byKeys('warehouseId')),

    createBin(input) {
      const { warehouseId, binCode, zone, maxVolume, kind = 'storage' } = requireObject(input, 'bin');
      const record = {
        warehouseId: validateWarehouseId(warehouseId),
        binCode: validateBinCode(binCode),
        zone: validateZone(zone),
        maxVolume: validatePositiveInt(maxVolume, 'maxVolume'),
        kind: checkKind(kind),
        active: true,
        createdAt: time.iso(),
      };
      findWarehouse(store, record.warehouseId);
      const bins = store.readCollection('bins');
      if (bins.some(item => item.warehouseId === record.warehouseId && item.binCode === record.binCode)) {
        throw new ConflictError(`bin ${record.warehouseId}/${record.binCode} already exists`);
      }
      bins.push(record);
      store.writeCollection('bins', bins);
      return structuredClone(record);
    },

    deactivateBin(warehouseId, binCode) {
      const { bins, bin } = findBinRecord(warehouseId, binCode);
      if (store.readCollection('lots').some(lot => lot.warehouseId === bin.warehouseId && lot.binCode === bin.binCode && lot.qty > 0)) {
        throw new ConflictError(`bin ${bin.warehouseId}/${bin.binCode} is not empty`);
      }
      bin.active = false;
      store.writeCollection('bins', bins);
      return structuredClone(bin);
    },

    listBins(warehouseId, { kind, zone, activeOnly = false } = {}) {
      const wh = validateWarehouseId(warehouseId);
      const wantedKind = kind === undefined ? undefined : checkKind(kind);
      const wantedZone = zone === undefined ? undefined : validateZone(zone);
      findWarehouse(store, wh);
      return store.readCollection('bins')
        .filter(bin => bin.warehouseId === wh && (wantedKind === undefined || bin.kind === wantedKind)
          && (wantedZone === undefined || bin.zone === wantedZone) && (!activeOnly || bin.active))
        .sort(byKeys('zone', 'binCode'));
    },

    getBinUtilization(warehouseId, binCode) {
      const { bin } = findBinRecord(warehouseId, binCode);
      const used = usedVolume(store.readCollection('lots'), unitVolumes(store.readCollection('skus')), bin.warehouseId, bin.binCode);
      return {
        warehouseId: bin.warehouseId, binCode: bin.binCode, zone: bin.zone, kind: bin.kind, maxVolume: bin.maxVolume,
        usedVolume: used, freeVolume: bin.maxVolume - used, utilizationPct: percent(used, bin.maxVolume),
      };
    },
  };
}
