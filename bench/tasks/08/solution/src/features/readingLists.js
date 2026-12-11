import { toUtcIso } from '../core/clock.js';
import { ConflictError, NotFoundError, StateError, ValidationError } from '../core/errors.js';
import { slugify } from '../core/text.js';
import { normalizeTags, optionalString, requireNonEmptyString } from '../core/validate.js';
import { countAvailableCopies } from '../domain/bookRules.js';

const bySlug = (a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);

export function createReadingListService({ lists, books, loans, now = () => new Date() }) {
  const requireList = id => {
    const list = lists.get(id);
    if (!list) throw new NotFoundError(`reading list ${id} not found`);
    return list;
  };
  const requireShelvedBook = id => {
    const book = books.get(id);
    if (!book) throw new NotFoundError(`book ${id} not found`);
    if (book.archived) throw new StateError(`book ${id} is archived`);
    return book;
  };
  const requireBookIds = bookIds => {
    if (!Array.isArray(bookIds) || bookIds.some(id => typeof id !== 'string')) throw new ValidationError('bookIds must be an array of ids');
    if (new Set(bookIds).size !== bookIds.length) throw new ValidationError('bookIds must not repeat');
    return bookIds;
  };
  const saveBookIds = (id, bookIds) => lists.update(id, { bookIds, updatedAt: toUtcIso(now()) });
  const findList = idOrSlug => {
    if (typeof idOrSlug !== 'string' || !idOrSlug.trim()) throw new ValidationError('list id or slug must be a non-empty string');
    const slug = /[a-z0-9]/i.test(idOrSlug) ? slugify(idOrSlug) : null;
    const list = lists.get(idOrSlug) ?? (slug && lists.getBySlug(slug));
    if (!list) throw new NotFoundError(`reading list ${idOrSlug} not found`);
    return list;
  };

  return {
    createList({ title, slug, description = '', tags = [], bookIds = [] } = {}) {
      const cleanTitle = requireNonEmptyString(title, 'title', { max: 100 });
      const cleanSlug = slugify(slug ?? cleanTitle);
      if (lists.getBySlug(cleanSlug)) throw new ConflictError(`slug ${cleanSlug} is taken`);
      const fields = {
        slug: cleanSlug, title: cleanTitle, description: optionalString(description, 'description', { max: 300 }),
        tags: normalizeTags(tags), bookIds: requireBookIds(bookIds),
      };
      fields.bookIds.forEach(requireShelvedBook);
      const at = toUtcIso(now());
      return lists.create({ ...fields, createdAt: at, updatedAt: at });
    },

    addBook(listId, bookId) {
      const list = requireList(listId);
      requireShelvedBook(bookId);
      if (list.bookIds.includes(bookId)) throw new ConflictError(`book ${bookId} is already in ${listId}`);
      return saveBookIds(listId, [...list.bookIds, bookId]);
    },

    removeBook(listId, bookId) {
      const list = requireList(listId);
      if (!list.bookIds.includes(bookId)) throw new NotFoundError(`book ${bookId} is not in ${listId}`);
      return saveBookIds(listId, list.bookIds.filter(id => id !== bookId));
    },

    // The new order must hold exactly the books already on the list.
    reorderBooks(listId, bookIds) {
      const list = requireList(listId);
      requireBookIds(bookIds);
      if (bookIds.length !== list.bookIds.length || bookIds.some(id => !list.bookIds.includes(id))) {
        throw new ValidationError('bookIds must hold exactly the books on the list');
      }
      return saveBookIds(listId, bookIds);
    },

    getListWithAvailability(idOrSlug) {
      const list = findList(idOrSlug);
      const activeLoans = loans.listActive();
      const items = list.bookIds.map(bookId => {
        const book = books.get(bookId);
        return {
          bookId, isbn: book.isbn, title: book.title, author: book.author, totalCopies: book.totalCopies,
          availableCopies: countAvailableCopies(book, activeLoans), archived: book.archived,
        };
      });
      const availableBooks = items.filter(item => item.availableCopies > 0).length;
      return { ...list, items, totalBooks: items.length, availableBooks, allAvailable: items.length > 0 && availableBooks === items.length };
    },

    listReadingLists({ tag } = {}) {
      const wanted = tag === undefined ? undefined : requireNonEmptyString(tag, 'tag').toLowerCase();
      return lists.list(list => wanted === undefined || list.tags.includes(wanted)).sort(bySlug);
    },

    deleteList(id) {
      requireList(id);
      lists.remove(id);
      return { deleted: true, id };
    },
  };
}
