import { toUtcDate } from '../core/clock.js';
import { isLoanOverdue } from '../domain/loanRules.js';

export function createStatsService({ books, members, loans, now = () => new Date() }) {
  return {
    getBasicStats() {
      const today = toUtcDate(now());
      const allBooks = books.list();
      const activeLoans = loans.listActive();
      return {
        books: allBooks.filter(book => !book.archived).length,
        archivedBooks: allBooks.filter(book => book.archived).length,
        members: members.list().length,
        frozenMembers: members.list(member => member.status === 'frozen').length,
        activeLoans: activeLoans.length,
        overdueLoans: activeLoans.filter(loan => isLoanOverdue(loan, today)).length,
      };
    },
  };
}
