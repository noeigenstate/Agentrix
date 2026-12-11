import { toUtcDate, toUtcIso } from '../core/clock.js';
import { ConflictError, NotFoundError, StateError } from '../core/errors.js';
import { compareIds } from '../core/id.js';
import { requireEnum } from '../core/validate.js';
import { countAvailableCopies } from '../domain/bookRules.js';
import { computeDueDate, computeRenewDueDate, isLoanOverdue } from '../domain/loanRules.js';
import { assertMemberCanBorrow } from '../domain/memberRules.js';
import { DEFAULT_POLICY } from '../domain/policy.js';
import { LOAN_STATUSES } from '../store/loanStore.js';

export function createCirculationService({ books, members, loans, policy = DEFAULT_POLICY, now = () => new Date() }) {
  const requireRecord = (store, kind, id) => {
    const record = store.get(id);
    if (!record) throw new NotFoundError(`${kind} ${id} not found`);
    return record;
  };
  const requireActiveLoan = id => {
    const loan = requireRecord(loans, 'loan', id);
    if (loan.status !== 'active') throw new StateError(`loan ${id} is already returned`);
    return loan;
  };

  return {
    // Checks in this order: member and book exist, book not archived, member not frozen and under maxLoans,
    // member does not already hold this book, a copy is on the shelf.
    borrowBook({ memberId, bookId } = {}) {
      const member = requireRecord(members, 'member', memberId);
      const book = requireRecord(books, 'book', bookId);
      if (book.archived) throw new StateError(`book ${bookId} is archived`);
      const memberLoans = loans.listActive(loan => loan.memberId === memberId);
      assertMemberCanBorrow(member, memberLoans.length);
      if (memberLoans.some(loan => loan.bookId === bookId)) throw new ConflictError(`member ${memberId} already has book ${bookId}`);
      if (countAvailableCopies(book, loans.listActive()) <= 0) throw new StateError(`no copies of book ${bookId} available`);
      const at = now();
      return loans.create({
        bookId, memberId, status: 'active', borrowedAt: toUtcIso(at), dueDate: computeDueDate(toUtcDate(at), policy),
        returnedAt: null, renewals: 0,
      });
    },

    returnBook(loanId) {
      requireActiveLoan(loanId);
      return loans.update(loanId, { status: 'returned', returnedAt: toUtcIso(now()) });
    },

    // An overdue loan, or one renewed maxRenewals times, cannot be renewed.
    renewLoan(loanId) {
      const loan = requireActiveLoan(loanId);
      if (isLoanOverdue(loan, toUtcDate(now()))) throw new StateError(`loan ${loanId} is overdue`);
      if (loan.renewals >= policy.maxRenewals) throw new StateError(`loan ${loanId} reached the renewal limit`);
      return loans.update(loanId, { dueDate: computeRenewDueDate(loan, policy), renewals: loan.renewals + 1 });
    },

    listLoans({ memberId, bookId, status } = {}) {
      if (status !== undefined) requireEnum(status, 'status', LOAN_STATUSES);
      return loans.list(loan => (memberId === undefined || loan.memberId === memberId)
        && (bookId === undefined || loan.bookId === bookId) && (status === undefined || loan.status === status))
        .sort((a, b) => compareIds(a.id, b.id));
    },
  };
}
