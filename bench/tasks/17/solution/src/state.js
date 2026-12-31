// The state a list of changes adds up to. Everything a hall knows comes from applying its changes in order.
import { byNumber, emptyWorld } from './model.js';

export function emptyState() {
  return {
    ...emptyWorld(), rev: 0, at: 0, next: { booking: 1, closure: 1, series: 1, topup: 1 },
    changes: [], ledger: [], notices: [], stacks: new Map(), requests: new Map(),
  };
}

function applyEdit(tables, { table, id, fields, add }) {
  if (add) tables[table].set(id, add);
  else if (fields) {
    const row = { ...tables[table].get(id) };
    for (const [name, [, after]] of Object.entries(fields)) row[name] = after;
    tables[table].set(id, row);
  } else tables[table].delete(id);
}

function noticesOf(tables, { rev, at, actor, edits }) {
  return edits.filter((edit) => edit.table === 'bookings' && !(edit.fields && !edit.fields.status)).sort(byNumber)
    .map(({ id, fields, add, drop }) => {
      const [from, to] = fields ? fields.status : [drop?.status ?? null, add?.status ?? null];
      return { rev, at, memberId: (add ?? drop ?? tables.bookings.get(id)).memberId, bookingId: id, from, to };
    })
    .filter((notice) => notice.memberId !== actor);
}

function moveStacks(state, { rev, actor, op, reverses }) {
  if (actor === 'system') return;
  const stack = state.stacks.get(actor) ?? { undo: [], redo: [] };
  state.stacks.set(actor, stack);
  if (op === 'undo') {
    stack.undo = stack.undo.filter((done) => done !== reverses);
    stack.redo.push(rev);
  } else {
    if (op === 'redo') stack.redo.pop();
    else stack.redo = [];
    stack.undo.push(rev);
  }
}

export function applyChange(state, change) {
  const { rev, at, request } = change;
  for (const edit of change.edits) applyEdit(state.tables, edit);
  for (const entry of change.entries) {
    const balances = state[entry.account];
    balances.set(entry.ownerId, (balances.get(entry.ownerId) ?? 0) + entry.amount);
    state.ledger.push({ seq: state.ledger.length + 1, rev, at, ...entry });
  }
  for (const notice of noticesOf(state.tables, change)) state.notices.push({ seq: state.notices.length + 1, ...notice });
  moveStacks(state, change);
  if (request) state.requests.set(request.id, request);
  state.changes.push(change);
  Object.assign(state, { rev, at, next: { ...change.next } });
  return state;
}

export const replay = (changes) => changes.reduce(applyChange, emptyState());
export const stateAt = (state, rev) => (rev === state.rev ? state : replay(state.changes.slice(0, rev)));
