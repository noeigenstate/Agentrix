import { countAvailableCopies } from '../../domain/bookRules.js';
import { createCatalogService } from '../../features/catalog.js';
import { createSearchService } from '../../features/search.js';
import { parseArgs, requireFlags, requirePositionals, runSubcommand } from '../args.js';
import { formatTable, writeResult } from '../format.js';

const catalogOf = ctx => createCatalogService({ ...ctx.stores, now: ctx.now });
const withAvailability = (ctx, books) => {
  const activeLoans = ctx.stores.loans.listActive();
  return books.map(book => ({ ...book, availableCopies: countAvailableCopies(book, activeLoans) }));
};
const writeBooks = (ctx, books) => writeResult(ctx, books, books.length === 0 ? 'no books\n' : formatTable(
  ['ID', 'TITLE', 'AUTHOR', 'AVAILABLE', 'TOTAL', 'STATUS'],
  books.map(book => [book.id, book.title, book.author, book.availableCopies, book.totalCopies, book.archived ? 'archived' : 'active']),
));

const SUBCOMMANDS = {
  // book add --isbn <isbn> --title <t> --author <a> --copies <n> [--tags a,b]
  add(argv, ctx) {
    const { flags } = parseArgs(argv);
    const [isbn, title, author, copies] = requireFlags(flags, 'isbn', 'title', 'author', 'copies');
    const tags = flags.tags === undefined ? [] : flags.tags.split(',');
    const book = catalogOf(ctx).addBook({ isbn, title, author, totalCopies: Number(copies), tags });
    writeResult(ctx, book, `added ${book.id}\n`);
  },
  // book list [--all]
  list(argv, ctx) {
    const { flags } = parseArgs(argv, { booleanFlags: ['all'] });
    writeBooks(ctx, withAvailability(ctx, catalogOf(ctx).listBooks({ includeArchived: flags.all === true })));
  },
  show(argv, ctx) {
    const [id] = requirePositionals(parseArgs(argv).positionals, 'bookId');
    const [book] = withAvailability(ctx, [catalogOf(ctx).getBook(id)]);
    writeResult(ctx, book, [
      `id: ${book.id}`, `title: ${book.title}`, `author: ${book.author}`, `isbn: ${book.isbn}`,
      `copies: ${book.availableCopies}/${book.totalCopies}`, `tags: ${book.tags.join(', ') || '-'}`,
      `status: ${book.archived ? 'archived' : 'active'}`,
    ].map(line => `${line}\n`).join(''));
  },
  // book search [--query <q>] [--tag <t>] [--available]
  search(argv, ctx) {
    const { flags } = parseArgs(argv, { booleanFlags: ['available'] });
    writeBooks(ctx, createSearchService(ctx.stores).searchBooks({ query: flags.query, tag: flags.tag, availableOnly: flags.available === true }));
  },
  archive(argv, ctx) {
    const [id] = requirePositionals(parseArgs(argv).positionals, 'bookId');
    const book = catalogOf(ctx).archiveBook(id);
    writeResult(ctx, book, `archived ${book.id}\n`);
  },
};

export const bookCommand = {
  name: 'book',
  summary: 'add, list, show, search and archive books',
  run: (argv, ctx) => runSubcommand('book', SUBCOMMANDS, argv, ctx),
};
