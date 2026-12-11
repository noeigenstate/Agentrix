import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ConflictError, NotFoundError, StateError, ValidationError } from '../src/core/errors.js';
import { normalizeIsbn } from '../src/domain/bookRules.js';
import { DEFAULT_POLICY } from '../src/domain/policy.js';
import { createCatalogService } from '../src/features/catalog.js';
import { createCirculationService } from '../src/features/circulation.js';
import { createMemberService } from '../src/features/members.js';
import { createStores } from '../src/store/index.js';
import { formatTable } from '../src/cli/format.js';
import { runCli } from '../src/cli/index.js';

// The modules the task adds are loaded inside each test, so a missing one fails only the tests that need it.
const root = fileURLToPath(new URL('..', import.meta.url));
const load = rel => import(pathToFileURL(path.join(root, rel)).href);

const I1 = '9780306406157';
const I2 = '9781861972712';
const I3 = '9780000000019';
const I4 = '9780000000026';
const I5 = '9780000000033';
const lines = (...rows) => rows.map(row => `${row}\n`).join('');
const at = (day, time = '10:00:00') => new Date(`${day}T${time}.000Z`);
const iso = (day, time = '10:00:00') => at(day, time).toISOString();

// One data folder, a settable clock and the existing services on top of it.
function world(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfkeep-08-hidden-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 }));
  const clock = { current: at('2026-03-01') };
  const now = () => new Date(clock.current);
  const stores = createStores(dataDir);
  const w = {
    dataDir, now, stores,
    setDay: (day, time) => { clock.current = at(day, time); },
    catalog: createCatalogService({ ...stores, now }),
    members: createMemberService({ members: stores.members, now }),
    circulation: createCirculationService({ ...stores, now }),
    book: (title, totalCopies = 1, isbn = null) => w.catalog.addBook({
      isbn: isbn ?? `97800000${String(w.stores.books.list().length + 100).padStart(4, '0')}0`, title, author: `${title} Author`, totalCopies,
    }),
    member: (name, extra = {}) => w.members.registerMember({ name, email: `${name.toLowerCase()}@example.com`, ...extra }),
    borrow: (memberId, bookId) => w.circulation.borrowBook({ memberId, bookId }),
    async cli(...argv) {
      const out = { code: null, stdout: '', stderr: '' };
      out.code = await runCli(argv, {
        dataDir, now, stdout: { write: text => { out.stdout += text; } }, stderr: { write: text => { out.stderr += text; } },
      });
      return out;
    },
    async json(...argv) {
      const out = await w.cli('--json', ...argv);
      assert.equal(out.code, 0, `${argv.join(' ')}: ${out.stderr}`);
      return JSON.parse(out.stdout);
    },
  };
  return w;
}

async function noticeBusOf(w) {
  const { createNoticeBus } = await load('src/core/noticeBus.js');
  return createNoticeBus(w.dataDir, { now: w.now });
}

async function importerOf(w) {
  const { createCatalogImportService } = await load('src/features/catalogImport.js');
  return createCatalogImportService({ books: w.stores.books, now: w.now });
}

async function readingListsOf(w) {
  const { createListStore } = await load('src/store/listStore.js');
  const { createReadingListService } = await load('src/features/readingLists.js');
  return createReadingListService({ lists: createListStore(w.dataDir), books: w.stores.books, loans: w.stores.loans, now: w.now });
}

async function holdsOf(w, policy = DEFAULT_POLICY) {
  const noticeBus = await noticeBusOf(w);
  const { createHoldStore } = await load('src/store/holdStore.js');
  const { createHoldService } = await load('src/features/holds.js');
  return {
    noticeBus,
    holds: createHoldService({ ...w.stores, holds: createHoldStore(w.dataDir), circulation: w.circulation, noticeBus, policy, now: w.now }),
  };
}

async function finesOf(w) {
  const noticeBus = await noticeBusOf(w);
  const { createFineStore } = await load('src/store/fineStore.js');
  const { createFineService } = await load('src/features/fines.js');
  return { noticeBus, fines: createFineService({ ...w.stores, fines: createFineStore(w.dataDir), noticeBus, now: w.now }) };
}

async function reportsOf(w) {
  const noticeBus = await noticeBusOf(w);
  const { createHoldStore } = await load('src/store/holdStore.js');
  const { createFineStore } = await load('src/store/fineStore.js');
  const { createReportService } = await load('src/features/reports.js');
  return createReportService({ ...w.stores, holds: createHoldStore(w.dataDir), fines: createFineStore(w.dataDir), noticeBus, now: w.now });
}

const row = (isbn, title, totalCopies = 1, tags = []) => ({ isbn, title, author: `${title} Author`, totalCopies, tags });
const notice = (type, memberId, message = 'hello', payload) => ({ type, memberId, message, ...(payload ? { payload } : {}) });

// ---------------------------------------------------------------- notice bus

test('notice bus: publish validates, trims and hands out copies', async t => {
  const w = world(t);
  const bus = await noticeBusOf(w);
  for (const type of ['', 'hold', 'hold.', '.ready', 'hold..ready', 'Hold.ready', 'hold.9x', 'hold ready', '9hold.ready', 42]) {
    assert.throws(() => bus.publish(notice(type, 'MB-0001')), ValidationError, String(type));
  }
  for (const memberId of ['', '   ', 'M'.repeat(33), 7]) assert.throws(() => bus.publish(notice('hold.ready', memberId)), ValidationError);
  for (const message of ['', '  ', 'x'.repeat(301)]) assert.throws(() => bus.publish(notice('hold.ready', 'MB-0001', message)), ValidationError);
  for (const payload of [null, [], 'text', 42]) {
    assert.throws(() => bus.publish({ type: 'hold.ready', memberId: 'MB-0001', message: 'hi', payload }), ValidationError);
  }
  assert.deepEqual(bus.list(), []);
  const payload = { a: { b: 1 } };
  const published = bus.publish({ type: '  hold.ready_now ', memberId: ' MB-0001 ', message: ' Your book ', payload });
  assert.deepEqual(published, {
    id: 'NT-0001', type: 'hold.ready_now', memberId: 'MB-0001', message: 'Your book', payload: { a: { b: 1 } },
    createdAt: iso('2026-03-01'), readAt: null,
  });
  payload.a.b = 2;
  published.payload.a.b = 3;
  assert.deepEqual(bus.list()[0].payload, { a: { b: 1 } });
  assert.deepEqual(bus.publish(notice('fine.paid', 'MB-0002', 'x'.repeat(300))).payload, {});
  assert.equal(bus.publish(notice('member.frozen', 'M'.repeat(32))).id, 'NT-0003');
});

test('notice bus: persisted numbering, exact filters and createdAt/id order', async t => {
  const w = world(t);
  const first = await noticeBusOf(w);
  w.setDay('2026-03-02');
  first.publish(notice('hold.ready', 'MB-0001'));
  w.setDay('2026-03-01');
  first.publish(notice('fine.assessed', 'MB-0002'));
  const second = await noticeBusOf(w);
  assert.equal(second.publish(notice('fine.assessed', 'MB-0001')).id, 'NT-0003');
  assert.ok(fs.existsSync(path.join(w.dataDir, 'notices.json')));
  const ids = list => list.map(item => item.id);
  assert.deepEqual(ids(second.list()), ['NT-0002', 'NT-0003', 'NT-0001']);
  assert.deepEqual(ids(first.list({ memberId: 'MB-0001' })), ['NT-0003', 'NT-0001']);
  assert.deepEqual(ids(first.list({ type: 'fine.assessed' })), ['NT-0002', 'NT-0003']);
  assert.deepEqual(ids(first.list({ memberId: 'MB-0001', type: 'hold.ready' })), ['NT-0001']);
  assert.deepEqual(ids(first.list({ memberId: 'MB-000' })), []);
  assert.deepEqual(ids(first.list({ type: 'fine' })), []);
  second.markRead('NT-0003');
  assert.deepEqual(ids(first.list({ unreadOnly: true })), ['NT-0002', 'NT-0001']);
  assert.deepEqual(ids(first.list({ memberId: 'MB-0001', unreadOnly: true })), ['NT-0001']);
});

test('notice bus: markRead keeps the first readAt, markAllRead and unread counts', async t => {
  const w = world(t);
  const bus = await noticeBusOf(w);
  for (const memberId of ['MB-0001', 'MB-0002', 'MB-0001', 'MB-0001']) bus.publish(notice('hold.ready', memberId));
  assert.equal(bus.getUnreadCount('MB-0001'), 3);
  w.setDay('2026-03-02');
  assert.equal(bus.markRead('NT-0001').readAt, iso('2026-03-02'));
  w.setDay('2026-03-03');
  assert.equal(bus.markRead('NT-0001').readAt, iso('2026-03-02'));
  assert.equal(bus.list()[0].readAt, iso('2026-03-02'));
  assert.throws(() => bus.markRead('NT-0404'), NotFoundError);
  assert.deepEqual(bus.markAllRead('MB-0001'), { memberId: 'MB-0001', markedCount: 2 });
  assert.deepEqual(bus.markAllRead('MB-0001'), { memberId: 'MB-0001', markedCount: 0 });
  assert.deepEqual(bus.list({ memberId: 'MB-0001' }).map(item => item.readAt), [iso('2026-03-02'), iso('2026-03-03'), iso('2026-03-03')]);
  assert.equal(bus.getUnreadCount('MB-0001'), 0);
  assert.equal(bus.getUnreadCount('MB-0002'), 1);
  assert.equal(bus.getUnreadCount('MB-0404'), 0);
  assert.throws(() => bus.markAllRead(''), ValidationError);
  assert.throws(() => bus.markAllRead(5), ValidationError);
  assert.equal(Number.isInteger(bus.getUnreadCount('MB-0002')), true);
});

test('notice bus: subscribers run in order after the write, a throwing one is skipped, unsubscribe is idempotent', async t => {
  const w = world(t);
  const bus = await noticeBusOf(w);
  const calls = [];
  const stopA = bus.subscribe(item => {
    calls.push(['a', item.id, bus.list().length]);
    item.payload.x = 'changed';
  });
  bus.subscribe(() => {
    calls.push(['b']);
    throw new Error('boom');
  });
  bus.subscribe(item => calls.push(['c', item.id, item.payload.x]));
  const published = bus.publish(notice('hold.ready', 'MB-0001', 'hi', { x: 1 }));
  assert.deepEqual(calls, [['a', 'NT-0001', 1], ['b'], ['c', 'NT-0001', 1]]);
  assert.equal(published.payload.x, 1);
  assert.deepEqual(bus.list()[0].payload, { x: 1 });
  assert.throws(() => bus.publish(notice('Bad', 'MB-0001')), ValidationError);
  assert.equal(calls.length, 3);
  stopA();
  stopA();
  bus.publish(notice('hold.ready', 'MB-0001'));
  assert.deepEqual(calls.slice(3), [['b'], ['c', 'NT-0002', undefined]]);
  for (const bad of ['fn', null, {}]) assert.throws(() => bus.subscribe(bad), ValidationError);
});

// ---------------------------------------------------------------- part 1: catalog import

test('import: isValidIsbn13 strips spaces and hyphens and checks the digit', async t => {
  const { isValidIsbn13 } = await load('src/features/catalogImport.js');
  for (const good of ['978-0-306-40615-7', I1, ' 978 0306 40615 7 ', '9780000000040', '978-0-00-000004-0', I2]) {
    assert.equal(isValidIsbn13(good), true, good);
  }
  for (const bad of ['9780306406158', '9780306406517', '9780360406157', '0306406152', '97803064061570', '978030640615', '978-0-306-40615-X',
    '', 9780306406157, null, undefined, ['9780306406157']]) {
    assert.equal(isValidIsbn13(bad), false, String(bad));
  }
  assert.equal(normalizeIsbn('9780306406158'), '9780306406158');
  assert.equal(world(t).catalog.addBook(row('9780306406158', 'Old rules')).isbn, '9780306406158');
});

test('import: merge adds copies and tags to existing books and to earlier rows of the batch; skip leaves them', async t => {
  const w = world(t);
  w.catalog.addBook({ ...row(I1, 'Dune', 1, ['scifi', 'classic']), author: 'Herbert' });
  w.setDay('2026-03-02');
  const importer = await importerOf(w);
  const report = importer.importRecords([
    { ...row('978-0-306-40615-7', 'Other Title', 2, ['Space', 'SciFi']), author: 'Someone' },
    row(I2, 'Emma', 1, ['classic']),
    row(I2, 'Emma Again', 3, ['romance', 'CLASSIC']),
  ], { onConflict: 'merge' });
  assert.deepEqual(report, {
    total: 3, dryRun: false, created: 1, merged: 2, skipped: 0, failed: 0,
    results: [
      { index: 0, isbn: I1, action: 'merged', bookId: 'BK-0001' },
      { index: 1, isbn: I2, action: 'created', bookId: 'BK-0002' },
      { index: 2, isbn: I2, action: 'merged', bookId: 'BK-0002' },
    ],
    errors: [],
  });
  const dune = w.catalog.getBook('BK-0001');
  assert.deepEqual([dune.title, dune.author, dune.totalCopies, dune.tags, dune.updatedAt], ['Dune', 'Herbert', 3, ['scifi', 'classic', 'space'], iso('2026-03-02')]);
  const emma = w.catalog.getBook('BK-0002');
  assert.deepEqual(emma, {
    id: 'BK-0002', isbn: I2, title: 'Emma', author: 'Emma Author', totalCopies: 4, tags: ['classic', 'romance'], archived: false,
    createdAt: iso('2026-03-02'), updatedAt: iso('2026-03-02'),
  });
  const skipped = importer.importRecords([row(I1, 'Dune', 5), row(I3, 'New', 1), row(I3, 'New', 2)]);
  assert.deepEqual(skipped.results.map(item => [item.action, item.bookId]), [['skipped', 'BK-0001'], ['created', 'BK-0003'], ['skipped', 'BK-0003']]);
  assert.equal(w.catalog.getBook('BK-0001').totalCopies, 3);
  assert.equal(w.catalog.getBook('BK-0003').totalCopies, 1);
});

test('import: merging into an archived book fails only that row and leaves the book alone', async t => {
  const w = world(t);
  w.catalog.addBook(row(I1, 'Gone', 1));
  w.catalog.addBook(row(I2, 'Kept', 1));
  const archived = w.catalog.archiveBook('BK-0001');
  w.setDay('2026-03-05');
  const report = (await importerOf(w)).importRecords([
    row(I1, 'Gone', 2), row(I2, 'Kept', 1), row('9780306406158', 'Bad isbn', 1), row(I3, 'Fresh', 2), row(I4, '', 1),
  ], { onConflict: 'merge' });
  assert.deepEqual([report.total, report.created, report.merged, report.skipped, report.failed], [5, 1, 1, 0, 3]);
  assert.deepEqual(report.results, [
    { index: 0, isbn: I1, action: 'failed', bookId: null },
    { index: 1, isbn: I2, action: 'merged', bookId: 'BK-0002' },
    { index: 2, isbn: null, action: 'failed', bookId: null },
    { index: 3, isbn: I3, action: 'created', bookId: 'BK-0003' },
    { index: 4, isbn: I4, action: 'failed', bookId: null },
  ]);
  assert.deepEqual(report.errors.map(error => error.index), [0, 2, 4]);
  assert.equal(report.errors[0].message, 'cannot merge into archived book');
  assert.ok(report.errors.every(error => typeof error.message === 'string' && error.message.length > 0));
  assert.deepEqual(w.catalog.getBook('BK-0001'), archived);
  assert.equal(w.catalog.getBook('BK-0002').totalCopies, 2);
  assert.equal(w.stores.books.list().length, 3);
});

test('import: onConflict fail checks every row first and writes nothing on any problem; dryRun writes nothing', async t => {
  const w = world(t);
  w.catalog.addBook(row(I1, 'Dune'));
  const importer = await importerOf(w);
  const thrown = (fn, type) => {
    try { fn(); } catch (error) { assert.ok(error instanceof type, `${error}`); return error; }
    assert.fail('expected a throw');
  };
  const invalid = thrown(() => importer.importRecords([row(I2, 'Ok'), row(I3, ''), row('123', 'Short'), row(I1, 'Conflict')], { onConflict: 'fail' }), ValidationError);
  assert.deepEqual(invalid.details.errors.map(error => error.index), [1, 2]);
  const conflict = thrown(() => importer.importRecords([row(I2, 'Ok'), row(I1, 'Dune'), row(I2, 'Ok again')], { onConflict: 'fail' }), ConflictError);
  assert.deepEqual(conflict.details.conflicts, [{ index: 1, isbn: I1 }, { index: 2, isbn: I2 }]);
  assert.equal(w.stores.books.list().length, 1);
  const dry = importer.importRecords([row(I2, 'Two'), row(I3, 'Three')], { onConflict: 'fail', dryRun: true });
  assert.deepEqual(dry, {
    total: 2, dryRun: true, created: 2, merged: 0, skipped: 0, failed: 0,
    results: [{ index: 0, isbn: I2, action: 'created', bookId: null }, { index: 1, isbn: I3, action: 'created', bookId: null }], errors: [],
  });
  assert.equal(importer.importRecords([row(I1, 'Dune', 4)], { onConflict: 'merge', dryRun: true }).merged, 1);
  assert.equal(w.stores.books.list().length, 1);
  assert.equal(w.catalog.getBook('BK-0001').totalCopies, 1);
  assert.deepEqual(importer.importRecords([row(I2, 'Two'), row(I3, 'Three')], { onConflict: 'fail' }).results.map(item => item.bookId), ['BK-0002', 'BK-0003']);
  assert.throws(() => importer.importRecords('nope'), ValidationError);
  assert.throws(() => importer.importRecords([], { onConflict: 'replace' }), ValidationError);
  assert.throws(() => importer.importRecords([], { dryRun: 'yes' }), ValidationError);
  assert.deepEqual(importer.importRecords([]), { total: 0, dryRun: false, created: 0, merged: 0, skipped: 0, failed: 0, results: [], errors: [] });
});

test('import: JSONL accepts CRLF and blank lines; a bad line names its line number and writes nothing', async t => {
  const w = world(t);
  const importer = await importerOf(w);
  const jsonl = rows => rows.map(item => (typeof item === 'string' ? item : JSON.stringify(item)));
  const report = importer.importJsonl(`${jsonl([row(I1, 'Dune'), '', '   ', row(I2, 'Emma', 2)]).join('\r\n')}\r\n`);
  assert.deepEqual(report.results.map(item => [item.index, item.action, item.bookId]), [[0, 'created', 'BK-0001'], [1, 'created', 'BK-0002']]);
  assert.equal(importer.importJsonl(jsonl([row(I1, 'Dune')]).join('\n'), { onConflict: 'skip' }).skipped, 1);
  assert.throws(() => importer.importJsonl(jsonl([row(I3, 'Three'), '', '[1,2]']).join('\n')), error => error instanceof ValidationError && /line 3/.test(error.message));
  assert.throws(() => importer.importJsonl(jsonl([row(I3, 'Three'), '{"isbn": ']).join('\r\n')), error => error instanceof ValidationError && /line 2/.test(error.message));
  assert.throws(() => importer.importJsonl(jsonl(['', 'null']).join('\n')), error => error instanceof ValidationError && /line 2/.test(error.message));
  assert.throws(() => importer.importJsonl(42), ValidationError);
  assert.equal(w.stores.books.list().length, 2);
});

// ---------------------------------------------------------------- part 2: reading lists

test('reading lists: slugs are unique, book ids are checked and failed calls write nothing', async t => {
  const w = world(t);
  w.book('Dune');
  w.book('Emma');
  w.book('Old');
  w.catalog.archiveBook('BK-0003');
  const lists = await readingListsOf(w);
  assert.deepEqual(lists.createList({ title: '  Sci-Fi & Space!! ', tags: ['SciFi'] }), {
    id: 'RL-0001', slug: 'sci-fi-space', title: 'Sci-Fi & Space!!', description: '', tags: ['scifi'], bookIds: [],
    createdAt: iso('2026-03-01'), updatedAt: iso('2026-03-01'),
  });
  assert.throws(() => lists.createList({ title: 'Other', slug: 'SCI FI  space' }), ConflictError);
  assert.throws(() => lists.createList({ title: 'Sci Fi Space' }), ConflictError);
  assert.throws(() => lists.createList({ title: 'Dup', bookIds: ['BK-0001', 'BK-0001'] }), ValidationError);
  assert.throws(() => lists.createList({ title: 'Missing', bookIds: ['BK-0404'] }), NotFoundError);
  assert.throws(() => lists.createList({ title: 'Archived', bookIds: ['BK-0001', 'BK-0003'] }), StateError);
  assert.throws(() => lists.createList({ title: 'x'.repeat(101) }), ValidationError);
  assert.throws(() => lists.createList({ title: 'Long', description: 'd'.repeat(301) }), ValidationError);
  assert.throws(() => lists.createList({ title: '!!!' }), ValidationError);
  assert.deepEqual(lists.listReadingLists().map(list => list.id), ['RL-0001']);
  assert.deepEqual(lists.createList({ title: 'Picks', slug: 'My Picks', bookIds: ['BK-0002', 'BK-0001'] }).bookIds, ['BK-0002', 'BK-0001']);
  assert.throws(() => lists.addBook('RL-0001', 'BK-0003'), StateError);
  assert.throws(() => lists.addBook('RL-0001', 'BK-0404'), NotFoundError);
  assert.throws(() => lists.addBook('RL-0404', 'BK-0001'), NotFoundError);
  w.setDay('2026-03-02');
  const added = lists.addBook('RL-0001', 'BK-0002');
  assert.deepEqual([added.bookIds, added.updatedAt], [['BK-0002'], iso('2026-03-02')]);
  assert.deepEqual(lists.addBook('RL-0001', 'BK-0001').bookIds, ['BK-0002', 'BK-0001']);
  assert.throws(() => lists.addBook('RL-0001', 'BK-0001'), ConflictError);
  assert.equal(lists.getListWithAvailability('my-picks').id, 'RL-0002');
});

test('reading lists: reorder needs exactly the same books; removeBook keeps the order', async t => {
  const w = world(t);
  for (const title of ['A', 'B', 'C', 'D']) w.book(title);
  const lists = await readingListsOf(w);
  const { id } = lists.createList({ title: 'Order', bookIds: ['BK-0001', 'BK-0002', 'BK-0003'] });
  w.setDay('2026-03-03');
  const reordered = lists.reorderBooks(id, ['BK-0003', 'BK-0001', 'BK-0002']);
  assert.deepEqual([reordered.bookIds, reordered.updatedAt], [['BK-0003', 'BK-0001', 'BK-0002'], iso('2026-03-03')]);
  for (const bad of [['BK-0003', 'BK-0001'], ['BK-0003', 'BK-0001', 'BK-0002', 'BK-0004'], ['BK-0003', 'BK-0003', 'BK-0001'],
    ['BK-0003', 'BK-0001', 'BK-0404'], 'BK-0001']) {
    assert.throws(() => lists.reorderBooks(id, bad), ValidationError, JSON.stringify(bad));
  }
  assert.throws(() => lists.reorderBooks('RL-0404', []), NotFoundError);
  assert.deepEqual(lists.getListWithAvailability(id).bookIds, ['BK-0003', 'BK-0001', 'BK-0002']);
  assert.deepEqual(lists.removeBook(id, 'BK-0001').bookIds, ['BK-0003', 'BK-0002']);
  assert.throws(() => lists.removeBook(id, 'BK-0001'), NotFoundError);
  assert.throws(() => lists.removeBook('RL-0404', 'BK-0002'), NotFoundError);
  assert.deepEqual(lists.reorderBooks(id, ['BK-0002', 'BK-0003']).bookIds, ['BK-0002', 'BK-0003']);
});

test('reading lists: lookup by id then slug, an empty list is not all available, archived books show 0', async t => {
  const w = world(t);
  w.book('Dune', 2);
  const lists = await readingListsOf(w);
  lists.createList({ title: 'Weekend Reads' });
  lists.createList({ title: 'Shadow', slug: 'rl-0001' });
  const empty = lists.getListWithAvailability('RL-0001');
  assert.deepEqual([empty.slug, empty.items, empty.totalBooks, empty.availableBooks, empty.allAvailable], ['weekend-reads', [], 0, 0, false]);
  assert.equal(lists.getListWithAvailability('  WEEKEND reads ').id, 'RL-0001');
  assert.equal(lists.getListWithAvailability('rl-0001').id, 'RL-0002');
  assert.throws(() => lists.getListWithAvailability('RL-0404'), NotFoundError);
  assert.throws(() => lists.getListWithAvailability('no such list'), NotFoundError);
  lists.addBook('RL-0001', 'BK-0001');
  const full = lists.getListWithAvailability('weekend-reads');
  assert.deepEqual(full.items, [{ bookId: 'BK-0001', isbn: w.catalog.getBook('BK-0001').isbn, title: 'Dune', author: 'Dune Author', totalCopies: 2, availableCopies: 2, archived: false }]);
  assert.deepEqual([full.totalBooks, full.availableBooks, full.allAvailable, full.title, full.bookIds], [1, 1, true, 'Weekend Reads', ['BK-0001']]);
  w.catalog.archiveBook('BK-0001');
  const archived = lists.getListWithAvailability('RL-0001');
  assert.deepEqual([archived.items[0].availableCopies, archived.items[0].archived, archived.availableBooks, archived.allAvailable], [0, true, 0, false]);
});

test('reading lists: availability follows loans and returns; tag filter ignores case and sorts by slug', async t => {
  const w = world(t);
  w.book('Dune', 1);
  w.book('Emma', 2);
  w.member('Ann');
  w.member('Bob');
  const lists = await readingListsOf(w);
  lists.createList({ title: 'Zeta', tags: ['scifi'], bookIds: ['BK-0001', 'BK-0002'] });
  lists.createList({ title: 'Alpha', tags: ['SCIFI', 'x'] });
  lists.createList({ title: 'Mid', tags: ['other'] });
  const view = () => {
    const list = lists.getListWithAvailability('zeta');
    return [list.items.map(item => item.availableCopies), list.availableBooks, list.allAvailable];
  };
  assert.deepEqual(view(), [[1, 2], 2, true]);
  const loan = w.borrow('MB-0001', 'BK-0001');
  assert.deepEqual(view(), [[0, 2], 1, false]);
  w.borrow('MB-0002', 'BK-0002');
  assert.deepEqual(view(), [[0, 1], 1, false]);
  w.circulation.returnBook(loan.id);
  assert.deepEqual(view(), [[1, 1], 2, true]);
  assert.deepEqual(lists.listReadingLists({ tag: 'SciFi' }).map(list => list.slug), ['alpha', 'zeta']);
  assert.deepEqual(lists.listReadingLists({ tag: 'none' }), []);
  assert.deepEqual(lists.listReadingLists().map(list => list.slug), ['alpha', 'mid', 'zeta']);
  assert.throws(() => lists.listReadingLists({ tag: '' }), ValidationError);
});

test('reading lists: deleteList removes for good and a second delete is NotFoundError', async t => {
  const w = world(t);
  const lists = await readingListsOf(w);
  const { id } = lists.createList({ title: 'Temp' });
  assert.deepEqual(lists.deleteList(id), { deleted: true, id });
  assert.throws(() => lists.getListWithAvailability(id), NotFoundError);
  assert.throws(() => lists.getListWithAvailability('temp'), NotFoundError);
  assert.throws(() => lists.deleteList(id), NotFoundError);
  assert.deepEqual((await readingListsOf(w)).listReadingLists(), []);
  assert.equal(lists.createList({ title: 'Temp' }).id, 'RL-0002');
});

// ---------------------------------------------------------------- part 3: holds

test('holds: placeHold refuses a free copy, inactive members, the hold limit, a borrowed book and a second hold', async t => {
  const w = world(t);
  w.book('Dune', 1);
  w.book('Emma', 1);
  w.book('Old', 1);
  w.book('Ivy', 1);
  w.catalog.archiveBook('BK-0003');
  for (const name of ['Ann', 'Bob', 'Cid', 'Dee']) w.member(name);
  const { holds } = await holdsOf(w, { ...DEFAULT_POLICY, maxActiveHoldsPerMember: 2 });
  assert.throws(() => holds.placeHold({ memberId: 'MB-0002', bookId: 'BK-0001' }), StateError);
  for (const bookId of ['BK-0001', 'BK-0002', 'BK-0004']) w.borrow('MB-0001', bookId);
  assert.throws(() => holds.placeHold({ memberId: 'MB-0001', bookId: 'BK-0001' }), ConflictError);
  assert.deepEqual(holds.placeHold({ memberId: 'MB-0002', bookId: 'BK-0001' }), {
    id: 'HD-0001', bookId: 'BK-0001', memberId: 'MB-0002', status: 'waiting', createdAt: iso('2026-03-01'), readyAt: null,
    expiresAt: null, fulfilledAt: null, cancelledAt: null, loanId: null, position: 1,
  });
  assert.throws(() => holds.placeHold({ memberId: 'MB-0002', bookId: 'BK-0001' }), ConflictError);
  assert.equal(holds.placeHold({ memberId: 'MB-0002', bookId: 'BK-0002' }).position, 1);
  assert.throws(() => holds.placeHold({ memberId: 'MB-0002', bookId: 'BK-0004' }), StateError);
  w.members.setStatus('MB-0003', 'frozen');
  assert.throws(() => holds.placeHold({ memberId: 'MB-0003', bookId: 'BK-0001' }), StateError);
  assert.throws(() => holds.placeHold({ memberId: 'MB-0004', bookId: 'BK-0003' }), StateError);
  assert.throws(() => holds.placeHold({ memberId: 'MB-0404', bookId: 'BK-0001' }), NotFoundError);
  assert.throws(() => holds.placeHold({ memberId: 'MB-0004', bookId: 'BK-0404' }), NotFoundError);
  assert.equal(holds.placeHold({ memberId: 'MB-0004', bookId: 'BK-0001' }).position, 2);
  assert.equal(holds.listHolds().length, 3);
});

test('holds: strict FIFO positions; cancelling a ready hold promotes the next and publishes both notices', async t => {
  const w = world(t);
  w.book('Dune', 1);
  for (const name of ['Ann', 'Bob', 'Cid', 'Dee']) w.member(name);
  const { holds, noticeBus } = await holdsOf(w);
  const loan = w.borrow('MB-0001', 'BK-0001');
  holds.placeHold({ memberId: 'MB-0002', bookId: 'BK-0001' });
  w.setDay('2026-03-01', '11:00:00');
  holds.placeHold({ memberId: 'MB-0003', bookId: 'BK-0001' });
  holds.placeHold({ memberId: 'MB-0004', bookId: 'BK-0001' });
  const positions = () => holds.listHolds({ bookId: 'BK-0001' }).map(hold => [hold.id, hold.status, hold.position]);
  assert.deepEqual(positions(), [['HD-0001', 'waiting', 1], ['HD-0002', 'waiting', 2], ['HD-0003', 'waiting', 3]]);
  const cancelled = holds.cancelHold('HD-0002');
  assert.deepEqual([cancelled.hold.status, cancelled.hold.cancelledAt, cancelled.promotedHold], ['cancelled', iso('2026-03-01', '11:00:00'), null]);
  assert.deepEqual(positions(), [['HD-0001', 'waiting', 1], ['HD-0002', 'cancelled', null], ['HD-0003', 'waiting', 2]]);
  w.circulation.returnBook(loan.id);
  const ready = holds.fulfillNextHold('BK-0001');
  assert.deepEqual([ready.id, ready.status, ready.readyAt, ready.expiresAt], ['HD-0001', 'ready', iso('2026-03-01', '11:00:00'), '2026-03-04']);
  assert.deepEqual(positions(), [['HD-0001', 'ready', null], ['HD-0002', 'cancelled', null], ['HD-0003', 'waiting', 1]]);
  w.setDay('2026-03-02');
  const second = holds.cancelHold('HD-0001');
  assert.equal(second.hold.status, 'cancelled');
  assert.deepEqual([second.promotedHold.id, second.promotedHold.status, second.promotedHold.expiresAt], ['HD-0003', 'ready', '2026-03-05']);
  const readyNotices = noticeBus.list({ type: 'hold.ready' });
  assert.deepEqual(readyNotices.map(item => item.memberId), ['MB-0002', 'MB-0004']);
  assert.equal(readyNotices[0].message, 'Hold HD-0001 for "Dune" is ready for pickup until 2026-03-04');
  assert.deepEqual(readyNotices[1].payload, { holdId: 'HD-0003', bookId: 'BK-0001', expiresAt: '2026-03-05' });
  assert.deepEqual(noticeBus.list({ type: 'hold.cancelled' }).map(item => [item.memberId, item.payload]),
    [['MB-0003', { holdId: 'HD-0002', bookId: 'BK-0001' }], ['MB-0002', { holdId: 'HD-0001', bookId: 'BK-0001' }]]);
  assert.throws(() => holds.cancelHold('HD-0002'), StateError);
  assert.throws(() => holds.cancelHold('HD-0404'), NotFoundError);
  assert.throws(() => holds.listHolds({ status: 'bogus' }), ValidationError);
  assert.deepEqual(holds.listHolds({ memberId: 'MB-0004', status: 'ready' }).map(hold => hold.id), ['HD-0003']);
});

test('holds: a ready hold lives through its expiresAt day and expires the day after, promoting the next', async t => {
  const w = world(t);
  w.book('Dune', 1);
  w.book('Emma', 1);
  for (const name of ['Ann', 'Bob', 'Cid']) w.member(name);
  const { holds, noticeBus } = await holdsOf(w);
  const loans = [w.borrow('MB-0001', 'BK-0001'), w.borrow('MB-0001', 'BK-0002')];
  holds.placeHold({ memberId: 'MB-0002', bookId: 'BK-0002' });
  holds.placeHold({ memberId: 'MB-0002', bookId: 'BK-0001' });
  holds.placeHold({ memberId: 'MB-0003', bookId: 'BK-0001' });
  for (const loan of loans) w.circulation.returnBook(loan.id);
  assert.equal(holds.fulfillNextHold('BK-0002').id, 'HD-0001');
  assert.equal(holds.fulfillNextHold('BK-0001').id, 'HD-0002');
  w.setDay('2026-03-04', '23:59:59');
  assert.deepEqual(holds.expireStaleHolds(), { expiredIds: [], promotedIds: [] });
  w.setDay('2026-03-05', '00:00:00');
  assert.deepEqual(holds.expireStaleHolds(), { expiredIds: ['HD-0002', 'HD-0001'], promotedIds: ['HD-0003'] });
  assert.deepEqual(holds.listHolds().map(hold => [hold.id, hold.status, hold.expiresAt]),
    [['HD-0001', 'expired', '2026-03-04'], ['HD-0002', 'expired', '2026-03-04'], ['HD-0003', 'ready', '2026-03-08']]);
  assert.deepEqual(noticeBus.list({ memberId: 'MB-0002' }).map(item => item.type), ['hold.ready', 'hold.ready', 'hold.expired', 'hold.expired']);
  const expired = noticeBus.list({ type: 'hold.expired' });
  assert.deepEqual(expired.map(item => [item.message, item.payload]),
    [['Hold HD-0002 expired', { holdId: 'HD-0002', bookId: 'BK-0001' }], ['Hold HD-0001 expired', { holdId: 'HD-0001', bookId: 'BK-0002' }]]);
  assert.deepEqual(noticeBus.list({ memberId: 'MB-0003' }).map(item => item.type), ['hold.ready']);
  assert.deepEqual(holds.expireStaleHolds(), { expiredIds: [], promotedIds: [] });
});

test('holds: claimHold refuses an expired ready hold and a frozen member, keeping the hold ready', async t => {
  const w = world(t);
  w.book('Dune', 1);
  for (const name of ['Ann', 'Bob', 'Cid']) w.member(name);
  const { holds } = await holdsOf(w);
  const loan = w.borrow('MB-0001', 'BK-0001');
  holds.placeHold({ memberId: 'MB-0002', bookId: 'BK-0001' });
  holds.placeHold({ memberId: 'MB-0003', bookId: 'BK-0001' });
  w.circulation.returnBook(loan.id);
  holds.fulfillNextHold('BK-0001');
  const status = id => holds.listHolds().find(hold => hold.id === id).status;
  assert.throws(() => holds.claimHold('HD-0404'), NotFoundError);
  assert.throws(() => holds.claimHold('HD-0002'), StateError);
  w.members.setStatus('MB-0002', 'frozen');
  assert.throws(() => holds.claimHold('HD-0001'), StateError);
  assert.equal(status('HD-0001'), 'ready');
  w.members.setStatus('MB-0002', 'active');
  w.setDay('2026-03-05');
  assert.throws(() => holds.claimHold('HD-0001'), StateError);
  assert.equal(status('HD-0001'), 'ready');
  assert.equal(w.circulation.listLoans().length, 1);
  w.setDay('2026-03-04', '18:00:00');
  const claimed = holds.claimHold('HD-0001');
  assert.deepEqual([claimed.hold.status, claimed.hold.fulfilledAt, claimed.hold.loanId], ['fulfilled', iso('2026-03-04', '18:00:00'), 'LN-0002']);
  assert.deepEqual([claimed.loan.id, claimed.loan.memberId, claimed.loan.bookId, claimed.loan.status, claimed.loan.dueDate],
    ['LN-0002', 'MB-0002', 'BK-0001', 'active', '2026-03-18']);
  assert.throws(() => holds.claimHold('HD-0001'), StateError);
  assert.equal(status('HD-0002'), 'waiting');
});

test('holds: ready holds take copies out of the free count', async t => {
  const w = world(t);
  w.book('Dune', 2);
  for (const name of ['Ann', 'Bob', 'Cid', 'Dee', 'Eve']) w.member(name);
  const { holds, noticeBus } = await holdsOf(w);
  const first = w.borrow('MB-0001', 'BK-0001');
  const second = w.borrow('MB-0002', 'BK-0001');
  holds.placeHold({ memberId: 'MB-0003', bookId: 'BK-0001' });
  holds.placeHold({ memberId: 'MB-0004', bookId: 'BK-0001' });
  w.circulation.returnBook(first.id);
  assert.equal(holds.fulfillNextHold('BK-0001').id, 'HD-0001');
  assert.equal(holds.fulfillNextHold('BK-0001'), null);
  assert.equal(holds.placeHold({ memberId: 'MB-0005', bookId: 'BK-0001' }).position, 2);
  w.circulation.returnBook(second.id);
  assert.equal(holds.fulfillNextHold('BK-0001').id, 'HD-0002');
  assert.equal(holds.fulfillNextHold('BK-0001'), null);
  assert.deepEqual(holds.listHolds({ status: 'waiting' }).map(hold => [hold.id, hold.position]), [['HD-0003', 1]]);
  assert.equal(noticeBus.list({ type: 'hold.ready' }).length, 2);
  assert.throws(() => holds.fulfillNextHold('BK-0404'), NotFoundError);
});

// ---------------------------------------------------------------- part 4: fines

test('fines: capped at maxFineCents; a returned loan stops at its return day; reruns change nothing', async t => {
  const w = world(t);
  for (const title of ['Dune', 'Emma', 'Ivy']) w.book(title, 2);
  w.member('Ann');
  w.member('Bob');
  const { fines } = await finesOf(w);
  w.borrow('MB-0001', 'BK-0001');
  const returned = w.borrow('MB-0002', 'BK-0002');
  w.setDay('2026-03-18', '20:00:00');
  w.circulation.returnBook(returned.id);
  w.setDay('2026-04-20');
  w.borrow('MB-0002', 'BK-0003');
  w.setDay('2026-05-01');
  assert.deepEqual(fines.assessOverdueFines(), { createdIds: ['FN-0001', 'FN-0002'], updatedIds: [], frozenMemberIds: ['MB-0001'] });
  assert.deepEqual(fines.listFines(), [
    {
      id: 'FN-0001', loanId: 'LN-0001', memberId: 'MB-0001', bookId: 'BK-0001', overdueDays: 47, amountCents: 2500, paidCents: 0,
      waivedCents: 0, status: 'open', createdAt: iso('2026-05-01'), updatedAt: iso('2026-05-01'), settledAt: null,
      history: [{ action: 'assessed', amountCents: 2500, note: '', at: iso('2026-05-01') }],
    },
    {
      id: 'FN-0002', loanId: 'LN-0002', memberId: 'MB-0002', bookId: 'BK-0002', overdueDays: 3, amountCents: 300, paidCents: 0,
      waivedCents: 0, status: 'open', createdAt: iso('2026-05-01'), updatedAt: iso('2026-05-01'), settledAt: null,
      history: [{ action: 'assessed', amountCents: 300, note: '', at: iso('2026-05-01') }],
    },
  ]);
  w.setDay('2026-05-18');
  assert.deepEqual(fines.assessOverdueFines(), { createdIds: ['FN-0003'], updatedIds: [], frozenMemberIds: ['MB-0002'] });
  assert.deepEqual(fines.listFines().map(fine => [fine.loanId, fine.amountCents]), [['LN-0001', 2500], ['LN-0002', 300], ['LN-0003', 1400]]);
});

test('fines: same-day reruns publish nothing, growth updates the fine and reopens a settled one', async t => {
  const w = world(t);
  w.book('Dune');
  w.member('Ann');
  const { fines, noticeBus } = await finesOf(w);
  w.borrow('MB-0001', 'BK-0001');
  w.setDay('2026-03-17');
  assert.deepEqual(fines.assessOverdueFines(), { createdIds: ['FN-0001'], updatedIds: [], frozenMemberIds: [] });
  assert.deepEqual(fines.assessOverdueFines(), { createdIds: [], updatedIds: [], frozenMemberIds: [] });
  const assessed = () => noticeBus.list({ type: 'fine.assessed' });
  assert.deepEqual(assessed().map(item => [item.memberId, item.payload]),
    [['MB-0001', { fineId: 'FN-0001', loanId: 'LN-0001', amountCents: 200, overdueDays: 2 }]]);
  w.setDay('2026-03-17', '15:00:00');
  const paid = fines.payFine('FN-0001', 200).fine;
  assert.deepEqual([paid.status, paid.settledAt], ['paid', iso('2026-03-17', '15:00:00')]);
  assert.deepEqual(fines.assessOverdueFines(), { createdIds: [], updatedIds: [], frozenMemberIds: [] });
  w.setDay('2026-03-20');
  assert.deepEqual(fines.assessOverdueFines(), { createdIds: [], updatedIds: ['FN-0001'], frozenMemberIds: [] });
  const [fine] = fines.listFines();
  assert.deepEqual([fine.status, fine.settledAt, fine.amountCents, fine.paidCents, fine.overdueDays, fine.updatedAt],
    ['open', null, 500, 200, 5, iso('2026-03-20')]);
  assert.deepEqual(fine.history.map(entry => [entry.action, entry.amountCents]), [['assessed', 200], ['paid', 200], ['assessed', 300]]);
  assert.deepEqual(assessed().map(item => item.payload.amountCents), [200, 500]);
  assert.deepEqual(assessed()[1].payload, { fineId: 'FN-0001', loanId: 'LN-0001', amountCents: 500, overdueDays: 5 });
  assert.equal(fines.getMemberFineSummary('MB-0001').unpaidCents, 300);
});

test('fines: payment and waiver validation, partial and full payment', async t => {
  const w = world(t);
  w.book('Dune');
  w.book('Emma');
  w.member('Ann');
  const { fines, noticeBus } = await finesOf(w);
  w.borrow('MB-0001', 'BK-0001');
  w.setDay('2026-03-03');
  w.borrow('MB-0001', 'BK-0002');
  w.setDay('2026-03-18');
  assert.deepEqual(fines.assessOverdueFines(), { createdIds: ['FN-0001', 'FN-0002'], updatedIds: [], frozenMemberIds: [] });
  for (const amount of [301, 0, -1, 1.5, '100', Number.NaN]) assert.throws(() => fines.payFine('FN-0001', amount), ValidationError, String(amount));
  assert.throws(() => fines.payFine('FN-0404', 1), NotFoundError);
  for (const options of [undefined, {}, { reason: '  ' }, { reason: 'r'.repeat(201) }]) {
    assert.throws(() => fines.waiveFine('FN-0001', options), ValidationError);
  }
  assert.throws(() => fines.waiveFine('FN-0404', { reason: 'x' }), NotFoundError);
  const partial = fines.payFine('FN-0001', 100, { note: 'cash' });
  assert.equal(partial.unfrozen, false);
  assert.deepEqual([partial.fine.paidCents, partial.fine.status, partial.fine.settledAt], [100, 'open', null]);
  assert.deepEqual(partial.fine.history.at(-1), { action: 'paid', amountCents: 100, note: 'cash', at: iso('2026-03-18') });
  assert.deepEqual(noticeBus.list({ type: 'fine.paid' }).map(item => item.payload), [{ fineId: 'FN-0001', amountCents: 100, remainingCents: 200 }]);
  const full = fines.payFine('FN-0001', 200).fine;
  assert.deepEqual([full.status, full.paidCents, full.settledAt], ['paid', 300, iso('2026-03-18')]);
  assert.throws(() => fines.payFine('FN-0001', 1), StateError);
  assert.throws(() => fines.payFine('FN-0001', 0), StateError);
  assert.throws(() => fines.waiveFine('FN-0001', { reason: 'late' }), StateError);
  assert.equal(fines.waiveFine('FN-0002', { reason: 'late' }).fine.status, 'waived');
  assert.throws(() => fines.payFine('FN-0002', 1), StateError);
  assert.throws(() => fines.getMemberFineSummary('MB-0404'), NotFoundError);
  assert.throws(() => fines.listFines({ status: 'late' }), ValidationError);
});

test('fines: open fines add up to a freeze; a part payment below the threshold unfreezes', async t => {
  const w = world(t);
  for (const title of ['Dune', 'Emma', 'Ivy']) w.book(title);
  w.member('Ann');
  const { fines, noticeBus } = await finesOf(w);
  const first = w.borrow('MB-0001', 'BK-0001');
  w.borrow('MB-0001', 'BK-0002');
  w.setDay('2026-03-18');
  w.circulation.returnBook(first.id);
  assert.deepEqual(fines.assessOverdueFines(), { createdIds: ['FN-0001', 'FN-0002'], updatedIds: [], frozenMemberIds: ['MB-0001'] });
  assert.equal(w.members.getMember('MB-0001').status, 'frozen');
  assert.deepEqual(noticeBus.list({ type: 'member.frozen' }).map(item => [item.memberId, item.payload]), [['MB-0001', { memberId: 'MB-0001', unpaidCents: 600 }]]);
  assert.throws(() => w.borrow('MB-0001', 'BK-0003'), StateError);
  assert.equal(fines.payFine('FN-0001', 100).unfrozen, false);
  assert.equal(w.members.getMember('MB-0001').status, 'frozen');
  assert.equal(fines.payFine('FN-0002', 1).unfrozen, true);
  assert.equal(w.members.getMember('MB-0001').status, 'active');
  assert.deepEqual(noticeBus.list({ type: 'member.unfrozen' }).map(item => item.payload), [{ memberId: 'MB-0001', unpaidCents: 499 }]);
  assert.deepEqual(fines.getMemberFineSummary('MB-0001'), {
    memberId: 'MB-0001', memberStatus: 'active', totalAssessedCents: 600, totalPaidCents: 101, totalWaivedCents: 0, unpaidCents: 499,
    openFineCount: 2, frozen: false,
  });
  assert.equal(w.borrow('MB-0001', 'BK-0003').status, 'active');
  assert.deepEqual(fines.assessOverdueFines(), { createdIds: [], updatedIds: [], frozenMemberIds: [] });
  w.setDay('2026-03-19');
  assert.deepEqual(fines.assessOverdueFines(), { createdIds: [], updatedIds: ['FN-0002'], frozenMemberIds: ['MB-0001'] });
  assert.equal(fines.getMemberFineSummary('MB-0001').unpaidCents, 599);
});

test('fines: waiveFine settles the rest as waived and unfreezes', async t => {
  const w = world(t);
  w.book('Dune');
  w.member('Ann');
  const { fines, noticeBus } = await finesOf(w);
  w.borrow('MB-0001', 'BK-0001');
  w.setDay('2026-03-23');
  assert.deepEqual(fines.assessOverdueFines().frozenMemberIds, ['MB-0001']);
  assert.equal(fines.payFine('FN-0001', 300).unfrozen, false);
  const waived = fines.waiveFine('FN-0001', { reason: ' lost in the mail ' });
  assert.equal(waived.unfrozen, true);
  assert.deepEqual([waived.fine.status, waived.fine.paidCents, waived.fine.waivedCents, waived.fine.settledAt], ['waived', 300, 500, iso('2026-03-23')]);
  assert.deepEqual(waived.fine.history.at(-1), { action: 'waived', amountCents: 500, note: 'lost in the mail', at: iso('2026-03-23') });
  assert.deepEqual(noticeBus.list({ type: 'fine.waived' }).map(item => item.payload), [{ fineId: 'FN-0001', waivedCents: 500, reason: 'lost in the mail' }]);
  assert.deepEqual(noticeBus.list({ memberId: 'MB-0001' }).map(item => item.type), ['fine.assessed', 'member.frozen', 'fine.paid', 'fine.waived', 'member.unfrozen']);
  assert.equal(w.members.getMember('MB-0001').status, 'active');
  assert.deepEqual(fines.listFines({ memberId: 'MB-0001', status: 'waived' }).map(fine => fine.id), ['FN-0001']);
  assert.deepEqual(fines.listFines({ status: 'open' }), []);
  assert.deepEqual(fines.getMemberFineSummary('MB-0001'), {
    memberId: 'MB-0001', memberStatus: 'active', totalAssessedCents: 800, totalPaidCents: 300, totalWaivedCents: 500, unpaidCents: 0,
    openFineCount: 0, frozen: false,
  });
});

// ---------------------------------------------------------------- part 5: hold and notice commands

const HOLD_HEADERS = ['ID', 'BOOK', 'MEMBER', 'STATUS', 'POS', 'EXPIRES'];
const NOTICE_HEADERS = ['ID', 'MEMBER', 'TYPE', 'READ', 'MESSAGE'];

test('cli hold: place, fulfill, claim and list with exit codes and --json', async t => {
  const w = world(t);
  w.book('Dune');
  for (const name of ['Ann', 'Bob', 'Cid']) w.member(name);
  w.borrow('MB-0001', 'BK-0001');
  assert.deepEqual(await w.cli('hold', 'place', 'MB-0002', 'BK-0001'), { code: 0, stdout: 'hold HD-0001 waiting (#1) for BK-0001\n', stderr: '' });
  const placed = await w.json('hold', 'place', 'MB-0003', 'BK-0001');
  assert.deepEqual([placed.id, placed.status, placed.position, placed.memberId], ['HD-0002', 'waiting', 2, 'MB-0003']);
  const again = await w.cli('hold', 'place', 'MB-0002', 'BK-0001');
  assert.equal(again.code, 1);
  assert.match(again.stderr, /^error: .+\n$/);
  assert.deepEqual(await w.cli('hold', 'fulfill', 'BK-0001'), { code: 0, stdout: 'no waiting hold promoted\n', stderr: '' });
  assert.deepEqual(await w.json('hold', 'fulfill', 'BK-0001'), { promoted: null });
  w.circulation.returnBook('LN-0001');
  assert.equal((await w.cli('hold', 'fulfill', 'BK-0001')).stdout, 'hold HD-0001 ready for MB-0002 until 2026-03-04\n');
  assert.equal((await w.cli('hold', 'list')).stdout, formatTable(HOLD_HEADERS, [
    ['HD-0001', 'BK-0001', 'MB-0002', 'ready', '-', '2026-03-04'], ['HD-0002', 'BK-0001', 'MB-0003', 'waiting', '1', '-'],
  ]));
  assert.deepEqual((await w.json('hold', 'list', '--status', 'waiting')).map(hold => [hold.id, hold.position]), [['HD-0002', 1]]);
  assert.equal((await w.cli('hold', 'list', '--member', 'MB-0001')).stdout, 'no holds\n');
  assert.deepEqual((await w.json('hold', 'list', '--book', 'BK-0001', '--member', 'MB-0002')).map(hold => hold.id), ['HD-0001']);
  assert.deepEqual(await w.cli('hold', 'claim', 'HD-0001'), { code: 0, stdout: 'claimed HD-0001 -> loan LN-0002 due 2026-03-15\n', stderr: '' });
  assert.equal((await w.cli('hold', 'claim', 'HD-0001')).code, 1);
  const claimed = await w.json('hold', 'list', '--status', 'fulfilled');
  assert.deepEqual([claimed[0].loanId, claimed[0].position], ['LN-0002', null]);
});

test('cli hold: cancelling a ready hold prints the promotion; expire prints the counts', async t => {
  const w = world(t);
  w.book('Dune');
  for (const name of ['Ann', 'Bob', 'Cid', 'Dee', 'Eve']) w.member(name);
  w.borrow('MB-0001', 'BK-0001');
  for (const memberId of ['MB-0002', 'MB-0003', 'MB-0004', 'MB-0005']) assert.equal((await w.cli('hold', 'place', memberId, 'BK-0001')).code, 0);
  w.circulation.returnBook('LN-0001');
  await w.cli('hold', 'fulfill', 'BK-0001');
  assert.deepEqual(await w.cli('hold', 'cancel', 'HD-0001'), { code: 0, stdout: 'cancelled HD-0001\npromoted HD-0002 for MB-0003\n', stderr: '' });
  const cancelled = await w.json('hold', 'cancel', 'HD-0003');
  assert.deepEqual([cancelled.hold.id, cancelled.hold.status, cancelled.promotedHold], ['HD-0003', 'cancelled', null]);
  assert.equal((await w.cli('hold', 'cancel', 'HD-0003')).code, 1);
  w.setDay('2026-03-05');
  assert.deepEqual(await w.cli('hold', 'expire'), { code: 0, stdout: 'expired 1, promoted 1\n', stderr: '' });
  assert.deepEqual(await w.json('hold', 'expire'), { expiredIds: [], promotedIds: [] });
  assert.equal((await w.cli('hold', 'expire')).stdout, 'expired 0, promoted 0\n');
  assert.deepEqual((await w.json('hold', 'list')).map(hold => [hold.id, hold.status]),
    [['HD-0001', 'cancelled'], ['HD-0002', 'expired'], ['HD-0003', 'cancelled'], ['HD-0004', 'ready']]);
});

test('cli notice: list, unread, read one and read all for a member', async t => {
  const w = world(t);
  const bus = await noticeBusOf(w);
  bus.publish(notice('hold.ready', 'MB-0001', 'Book ready'));
  bus.publish(notice('fine.assessed', 'MB-0001', 'Fine due'));
  bus.publish(notice('hold.ready', 'MB-0002', 'Your turn'));
  assert.equal((await w.cli('notice', 'list')).stdout, formatTable(NOTICE_HEADERS, [
    ['NT-0001', 'MB-0001', 'hold.ready', 'no', 'Book ready'], ['NT-0002', 'MB-0001', 'fine.assessed', 'no', 'Fine due'],
    ['NT-0003', 'MB-0002', 'hold.ready', 'no', 'Your turn'],
  ]));
  assert.deepEqual(await w.cli('notice', 'unread', 'MB-0001'), { code: 0, stdout: '2\n', stderr: '' });
  assert.deepEqual(await w.json('notice', 'unread', 'MB-0001'), { memberId: 'MB-0001', unreadCount: 2 });
  w.setDay('2026-03-02');
  assert.deepEqual(await w.cli('notice', 'read', 'NT-0001'), { code: 0, stdout: 'marked NT-0001 read\n', stderr: '' });
  assert.deepEqual((await w.json('notice', 'list', '--unread-only')).map(item => item.id), ['NT-0002', 'NT-0003']);
  assert.equal((await w.cli('notice', 'list', '--member', 'MB-0001')).stdout, formatTable(NOTICE_HEADERS, [
    ['NT-0001', 'MB-0001', 'hold.ready', 'yes', 'Book ready'], ['NT-0002', 'MB-0001', 'fine.assessed', 'no', 'Fine due'],
  ]));
  assert.deepEqual((await w.json('notice', 'list', '--type', 'hold.ready')).map(item => item.id), ['NT-0001', 'NT-0003']);
  assert.equal((await w.cli('notice', 'list', '--type', 'fine.paid')).stdout, 'no notices\n');
  assert.deepEqual(await w.cli('notice', 'read', '--all', '--member', 'MB-0001'), { code: 0, stdout: 'marked 1 read for MB-0001\n', stderr: '' });
  assert.equal((await w.cli('notice', 'unread', 'MB-0001')).stdout, '0\n');
  assert.equal((await w.cli('notice', 'unread', 'MB-0002')).stdout, '1\n');
  assert.deepEqual(await w.json('notice', 'read', '--all', '--member', 'MB-0001'), { memberId: 'MB-0001', markedCount: 0 });
  const read = await w.json('notice', 'read', 'NT-0003');
  assert.deepEqual([read.id, read.readAt], ['NT-0003', iso('2026-03-02')]);
});

test('cli hold/notice: usage errors exit 2, refused requests exit 1, both with "error: " on stderr', async t => {
  const w = world(t);
  w.book('Dune');
  w.member('Ann');
  (await noticeBusOf(w)).publish(notice('hold.ready', 'MB-0001'));
  const usage = [['hold'], ['hold', 'bogus'], ['hold', 'place', 'MB-0001'], ['hold', 'claim'], ['hold', 'cancel'], ['hold', 'fulfill'],
    ['notice'], ['notice', 'bogus'], ['notice', 'read'], ['notice', 'read', 'NT-0001', '--all', '--member', 'MB-0001'],
    ['notice', 'read', '--all'], ['notice', 'unread'], ['hold', 'list', '--book']];
  for (const argv of usage) {
    const out = await w.cli(...argv);
    assert.equal(out.code, 2, argv.join(' '));
    assert.equal(out.stdout, '', argv.join(' '));
    assert.match(out.stderr, /^error: .+\n$/, argv.join(' '));
  }
  const refused = [['hold', 'place', 'MB-0404', 'BK-0001'], ['hold', 'place', 'MB-0001', 'BK-0001'], ['hold', 'claim', 'HD-0404'],
    ['hold', 'cancel', 'HD-0404'], ['hold', 'fulfill', 'BK-0404'], ['hold', 'list', '--status', 'bogus'], ['notice', 'read', 'NT-0404'],
    ['notice', 'unread', '  ']];
  for (const argv of refused) {
    const out = await w.cli(...argv);
    assert.equal(out.code, 1, argv.join(' '));
    assert.equal(out.stdout, '', argv.join(' '));
    assert.match(out.stderr, /^error: .+\n$/, argv.join(' '));
  }
  assert.equal((await noticeBusOf(w)).getUnreadCount('MB-0001'), 1);
});

// ---------------------------------------------------------------- part 6: reports, fine and report commands

test('reports: library summary counts books, members, loans, holds and fines', async t => {
  const w = world(t);
  w.book('Dune', 2);
  w.book('Emma', 1);
  w.book('Old', 3);
  w.book('Ivy', 1);
  w.catalog.archiveBook('BK-0003');
  for (const name of ['Ann', 'Bob', 'Cid']) w.member(name);
  w.members.setStatus('MB-0003', 'frozen');
  const { holds } = await holdsOf(w);
  const { fines } = await finesOf(w);
  w.borrow('MB-0001', 'BK-0001');
  const bobDune = w.borrow('MB-0002', 'BK-0001');
  const bobEmma = w.borrow('MB-0002', 'BK-0002');
  w.borrow('MB-0001', 'BK-0004');
  holds.placeHold({ memberId: 'MB-0001', bookId: 'BK-0002' });
  holds.placeHold({ memberId: 'MB-0002', bookId: 'BK-0004' });
  w.setDay('2026-03-10');
  w.circulation.returnBook(bobEmma.id);
  w.circulation.returnBook(bobDune.id);
  holds.fulfillNextHold('BK-0002');
  w.setDay('2026-03-20');
  fines.assessOverdueFines();
  fines.payFine('FN-0001', 200);
  fines.waiveFine('FN-0002', { reason: 'goodwill' });
  assert.deepEqual((await reportsOf(w)).getLibrarySummary(), {
    asOf: '2026-03-20',
    books: { totalTitles: 4, activeTitles: 3, archivedTitles: 1, totalCopies: 4, availableCopies: 2 },
    members: { total: 3, active: 2, frozen: 1 },
    loans: { active: 2, overdue: 2, returned: 2 },
    holds: { waiting: 1, ready: 1 },
    fines: { openCount: 1, unpaidCents: 300, collectedCents: 200, waivedCents: 500 },
  });
});

test('reports: overdue report sorted by days then loan id, with capped estimate and assessed amount', async t => {
  const w = world(t);
  w.book('Dune', 2);
  w.book('Emma', 1);
  w.book('Ivy', 1);
  w.book('Oak', 1);
  for (const name of ['Ann', 'Bob', 'Cid']) w.member(name);
  const { fines } = await finesOf(w);
  const reports = await reportsOf(w);
  assert.deepEqual(reports.getOverdueReport(), []);
  w.borrow('MB-0001', 'BK-0001');
  w.borrow('MB-0002', 'BK-0001');
  const emma = w.borrow('MB-0002', 'BK-0002');
  w.setDay('2026-03-05');
  w.borrow('MB-0003', 'BK-0003');
  w.setDay('2026-03-20');
  w.borrow('MB-0001', 'BK-0004');
  fines.assessOverdueFines();
  w.setDay('2026-03-25');
  w.circulation.returnBook(emma.id);
  w.setDay('2026-04-10');
  const entry = (loanId, bookId, bookTitle, memberId, memberName, dueDate, overdueDays, estimatedFineCents, assessedFineCents) => ({
    loanId, bookId, bookTitle, memberId, memberName, dueDate, overdueDays, estimatedFineCents, assessedFineCents,
  });
  assert.deepEqual(reports.getOverdueReport(), [
    entry('LN-0001', 'BK-0001', 'Dune', 'MB-0001', 'Ann', '2026-03-15', 26, 2500, 500),
    entry('LN-0002', 'BK-0001', 'Dune', 'MB-0002', 'Bob', '2026-03-15', 26, 2500, 500),
    entry('LN-0004', 'BK-0003', 'Ivy', 'MB-0003', 'Cid', '2026-03-19', 22, 2200, 100),
    entry('LN-0005', 'BK-0004', 'Oak', 'MB-0001', 'Ann', '2026-04-03', 7, 700, 0),
  ]);
});

test('reports: member standing reflects loans, holds, fines, unread notices and canBorrow', async t => {
  const w = world(t);
  for (const title of ['Dune', 'Emma', 'Ivy']) w.book(title);
  w.member('Ann', { maxLoans: 2 });
  w.member('Bob');
  const { holds } = await holdsOf(w);
  const { fines } = await finesOf(w);
  const reports = await reportsOf(w);
  const dune = w.borrow('MB-0001', 'BK-0001');
  w.borrow('MB-0001', 'BK-0002');
  w.borrow('MB-0002', 'BK-0003');
  holds.placeHold({ memberId: 'MB-0001', bookId: 'BK-0003' });
  w.setDay('2026-03-17');
  fines.assessOverdueFines();
  assert.deepEqual(reports.getMemberStanding('MB-0001'), {
    member: { id: 'MB-0001', name: 'Ann', email: 'ann@example.com', status: 'active', maxLoans: 2 },
    activeLoans: 2, overdueLoans: 2, openHolds: 1, unpaidCents: 400, openFineCount: 2, unreadNoticeCount: 2, canBorrow: false,
  });
  w.circulation.returnBook(dune.id);
  const after = reports.getMemberStanding('MB-0001');
  assert.deepEqual([after.activeLoans, after.overdueLoans, after.canBorrow], [1, 1, true]);
  w.members.setStatus('MB-0001', 'frozen');
  assert.equal(reports.getMemberStanding('MB-0001').canBorrow, false);
  assert.throws(() => reports.getMemberStanding('MB-0404'), NotFoundError);
});

test('cli fine: assess, list, pay, waive with the unfreeze line, summary, and usage errors', async t => {
  const w = world(t);
  w.book('Dune');
  w.book('Emma');
  w.member('Ann');
  w.borrow('MB-0001', 'BK-0001');
  w.borrow('MB-0001', 'BK-0002');
  w.setDay('2026-03-18');
  assert.deepEqual(await w.cli('fine', 'assess'), { code: 0, stdout: 'assessed 2 new, 0 updated, 1 frozen\n', stderr: '' });
  assert.equal((await w.cli('fine', 'assess')).stdout, 'assessed 0 new, 0 updated, 0 frozen\n');
  assert.equal((await w.cli('fine', 'list')).stdout, formatTable(['ID', 'MEMBER', 'LOAN', 'AMOUNT', 'UNPAID', 'STATUS'], [
    ['FN-0001', 'MB-0001', 'LN-0001', '$3.00', '$3.00', 'open'], ['FN-0002', 'MB-0001', 'LN-0002', '$3.00', '$3.00', 'open'],
  ]));
  assert.deepEqual(await w.cli('fine', 'pay', 'FN-0001', '--amount', '100', '--note', 'cash'), { code: 0, stdout: 'paid $1.00 on FN-0001, remaining $2.00\n', stderr: '' });
  assert.equal((await w.cli('fine', 'summary', 'MB-0001')).stdout, 'member MB-0001 (frozen): unpaid $5.00, open fines 2\n');
  assert.deepEqual(await w.cli('fine', 'waive', 'FN-0002', '--reason', 'goodwill'), { code: 0, stdout: 'waived FN-0002\nmember MB-0001 unfrozen\n', stderr: '' });
  assert.equal((await w.cli('fine', 'waive', 'FN-0001', '--reason', 'second')).stdout, 'waived FN-0001\n');
  assert.deepEqual((await w.json('fine', 'list', '--status', 'waived')).map(fine => fine.id), ['FN-0001', 'FN-0002']);
  assert.equal((await w.cli('fine', 'list', '--status', 'open')).stdout, 'no fines\n');
  assert.deepEqual(await w.json('fine', 'summary', 'MB-0001'), {
    memberId: 'MB-0001', memberStatus: 'active', totalAssessedCents: 600, totalPaidCents: 100, totalWaivedCents: 500, unpaidCents: 0,
    openFineCount: 0, frozen: false,
  });
  for (const argv of [['fine', 'pay', 'FN-0001', '--amount', '1.5'], ['fine', 'pay', 'FN-0001', '--amount', '-5'], ['fine', 'pay', 'FN-0001', '--amount', '0'],
    ['fine', 'pay', 'FN-0001', '--amount', 'abc'], ['fine', 'pay', 'FN-0001'], ['fine', 'pay', '--amount', '5'], ['fine', 'waive', 'FN-0001'],
    ['fine', 'summary'], ['fine', 'bogus'], ['fine']]) {
    const out = await w.cli(...argv);
    assert.equal(out.code, 2, argv.join(' '));
    assert.match(out.stderr, /^error: .+\n$/, argv.join(' '));
  }
  for (const argv of [['fine', 'pay', 'FN-0404', '--amount', '1'], ['fine', 'pay', 'FN-0001', '--amount', '1'], ['fine', 'summary', 'MB-0404'],
    ['fine', 'list', '--status', 'late']]) {
    const out = await w.cli(...argv);
    assert.equal(out.code, 1, argv.join(' '));
    assert.match(out.stderr, /^error: .+\n$/, argv.join(' '));
  }
});

test('cli report: summary, overdue and member text; the registry lists all seven commands', async t => {
  const w = world(t);
  assert.equal((await w.cli('report', 'overdue')).stdout, 'no overdue loans\n');
  w.book('Dune', 2);
  w.book('Emma', 1);
  w.member('Ann');
  w.member('Bob');
  w.borrow('MB-0001', 'BK-0001');
  w.borrow('MB-0002', 'BK-0002');
  w.setDay('2026-03-20');
  assert.deepEqual(await w.cli('report', 'summary'), {
    code: 0, stderr: '',
    stdout: lines('asOf: 2026-03-20', 'books: 2 active (1/3 available)', 'members: 2 active, 0 frozen', 'loans: 2 active (2 overdue)',
      'holds: 0 waiting, 0 ready', 'fines: 0 open ($0.00 unpaid)'),
  });
  assert.equal((await w.cli('report', 'overdue')).stdout, formatTable(['LOAN', 'MEMBER', 'BOOK', 'DUE', 'DAYS', 'UNPAID_EST'], [
    ['LN-0001', 'MB-0001', 'BK-0001', '2026-03-15', '5', '$5.00'], ['LN-0002', 'MB-0002', 'BK-0002', '2026-03-15', '5', '$5.00'],
  ]));
  await w.cli('fine', 'assess');
  assert.equal((await w.cli('report', 'member', 'MB-0002')).stdout, lines('member: MB-0002 Bob (frozen)', 'loans: 1/5 (1 overdue)', 'holds: 0',
    'fines: 1 open ($5.00 unpaid)', 'notices: 2 unread', 'canBorrow: no'));
  const summary = await w.json('report', 'summary');
  assert.deepEqual([summary.members, summary.fines], [{ total: 2, active: 0, frozen: 2 }, { openCount: 2, unpaidCents: 1000, collectedCents: 0, waivedCents: 0 }]);
  assert.equal((await w.json('report', 'member', 'MB-0001')).canBorrow, false);
  assert.equal((await w.json('report', 'overdue')).length, 2);
  assert.equal((await w.cli('report', 'member', 'MB-0404')).code, 1);
  for (const argv of [['report'], ['report', 'bogus'], ['report', 'member']]) assert.equal((await w.cli(...argv)).code, 2, argv.join(' '));
  const { listCommandNames, getCommandRegistry } = await load('src/cli/registry.js');
  assert.deepEqual(listCommandNames(), ['book', 'fine', 'hold', 'loan', 'member', 'notice', 'report']);
  assert.deepEqual(Object.keys(getCommandRegistry()).sort(), listCommandNames());
});

// ---------------------------------------------------------------- end to end

test('e2e: imported books feed a reading list whose availability follows a loan and its return', async t => {
  const w = world(t);
  const importer = await importerOf(w);
  const report = importer.importJsonl([row(I1, 'Dune', 1, ['scifi']), row(I2, 'Emma', 2), row(I3, 'Ivy', 1)].map(item => JSON.stringify(item)).join('\r\n'));
  assert.equal(report.created, 3);
  const lists = await readingListsOf(w);
  lists.createList({ title: 'Classics', bookIds: ['BK-0001', 'BK-0002'] });
  const view = () => {
    const list = lists.getListWithAvailability('classics');
    return [list.allAvailable, list.availableBooks, list.items.map(item => item.availableCopies)];
  };
  assert.deepEqual(view(), [true, 2, [1, 2]]);
  w.member('Ann');
  const loan = w.borrow('MB-0001', 'BK-0001');
  assert.deepEqual(view(), [false, 1, [0, 2]]);
  w.circulation.returnBook(loan.id);
  assert.deepEqual(view(), [true, 2, [1, 2]]);
});

test('e2e: a returned book goes to the first hold, the CLI claims it and clears the unread notices', async t => {
  const w = world(t);
  w.book('Dune');
  for (const name of ['Ann', 'Bob', 'Cid']) w.member(name);
  const { holds, noticeBus } = await holdsOf(w);
  const loan = w.borrow('MB-0001', 'BK-0001');
  holds.placeHold({ memberId: 'MB-0002', bookId: 'BK-0001' });
  holds.placeHold({ memberId: 'MB-0003', bookId: 'BK-0001' });
  w.circulation.returnBook(loan.id);
  assert.equal(holds.fulfillNextHold('BK-0001').memberId, 'MB-0002');
  assert.deepEqual(noticeBus.list({ memberId: 'MB-0002' }).map(item => item.type), ['hold.ready']);
  assert.equal((await w.cli('hold', 'claim', 'HD-0001')).stdout, 'claimed HD-0001 -> loan LN-0002 due 2026-03-15\n');
  assert.equal((await w.cli('notice', 'unread', 'MB-0002')).stdout, '1\n');
  assert.equal((await w.cli('notice', 'read', '--all', '--member', 'MB-0002')).stdout, 'marked 1 read for MB-0002\n');
  assert.equal(noticeBus.getUnreadCount('MB-0002'), 0);
  assert.deepEqual(holds.listHolds({ memberId: 'MB-0003' }).map(hold => [hold.status, hold.position]), [['waiting', 1]]);
});

test('e2e: an overdue fine freezes a member until a part payment brings the debt under the threshold', async t => {
  const w = world(t);
  w.book('Dune');
  w.book('Emma');
  w.member('Ann');
  w.borrow('MB-0001', 'BK-0001');
  w.setDay('2026-03-21');
  assert.equal((await w.cli('fine', 'assess')).stdout, 'assessed 1 new, 0 updated, 1 frozen\n');
  assert.throws(() => w.borrow('MB-0001', 'BK-0002'), StateError);
  assert.equal((await w.cli('fine', 'pay', 'FN-0001', '--amount', '200')).stdout, 'paid $2.00 on FN-0001, remaining $4.00\n');
  assert.equal(w.members.getMember('MB-0001').status, 'active');
  assert.equal(w.borrow('MB-0001', 'BK-0002').status, 'active');
});

test('e2e: a member frozen for another overdue book cannot claim a ready hold until paying', async t => {
  const w = world(t);
  w.book('Dune');
  w.book('Emma');
  w.member('Ann');
  w.member('Xan');
  w.borrow('MB-0001', 'BK-0002');
  w.setDay('2026-03-10');
  w.borrow('MB-0002', 'BK-0001');
  assert.equal((await w.cli('hold', 'place', 'MB-0001', 'BK-0001')).code, 0);
  w.setDay('2026-03-21');
  w.circulation.returnBook('LN-0002');
  assert.equal((await w.cli('hold', 'fulfill', 'BK-0001')).stdout, 'hold HD-0001 ready for MB-0001 until 2026-03-24\n');
  assert.equal((await w.cli('fine', 'assess')).stdout, 'assessed 1 new, 0 updated, 1 frozen\n');
  const refused = await w.cli('hold', 'claim', 'HD-0001');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /^error: .+\n$/);
  assert.deepEqual((await w.json('hold', 'list')).map(hold => [hold.id, hold.status]), [['HD-0001', 'ready']]);
  assert.equal((await w.cli('fine', 'pay', 'FN-0001', '--amount', '600')).stdout, 'paid $6.00 on FN-0001, remaining $0.00\n');
  assert.deepEqual(await w.cli('hold', 'claim', 'HD-0001'), { code: 0, stdout: 'claimed HD-0001 -> loan LN-0003 due 2026-04-04\n', stderr: '' });
});

test('e2e: an expired hold passes to the next member and the reports follow', async t => {
  const w = world(t);
  w.book('Dune');
  for (const name of ['Ann', 'Bob', 'Cid']) w.member(name);
  w.borrow('MB-0001', 'BK-0001');
  await w.cli('hold', 'place', 'MB-0002', 'BK-0001');
  await w.cli('hold', 'place', 'MB-0003', 'BK-0001');
  await w.cli('loan', 'return', 'LN-0001');
  await w.cli('hold', 'fulfill', 'BK-0001');
  w.setDay('2026-03-05');
  assert.equal((await w.cli('hold', 'expire')).stdout, 'expired 1, promoted 1\n');
  assert.equal((await w.cli('report', 'summary')).stdout, lines('asOf: 2026-03-05', 'books: 1 active (1/1 available)',
    'members: 3 active, 0 frozen', 'loans: 0 active (0 overdue)', 'holds: 0 waiting, 1 ready', 'fines: 0 open ($0.00 unpaid)'));
  assert.equal((await w.cli('report', 'member', 'MB-0003')).stdout, lines('member: MB-0003 Cid (active)', 'loans: 0/5 (0 overdue)', 'holds: 1',
    'fines: 0 open ($0.00 unpaid)', 'notices: 1 unread', 'canBorrow: yes'));
  const bob = await w.json('report', 'member', 'MB-0002');
  assert.deepEqual([bob.openHolds, bob.unreadNoticeCount], [0, 2]);
});

test('e2e: every command group runs through runCli on one data folder', async t => {
  const w = world(t);
  const ok = async (...argv) => {
    const out = await w.cli(...argv);
    assert.equal(out.code, 0, `${argv.join(' ')}: ${out.stderr}`);
    return out.stdout;
  };
  assert.equal(await ok('book', 'add', '--isbn', I1, '--title', 'Dune', '--author', 'Herbert', '--copies', '1'), 'added BK-0001\n');
  assert.equal(await ok('member', 'add', '--name', 'Ann', '--email', 'ann@example.com'), 'added MB-0001\n');
  assert.equal(await ok('member', 'add', '--name', 'Bob', '--email', 'bob@example.com'), 'added MB-0002\n');
  assert.equal(await ok('loan', 'borrow', 'MB-0001', 'BK-0001'), 'loan LN-0001 due 2026-03-15\n');
  assert.equal(await ok('hold', 'place', 'MB-0002', 'BK-0001'), 'hold HD-0001 waiting (#1) for BK-0001\n');
  w.setDay('2026-03-17');
  assert.equal(await ok('loan', 'return', 'LN-0001'), 'returned LN-0001\n');
  assert.equal(await ok('hold', 'fulfill', 'BK-0001'), 'hold HD-0001 ready for MB-0002 until 2026-03-20\n');
  assert.equal(await ok('hold', 'claim', 'HD-0001'), 'claimed HD-0001 -> loan LN-0002 due 2026-03-31\n');
  assert.equal(await ok('fine', 'assess'), 'assessed 1 new, 0 updated, 0 frozen\n');
  assert.equal(await ok('fine', 'pay', 'FN-0001', '--amount', '200'), 'paid $2.00 on FN-0001, remaining $0.00\n');
  assert.equal(await ok('notice', 'unread', 'MB-0001'), '2\n');
  assert.equal(await ok('notice', 'read', '--all', '--member', 'MB-0001'), 'marked 2 read for MB-0001\n');
  assert.equal(await ok('report', 'summary'), lines('asOf: 2026-03-17', 'books: 1 active (0/1 available)', 'members: 2 active, 0 frozen',
    'loans: 1 active (0 overdue)', 'holds: 0 waiting, 0 ready', 'fines: 0 open ($0.00 unpaid)'));
  assert.equal(await ok('report', 'member', 'MB-0002'), lines('member: MB-0002 Bob (active)', 'loans: 1/5 (0 overdue)', 'holds: 0',
    'fines: 0 open ($0.00 unpaid)', 'notices: 1 unread', 'canBorrow: yes'));
  assert.deepEqual(JSON.parse(await ok('--json', 'loan', 'list')).map(loan => [loan.id, loan.status]), [['LN-0001', 'returned'], ['LN-0002', 'active']]);
  assert.match(await ok('book', 'list'), /^ID {2,}TITLE/);
  assert.match(await ok('member', 'list'), /MB-0002/);
  assert.equal(await ok('report', 'overdue'), 'no overdue loans\n');
  assert.equal((await w.cli('nothing')).code, 2);
});

test('e2e: a long overdue return caps at 2500, a waiver unfreezes and the standing shows it', async t => {
  const w = world(t);
  w.book('Dune');
  w.member('Ann');
  const loan = w.borrow('MB-0001', 'BK-0001');
  w.setDay('2026-04-19');
  w.circulation.returnBook(loan.id);
  w.setDay('2026-04-29');
  assert.equal((await w.cli('fine', 'assess')).stdout, 'assessed 1 new, 0 updated, 1 frozen\n');
  const [fine] = await w.json('fine', 'list');
  assert.deepEqual([fine.amountCents, fine.overdueDays], [2500, 35]);
  assert.equal((await w.cli('fine', 'waive', 'FN-0001', '--reason', 'first time')).stdout, 'waived FN-0001\nmember MB-0001 unfrozen\n');
  const standing = (await reportsOf(w)).getMemberStanding('MB-0001');
  assert.deepEqual([standing.canBorrow, standing.unpaidCents, standing.unreadNoticeCount, standing.openFineCount], [true, 0, 4, 0]);
  assert.equal((await w.cli('report', 'member', 'MB-0001')).stdout, lines('member: MB-0001 Ann (active)', 'loans: 0/5 (0 overdue)', 'holds: 0',
    'fines: 0 open ($0.00 unpaid)', 'notices: 4 unread', 'canBorrow: yes'));
  assert.deepEqual((await noticeBusOf(w)).list({ memberId: 'MB-0001' }).map(item => item.type),
    ['fine.assessed', 'member.frozen', 'fine.waived', 'member.unfrozen']);
});

test('e2e: merged copies let a waiting hold through; an archived book drops out of lists and the summary', async t => {
  const w = world(t);
  w.catalog.addBook(row(I1, 'Dune', 1));
  w.catalog.addBook(row(I5, 'Emma', 1));
  w.member('Ann');
  w.member('Bob');
  const { holds } = await holdsOf(w);
  w.borrow('MB-0001', 'BK-0001');
  holds.placeHold({ memberId: 'MB-0002', bookId: 'BK-0001' });
  assert.equal(holds.fulfillNextHold('BK-0001'), null);
  assert.equal((await importerOf(w)).importRecords([row(I1, 'Dune', 1)], { onConflict: 'merge' }).merged, 1);
  const ready = holds.fulfillNextHold('BK-0001');
  assert.deepEqual([ready.id, ready.status], ['HD-0001', 'ready']);
  const lists = await readingListsOf(w);
  lists.createList({ title: 'Picks', bookIds: ['BK-0001', 'BK-0002'] });
  w.catalog.archiveBook('BK-0002');
  const view = lists.getListWithAvailability('picks');
  assert.deepEqual(view.items.map(item => [item.bookId, item.availableCopies, item.archived]), [['BK-0001', 1, false], ['BK-0002', 0, true]]);
  assert.equal(view.allAvailable, false);
  assert.deepEqual((await reportsOf(w)).getLibrarySummary().books, { totalTitles: 2, activeTitles: 1, archivedTitles: 1, totalCopies: 2, availableCopies: 1 });
  assert.equal((await w.cli('report', 'summary')).stdout.split('\n')[1], 'books: 1 active (1/2 available)');
});
