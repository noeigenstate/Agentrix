import { toUtcIso } from '../core/clock.js';
import { ConflictError, ValidationError } from '../core/errors.js';
import { normalizeTags, requireEnum, requireNonEmptyString, requirePositiveInt } from '../core/validate.js';

const CONFLICT_MODES = ['skip', 'merge', 'fail'];

export function isValidIsbn13(raw) {
  if (typeof raw !== 'string') return false;
  const digits = raw.replace(/[ -]/g, '');
  if (!/^\d{13}$/.test(digits)) return false;
  const sum = [...digits.slice(0, 12)].reduce((total, digit, index) => total + Number(digit) * (index % 2 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === Number(digits[12]);
}

function validateRecord(record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) throw new ValidationError('record must be an object');
  if (!isValidIsbn13(record.isbn)) throw new ValidationError(`invalid ISBN-13: ${record.isbn}`);
  return {
    isbn: record.isbn.replace(/[ -]/g, ''),
    title: requireNonEmptyString(record.title, 'title', { max: 120 }),
    author: requireNonEmptyString(record.author, 'author', { max: 120 }),
    totalCopies: requirePositiveInt(record.totalCopies, 'totalCopies'),
    tags: normalizeTags(record.tags),
  };
}

// `isbn` is the normalized ISBN whenever the record's ISBN itself is valid, even if another field is not.
const check = record => {
  const isbn = isValidIsbn13(record?.isbn) ? record.isbn.replace(/[ -]/g, '') : null;
  try { return { isbn, row: validateRecord(record) }; } catch (error) {
    if (error instanceof ValidationError) return { isbn, error: error.message };
    throw error;
  }
};

export function createCatalogImportService({ books, now = () => new Date() }) {
  // onConflict 'fail': every row is checked before anything is written; any problem throws and nothing is written.
  function importStrict(records, dryRun) {
    const errors = [];
    const conflicts = [];
    const seen = new Set();
    const rows = records.map((record, index) => {
      const { row, error } = check(record);
      if (error) errors.push({ index, message: error });
      else if (seen.has(row.isbn) || books.getByIsbn(row.isbn)) conflicts.push({ index, isbn: row.isbn });
      if (row) seen.add(row.isbn);
      return row;
    });
    if (errors.length) throw new ValidationError(`${errors.length} invalid record(s)`, { errors });
    if (conflicts.length) throw new ConflictError(`${conflicts.length} conflicting record(s)`, { conflicts });
    const at = toUtcIso(now());
    const results = rows.map((row, index) => ({
      index, isbn: row.isbn, action: 'created',
      bookId: dryRun ? null : books.create({ ...row, archived: false, createdAt: at, updatedAt: at }).id,
    }));
    return { results, errors: [] };
  }

  // onConflict 'skip' / 'merge': rows are applied in order; a bad row is reported and the rest still go in.
  function importLenient(records, onConflict, dryRun) {
    const at = toUtcIso(now());
    const known = new Map(books.list().map(book => [book.isbn, { ...book }]));
    const changed = new Map();
    const results = [];
    const errors = [];
    records.forEach((record, index) => {
      const { isbn, row, error } = check(record);
      const target = row && known.get(row.isbn);
      const fail = message => {
        errors.push({ index, message });
        results.push({ index, isbn, action: 'failed', bookId: null });
      };
      if (error) return fail(error);
      if (!target) {
        const book = { id: null, ...row, archived: false, createdAt: at, updatedAt: at };
        known.set(row.isbn, book);
        changed.set(row.isbn, book);
        return results.push({ index, isbn: row.isbn, action: 'created', book });
      }
      if (onConflict === 'skip') return results.push({ index, isbn: row.isbn, action: 'skipped', book: target });
      if (target.archived) return fail('cannot merge into archived book');
      target.totalCopies += row.totalCopies;
      target.tags = [...new Set([...target.tags, ...row.tags])];
      target.updatedAt = at;
      changed.set(row.isbn, target);
      results.push({ index, isbn: row.isbn, action: 'merged', book: target });
    });
    if (!dryRun) {
      for (const book of changed.values()) {
        const { id, ...fields } = book;
        if (id) books.update(id, { totalCopies: fields.totalCopies, tags: fields.tags, updatedAt: at });
        else book.id = books.create(fields).id;
      }
    }
    // A book created in this batch has its id only once written, so ids are read after the writes (null on a dry run).
    return { results: results.map(({ book, ...result }) => (book ? { ...result, bookId: book.id } : result)), errors };
  }

  function importRecords(records, { onConflict = 'skip', dryRun = false } = {}) {
    if (!Array.isArray(records)) throw new ValidationError('records must be an array');
    requireEnum(onConflict, 'onConflict', CONFLICT_MODES);
    if (typeof dryRun !== 'boolean') throw new ValidationError('dryRun must be a boolean');
    const { results, errors } = onConflict === 'fail' ? importStrict(records, dryRun) : importLenient(records, onConflict, dryRun);
    const count = action => results.filter(result => result.action === action).length;
    return {
      total: records.length, dryRun,
      created: count('created'), merged: count('merged'), skipped: count('skipped'), failed: count('failed'),
      results, errors,
    };
  }

  return {
    importRecords,

    // One JSON object per line; `\r\n` and blank lines are fine. A bad line stops the import before anything is written.
    importJsonl(text, options = {}) {
      if (typeof text !== 'string') throw new ValidationError('text must be a string');
      const records = [];
      text.split(/\r?\n/).forEach((line, index) => {
        if (!line.trim()) return;
        let record;
        try { record = JSON.parse(line); } catch { throw new ValidationError(`line ${index + 1}: invalid JSON`); }
        if (record === null || typeof record !== 'object' || Array.isArray(record)) {
          throw new ValidationError(`line ${index + 1}: not a JSON object`);
        }
        records.push(record);
      });
      return importRecords(records, options);
    },
  };
}
