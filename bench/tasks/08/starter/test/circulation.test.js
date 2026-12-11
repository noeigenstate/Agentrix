import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConflictError, StateError, ValidationError } from '../src/core/errors.js';
import { isLoanOverdue, overdueDays } from '../src/domain/loanRules.js';
import { createCatalogService } from '../src/features/catalog.js';
import { createCirculationService } from '../src/features/circulation.js';
import { createMemberService } from '../src/features/members.js';
import { createStores } from '../src/store/index.js';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfkeep-circulation-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const clock = { current: new Date('2026-03-01T09:00:00.000Z') };
  const now = () => new Date(clock.current);
  const stores = createStores(dir);
  const catalog = createCatalogService({ ...stores, now });
  const members = createMemberService({ members: stores.members, now });
  catalog.addBook({ isbn: '9780306406157', title: 'Dune', author: 'Herbert', totalCopies: 1 });
  members.registerMember({ name: 'Ann', email: 'ann@example.com' });
  members.registerMember({ name: 'Bob', email: 'bob@example.com', maxLoans: 1 });
  return { clock, members, circulation: createCirculationService({ ...stores, now }) };
}

test('borrow and return a book', t => {
  const { circulation, clock } = setup(t);
  const loan = circulation.borrowBook({ memberId: 'MB-0001', bookId: 'BK-0001' });
  assert.deepEqual(loan, {
    id: 'LN-0001', bookId: 'BK-0001', memberId: 'MB-0001', status: 'active', borrowedAt: '2026-03-01T09:00:00.000Z',
    dueDate: '2026-03-15', returnedAt: null, renewals: 0,
  });
  assert.throws(() => circulation.borrowBook({ memberId: 'MB-0001', bookId: 'BK-0001' }), ConflictError);
  assert.throws(() => circulation.borrowBook({ memberId: 'MB-0002', bookId: 'BK-0001' }), StateError);
  clock.current = new Date('2026-03-05T12:00:00.000Z');
  assert.equal(circulation.returnBook(loan.id).returnedAt, '2026-03-05T12:00:00.000Z');
  assert.throws(() => circulation.returnBook(loan.id), StateError);
  assert.equal(circulation.borrowBook({ memberId: 'MB-0002', bookId: 'BK-0001' }).id, 'LN-0002');
  assert.deepEqual(circulation.listLoans({ status: 'returned' }).map(item => item.id), ['LN-0001']);
  assert.throws(() => circulation.listLoans({ status: 'lost' }), ValidationError);
});

test('renewals stop when overdue or at the limit', t => {
  const { circulation, clock } = setup(t);
  const loan = circulation.borrowBook({ memberId: 'MB-0001', bookId: 'BK-0001' });
  assert.equal(circulation.renewLoan(loan.id).dueDate, '2026-03-22');
  assert.equal(circulation.renewLoan(loan.id).dueDate, '2026-03-29');
  assert.throws(() => circulation.renewLoan(loan.id), StateError);
  clock.current = new Date('2026-03-30T00:00:00.000Z');
  const current = circulation.listLoans()[0];
  assert.equal(overdueDays(current, '2026-03-29'), 0);
  assert.equal(overdueDays(current, '2026-03-30'), 1);
  assert.equal(isLoanOverdue(current, '2026-03-30'), true);
  assert.equal(isLoanOverdue({ ...current, status: 'returned' }, '2026-03-30'), false);
});

test('a frozen member cannot borrow until unfrozen', t => {
  const { circulation, members } = setup(t);
  members.setStatus('MB-0001', 'frozen');
  assert.throws(() => circulation.borrowBook({ memberId: 'MB-0001', bookId: 'BK-0001' }), StateError);
  members.setStatus('MB-0001', 'active');
  assert.equal(circulation.borrowBook({ memberId: 'MB-0001', bookId: 'BK-0001' }).status, 'active');
});
