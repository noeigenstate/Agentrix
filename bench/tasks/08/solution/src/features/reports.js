import { toUtcDate } from '../core/clock.js';
import { NotFoundError } from '../core/errors.js';
import { compareIds } from '../core/id.js';
import { countAvailableCopies } from '../domain/bookRules.js';
import { isLoanOverdue, overdueDays } from '../domain/loanRules.js';
import { DEFAULT_POLICY } from '../domain/policy.js';
import { remainingCents } from '../store/fineStore.js';

const sum = (items, pick) => items.reduce((total, item) => total + pick(item), 0);
const countBy = (items, key, value) => items.filter(item => item[key] === value).length;

export function createReportService({ books, members, loans, holds, fines, noticeBus, policy = DEFAULT_POLICY, now = () => new Date() }) {
  return {
    getLibrarySummary() {
      const asOf = toUtcDate(now());
      const allBooks = books.list();
      const shelved = allBooks.filter(book => !book.archived);
      const allMembers = members.list();
      const allLoans = loans.list();
      const activeLoans = allLoans.filter(loan => loan.status === 'active');
      const allHolds = holds.list();
      const allFines = fines.list();
      const openFines = allFines.filter(fine => fine.status === 'open');
      return {
        asOf,
        books: {
          totalTitles: allBooks.length, activeTitles: shelved.length, archivedTitles: allBooks.length - shelved.length,
          totalCopies: sum(shelved, book => book.totalCopies), availableCopies: sum(shelved, book => countAvailableCopies(book, activeLoans)),
        },
        members: { total: allMembers.length, active: countBy(allMembers, 'status', 'active'), frozen: countBy(allMembers, 'status', 'frozen') },
        loans: {
          active: activeLoans.length, overdue: activeLoans.filter(loan => isLoanOverdue(loan, asOf)).length,
          returned: countBy(allLoans, 'status', 'returned'),
        },
        holds: { waiting: countBy(allHolds, 'status', 'waiting'), ready: countBy(allHolds, 'status', 'ready') },
        fines: {
          openCount: openFines.length, unpaidCents: sum(openFines, remainingCents),
          collectedCents: sum(allFines, fine => fine.paidCents), waivedCents: sum(allFines, fine => fine.waivedCents),
        },
      };
    },

    // Active overdue loans, most days overdue first, then by loan id.
    getOverdueReport() {
      const asOf = toUtcDate(now());
      return loans.listActive(loan => isLoanOverdue(loan, asOf)).map(loan => {
        const days = overdueDays(loan, asOf);
        return {
          loanId: loan.id, bookId: loan.bookId, bookTitle: books.get(loan.bookId).title,
          memberId: loan.memberId, memberName: members.get(loan.memberId).name, dueDate: loan.dueDate, overdueDays: days,
          estimatedFineCents: Math.min(days * policy.dailyFineCents, policy.maxFineCents),
          assessedFineCents: fines.getByLoanId(loan.id)?.amountCents ?? 0,
        };
      }).sort((a, b) => b.overdueDays - a.overdueDays || compareIds(a.loanId, b.loanId));
    },

    getMemberStanding(memberId) {
      const member = members.get(memberId);
      if (!member) throw new NotFoundError(`member ${memberId} not found`);
      const asOf = toUtcDate(now());
      const activeLoans = loans.listActive(loan => loan.memberId === memberId);
      const openFines = fines.listByMember(memberId).filter(fine => fine.status === 'open');
      return {
        member: { id: member.id, name: member.name, email: member.email, status: member.status, maxLoans: member.maxLoans },
        activeLoans: activeLoans.length,
        overdueLoans: activeLoans.filter(loan => isLoanOverdue(loan, asOf)).length,
        openHolds: holds.listOpenByMember(memberId).length,
        unpaidCents: sum(openFines, remainingCents),
        openFineCount: openFines.length,
        unreadNoticeCount: noticeBus.getUnreadCount(memberId),
        canBorrow: member.status === 'active' && activeLoans.length < member.maxLoans,
      };
    },
  };
}
