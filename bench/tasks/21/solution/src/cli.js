// The command line: one book file, one command, one answer.
import fsp from 'node:fs/promises';
import { createBook, loadBook, METHODS } from './book.js';
import { BookError } from './errors.js';
import { saveText } from './files.js';

class UsageError extends Error {}
const misuse = (message) => {
  throw new UsageError(message);
};

function readJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return misuse('an argument is not JSON');
  }
}

async function guarded(work) {
  try {
    return await work();
  } catch (error) {
    throw new BookError(error.code === 'ENOENT' ? 'NOT_FOUND' : 'STORAGE', error.message);
  }
}

const read = (file) => guarded(() => fsp.readFile(file, 'utf8'));
// A missing folder is a failed write, not a missing book.
const save = (file, text) => saveText(file, text).catch((error) => {
  throw new BookError('STORAGE', error.message);
});
const exists = (file) => fsp.access(file).then(() => true, () => false);
const asLine = (value) => `${JSON.stringify(value)}\n`;

// Opens the book, does `work` and saves the book when that changed it.
async function withBook(file, work) {
  const before = await read(file), book = loadBook(before), saved = book.exportBook();
  const answer = await work(book), after = book.exportBook();
  if (after !== saved) await save(file, after);
  return answer;
}

// Each command checks its arguments and returns the work to do; nothing touches a file before that.
const COMMANDS = {
  new(file, [options, ...more]) {
    if (options === undefined || more.length) misuse('new takes the options');
    const given = readJson(options);
    return async () => {
      const text = createBook(given).exportBook();
      if (await exists(file)) throw new BookError('EXISTS', 'the file is there already');
      await save(file, text);
      return asLine({});
    };
  },

  call(file, [method, json, ...more]) {
    if (!METHODS.includes(method) || more.length) misuse('call takes a method and one argument');
    const input = json === undefined ? undefined : readJson(json);
    return () => withBook(file, (book) => asLine(book[method](input)));
  },

  import(file, [table, option, ...more]) {
    if (table === undefined || more.length || ![undefined, '--dry-run'].includes(option)) misuse('import takes a table');
    return () => withBook(file, async (book) => asLine(book.importSales({ text: await read(table), dryRun: option !== undefined })));
  },

  csv(file, [kind, month, ...more]) {
    if (kind === undefined || more.length) misuse('csv takes a kind and a month');
    return () => withBook(file, (book) => book.exportCsv({ kind, month }));
  },
};

export async function runCli([file, command, ...rest], { stdout, stderr }) {
  try {
    if (!file || !Object.hasOwn(COMMANDS, command ?? '')) misuse('<book file> new|call|import|csv ...');
    stdout.write(await COMMANDS[command](file, rest)());
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      stderr.write(`USAGE: ${error.message}\n`);
      return 2;
    }
    if (!(error instanceof BookError)) throw error;
    stderr.write(`${error.code}: ${error.message.replaceAll(/\s+/g, ' ')}\n`);
    return 1;
  }
}
