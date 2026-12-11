import { formatCents } from '../../core/text.js';
import { remainingCents } from '../../store/fineStore.js';
import { UsageError, parseArgs, requireFlags, requirePositionals, runSubcommand } from '../args.js';
import { formatTable, writeResult } from '../format.js';
import { createServices } from '../services.js';

const finesOf = ctx => createServices(ctx).fines;

const SUBCOMMANDS = {
  assess(argv, ctx) {
    const result = finesOf(ctx).assessOverdueFines();
    writeResult(ctx, result, `assessed ${result.createdIds.length} new, ${result.updatedIds.length} updated, ${result.frozenMemberIds.length} frozen\n`);
  },
  // fine list [--member <id>] [--status open|paid|waived]
  list(argv, ctx) {
    const { flags } = parseArgs(argv);
    const fines = finesOf(ctx).listFines({ memberId: flags.member, status: flags.status });
    writeResult(ctx, fines, fines.length === 0 ? 'no fines\n' : formatTable(
      ['ID', 'MEMBER', 'LOAN', 'AMOUNT', 'UNPAID', 'STATUS'],
      fines.map(fine => [fine.id, fine.memberId, fine.loanId, formatCents(fine.amountCents), formatCents(remainingCents(fine)), fine.status]),
    ));
  },
  // fine pay <fineId> --amount <cents> [--note <text>]
  pay(argv, ctx) {
    const { positionals, flags } = parseArgs(argv);
    const [fineId] = requirePositionals(positionals, 'fineId');
    const [amount] = requireFlags(flags, 'amount');
    if (!/^\d+$/.test(amount) || Number(amount) < 1) throw new UsageError('--amount must be a whole number of cents, at least 1');
    const result = finesOf(ctx).payFine(fineId, Number(amount), { note: flags.note });
    writeResult(ctx, result, `paid ${formatCents(Number(amount))} on ${fineId}, remaining ${formatCents(remainingCents(result.fine))}\n`);
  },
  // fine waive <fineId> --reason <text>
  waive(argv, ctx) {
    const { positionals, flags } = parseArgs(argv);
    const [fineId] = requirePositionals(positionals, 'fineId');
    const [reason] = requireFlags(flags, 'reason');
    const result = finesOf(ctx).waiveFine(fineId, { reason });
    writeResult(ctx, result, `waived ${fineId}\n${result.unfrozen ? `member ${result.fine.memberId} unfrozen\n` : ''}`);
  },
  summary(argv, ctx) {
    const [memberId] = requirePositionals(parseArgs(argv).positionals, 'memberId');
    const summary = finesOf(ctx).getMemberFineSummary(memberId);
    writeResult(ctx, summary, `member ${memberId} (${summary.memberStatus}): unpaid ${formatCents(summary.unpaidCents)}, open fines ${summary.openFineCount}\n`);
  },
};

export const fineCommand = {
  name: 'fine',
  summary: 'assess, list, pay, waive and summarize fines',
  run: (argv, ctx) => runSubcommand('fine', SUBCOMMANDS, argv, ctx),
};
