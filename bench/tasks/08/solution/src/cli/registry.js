import { bookCommand } from './commands/bookCmd.js';
import { fineCommand } from './commands/fineCmd.js';
import { holdCommand } from './commands/holdCmd.js';
import { loanCommand } from './commands/loanCmd.js';
import { memberCommand } from './commands/memberCmd.js';
import { noticeCommand } from './commands/noticeCmd.js';
import { reportCommand } from './commands/reportCmd.js';

// Every top-level command, by name. A command is { name, summary, run(argv, ctx) }.
const COMMANDS = {
  book: bookCommand, member: memberCommand, loan: loanCommand,
  hold: holdCommand, notice: noticeCommand, fine: fineCommand, report: reportCommand,
};

export function getCommandRegistry() {
  return { ...COMMANDS };
}

export function listCommandNames() {
  return Object.keys(COMMANDS).sort();
}
