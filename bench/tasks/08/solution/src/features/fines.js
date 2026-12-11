import { toUtcDate, toUtcIso } from '../core/clock.js';
import { NotFoundError, StateError, ValidationError } from '../core/errors.js';
import { byCreatedAtThenId, compareIds } from '../core/id.js';
import { formatCents } from '../core/text.js';
import { optionalString, requireEnum, requireNonEmptyString } from '../core/validate.js';
import { overdueDays } from '../domain/loanRules.js';
import { DEFAULT_POLICY } from '../domain/policy.js';
import { FINE_STATUSES, remainingCents } from '../store/fineStore.js';

const sum = (items, pick) => items.reduce((total, item) => total + pick(item), 0);

export function createFineService({ fines, loans, members, noticeBus, policy = DEFAULT_POLICY, now = () => new Date() }) {
  const requireRecord = (store, kind, id) => {
    const record = store.get(id);
    if (!record) throw new NotFoundError(`${kind} ${id} not found`);
    return record;
  };
  const unpaidOf = memberId => sum(fines.listByMember(memberId).filter(fine => fine.status === 'open'), remainingCents);

  // Freezes an active member owing at least the threshold, unfreezes a frozen one owing less; returns what changed.
  function syncFreeze(memberId) {
    const member = members.get(memberId);
    const unpaidCents = unpaidOf(memberId);
    const status = unpaidCents >= policy.freezeThresholdCents ? 'frozen' : 'active';
    if (!member || member.status === status) return null;
    members.update(memberId, { status, updatedAt: toUtcIso(now()) });
    noticeBus.publish({
      type: `member.${status === 'frozen' ? 'frozen' : 'unfrozen'}`, memberId,
      message: `Member ${memberId} ${status === 'frozen' ? 'frozen' : 'unfrozen'}: unpaid ${formatCents(unpaidCents)}`,
      payload: { memberId, unpaidCents },
    });
    return status;
  }

  const publishAssessed = fine => noticeBus.publish({
    type: 'fine.assessed', memberId: fine.memberId,
    message: `Fine ${fine.id} for loan ${fine.loanId}: ${formatCents(fine.amountCents)}`,
    payload: { fineId: fine.id, loanId: fine.loanId, amountCents: fine.amountCents, overdueDays: fine.overdueDays },
  });

  // Brings one loan's fine up to its current target; returns 'created', 'updated' or null.
  function assessLoan(loan, at) {
    const asOf = loan.status === 'returned' ? loan.returnedAt.slice(0, 10) : toUtcDate(now());
    const days = overdueDays(loan, asOf);
    if (days <= 0) return null;
    const target = Math.min(days * policy.dailyFineCents, policy.maxFineCents);
    const existing = fines.getByLoanId(loan.id);
    if (!existing) {
      publishAssessed(fines.create({
        loanId: loan.id, memberId: loan.memberId, bookId: loan.bookId, overdueDays: days, amountCents: target,
        paidCents: 0, waivedCents: 0, status: 'open', createdAt: at, updatedAt: at, settledAt: null,
        history: [{ action: 'assessed', amountCents: target, note: '', at }],
      }));
      return 'created';
    }
    if (target <= existing.amountCents) return null;
    const reopen = existing.status !== 'open';
    publishAssessed(fines.update(existing.id, {
      overdueDays: days, amountCents: target, updatedAt: at,
      ...(reopen ? { status: 'open', settledAt: null } : {}),
      history: [...existing.history, { action: 'assessed', amountCents: target - existing.amountCents, note: '', at }],
    }));
    return 'updated';
  }

  // Shared by payFine and waiveFine: records the settlement, publishes it, then rechecks the member's freeze.
  function settle(fineId, change) {
    const fine = requireRecord(fines, 'fine', fineId);
    if (fine.status !== 'open') throw new StateError(`fine ${fineId} is ${fine.status}`);
    const { patch, entry, notice } = change(fine, remainingCents(fine));
    const at = toUtcIso(now());
    const settled = remainingCents({ ...fine, ...patch }) === 0;
    const updated = fines.update(fineId, {
      ...patch, status: settled ? patch.status ?? 'paid' : 'open', updatedAt: at, settledAt: settled ? at : null,
      history: [...fine.history, { ...entry, at }],
    });
    noticeBus.publish({ ...notice(updated), memberId: updated.memberId });
    return { fine: updated, unfrozen: syncFreeze(updated.memberId) === 'active' };
  }

  return {
    assessOverdueFines() {
      const at = toUtcIso(now());
      const createdIds = [];
      const updatedIds = [];
      for (const loan of loans.list().sort((a, b) => compareIds(a.id, b.id))) {
        const outcome = assessLoan(loan, at);
        if (outcome) (outcome === 'created' ? createdIds : updatedIds).push(fines.getByLoanId(loan.id).id);
      }
      const memberIds = [...new Set(fines.list().map(fine => fine.memberId))].sort(compareIds);
      const frozenMemberIds = memberIds.filter(memberId => syncFreeze(memberId) === 'frozen');
      return { createdIds, updatedIds, frozenMemberIds };
    },

    payFine(fineId, amountCents, { note = '' } = {}) {
      return settle(fineId, (fine, remaining) => {
        if (!Number.isSafeInteger(amountCents) || amountCents < 1 || amountCents > remaining) {
          throw new ValidationError(`amountCents must be a whole number of cents from 1 to ${remaining}`);
        }
        return {
          patch: { paidCents: fine.paidCents + amountCents },
          entry: { action: 'paid', amountCents, note: optionalString(note, 'note', { max: 200 }) },
          notice: updated => ({
            type: 'fine.paid', message: `Paid ${formatCents(amountCents)} on fine ${fineId}`,
            payload: { fineId, amountCents, remainingCents: remainingCents(updated) },
          }),
        };
      });
    },

    waiveFine(fineId, { reason } = {}) {
      return settle(fineId, (fine, remaining) => {
        const cleanReason = requireNonEmptyString(reason, 'reason', { max: 200 });
        return {
          patch: { waivedCents: fine.waivedCents + remaining, status: 'waived' },
          entry: { action: 'waived', amountCents: remaining, note: cleanReason },
          notice: () => ({ type: 'fine.waived', message: `Fine ${fineId} waived`, payload: { fineId, waivedCents: remaining, reason: cleanReason } }),
        };
      });
    },

    getMemberFineSummary(memberId) {
      const member = requireRecord(members, 'member', memberId);
      const memberFines = fines.listByMember(memberId);
      const open = memberFines.filter(fine => fine.status === 'open');
      return {
        memberId, memberStatus: member.status,
        totalAssessedCents: sum(memberFines, fine => fine.amountCents),
        totalPaidCents: sum(memberFines, fine => fine.paidCents),
        totalWaivedCents: sum(memberFines, fine => fine.waivedCents),
        unpaidCents: sum(open, remainingCents), openFineCount: open.length, frozen: member.status === 'frozen',
      };
    },

    listFines({ memberId, status } = {}) {
      if (status !== undefined) requireEnum(status, 'status', FINE_STATUSES);
      return fines.list(fine => (memberId === undefined || fine.memberId === memberId) && (status === undefined || fine.status === status))
        .sort(byCreatedAtThenId);
    },
  };
}
