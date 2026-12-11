// Statuses, allowed transitions and volume rules of the inventory.
import { InvalidStateError, ValidationError } from './errors.js';
import { validateUtcDate } from './validators.js';

export const BIN_KINDS = ['storage', 'quarantine'];
export const LOT_STATUSES = ['active', 'quarantine', 'expired'];
export const RESERVATION_STATUSES = ['active', 'consumed', 'released', 'expired'];
export const ORDER_STATUSES = ['draft', 'backordered', 'allocated', 'picking', 'packed', 'shipped', 'cancelled'];
export const TRANSFER_STATUSES = ['draft', 'in_transit', 'received', 'cancelled'];
export const RETURN_STATUSES = ['open', 'closed'];
export const COUNT_STATUSES = ['open', 'posted'];
export const JOURNAL_TYPES = ['INBOUND', 'QUARANTINE_RELEASE', 'SCRAP', 'OUTBOUND', 'TRANSFER_OUT', 'TRANSFER_IN',
  'RETURN_RESTOCK', 'RETURN_QUARANTINE', 'RETURN_SCRAP', 'ADJUSTMENT', 'LOT_EXPIRED', 'MIGRATION_OPENING'];

const TRANSITIONS = {
  lot: { active: ['expired'] },
  reservation: { active: ['consumed', 'released', 'expired'] },
  order: {
    draft: ['allocated', 'backordered', 'cancelled'],
    backordered: ['allocated', 'cancelled'],
    allocated: ['picking', 'backordered', 'cancelled'],
    picking: ['packed'],
    packed: ['shipped'],
  },
  transfer: { draft: ['in_transit', 'cancelled'], in_transit: ['received'] },
  return: { open: ['closed'] },
  count: { open: ['posted'] },
};

export function computeVolume(qty, unitVolume) {
  for (const value of [qty, unitVolume]) {
    if (!Number.isSafeInteger(value) || value < 0) throw new ValidationError('quantities and volumes must be non-negative integers');
  }
  const volume = qty * unitVolume;
  if (!Number.isSafeInteger(volume)) throw new ValidationError('volume is too large');
  return volume;
}

export function isLotExpired(lot, day) {
  validateUtcDate(day, 'day');
  return lot.expiresAt !== null && lot.expiresAt !== undefined && lot.expiresAt < day;
}

export function assertTransition(type, from, to) {
  const table = Object.hasOwn(TRANSITIONS, type) ? TRANSITIONS[type] : null;
  if (!table) throw new ValidationError(`unknown record type ${type}`);
  const allowed = Object.hasOwn(table, from) ? table[from] : [];
  if (!allowed.includes(to)) throw new InvalidStateError(`${type} cannot go from ${from} to ${to}`);
}

export function cloneRecord(record) {
  return structuredClone(record);
}
