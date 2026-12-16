// Customer orders: creating drafts, changing draft lines, reading and listing.
import { InvalidStateError, ValidationError } from '../core/errors.js';
import { ORDER_STATUSES } from '../core/inventoryModel.js';
import {
  byKeys, clock, filterDates, findById, findSku, findWarehouse, optionalNote, requireArray, requireObject, validateNonEmptyString,
  validatePositiveInt, validateSku, validateWarehouseId,
} from '../core/records.js';

export function createOrderService(store, { now = () => new Date() } = {}) {
  const time = clock(now);

  function orderLines(lines) {
    const wanted = requireArray(lines, 'lines').map(line => ({ sku: validateSku(line.sku), qty: validatePositiveInt(line.qty, 'qty') }));
    if (new Set(wanted.map(line => line.sku)).size !== wanted.length) throw new ValidationError('lines repeat a sku');
    const skus = store.readCollection('skus');
    for (const line of wanted) findSku(store, line.sku, { active: true, skus });
    return wanted.map(line => ({ sku: line.sku, orderedQty: line.qty, allocatedQty: 0, pickedQty: 0, shippedQty: 0 }));
  }

  return {
    createOrder(input) {
      const { warehouseId, customerId, lines, note = '' } = requireObject(input, 'order');
      validateWarehouseId(warehouseId);
      const customer = validateNonEmptyString(customerId, 'customerId', 64), text = optionalNote(note);
      requireArray(lines, 'lines').forEach(line => { validateSku(line.sku); validatePositiveInt(line.qty, 'qty'); });
      return store.transaction(() => {
        const wh = findWarehouse(store, warehouseId, { active: true }).warehouseId;
        const at = time.iso();
        const order = {
          id: null, warehouseId: wh, customerId: customer, note: text, status: 'draft', lines: orderLines(lines), shortages: [],
          pickedLots: [], parcels: [], carrier: null, trackingNo: null, cancelReason: null,
          statusHistory: [{ status: 'draft', at }], createdAt: at, updatedAt: at,
        };
        order.id = store.nextId('ORD');
        store.writeCollection('orders', [...store.readCollection('orders'), order]);
        return structuredClone(order);
      });
    },

    updateDraftLines(orderId, lines) {
      requireArray(lines, 'lines').forEach(line => { validateSku(line.sku); validatePositiveInt(line.qty, 'qty'); });
      return store.transaction(() => {
        const order = findById(store, 'orders', orderId, 'order');
        if (order.status !== 'draft') throw new InvalidStateError(`order ${order.id} is ${order.status}`);
        order.lines = orderLines(lines);
        order.updatedAt = time.iso();
        store.writeCollection('orders', store.readCollection('orders').map(item => (item.id === order.id ? order : item)));
        return structuredClone(order);
      });
    },

    getOrder: orderId => findById(store, 'orders', orderId, 'order'),

    listOrders(filter = {}) {
      const { warehouseId, status, customerId, from, to } = requireObject(filter, 'filter');
      if (status !== undefined && !ORDER_STATUSES.includes(status)) throw new ValidationError(`unknown order status ${status}`);
      const wh = warehouseId === undefined ? undefined : validateWarehouseId(warehouseId);
      const orders = store.readCollection('orders').filter(order => (wh === undefined || order.warehouseId === wh)
        && (status === undefined || order.status === status) && (customerId === undefined || order.customerId === customerId));
      return filterDates(orders, from, to, 'createdAt').sort(byKeys('createdAt', 'id'));
    },
  };
}
