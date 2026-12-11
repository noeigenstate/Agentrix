import path from 'node:path';
import { createCollection } from './jsonFile.js';

export const LOAN_STATUSES = ['active', 'returned'];

// Loans in `loans.json`: { id: 'LN-0001', bookId, memberId, status: 'active' | 'returned', borrowedAt, dueDate,
// returnedAt, renewals }. `borrowedAt`/`returnedAt` are UTC ISO times, `dueDate` a `YYYY-MM-DD` day.
export function createLoanStore(dataDir) {
  const loans = createCollection(path.join(dataDir, 'loans.json'), 'LN');
  return { ...loans, listActive: (predicate = () => true) => loans.list(loan => loan.status === 'active' && predicate(loan)) };
}
