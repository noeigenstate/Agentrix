import { ValidationError } from '../core/errors.js';

// A mistake in how a command is typed; runCli exits with 2 for it instead of 1.
export class UsageError extends ValidationError {}

// `--name value` pairs become flags (a later one wins), `booleanFlags` take no value, everything else is positional.
export function parseArgs(argv, { booleanFlags = [] } = {}) {
  const positionals = [];
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (booleanFlags.includes(name)) {
      flags[name] = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`--${name} needs a value`);
    flags[name] = value;
    index += 1;
  }
  return { positionals, flags };
}

// The first `names.length` positionals, or a UsageError naming the first one missing.
export function requirePositionals(positionals, ...names) {
  const missing = names.find((name, index) => positionals[index] === undefined);
  if (missing) throw new UsageError(`missing <${missing}>`);
  return positionals.slice(0, names.length);
}

export function requireFlags(flags, ...names) {
  const missing = names.find(name => flags[name] === undefined);
  if (missing) throw new UsageError(`missing --${missing}`);
  return names.map(name => flags[name]);
}

// Runs `subcommands[argv[0]](argv.slice(1), ctx)`; a missing or unknown subcommand is a UsageError.
export function runSubcommand(command, subcommands, argv, ctx) {
  const [name, ...rest] = argv;
  if (name === undefined) throw new UsageError(`usage: ${command} <${Object.keys(subcommands).join('|')}>`);
  if (!Object.hasOwn(subcommands, name)) throw new UsageError(`unknown ${command} subcommand: ${name}`);
  return subcommands[name](rest, ctx);
}
