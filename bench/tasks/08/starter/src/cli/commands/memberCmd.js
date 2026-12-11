import { createMemberService } from '../../features/members.js';
import { parseArgs, requireFlags, requirePositionals, runSubcommand } from '../args.js';
import { formatTable, writeResult } from '../format.js';

const membersOf = ctx => createMemberService({ members: ctx.stores.members, now: ctx.now });
const setStatus = (status, word) => (argv, ctx) => {
  const [id] = requirePositionals(parseArgs(argv).positionals, 'memberId');
  const member = membersOf(ctx).setStatus(id, status);
  writeResult(ctx, member, `${word} ${member.id}\n`);
};

const SUBCOMMANDS = {
  // member add --name <n> --email <e> [--max-loans <n>]
  add(argv, ctx) {
    const { flags } = parseArgs(argv);
    const [name, email] = requireFlags(flags, 'name', 'email');
    const maxLoans = flags['max-loans'] === undefined ? undefined : Number(flags['max-loans']);
    const member = membersOf(ctx).registerMember({ name, email, maxLoans });
    writeResult(ctx, member, `added ${member.id}\n`);
  },
  // member list [--status active|frozen]
  list(argv, ctx) {
    const members = membersOf(ctx).listMembers({ status: parseArgs(argv).flags.status });
    writeResult(ctx, members, members.length === 0 ? 'no members\n' : formatTable(
      ['ID', 'NAME', 'EMAIL', 'STATUS', 'MAX_LOANS'],
      members.map(member => [member.id, member.name, member.email, member.status, member.maxLoans]),
    ));
  },
  show(argv, ctx) {
    const [id] = requirePositionals(parseArgs(argv).positionals, 'memberId');
    const member = membersOf(ctx).getMember(id);
    writeResult(ctx, member, `id: ${member.id}\nname: ${member.name}\nemail: ${member.email}\nstatus: ${member.status}\nmaxLoans: ${member.maxLoans}\n`);
  },
  freeze: setStatus('frozen', 'frozen'),
  unfreeze: setStatus('active', 'unfrozen'),
};

export const memberCommand = {
  name: 'member',
  summary: 'add, list, show, freeze and unfreeze members',
  run: (argv, ctx) => runSubcommand('member', SUBCOMMANDS, argv, ctx),
};
