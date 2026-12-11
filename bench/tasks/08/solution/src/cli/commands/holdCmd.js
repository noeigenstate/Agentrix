import { parseArgs, requirePositionals, runSubcommand } from '../args.js';
import { formatTable, writeResult } from '../format.js';
import { createServices } from '../services.js';

const holdsOf = ctx => createServices(ctx).holds;

const SUBCOMMANDS = {
  place(argv, ctx) {
    const [memberId, bookId] = requirePositionals(parseArgs(argv).positionals, 'memberId', 'bookId');
    const hold = holdsOf(ctx).placeHold({ memberId, bookId });
    writeResult(ctx, hold, `hold ${hold.id} waiting (#${hold.position}) for ${hold.bookId}\n`);
  },
  // hold list [--book <id>] [--member <id>] [--status <status>]
  list(argv, ctx) {
    const { flags } = parseArgs(argv);
    const holds = holdsOf(ctx).listHolds({ bookId: flags.book, memberId: flags.member, status: flags.status });
    writeResult(ctx, holds, holds.length === 0 ? 'no holds\n' : formatTable(
      ['ID', 'BOOK', 'MEMBER', 'STATUS', 'POS', 'EXPIRES'],
      holds.map(hold => [hold.id, hold.bookId, hold.memberId, hold.status, hold.position ?? '-', hold.expiresAt ?? '-']),
    ));
  },
  fulfill(argv, ctx) {
    const [bookId] = requirePositionals(parseArgs(argv).positionals, 'bookId');
    const promoted = holdsOf(ctx).fulfillNextHold(bookId);
    writeResult(ctx, { promoted }, promoted
      ? `hold ${promoted.id} ready for ${promoted.memberId} until ${promoted.expiresAt}\n`
      : 'no waiting hold promoted\n');
  },
  expire(argv, ctx) {
    const result = holdsOf(ctx).expireStaleHolds();
    writeResult(ctx, result, `expired ${result.expiredIds.length}, promoted ${result.promotedIds.length}\n`);
  },
  claim(argv, ctx) {
    const [holdId] = requirePositionals(parseArgs(argv).positionals, 'holdId');
    const result = holdsOf(ctx).claimHold(holdId);
    writeResult(ctx, result, `claimed ${result.hold.id} -> loan ${result.loan.id} due ${result.loan.dueDate}\n`);
  },
  cancel(argv, ctx) {
    const [holdId] = requirePositionals(parseArgs(argv).positionals, 'holdId');
    const result = holdsOf(ctx).cancelHold(holdId);
    const promoted = result.promotedHold ? `promoted ${result.promotedHold.id} for ${result.promotedHold.memberId}\n` : '';
    writeResult(ctx, result, `cancelled ${result.hold.id}\n${promoted}`);
  },
};

export const holdCommand = {
  name: 'hold',
  summary: 'place, list, fulfill, expire, claim and cancel holds',
  run: (argv, ctx) => runSubcommand('hold', SUBCOMMANDS, argv, ctx),
};
