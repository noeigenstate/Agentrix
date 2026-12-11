import test from 'node:test';
import assert from 'node:assert/strict';
import { ConflictError, ValidationError } from '../src/core/errors.js';
import { createCatalogImportService, isValidIsbn13 } from '../src/features/catalogImport.js';
import { setup } from './helpers.js';

const record = (isbn, title, totalCopies = 1) => ({ isbn, title, author: 'Someone', totalCopies });

test('isValidIsbn13 checks the check digit', () => {
  assert.equal(isValidIsbn13('978-0-306-40615-7'), true);
  assert.equal(isValidIsbn13('9780000000040'), true);
  assert.equal(isValidIsbn13('9780306406158'), false);
  assert.equal(isValidIsbn13('0306406152'), false);
  assert.equal(isValidIsbn13(9780306406157), false);
});

test('skip creates new books and skips known ones; dryRun writes nothing', t => {
  const env = setup(t);
  const importer = createCatalogImportService({ books: env.stores.books, now: env.now });
  const dry = importer.importRecords([record('9780306406157', 'Dune')], { dryRun: true });
  assert.deepEqual(dry.results, [{ index: 0, isbn: '9780306406157', action: 'created', bookId: null }]);
  assert.equal(env.stores.books.list().length, 0);
  const report = importer.importRecords([record('9780306406157', 'Dune'), record('9780306406157', 'Dune'), record('123', 'Bad')]);
  assert.deepEqual([report.created, report.skipped, report.failed], [1, 1, 1]);
  assert.deepEqual(report.results.map(item => item.bookId), ['BK-0001', 'BK-0001', null]);
});

test('fail mode refuses the whole batch; JSONL reports the bad line', t => {
  const env = setup(t);
  const importer = createCatalogImportService({ books: env.stores.books, now: env.now });
  importer.importRecords([record('9780306406157', 'Dune')]);
  assert.throws(() => importer.importRecords([record('9781861972712', 'Emma'), record('9780306406157', 'Dune')], { onConflict: 'fail' }), ConflictError);
  assert.throws(() => importer.importJsonl('{"isbn":"9781861972712"}\r\n\r\nnot json'), /line 3/);
  assert.throws(() => importer.importRecords([], { onConflict: 'nope' }), ValidationError);
  assert.equal(env.stores.books.list().length, 1);
});
