import { normalizeQuery } from '../core/text.js';
import { countAvailableCopies } from '../domain/bookRules.js';

export function createSearchService({ books, loans }) {
  return {
    // Unarchived books whose title, author or isbn contains `query` (case-insensitive), carrying `tag` and, with
    // availableOnly, a copy on the shelf. Each result is the book plus `availableCopies`, sorted by title then id.
    searchBooks({ query, tag, availableOnly = false } = {}) {
      const needle = normalizeQuery(query);
      const wantedTag = tag === undefined ? undefined : normalizeQuery(tag);
      const activeLoans = loans.listActive();
      return books.list(book => !book.archived)
        .map(book => ({ ...book, availableCopies: countAvailableCopies(book, activeLoans) }))
        .filter(book => [book.title, book.author, book.isbn].some(text => text.toLowerCase().includes(needle))
          && (wantedTag === undefined || book.tags.includes(wantedTag))
          && (!availableOnly || book.availableCopies > 0))
        .sort((a, b) => a.title.localeCompare(b.title, 'en') || (a.id < b.id ? -1 : 1));
    },
  };
}
