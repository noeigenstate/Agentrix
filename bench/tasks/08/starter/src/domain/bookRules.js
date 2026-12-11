import { ValidationError } from '../core/errors.js';
import { normalizeTags, requireNonEmptyString, requirePositiveInt } from '../core/validate.js';

// Drops spaces and hyphens and requires 13 digits; the check digit is not verified here.
export function normalizeIsbn(raw) {
  if (typeof raw !== 'string') throw new ValidationError('isbn must be a string');
  const digits = raw.replace(/[ -]/g, '');
  if (!/^\d{13}$/.test(digits)) throw new ValidationError('isbn must have 13 digits');
  return digits;
}

export function validateBookInput(input) {
  if (input === null || typeof input !== 'object') throw new ValidationError('book must be an object');
  return {
    isbn: normalizeIsbn(input.isbn),
    title: requireNonEmptyString(input.title, 'title', { max: 120 }),
    author: requireNonEmptyString(input.author, 'author', { max: 120 }),
    totalCopies: requirePositiveInt(input.totalCopies, 'totalCopies'),
    tags: normalizeTags(input.tags),
  };
}

// Copies on the shelf: 0 for an archived book, otherwise totalCopies minus this book's active loans among `loans`.
export function countAvailableCopies(book, loans) {
  if (book.archived) return 0;
  const onLoan = loans.filter(loan => loan.bookId === book.id && loan.status === 'active').length;
  return Math.max(0, book.totalCopies - onLoan);
}
