import { addUtcDays, toUtcDate, toUtcIso } from '../core/clock.js';
import { ConflictError, NotFoundError, StateError } from '../core/errors.js';
import { byCreatedAtThenId, compareIds } from '../core/id.js';
import { requireEnum } from '../core/validate.js';
import { countAvailableCopies } from '../domain/bookRules.js';
import { DEFAULT_POLICY } from '../domain/policy.js';
import { HOLD_STATUSES } from '../store/holdStore.js';

export function createHoldService({ holds, books, members, loans, circulation, noticeBus, policy = DEFAULT_POLICY, now = () => new Date() }) {
  const requireRecord = (store, kind, id) => {
    const record = store.get(id);
    if (!record) throw new NotFoundError(`${kind} ${id} not found`);
    return record;
  };
  const waitingQueue = bookId => holds.list(hold => hold.bookId === bookId && hold.status === 'waiting').sort(byCreatedAtThenId);
  // Copies on the shelf that no ready hold has claimed yet.
  const freeCopies = book => countAvailableCopies(book, loans.listActive())
    - holds.list(hold => hold.bookId === book.id && hold.status === 'ready').length;
  const withPosition = hold => ({
    ...hold, position: hold.status === 'waiting' ? waitingQueue(hold.bookId).findIndex(item => item.id === hold.id) + 1 : null,
  });

  function fulfillNextHold(bookId) {
    const book = requireRecord(books, 'book', bookId);
    const [next] = waitingQueue(bookId);
    if (book.archived || freeCopies(book) <= 0 || !next) return null;
    const at = now();
    const expiresAt = addUtcDays(toUtcDate(at), policy.holdPickupDays);
    const hold = holds.update(next.id, { status: 'ready', readyAt: toUtcIso(at), expiresAt });
    noticeBus.publish({
      type: 'hold.ready', memberId: hold.memberId,
      message: `Hold ${hold.id} for "${book.title}" is ready for pickup until ${expiresAt}`,
      payload: { holdId: hold.id, bookId, expiresAt },
    });
    return hold;
  }

  return {
    placeHold({ memberId, bookId } = {}) {
      const member = requireRecord(members, 'member', memberId);
      const book = requireRecord(books, 'book', bookId);
      if (book.archived) throw new StateError(`book ${bookId} is archived`);
      if (member.status !== 'active') throw new StateError(`member ${memberId} is ${member.status}`);
      const memberHolds = holds.listOpenByMember(memberId);
      if (memberHolds.length >= policy.maxActiveHoldsPerMember) throw new StateError(`member ${memberId} has too many open holds`);
      if (loans.listActive(loan => loan.memberId === memberId && loan.bookId === bookId).length) {
        throw new ConflictError(`member ${memberId} already has book ${bookId}`);
      }
      if (memberHolds.some(hold => hold.bookId === bookId)) throw new ConflictError(`member ${memberId} already holds book ${bookId}`);
      if (freeCopies(book) > 0) throw new StateError(`book ${bookId} has a copy available`);
      const hold = holds.create({
        bookId, memberId, status: 'waiting', createdAt: toUtcIso(now()),
        readyAt: null, expiresAt: null, fulfilledAt: null, cancelledAt: null, loanId: null,
      });
      return withPosition(hold);
    },

    fulfillNextHold,

    // Ready holds whose pickup day has passed expire; each freed book is then offered down its queue.
    expireStaleHolds() {
      const today = toUtcDate(now());
      const stale = holds.list(hold => hold.status === 'ready' && hold.expiresAt < today)
        .sort((a, b) => compareIds(a.bookId, b.bookId) || compareIds(a.id, b.id));
      for (const hold of stale) {
        holds.update(hold.id, { status: 'expired' });
        noticeBus.publish({ type: 'hold.expired', memberId: hold.memberId, message: `Hold ${hold.id} expired`, payload: { holdId: hold.id, bookId: hold.bookId } });
      }
      const promotedIds = [];
      for (const bookId of new Set(stale.map(hold => hold.bookId))) {
        for (let promoted = fulfillNextHold(bookId); promoted; promoted = fulfillNextHold(bookId)) promotedIds.push(promoted.id);
      }
      return { expiredIds: stale.map(hold => hold.id), promotedIds };
    },

    claimHold(holdId) {
      const hold = requireRecord(holds, 'hold', holdId);
      if (hold.status !== 'ready') throw new StateError(`hold ${holdId} is ${hold.status}`);
      if (hold.expiresAt < toUtcDate(now())) throw new StateError(`hold ${holdId} expired on ${hold.expiresAt}`);
      const loan = circulation.borrowBook({ memberId: hold.memberId, bookId: hold.bookId });
      return { hold: holds.update(holdId, { status: 'fulfilled', fulfilledAt: toUtcIso(now()), loanId: loan.id }), loan };
    },

    cancelHold(holdId) {
      const before = requireRecord(holds, 'hold', holdId);
      if (before.status !== 'waiting' && before.status !== 'ready') throw new StateError(`hold ${holdId} is ${before.status}`);
      const hold = holds.update(holdId, { status: 'cancelled', cancelledAt: toUtcIso(now()) });
      noticeBus.publish({ type: 'hold.cancelled', memberId: hold.memberId, message: `Hold ${holdId} cancelled`, payload: { holdId, bookId: hold.bookId } });
      return { hold, promotedHold: before.status === 'ready' ? fulfillNextHold(hold.bookId) : null };
    },

    listHolds({ bookId, memberId, status } = {}) {
      if (status !== undefined) requireEnum(status, 'status', HOLD_STATUSES);
      return holds.list(hold => (bookId === undefined || hold.bookId === bookId) && (memberId === undefined || hold.memberId === memberId)
        && (status === undefined || hold.status === status)).sort(byCreatedAtThenId).map(withPosition);
    },
  };
}
