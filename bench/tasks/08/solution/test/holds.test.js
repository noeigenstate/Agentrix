import test from 'node:test';
import assert from 'node:assert/strict';
import { StateError } from '../src/core/errors.js';
import { createNoticeBus } from '../src/core/noticeBus.js';
import { createHoldService } from '../src/features/holds.js';
import { createHoldStore } from '../src/store/holdStore.js';
import { book, member, setup } from './helpers.js';

function holdsOf(env) {
  const noticeBus = createNoticeBus(env.dataDir, { now: env.now });
  const holds = createHoldService({ ...env.stores, holds: createHoldStore(env.dataDir), circulation: env.circulation, noticeBus, now: env.now });
  return { holds, noticeBus };
}

test('a hold waits for a borrowed book, becomes ready on return and is claimed as a loan', t => {
  const env = setup(t);
  book(env, 'Dune');
  member(env, 'Ann');
  member(env, 'Bob');
  const { holds, noticeBus } = holdsOf(env);
  assert.throws(() => holds.placeHold({ memberId: 'MB-0002', bookId: 'BK-0001' }), StateError);
  const loan = env.circulation.borrowBook({ memberId: 'MB-0001', bookId: 'BK-0001' });
  assert.equal(holds.placeHold({ memberId: 'MB-0002', bookId: 'BK-0001' }).position, 1);
  env.circulation.returnBook(loan.id);
  const ready = holds.fulfillNextHold('BK-0001');
  assert.deepEqual([ready.status, ready.expiresAt], ['ready', '2026-03-04']);
  assert.equal(noticeBus.list({ memberId: 'MB-0002' })[0].message, 'Hold HD-0001 for "Dune" is ready for pickup until 2026-03-04');
  const claimed = holds.claimHold('HD-0001');
  assert.deepEqual([claimed.hold.status, claimed.hold.loanId, claimed.loan.memberId], ['fulfilled', 'LN-0002', 'MB-0002']);
});

test('a stale ready hold expires and the next one is promoted', t => {
  const env = setup(t);
  book(env, 'Dune');
  for (const name of ['Ann', 'Bob', 'Cid']) member(env, name);
  const { holds } = holdsOf(env);
  const loan = env.circulation.borrowBook({ memberId: 'MB-0001', bookId: 'BK-0001' });
  holds.placeHold({ memberId: 'MB-0002', bookId: 'BK-0001' });
  holds.placeHold({ memberId: 'MB-0003', bookId: 'BK-0001' });
  env.circulation.returnBook(loan.id);
  holds.fulfillNextHold('BK-0001');
  env.setDay('2026-03-04');
  assert.deepEqual(holds.expireStaleHolds(), { expiredIds: [], promotedIds: [] });
  env.setDay('2026-03-05');
  assert.deepEqual(holds.expireStaleHolds(), { expiredIds: ['HD-0001'], promotedIds: ['HD-0002'] });
  assert.equal(holds.cancelHold('HD-0002').promotedHold, null);
});
