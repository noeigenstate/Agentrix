// Customer returns against shipped orders, limited to what was picked, and the inspection of each returned line.
import { ConflictError, InvalidStateError, NotFoundError, ValidationError } from '../core/errors.js';
import { RETURN_STATUSES, computeVolume, isLotExpired } from '../core/inventoryModel.js';
import {
  byKeys, checkCapacity, clock, findBin, findById, journal, knownExpiry, optionalNote, putStock, requireArray, requireId, requireObject,
  unitVolumes, validateBinCode, validateLotCode, validatePositiveInt, validateSku, validateWarehouseId,
} from '../core/records.js';

const DISPOSITIONS = ['restock', 'quarantine', 'scrap'];
const pairKey = item => `${item.sku}|${item.lotCode}`;

export function createReturnService(store, { now = () => new Date() } = {}) {
  const time = clock(now);
  return { ...openMethods(store, time), ...inspectMethods(store, time) };
}

function openMethods(store, time) {
  return {
    createReturn(input) {
      const { orderId, lines, reason = '' } = requireObject(input, 'return');
      const id = requireId(orderId, 'orderId'), why = optionalNote(reason, 'reason');
      const wanted = requireArray(lines, 'lines').map(line => ({
        sku: validateSku(line.sku), lotCode: validateLotCode(line.lotCode), qty: validatePositiveInt(line.qty, 'qty'),
      }));
      if (new Set(wanted.map(pairKey)).size !== wanted.length) throw new ValidationError('lines repeat a sku and lot');
      return store.transaction(() => {
        const order = findById(store, 'orders', id, 'order');
        if (order.status !== 'shipped') throw new InvalidStateError(`order ${id} is ${order.status}`);
        const returns = store.readCollection('returns');
        for (const line of wanted) {
          const shipped = order.pickedLots.filter(item => pairKey(item) === pairKey(line)).reduce((sum, item) => sum + item.qty, 0);
          if (shipped === 0) throw new ValidationError(`lot ${line.lotCode} of ${line.sku} was not shipped on ${id}`);
          const earlier = returns.filter(item => item.orderId === id).flatMap(item => item.lines)
            .filter(item => pairKey(item) === pairKey(line)).reduce((sum, item) => sum + item.qty, 0);
          if (earlier + line.qty > shipped) throw new ValidationError(`only ${shipped - earlier} of lot ${line.lotCode} can still be returned`);
        }
        const record = {
          id: store.nextId('RMA'), orderId: id, warehouseId: order.warehouseId, reason: why, status: 'open',
          lines: wanted.map(line => ({ ...line, disposition: null, targetBinCode: null, inspectedAt: null, note: '' })),
          createdAt: time.iso(), closedAt: null,
        };
        store.writeCollection('returns', [...returns, record]);
        return structuredClone(record);
      });
    },

    getReturn: returnId => findById(store, 'returns', returnId, 'return'),

    listReturns(filter = {}) {
      const { orderId, warehouseId, status } = requireObject(filter, 'filter');
      if (status !== undefined && !RETURN_STATUSES.includes(status)) throw new ValidationError(`unknown return status ${status}`);
      const wh = warehouseId === undefined ? undefined : validateWarehouseId(warehouseId);
      return store.readCollection('returns').filter(item => (orderId === undefined || item.orderId === orderId)
        && (wh === undefined || item.warehouseId === wh) && (status === undefined || item.status === status))
        .sort(byKeys('createdAt', 'id'));
    },
  };
}

function inspectMethods(store, time) {
  return {
    inspectReturnLine(returnId, input) {
      const { sku, lotCode, disposition, targetBinCode = null, note = '' } = requireObject(input, 'inspection');
      const code = validateSku(sku), lot = validateLotCode(lotCode), text = optionalNote(note);
      const target = targetBinCode === null ? null : validateBinCode(targetBinCode);
      if (!DISPOSITIONS.includes(disposition)) throw new ValidationError(`disposition must be one of ${DISPOSITIONS.join(', ')}`);
      if (disposition === 'scrap' && target !== null) throw new ValidationError('a scrapped line has no target bin');
      if (disposition !== 'scrap' && target === null) throw new ValidationError('targetBinCode is required');
      return store.transaction(() => {
        const record = findById(store, 'returns', returnId, 'return');
        if (record.status !== 'open') throw new InvalidStateError(`return ${record.id} is ${record.status}`);
        const line = record.lines.find(item => item.sku === code && item.lotCode === lot);
        if (!line) throw new NotFoundError(`return ${record.id} has no line for ${code} lot ${lot}`);
        if (line.inspectedAt !== null) throw new ConflictError(`line ${code} lot ${lot} was already inspected`);
        const at = time.iso(), wh = record.warehouseId;
        const base = { warehouseId: wh, sku: code, lotCode: lot, refType: 'return', refId: record.id, note: text };
        if (disposition === 'scrap') {
          journal(store, at, { ...base, type: 'RETURN_SCRAP', binCode: null, qtyDelta: 0, note: text || `scrapped ${line.qty}` });
        } else {
          const lots = store.readCollection('lots'), expiresAt = knownExpiry(lots, code, lot) ?? null;
          if (disposition === 'restock' && isLotExpired({ expiresAt }, time.today())) {
            throw new InvalidStateError(`lot ${lot} has expired and cannot be restocked`);
          }
          const skus = store.readCollection('skus'), bins = store.readCollection('bins');
          const kind = disposition === 'restock' ? 'storage' : 'quarantine';
          findBin(bins, wh, target, { kind });
          const unit = skus.find(item => item.sku === code).unitVolume;
          checkCapacity(bins, lots, unitVolumes(skus), wh, [[target, computeVolume(line.qty, unit)]]);
          putStock(store, lots, { warehouseId: wh, binCode: target, sku: code, lotCode: lot, expiresAt, qty: line.qty,
            status: disposition === 'restock' ? 'active' : 'quarantine', receivedAt: at, at });
          journal(store, at, { ...base, type: disposition === 'restock' ? 'RETURN_RESTOCK' : 'RETURN_QUARANTINE', binCode: target,
            qtyDelta: line.qty });
          store.writeCollection('lots', lots);
        }
        Object.assign(line, { disposition, targetBinCode: target, inspectedAt: at, note: text });
        if (record.lines.every(item => item.inspectedAt !== null)) {
          record.status = 'closed';
          record.closedAt = at;
        }
        store.writeCollection('returns', store.readCollection('returns').map(item => (item.id === record.id ? record : item)));
        return structuredClone(record);
      });
    },
  };
}
