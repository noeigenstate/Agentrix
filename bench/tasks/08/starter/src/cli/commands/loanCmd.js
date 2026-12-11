import { createCirculationService } from '../../features/circulation.js';
import { parseArgs, requirePositionals, runSubcommand } from '../args.js';
import { formatTable, writeResult } from '../format.js';

const circulationOf = ctx => createCirculationService({ ...ctx.stores, now: ctx.now });

const SUBCOMMANDS = {
  // loan borrow <memberId> <bookId>
  borrow(argv, ctx) {
    const [memberId, bookId] = requirePositionals(parseArgs(argv).positionals, 'memberId', 'bookId');
    const loan = circulationOf(ctx).borrowBook({ memberId, bookId });
    writeResult(ctx, loan, `loan ${loan.id} due ${loan.dueDate}\n`);
  },
  return(argv, ctx) {
    const [loanId] = requirePositionals(parseArgs(argv).positionals, 'loanId');
    const loan = circulationOf(ctx).returnBook(loanId);
    writeResult(ctx, loan, `returned ${loan.id}\n`);
  },
  renew(argv, ctx) {
    const [loanId] = requirePositionals(parseArgs(argv).positionals, 'loanId');
    const loan = circulationOf(ctx).renewLoan(loanId);
    writeResult(ctx, loan, `renewed ${loan.id} due ${loan.dueDate}\n`);
  },
  // loan list [--member <id>] [--book <id>] [--status active|returned]
  list(argv, ctx) {
    const { flags } = parseArgs(argv);
    const loans = circulationOf(ctx).listLoans({ memberId: flags.member, bookId: flags.book, status: flags.status });
    writeResult(ctx, loans, loans.length === 0 ? 'no loans\n' : formatTable(
      ['ID', 'BOOK', 'MEMBER', 'STATUS', 'DUE'],
      loans.map(loan => [loan.id, loan.bookId, loan.memberId, loan.status, loan.dueDate]),
    ));
  },
};

export const loanCommand = {
  name: 'loan',
  summary: 'borrow, return, renew and list loans',
  run: (argv, ctx) => runSubcommand('loan', SUBCOMMANDS, argv, ctx),
};
