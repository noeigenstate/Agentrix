import test from 'node:test';
import assert from 'node:assert/strict';
import { createNoticeBus } from '../src/core/noticeBus.js';
import { createReportService } from '../src/features/reports.js';
import { createFineStore } from '../src/store/fineStore.js';
import { createHoldStore } from '../src/store/holdStore.js';
import { book, member, setup } from './helpers.js';

test('getLibrarySummary counts the library', t => {
  const env = setup(t);
  book(env, 'Dune', 2);
  book(env, 'Old');
  env.catalog.archiveBook('BK-0002');
  member(env, 'Ann');
  env.circulation.borrowBook({ memberId: 'MB-0001', bookId: 'BK-0001' });
  const reports = createReportService({
    ...env.stores, holds: createHoldStore(env.dataDir), fines: createFineStore(env.dataDir),
    noticeBus: createNoticeBus(env.dataDir, { now: env.now }), now: env.now,
  });
  const summary = reports.getLibrarySummary();
  assert.deepEqual(summary.books, { totalTitles: 2, activeTitles: 1, archivedTitles: 1, totalCopies: 2, availableCopies: 1 });
  assert.deepEqual(summary.loans, { active: 1, overdue: 0, returned: 0 });
});

test('fine assess and pay, report summary, text and --json', async t => {
  const env = setup(t);
  book(env, 'Dune');
  member(env, 'Ann');
  env.circulation.borrowBook({ memberId: 'MB-0001', bookId: 'BK-0001' });
  env.setDay('2026-03-20');
  assert.equal((await env.cli('fine', 'assess')).stdout, 'assessed 1 new, 0 updated, 1 frozen\n');
  assert.equal((await env.cli('fine', 'pay', 'FN-0001', '--amount', '100')).stdout, 'paid $1.00 on FN-0001, remaining $4.00\n');
  assert.equal((await env.cli('fine', 'pay', 'FN-0001', '--amount', '1.5')).code, 2);
  assert.equal((await env.cli('report', 'summary')).stdout, [
    'asOf: 2026-03-20', 'books: 1 active (0/1 available)', 'members: 1 active, 0 frozen', 'loans: 1 active (1 overdue)',
    'holds: 0 waiting, 0 ready', 'fines: 1 open ($4.00 unpaid)', '',
  ].join('\n'));
  assert.equal(JSON.parse((await env.cli('report', 'member', 'MB-0001', '--json')).stdout).canBorrow, true);
});
