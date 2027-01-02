// tidewell <folder> <command> [...]: 0 when it worked, 1 when it did not, 2 when the line cannot be understood.
import fs from 'node:fs';
import { TidewellError } from '../errors.js';
import { parseArgs } from './args.js';
import { hubCommands } from './hub-commands.js';
import { notebookCommands } from './notebook-commands.js';
import { sharedCommands } from './shared-commands.js';

const COMMANDS = { ...notebookCommands, ...hubCommands, ...sharedCommands };

function helpText() {
  const lines = Object.entries(COMMANDS).map(([name, { params = [], options = {}, help }]) => {
    const parts = [name, ...params.map(param => `<${param}>`),
      ...Object.entries(options).map(([option, kind]) => `[--${option}${kind === 'flag' ? '' : ' …'}]`)];
    return `  ${parts.join(' ')}\n      ${help}\n`;
  });
  return `tidewell <folder> <command>\n\n${lines.join('')}`;
}

const untilStopped = () => new Promise(resolve => {
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, resolve);
});

function readFile(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (error) {
    throw new TidewellError('NOT_FOUND', `cannot read ${file}: ${error.code}`);
  }
}

// `context` may bring its own clock, link, readFile and untilStopped; tests do.
export async function runCli(argv, { stdout, stderr, ...context }) {
  const [dir, name, ...rest] = argv;
  if (dir === undefined || dir === 'help' || name === 'help') {
    stdout.write(helpText());
    return 0;
  }
  const command = Object.hasOwn(COMMANDS, name ?? '') ? COMMANDS[name] : null;
  try {
    if (!command) throw new TidewellError('USAGE', `no command ${name ?? '(missing)'}; "tidewell help" lists them`);
    await command.run(parseArgs(rest, command),
      { now: Date.now, readFile, untilStopped, ...context, dir, print: line => stdout.write(`${line}\n`) });
    return 0;
  } catch (error) {
    if (!(error instanceof TidewellError)) throw error;
    stderr.write(`${error.code}: ${error.message}\n`);
    for (const { line, message } of error.problems ?? []) stderr.write(`  line ${line}: ${message}\n`);
    return error.code === 'USAGE' ? 2 : 1;
  }
}
