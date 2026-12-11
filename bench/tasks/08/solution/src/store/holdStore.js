import path from 'node:path';
import { createCollection } from './jsonFile.js';

export const HOLD_STATUSES = ['waiting', 'ready', 'fulfilled', 'cancelled', 'expired'];
const isOpen = hold => hold.status === 'waiting' || hold.status === 'ready';

// Holds in `holds.json`: { id: 'HD-0001', bookId, memberId, status, createdAt, readyAt, expiresAt, fulfilledAt,
// cancelledAt, loanId }; fields not reached yet are null. A hold is open while waiting or ready.
export function createHoldStore(dataDir) {
  const { remove, ...holds } = createCollection(path.join(dataDir, 'holds.json'), 'HD');
  return {
    ...holds,
    listOpenByBook: bookId => holds.list(hold => hold.bookId === bookId && isOpen(hold)),
    listOpenByMember: memberId => holds.list(hold => hold.memberId === memberId && isOpen(hold)),
  };
}
