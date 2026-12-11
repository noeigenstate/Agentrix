import test from 'node:test';
import assert from 'node:assert/strict';
import { ConflictError, StateError, ValidationError } from '../src/core/errors.js';
import { createReadingListService } from '../src/features/readingLists.js';
import { createListStore } from '../src/store/listStore.js';
import { book, member, setup } from './helpers.js';

const listsOf = env => createReadingListService({ lists: createListStore(env.dataDir), books: env.stores.books, loans: env.stores.loans, now: env.now });

test('slugs come from the title and must be unique; archived books are refused', t => {
  const env = setup(t);
  book(env, 'Dune');
  book(env, 'Old');
  env.catalog.archiveBook('BK-0002');
  const lists = listsOf(env);
  assert.equal(lists.createList({ title: 'Summer Picks!' }).slug, 'summer-picks');
  assert.throws(() => lists.createList({ title: 'Other', slug: 'summer picks' }), ConflictError);
  assert.throws(() => lists.createList({ title: 'Old', bookIds: ['BK-0002'] }), StateError);
  assert.throws(() => lists.addBook('RL-0001', 'BK-0002'), StateError);
});

test('add, remove and reorder books', t => {
  const env = setup(t);
  for (const title of ['A', 'B', 'C']) book(env, title);
  const lists = listsOf(env);
  const { id } = lists.createList({ title: 'Mix', bookIds: ['BK-0001', 'BK-0002'] });
  assert.deepEqual(lists.addBook(id, 'BK-0003').bookIds, ['BK-0001', 'BK-0002', 'BK-0003']);
  assert.deepEqual(lists.reorderBooks(id, ['BK-0003', 'BK-0001', 'BK-0002']).bookIds, ['BK-0003', 'BK-0001', 'BK-0002']);
  assert.throws(() => lists.reorderBooks(id, ['BK-0003']), ValidationError);
  assert.deepEqual(lists.removeBook(id, 'BK-0001').bookIds, ['BK-0003', 'BK-0002']);
});

test('availability follows loans', t => {
  const env = setup(t);
  book(env, 'Dune');
  member(env, 'Ann');
  const lists = listsOf(env);
  lists.createList({ title: 'Mine', bookIds: ['BK-0001'] });
  assert.equal(lists.getListWithAvailability('mine').allAvailable, true);
  const loan = env.circulation.borrowBook({ memberId: 'MB-0001', bookId: 'BK-0001' });
  assert.deepEqual(lists.getListWithAvailability('MINE').items.map(item => item.availableCopies), [0]);
  env.circulation.returnBook(loan.id);
  assert.equal(lists.getListWithAvailability('RL-0001').availableBooks, 1);
});
