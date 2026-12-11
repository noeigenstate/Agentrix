import { createNoticeBus } from '../../core/noticeBus.js';
import { UsageError, parseArgs, requirePositionals, runSubcommand } from '../args.js';
import { formatTable, writeResult } from '../format.js';

const busOf = ctx => createNoticeBus(ctx.dataDir, { now: ctx.now });

const SUBCOMMANDS = {
  // notice list [--member <id>] [--type <type>] [--unread-only]
  list(argv, ctx) {
    const { flags } = parseArgs(argv, { booleanFlags: ['unread-only'] });
    const notices = busOf(ctx).list({ memberId: flags.member, type: flags.type, unreadOnly: flags['unread-only'] === true });
    writeResult(ctx, notices, notices.length === 0 ? 'no notices\n' : formatTable(
      ['ID', 'MEMBER', 'TYPE', 'READ', 'MESSAGE'],
      notices.map(notice => [notice.id, notice.memberId, notice.type, notice.readAt === null ? 'no' : 'yes', notice.message]),
    ));
  },
  // notice read <id> | notice read --all --member <id>
  read(argv, ctx) {
    const { positionals, flags } = parseArgs(argv, { booleanFlags: ['all'] });
    if (flags.all) {
      if (positionals.length) throw new UsageError('give either <noticeId> or --all, not both');
      if (flags.member === undefined) throw new UsageError('--all needs --member <memberId>');
      const result = busOf(ctx).markAllRead(flags.member);
      return writeResult(ctx, result, `marked ${result.markedCount} read for ${result.memberId}\n`);
    }
    if (flags.member !== undefined) throw new UsageError('--member only goes with --all');
    const [id] = requirePositionals(positionals, 'noticeId');
    const notice = busOf(ctx).markRead(id);
    writeResult(ctx, notice, `marked ${notice.id} read\n`);
  },
  unread(argv, ctx) {
    const [memberId] = requirePositionals(parseArgs(argv).positionals, 'memberId');
    const unreadCount = busOf(ctx).getUnreadCount(memberId);
    writeResult(ctx, { memberId, unreadCount }, `${unreadCount}\n`);
  },
};

export const noticeCommand = {
  name: 'notice',
  summary: 'list notices, mark them read and count unread ones',
  run: (argv, ctx) => runSubcommand('notice', SUBCOMMANDS, argv, ctx),
};
