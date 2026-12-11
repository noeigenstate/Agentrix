// Transfers between warehouses: draft, dispatch (stock leaves the source), receive (stock lands in the target), cancel.
import { ConflictError, InsufficientStockError, InvalidStateError, ValidationError } from '../core/errors.js';
import { TRANSFER_STATUSES, computeVolume, isLotExpired } from '../core/inventoryModel.js';
import {
  byKeys, checkCapacity, clock, findBin, findById, findSku, findWarehouse, journal, optionalNote, putStock, requireArray, requireObject,
  reservedQty, unitVolumes, validateBinCode, validateLotCode, validatePositiveInt, validateSku, validateWarehouseId,
} from '../core/records.js';

const lineKey = line => `${line.sku}|${line.lotCode}|${line.fromBinCode}`;

export function createTransferService(store, { now = () => new Date() } = {}) {
  const time = clock(now);
  return { ...draftMethods(store, time), ...moveMethods(store, time) };
}

function save(store, transfer) {
  store.writeCollection('transfers', store.readCollection('transfers').map(item => (item.id === transfer.id ? transfer : item)));
  return structuredClone(transfer);
}

function inStatus(store, transferId, status) {
  const transfer = findById(store, 'transfers', transferId, 'transfer');
  if (transfer.status !== status) throw new InvalidStateError(`transfer ${transfer.id} is ${transfer.status}`);
  return transfer;
}

function draftMethods(store, time) {
  return {
    createTransfer(input) {
      const { fromWarehouseId, toWarehouseId, lines, note = '' } = requireObject(input, 'transfer');
      const from = validateWarehouseId(fromWarehouseId), to = validateWarehouseId(toWarehouseId), text = optionalNote(note);
      if (from === to) throw new ValidationError('a transfer needs two different warehouses');
      const wanted = requireArray(lines, 'lines').map(line => ({
        sku: validateSku(line.sku), lotCode: validateLotCode(line.lotCode), fromBinCode: validateBinCode(line.fromBinCode),
        qty: validatePositiveInt(line.qty, 'qty'), expiresAt: null, toBinCode: null,
      }));
      if (new Set(wanted.map(lineKey)).size !== wanted.length) throw new ValidationError('lines repeat a sku, lot and bin');
      return store.transaction(() => {
        findWarehouse(store, from, { active: true });
        findWarehouse(store, to, { active: true });
        const skus = store.readCollection('skus'), bins = store.readCollection('bins');
        for (const line of wanted) {
          findSku(store, line.sku, { skus });
          findBin(bins, from, line.fromBinCode, { kind: 'storage' });
        }
        const at = time.iso();
        const transfer = {
          id: store.nextId('TRF'), fromWarehouseId: from, toWarehouseId: to, note: text, status: 'draft', lines: wanted,
          createdAt: at, dispatchedAt: null, receivedAt: null, cancelledAt: null,
        };
        store.writeCollection('transfers', [...store.readCollection('transfers'), transfer]);
        return structuredClone(transfer);
      });
    },

    cancelTransfer(transferId) {
      return store.transaction(() => {
        const transfer = inStatus(store, transferId, 'draft');
        transfer.status = 'cancelled';
        transfer.cancelledAt = time.iso();
        return save(store, transfer);
      });
    },

    getTransfer: transferId => findById(store, 'transfers', transferId, 'transfer'),

    listTransfers(filter = {}) {
      const { fromWarehouseId, toWarehouseId, status } = requireObject(filter, 'filter');
      if (status !== undefined && !TRANSFER_STATUSES.includes(status)) throw new ValidationError(`unknown transfer status ${status}`);
      const from = fromWarehouseId === undefined ? undefined : validateWarehouseId(fromWarehouseId);
      const to = toWarehouseId === undefined ? undefined : validateWarehouseId(toWarehouseId);
      return store.readCollection('transfers').filter(item => (from === undefined || item.fromWarehouseId === from)
        && (to === undefined || item.toWarehouseId === to) && (status === undefined || item.status === status))
        .sort(byKeys('createdAt', 'id'));
    },
  };
}

function moveMethods(store, time) {
  return {
    dispatchTransfer(transferId) {
      return store.transaction(() => {
        const transfer = inStatus(store, transferId, 'draft');
        const lots = store.readCollection('lots'), reservations = store.readCollection('reservations'), today = time.today();
        const sources = transfer.lines.map(line => {
          const lot = lots.find(item => item.warehouseId === transfer.fromWarehouseId && item.binCode === line.fromBinCode
            && item.sku === line.sku && item.lotCode === line.lotCode);
          if (!lot || lot.status !== 'active' || isLotExpired(lot, today)) {
            throw new InvalidStateError(`lot ${line.lotCode} in ${line.fromBinCode} cannot be dispatched`);
          }
          if (lot.qty - reservedQty(reservations, lot.id) < line.qty) {
            throw new InsufficientStockError(`lot ${line.lotCode} in ${line.fromBinCode} has too little free stock`);
          }
          return lot;
        });
        const at = time.iso();
        transfer.lines.forEach((line, index) => {
          const lot = sources[index];
          line.expiresAt = lot.expiresAt;
          lot.qty -= line.qty;
          lot.updatedAt = at;
          journal(store, at, { type: 'TRANSFER_OUT', warehouseId: transfer.fromWarehouseId, binCode: line.fromBinCode, sku: line.sku,
            lotCode: line.lotCode, qtyDelta: -line.qty, refType: 'transfer', refId: transfer.id });
        });
        transfer.status = 'in_transit';
        transfer.dispatchedAt = at;
        store.writeCollection('lots', lots);
        return save(store, transfer);
      });
    },

    receiveTransfer(transferId, placements) {
      const wanted = requireArray(placements, 'placements').map(item => ({
        sku: validateSku(item.sku), lotCode: validateLotCode(item.lotCode), fromBinCode: validateBinCode(item.fromBinCode),
        toBinCode: validateBinCode(item.toBinCode),
      }));
      return store.transaction(() => {
        const transfer = inStatus(store, transferId, 'in_transit');
        const byLine = new Map(wanted.map(item => [lineKey(item), item]));
        if (byLine.size !== wanted.length || wanted.length !== transfer.lines.length
          || transfer.lines.some(line => !byLine.has(lineKey(line)))) {
          throw new ValidationError('placements must match the transfer lines one to one');
        }
        const to = transfer.toWarehouseId, skus = store.readCollection('skus'), bins = store.readCollection('bins');
        const lots = store.readCollection('lots'), volumes = unitVolumes(skus), today = time.today();
        const adds = new Map();
        for (const line of transfer.lines) {
          const target = byLine.get(lineKey(line)).toBinCode;
          findBin(bins, to, target, { kind: 'storage' });
          adds.set(target, (adds.get(target) ?? 0) + computeVolume(line.qty, volumes.get(line.sku)));
        }
        checkCapacity(bins, lots, volumes, to, adds);
        const at = time.iso();
        for (const line of transfer.lines) {
          const target = byLine.get(lineKey(line)).toBinCode;
          const status = isLotExpired(line, today) ? 'expired' : 'active';
          const existing = lots.find(lot => lot.warehouseId === to && lot.binCode === target && lot.sku === line.sku && lot.lotCode === line.lotCode);
          if (existing && existing.status !== status) throw new ConflictError(`lot ${line.lotCode} in ${target} is ${existing.status}`);
          putStock(store, lots, { warehouseId: to, binCode: target, sku: line.sku, lotCode: line.lotCode, expiresAt: line.expiresAt,
            qty: line.qty, status, receivedAt: at, at });
          line.toBinCode = target;
          journal(store, at, { type: 'TRANSFER_IN', warehouseId: to, binCode: target, sku: line.sku, lotCode: line.lotCode,
            qtyDelta: line.qty, refType: 'transfer', refId: transfer.id });
        }
        transfer.status = 'received';
        transfer.receivedAt = at;
        store.writeCollection('lots', lots);
        return save(store, transfer);
      });
    },
  };
}
