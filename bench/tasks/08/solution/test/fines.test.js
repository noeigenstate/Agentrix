import test from 'node:test';
import assert from 'node:assert/strict';
import { StateError, ValidationError } from '../src/core/errors.js';
import { createNoticeBus } from '../src/core/noticeBus.js';
import { createFineService } from '../src/features/fines.js';
import { createFineStore } from '../src/store/fineStore.js';
import { book, member, setup } from './helpers.js';

const finesOf = env => createFineService({
  ...env.stores, fines: createFineStore(env.dataDir), noticeBus: createNoticeBus(env.dataDir, { now: env.now }), now: env.now,
});

test('overdue loans are fined once a day and reruns change nothing', t => {
  const env = setup(t);
  book(env, 'Dune');
  member(env, 'Ann');
  const fines = finesOf(env);
  env.circulation.borrowBook({ memberId: 'MB-0001', bookId: 'BK-0001' });
  env.setDay('2026-03-17');
  assert.deepEqual(fines.assessOverdueFines(), { createdIds: ['FN-0001'], updatedIds: [], frozenMemberIds: [] });
  assert.deepEqual(fines.assessOverdueFines(), { createdIds: [], updatedIds: [], frozenMemberIds: [] });
  env.setDay('2026-03-18');
  assert.deepEqual(fines.assessOverdueFines().updatedIds, ['FN-0001']);
  assert.equal(fines.listFines()[0].amountCents, 300);
});

test('partial and full payment', t => {
  const env = setup(t);
  book(env, 'Dune');
  member(env, 'Ann');
  const fines = finesOf(env);
  env.circulation.borrowBook({ memberId: 'MB-0001', bookId: 'BK-0001' });
  env.setDay('2026-03-18');
  fines.assessOverdueFines();
  assert.throws(() => fines.payFine('FN-0001', 301), ValidationError);
  assert.equal(fines.payFine('FN-0001', 100).fine.status, 'open');
  assert.equal(fines.payFine('FN-0001', 200).fine.status, 'paid');
  assert.throws(() => fines.payFine('FN-0001', 1), StateError);
});

test('reaching the threshold freezes the member and paying below it unfreezes', t => {
  const env = setup(t);
  book(env, 'Dune');
  member(env, 'Ann');
  const fines = finesOf(env);
  env.circulation.borrowBook({ memberId: 'MB-0001', bookId: 'BK-0001' });
  env.setDay('2026-03-20');
  assert.deepEqual(fines.assessOverdueFines().frozenMemberIds, ['MB-0001']);
  assert.equal(env.members.getMember('MB-0001').status, 'frozen');
  assert.equal(fines.payFine('FN-0001', 1).unfrozen, true);
  assert.equal(fines.getMemberFineSummary('MB-0001').frozen, false);
  assert.equal(fines.waiveFine('FN-0001', { reason: 'goodwill' }).fine.status, 'waived');
});
