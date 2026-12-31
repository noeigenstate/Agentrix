// Undo and redo: a new change that turns an earlier one round, field by field and entry by entry.
import { isDeepStrictEqual } from 'node:util';
import { HallError } from '../errors.js';
import { dueAt, isBroken } from '../model.js';

const conflict = (message) => { throw new HallError('UNDO_CONFLICT', message); };

function reverseEdit(draft, { table, id, fields, add, drop }) {
  const row = draft.tables[table].get(id);
  if (drop) {
    if (row) conflict(`${id} exists again`);
    draft.put(table, id, drop);
  } else if (add) {
    if (!row || !isDeepStrictEqual(row, add)) conflict(`${id} has changed since`);
    draft.put(table, id, null);
  } else {
    if (!row || Object.entries(fields).some(([name, [, after]]) => !isDeepStrictEqual(row[name], after))) conflict(`${id} has changed since`);
    draft.patch(table, id, Object.fromEntries(Object.entries(fields).map(([name, [before]]) => [name, before])));
  }
}

// The change `kind` ('undo' or 'redo') turns round for this actor: the last one, or the one that goes back to version `wanted`.
function reversible({ stacks, changes }, actor, kind, wanted) {
  const stack = (stacks.get(actor)?.[kind] ?? []).map((rev) => ({ change: changes[rev - 1], target: changes[rev - 1].target ?? rev }));
  const found = wanted === undefined ? stack.at(-1) : stack.find(({ target }) => target === wanted);
  if (!found) throw new HallError('NOTHING', `${actor} has nothing to ${kind}`);
  return found;
}

export function reverse(draft, wanted) {
  const { change, target } = reversible(draft.state, draft.actor, draft.op, wanted);
  Object.assign(draft, { target, reverses: change.rev });
  for (const edit of change.edits) reverseEdit(draft, edit);
  for (const { account, ownerId, amount, bookingId } of change.entries) draft.post(account, ownerId, draft.op, -amount, bookingId);
  if (isBroken(draft)) conflict('the result would break a rule');
  const isRestored = ({ table, fields, drop }) => (table === 'topups' && drop) || (table === 'bookings' && (drop || fields?.status));
  if (change.edits.filter(isRestored).some(({ table, id }) => dueAt(draft.tables[table].get(id)) <= draft.now)) {
    throw new HallError('UNDO_TOO_LATE', 'something would come back after its time');
  }
  return () => ({ target });
}
