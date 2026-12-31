// Points and stock moved by hand. Booking charges are posted where a booking ends.
import * as check from '../check.js';
import { HallError } from '../errors.js';
import { balanceOf, DAY, heldBy, reservedOf, stockOf } from '../model.js';

function takePoints(draft, memberId, kind, points) {
  draft.find('members', memberId);
  if (points < 0 && balanceOf(draft, memberId) - heldBy(draft, memberId) + points < 0) throw new HallError('POINTS', 'not enough points');
  draft.post('points', memberId, kind, points);
}

// Pays one round of a standing top-up; the last round removes it.
export function payTopup(draft, { id, memberId, points, everyDays, nextAt, left }) {
  draft.post('points', memberId, 'topup', points);
  if (left === 1) draft.put('topups', id, null);
  else draft.patch('topups', id, { nextAt: nextAt + everyDays * DAY, left: left - 1 });
}

export const accounts = {
  addTopup: {
    spec: {
      memberId: check.personId, points: check.int(1, 1_000_000), everyDays: check.int(1, 31), from: check.slotTime, count: check.int(1, 100),
    },
    run(draft, { memberId, points, everyDays, from, count }) {
      draft.find('members', memberId);
      if (from <= draft.now) throw new HallError('TOO_LATE', 'the first top-up would already be due');
      const id = draft.newId('topup');
      const topup = draft.put('topups', id, { id, memberId, points, everyDays, nextAt: from, left: count });
      return () => ({ topup });
    },
  },
  stopTopup: {
    spec: { id: check.numbered('P') },
    run(draft, { id }) {
      draft.find('topups', id);
      draft.put('topups', id, null);
    },
  },
  grant: {
    spec: { memberId: check.personId, points: check.amount },
    run: (draft, { memberId, points }) => takePoints(draft, memberId, 'grant', points),
  },
  transfer: {
    spec: { fromId: check.personId, toId: check.personId, points: check.int(1, 1_000_000) },
    check: ({ fromId, toId }) => { if (fromId === toId) check.invalid('both members are the same'); },
    run(draft, { fromId, toId, points }) {
      draft.find('members', toId);
      takePoints(draft, fromId, 'transfer', -points);
      takePoints(draft, toId, 'transfer', points);
    },
  },
  restock: {
    spec: { materialId: check.id, qty: check.amount },
    run(draft, { materialId, qty }) {
      draft.find('materials', materialId);
      if (qty < 0 && stockOf(draft, materialId) - reservedOf(draft, materialId) + qty < 0) throw new HallError('STOCK', 'not enough stock');
      draft.post('stock', materialId, 'restock', qty);
    },
  },
};
