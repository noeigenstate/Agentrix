import { bookCommand } from './commands/bookCmd.js';
import { loanCommand } from './commands/loanCmd.js';
import { memberCommand } from './commands/memberCmd.js';

// Every top-level command, by name. A command is { name, summary, run(argv, ctx) }.
const COMMANDS = { book: bookCommand, member: memberCommand, loan: loanCommand };

export function getCommandRegistry() {
  return { ...COMMANDS };
}

export function listCommandNames() {
  return Object.keys(COMMANDS).sort();
}
