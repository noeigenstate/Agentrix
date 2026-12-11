import { formatCents } from '../../core/text.js';
import { parseArgs, requirePositionals, runSubcommand } from '../args.js';
import { formatTable, writeResult } from '../format.js';
import { createServices } from '../services.js';

const reportsOf = ctx => createServices(ctx).reports;
const lines = (...rows) => rows.map(row => `${row}\n`).join('');

const SUBCOMMANDS = {
  summary(argv, ctx) {
    const s = reportsOf(ctx).getLibrarySummary();
    writeResult(ctx, s, lines(
      `asOf: ${s.asOf}`,
      `books: ${s.books.activeTitles} active (${s.books.availableCopies}/${s.books.totalCopies} available)`,
      `members: ${s.members.active} active, ${s.members.frozen} frozen`,
      `loans: ${s.loans.active} active (${s.loans.overdue} overdue)`,
      `holds: ${s.holds.waiting} waiting, ${s.holds.ready} ready`,
      `fines: ${s.fines.openCount} open (${formatCents(s.fines.unpaidCents)} unpaid)`,
    ));
  },
  overdue(argv, ctx) {
    const rows = reportsOf(ctx).getOverdueReport();
    writeResult(ctx, rows, rows.length === 0 ? 'no overdue loans\n' : formatTable(
      ['LOAN', 'MEMBER', 'BOOK', 'DUE', 'DAYS', 'UNPAID_EST'],
      rows.map(row => [row.loanId, row.memberId, row.bookId, row.dueDate, row.overdueDays, formatCents(row.estimatedFineCents)]),
    ));
  },
  member(argv, ctx) {
    const [memberId] = requirePositionals(parseArgs(argv).positionals, 'memberId');
    const s = reportsOf(ctx).getMemberStanding(memberId);
    writeResult(ctx, s, lines(
      `member: ${s.member.id} ${s.member.name} (${s.member.status})`,
      `loans: ${s.activeLoans}/${s.member.maxLoans} (${s.overdueLoans} overdue)`,
      `holds: ${s.openHolds}`,
      `fines: ${s.openFineCount} open (${formatCents(s.unpaidCents)} unpaid)`,
      `notices: ${s.unreadNoticeCount} unread`,
      `canBorrow: ${s.canBorrow ? 'yes' : 'no'}`,
    ));
  },
};

export const reportCommand = {
  name: 'report',
  summary: 'library summary, overdue loans and member standing',
  run: (argv, ctx) => runSubcommand('report', SUBCOMMANDS, argv, ctx),
};
