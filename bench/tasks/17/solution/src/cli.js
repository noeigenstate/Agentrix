// The command line: one folder, one command, one line of JSON.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { HallError } from './errors.js';
import { openHall } from './hall.js';
import { defaultIo } from './io.js';

class UsageError extends Error {}
const usage = (message) => { throw new UsageError(message); };

// The hall's methods by how many arguments they take.
const METHODS = new Map(Object.entries({
  0: 'compact',
  1: 'undo redo exportData changes state diff history ledger notices statement usage freeSlots',
  2: `addMember addMachine addMaterial updateMember updateMachine updateMaterial removeMember removeMachine removeMaterial
    certify uncertify setRate clearRate allowPayer denyPayer addClosure removeClosure grant transfer restock addTopup stopTopup book bookSeries confirm move updateBooking cancel
    cancelSeries checkIn finish batch saveDraft dropDraft applyDraft importData exportCsv`,
  3: 'importCsv',
}).flatMap(([count, names]) => names.split(/\s+/).map((name) => [name, Number(count)])));

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return usage(`not JSON: ${text}`);
  }
}

async function onFile(step) {
  try {
    return await step();
  } catch (error) {
    throw new HallError('STORAGE', error.message);
  }
}

function targetOf(dir, file) {
  const target = path.resolve(file), inside = path.relative(dir, target);
  if (inside.split(path.sep)[0] !== '..' && !path.isAbsolute(inside)) throw new HallError('INVALID', 'the file would be inside the data folder');
  return target;
}

async function save(target, text) {
  const beside = `${target}.${process.pid}.tmp`;
  await onFile(async () => {
    try {
      await defaultIo.write(beside, Buffer.from(text));
      await defaultIo.rename(beside, target);
    } catch (error) {
      await fsp.rm(beside, { force: true });
      throw error;
    }
  });
}

function writer(target, textOf) {
  return async (hall) => {
    const { rev } = await hall.state();
    await save(target, await textOf(hall, { rev }));
    return { rev };
  };
}

// Each command checks its arguments and returns what to do with the open hall.
const COMMANDS = {
  call(dir, [method, ...texts]) {
    if (!METHODS.has(method)) usage(`unknown method ${method}`);
    const args = texts.map(parseJson);
    if (args.length > METHODS.get(method)) usage('too many arguments');
    return (hall) => hall[method](...args);
  },
  export(dir, args) {
    if (args.length !== 1) usage('export <file>');
    return writer(targetOf(dir, args[0]), (hall, version) => hall.exportData(version));
  },
  csv(dir, args) {
    if (args.length !== 2) usage('csv <kind> <file>');
    return writer(targetOf(dir, args[1]), (hall, version) => hall.exportCsv(args[0], version));
  },
  import(dir, args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { actor: { type: 'string' }, 'dry-run': { type: 'boolean' } } });
    if (positionals.length !== 1 || values.actor === undefined) usage('import <file> --actor <id> [--dry-run]');
    return async (hall) => hall.importData(await onFile(() => fsp.readFile(positionals[0], 'utf8')),
      { actor: values.actor, dryRun: values['dry-run'] ?? false });
  },
};

function plan([folder, command, ...args]) {
  if (!folder || !Object.hasOwn(COMMANDS, command ?? '')) usage('makerhall <folder> call|export|csv|import ...');
  const dir = path.resolve(folder);
  try {
    return { dir, run: COMMANDS[command](dir, args) };
  } catch (error) {
    if (error instanceof HallError) throw error;
    return usage(error.message);
  }
}

const oneLine = (text) => text.replace(/\s+/g, ' ');

export async function runCli(argv, { stdout, stderr, clock }) {
  try {
    const { dir, run } = plan(argv);
    const hall = await openHall({ dir, clock });
    try {
      const result = await run(hall);
      stdout.write(`${JSON.stringify(result)}\n`);
    } finally {
      await hall.close();
    }
    return 0;
  } catch (error) {
    const isUsage = error instanceof UsageError;
    if (!isUsage && !(error instanceof HallError)) throw error;
    stderr.write(`${isUsage ? 'USAGE' : error.code}: ${oneLine(error.message)}\n`);
    return isUsage ? 2 : 1;
  }
}
