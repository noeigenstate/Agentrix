import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConflictError, NotFoundError, StateError, ValidationError } from '../src/core/errors.js';
import { countAvailableCopies, normalizeIsbn } from '../src/domain/bookRules.js';
import { createCatalogService } from '../src/features/catalog.js';
import { createCirculationService } from '../src/features/circulation.js';
import { createMemberService } from '../src/features/members.js';
import { createSearchService } from '../src/features/search.js';
import { createStatsService } from '../src/features/stats.js';
import { createStores } from '../src/store/index.js';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfkeep-catalog-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const clock = { current: new Date('2026-03-01T09:00:00.000Z') };
  const now = () => new Date(clock.current);
  const stores = createStores(dir);
  return {
    clock, stores,
    catalog: createCatalogService({ ...stores, now }),
    members: createMemberService({ members: stores.members, now }),
    circulation: createCirculationService({ ...stores, now }),
    search: createSearchService(stores),
    stats: createStatsService({ ...stores, now }),
  };
}

test('addBook normalizes input and refuses duplicates', t => {
  const { catalog } = setup(t);
  const book = catalog.addBook({ isbn: '978-0-306-40615-7', title: ' Dune ', author: 'Frank Herbert', totalCopies: 2, tags: ['SciFi'] });
  assert.deepEqual(book, {
    id: 'BK-0001', isbn: '9780306406157', title: 'Dune', author: 'Frank Herbert', totalCopies: 2, tags: ['scifi'],
    archived: false, createdAt: '2026-03-01T09:00:00.000Z', updatedAt: '2026-03-01T09:00:00.000Z',
  });
  assert.throws(() => catalog.addBook({ ...book, isbn: '9780306406157' }), ConflictError);
  assert.throws(() => catalog.addBook({ ...book, isbn: '12345' }), ValidationError);
  assert.throws(() => catalog.getBook('BK-0099'), NotFoundError);
  assert.equal(normalizeIsbn('978 0306 406158'), '9780306406158');
});

test('copies on loan block shrinking and archiving', t => {
  const { catalog, members, circulation } = setup(t);
  catalog.addBook({ isbn: '9780306406157', title: 'Dune', author: 'Herbert', totalCopies: 2 });
  members.registerMember({ name: 'Ann', email: 'ann@example.com' });
  const loan = circulation.borrowBook({ memberId: 'MB-0001', bookId: 'BK-0001' });
  assert.throws(() => catalog.updateCopies('BK-0001', 0), ValidationError);
  assert.equal(catalog.updateCopies('BK-0001', 1).totalCopies, 1);
  assert.throws(() => catalog.archiveBook('BK-0001'), ConflictError);
  circulation.returnBook(loan.id);
  const archived = catalog.archiveBook('BK-0001');
  assert.equal(archived.archived, true);
  assert.equal(countAvailableCopies(archived, []), 0);
  assert.throws(() => catalog.archiveBook('BK-0001'), StateError);
  assert.throws(() => catalog.updateCopies('BK-0001', 3), StateError);
  assert.deepEqual(catalog.listBooks(), []);
  assert.equal(catalog.listBooks({ includeArchived: true }).length, 1);
});

test('search filters by text, tag and availability; stats count books, members and loans', t => {
  const { catalog, members, circulation, search, stats, clock } = setup(t);
  catalog.addBook({ isbn: '9780306406157', title: 'Dune', author: 'Herbert', totalCopies: 1, tags: ['scifi'] });
  catalog.addBook({ isbn: '9781861972712', title: 'Emma', author: 'Austen', totalCopies: 1, tags: ['classic'] });
  members.registerMember({ name: 'Ann', email: 'ann@example.com' });
  circulation.borrowBook({ memberId: 'MB-0001', bookId: 'BK-0001' });
  assert.deepEqual(search.searchBooks({ query: 'DUNE' }).map(book => [book.id, book.availableCopies]), [['BK-0001', 0]]);
  assert.deepEqual(search.searchBooks({ tag: 'Classic' }).map(book => book.id), ['BK-0002']);
  assert.deepEqual(search.searchBooks({ availableOnly: true }).map(book => book.id), ['BK-0002']);
  clock.current = new Date('2026-03-20T09:00:00.000Z');
  assert.deepEqual(stats.getBasicStats(), { books: 2, archivedBooks: 0, members: 1, frozenMembers: 0, activeLoans: 1, overdueLoans: 1 });
});
