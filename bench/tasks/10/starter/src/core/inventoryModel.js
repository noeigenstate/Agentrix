// Statuses, allowed transitions and volume rules of the inventory. Draft: nothing works yet.

export const BIN_KINDS = [];
export const LOT_STATUSES = [];
export const RESERVATION_STATUSES = [];
export const ORDER_STATUSES = [];
export const TRANSFER_STATUSES = [];
export const RETURN_STATUSES = [];
export const COUNT_STATUSES = [];
export const JOURNAL_TYPES = [];

export function computeVolume(qty, unitVolume) {
  throw new Error('not implemented');
}

export function isLotExpired(lot, day) {
  throw new Error('not implemented');
}

export function assertTransition(type, from, to) {
  throw new Error('not implemented');
}

export function cloneRecord(record) {
  throw new Error('not implemented');
}
