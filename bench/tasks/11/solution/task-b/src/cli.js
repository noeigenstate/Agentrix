import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from './store.js';
import { createTicketService } from './tickets.js';
import { formatTicketDetail, formatTicketList } from './format.js';
import { ValidationError } from './errors.js';

function parseArgs(argv) {
  const positional = [];
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new ValidationError(`参数 --${key} 缺少取值`);
      }
      options[key] = next;
      i += 1;
    } else {
      positional.push(arg);
    }
  }
  return { positional, options };
}

export function runCli(argv, io = { stdout: (s) => process.stdout.write(`${s}\n`), stderr: (s) => process.stderr.write(`${s}\n`) }) {
  try {
    const { positional, options } = parseArgs(argv);
    const [command, ...rest] = positional;
    const dataPath = options.data || path.resolve(process.cwd(), 'data/tickets.json');
    const service = createTicketService(createStore(dataPath));

    if (command === 'add') {
      const ticket = service.createTicket({
        title: options.title,
        description: options.description ?? '',
        priority: options.priority ?? 'medium',
      });
      io.stdout(`已创建工单 #${ticket.id}: ${ticket.title}`);
      return 0;
    }

    if (command === 'list') {
      const tickets = service.listTickets({
        status: options.status,
        priority: options.priority,
      });
      io.stdout(formatTicketList(tickets));
      return 0;
    }

    if (command === 'show') {
      if (!rest[0]) {
        throw new ValidationError('缺少工单编号');
      }
      const ticket = service.getTicket(Number(rest[0]));
      io.stdout(formatTicketDetail(ticket));
      return 0;
    }

    if (command === 'status') {
      if (!rest[0] || !rest[1]) {
        throw new ValidationError('用法: status <id> <status>');
      }
      const updated = service.updateTicketStatus(Number(rest[0]), rest[1]);
      io.stdout(`工单 #${updated.id} 状态已更新为 ${updated.status}`);
      return 0;
    }

    if (command === 'comment') {
      if (!rest[0]) {
        throw new ValidationError('用法: comment <id> --author <作者> --body <内容>');
      }
      const ticketId = Number(rest[0]);
      const comment = service.addComment(ticketId, {
        author: options.author,
        body: options.body,
      });
      io.stdout(`已为工单 #${ticketId} 添加评论 #${comment.id}`);
      return 0;
    }

    throw new ValidationError(`未知命令: ${command || '(空)'}`);
  } catch (err) {
    io.stderr(`错误: ${err.message}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const exitCode = runCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
