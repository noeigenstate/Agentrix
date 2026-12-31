// One change being prepared on a copy of the state. finish() turns it into the record that is stored, replayed and undone.
import { isDeepStrictEqual } from 'node:util';
import { HallError } from './errors.js';
import { byNumber, forkWorld, isOpen, priceOf, refusal, HALF_HOUR } from './model.js';

const LETTERS = { booking: 'B', closure: 'C', series: 'S', topup: 'P' };
const BALANCES = { points: 'points', stock: 'stock' };

export class Draft {
  constructor(state, { now, actor, op, base = null }) {
    Object.assign(this, forkWorld(state), { state, now, actor, op, base, target: null, reverses: null });
    this.entries = [];
    this.next = { ...state.next };
    this.touched = new Map();
  }

  // Runs one step that either happens as a whole or leaves the draft as it was, and throws.
  attempt(step) {
    const before = { ...forkWorld(this), entries: [...this.entries], next: { ...this.next }, touched: new Map(this.touched) };
    try {
      return step();
    } catch (error) {
      Object.assign(this, before);
      throw error;
    }
  }

  find(table, id) {
    const row = this.tables[table].get(id);
    if (!row) throw new HallError('NOT_FOUND', `${id} is not in ${table}`);
    return row;
  }

  put(table, id, row) {
    this.touched.set(`${table} ${id}`, [table, id]);
    if (row) this.tables[table].set(id, row);
    else this.tables[table].delete(id);
    return row;
  }

  patch(table, id, fields) {
    return this.put(table, id, { ...this.find(table, id), ...fields });
  }

  post(account, ownerId, kind, amount, bookingId = null) {
    if (amount === 0) return;
    const balances = this[BALANCES[account]];
    balances.set(ownerId, (balances.get(ownerId) ?? 0) + amount);
    this.entries.push({ account, ownerId, kind, amount, bookingId });
  }

  newId(kind) {
    const id = LETTERS[kind] + this.next[kind];
    this.next[kind] += 1;
    return id;
  }

  // Offers each waiting booking its slot when it can have it now, lowest number first.
  offerWaiting() {
    const waiting = [...this.tables.bookings.values()].filter((row) => row.status === 'waiting').sort(byNumber);
    for (const row of waiting) {
      if (refusal(this, row, { now: this.now })) continue;
      const offerUntil = Math.min(this.now + HALF_HOUR, row.start);
      this.patch('bookings', row.id, { status: 'offered', cost: priceOf(this, row), offerUntil });
    }
  }

  differs(table, id) {
    return !isDeepStrictEqual(this.state.tables[table].get(id), this.tables[table].get(id));
  }

  edits() {
    const list = [];
    for (const [table, id] of this.touched.values()) {
      const before = this.state.tables[table].get(id), after = this.tables[table].get(id);
      if (before && after) {
        const names = Object.keys(after).filter((name) => !isDeepStrictEqual(before[name], after[name]));
        if (names.length) list.push({ table, id, fields: Object.fromEntries(names.map((name) => [name, [before[name], after[name]]])) });
      } else if (after) list.push({ table, id, add: after });
      else if (before) list.push({ table, id, drop: before });
    }
    return list;
  }

  // The change record, or null when nothing is different from before. Undo and redo always leave one.
  finish() {
    this.offerWaiting();
    const edits = this.edits();
    if (this.target === null && !edits.length && !this.entries.length && isDeepStrictEqual(this.next, this.state.next)) return null;
    const { now: at, actor, op, target, reverses, entries, next } = this;
    return { rev: this.state.rev + 1, at, actor, op, target, reverses, edits, entries, next };
  }
}

// Puts a booking back in the queue when its slot no longer meets the closures and certificates.
export function requeue(draft, isUnmet) {
  const unmet = [...draft.tables.bookings.values()].filter((row) => isOpen(row) && row.status !== 'waiting' && isUnmet(row));
  if (unmet.some((row) => row.status === 'active' || row.start <= draft.now)) throw new HallError('BUSY', 'a booking is in use');
  for (const row of unmet) draft.patch('bookings', row.id, { status: 'waiting', cost: 0, offerUntil: null });
}
