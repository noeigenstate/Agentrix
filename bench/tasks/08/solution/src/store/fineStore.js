import path from 'node:path';
import { createCollection } from './jsonFile.js';

export const FINE_STATUSES = ['open', 'paid', 'waived'];

// Fines in `fines.json`: { id: 'FN-0001', loanId, memberId, bookId, overdueDays, amountCents, paidCents, waivedCents,
// status, createdAt, updatedAt, settledAt, history: [{ action, amountCents, note, at }] }. One fine per loan.
export function createFineStore(dataDir) {
  const { remove, ...fines } = createCollection(path.join(dataDir, 'fines.json'), 'FN');
  return {
    ...fines,
    getByLoanId: loanId => fines.list(fine => fine.loanId === loanId)[0] ?? null,
    listByMember: memberId => fines.list(fine => fine.memberId === memberId),
  };
}

export const remainingCents = fine => fine.amountCents - fine.paidCents - fine.waivedCents;
