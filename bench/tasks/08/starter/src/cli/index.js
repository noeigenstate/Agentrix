import { ShelfkeepError } from '../core/errors.js';
import { createStores } from '../store/index.js';
import { UsageError } from './args.js';
import { writeError } from './format.js';
import { getCommandRegistry, listCommandNames } from './registry.js';

// `--data-dir <dir>` and `--json` may stand anywhere in argv; the rest is `<command> [args...]`.
function takeGlobalFlags(argv, dataDir) {
  const rest = [];
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--json') json = true;
    else if (argv[index] === '--data-dir') {
      dataDir = argv[index + 1];
      if (dataDir === undefined || dataDir.startsWith('--')) throw new UsageError('--data-dir needs a value');
      index += 1;
    } else rest.push(argv[index]);
  }
  if (!dataDir) throw new UsageError('no data directory: pass --data-dir <dir>');
  return { rest, json, dataDir };
}

// Exit codes: 0 done, 1 the library refused (validation, not found, conflict, state), 2 the command was mistyped.
// Errors go to stderr as `error: <message>`; anything that is not a ShelfkeepError is a bug and is rethrown.
export async function runCli(argv, { dataDir, now = () => new Date(), stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    const globals = takeGlobalFlags(argv, dataDir);
    const [name, ...args] = globals.rest;
    const registry = getCommandRegistry();
    if (name === undefined) throw new UsageError(`usage: shelfkeep <${listCommandNames().join('|')}> ...`);
    if (!Object.hasOwn(registry, name)) throw new UsageError(`unknown command: ${name}`);
    const ctx = { dataDir: globals.dataDir, now, stores: createStores(globals.dataDir), json: globals.json, stdout, stderr };
    await registry[name].run(args, ctx);
    return 0;
  } catch (error) {
    if (!(error instanceof ShelfkeepError)) throw error;
    writeError(stderr, error.message);
    return error instanceof UsageError ? 2 : 1;
  }
}
