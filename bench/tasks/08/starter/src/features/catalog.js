import { toUtcIso } from '../core/clock.js';
import { ConflictError, NotFoundError, StateError } from '../core/errors.js';
import { byCreatedAtThenId } from '../core/id.js';
import { requirePositiveInt } from '../core/validate.js';
import { validateBookInput } from '../domain/bookRules.js';

export function createCatalogService({ books, loans, now = () => new Date() }) {
  const requireBook = id => {
    const book = books.get(id);
    if (!book) throw new NotFoundError(`book ${id} not found`);
    return book;
  };
  const loansOut = bookId => loans.listActive(loan => loan.bookId === bookId).length;

  return {
    // A new book is { id, isbn, title, author, totalCopies, tags, archived: false, createdAt, updatedAt }.
    addBook(input) {
      const fields = validateBookInput(input);
      if (books.getByIsbn(fields.isbn)) throw new ConflictError(`isbn ${fields.isbn} already exists`);
      const at = toUtcIso(now());
      return books.create({ ...fields, archived: false, createdAt: at, updatedAt: at });
    },

    getBook: requireBook,

    listBooks: ({ includeArchived = false } = {}) => books.list(book => includeArchived || !book.archived).sort(byCreatedAtThenId),

    updateCopies(id, totalCopies) {
      const book = requireBook(id);
      requirePositiveInt(totalCopies, 'totalCopies');
      if (book.archived) throw new StateError(`book ${id} is archived`);
      if (totalCopies < loansOut(id)) throw new ConflictError(`book ${id} has more copies on loan than ${totalCopies}`);
      return books.update(id, { totalCopies, updatedAt: toUtcIso(now()) });
    },

    archiveBook(id) {
      const book = requireBook(id);
      if (book.archived) throw new StateError(`book ${id} is already archived`);
      if (loansOut(id) > 0) throw new ConflictError(`book ${id} has copies on loan`);
      return books.update(id, { archived: true, updatedAt: toUtcIso(now()) });
    },
  };
}
