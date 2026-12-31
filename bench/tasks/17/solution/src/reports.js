// What callers can read: a version of the hall, its accounts and what is still free.
import { isDeepStrictEqual } from 'node:util';
import * as check from './check.js';
import { HallError } from './errors.js';
import {
  balanceOf, byText, collides, DAY, heldBy, inOrder, isClosed, keyOf, lacksCert, materialRows, reservedOf, SLOT, sortedRows, stockOf, sum, TABLES,
} from './model.js';
import { stateAt } from './state.js';

const { optional } = check;
const sinceSpec = { after: optional(check.time, 0) };
const pageSpec = { ...sinceSpec, limit: optional(check.int(1, 1000), 100) };
const spanSpec = { from: check.time, to: check.time };
const checkOrder = ({ from, to }) => { if (from >= to) check.invalid('from must be before to'); };

const BOOKING_FIELDS = ['id', 'seriesId', 'memberId', 'payerId', 'machineId', 'start', 'end', 'materials', 'note', 'status', 'cost', 'charged',
  'offerUntil', 'createdAt', 'closedAt'];

function showBooking(row) {
  const shown = Object.fromEntries(BOOKING_FIELDS.map((name) => [name, row[name]]));
  return { ...shown, materials: Object.fromEntries(materialRows(row)) };
}

// The lists of a version. `derived` adds what bookings hold of points and stock.
export function lists(state, derived = true) {
  const rows = (table, show) => sortedRows(state, table).map(show);
  return {
    members: rows('members', ({ id, name, tier }) =>
      ({ id, name, tier, balance: balanceOf(state, id), ...(derived && { held: heldBy(state, id) }) })),
    machines: rows('machines', ({ id, name, rate, buffer, guarded }) => ({ id, name, rate, buffer, guarded })),
    materials: rows('materials', ({ id, name }) =>
      ({ id, name, stock: stockOf(state, id), ...(derived && { reserved: reservedOf(state, id) }) })),
    certs: rows('certs', ({ memberId, machineId, until }) => ({ memberId, machineId, until })),
    rates: rows('rates', ({ machineId, from, rate }) => ({ machineId, from, rate })),
    allowances: rows('allowances', ({ payerId, memberId, limit }) => ({ payerId, memberId, limit })),
    topups: rows('topups', ({ id, memberId, points, everyDays, nextAt, left }) => ({ id, memberId, points, everyDays, nextAt, left })),
    closures: rows('closures', ({ id, machineId, start, end, reason }) => ({ id, machineId, start, end, reason })),
    bookings: rows('bookings', showBooking),
    drafts: rows('drafts', ({ id, base, steps }) => ({ id, base, steps })),
  };
}

export function versionOf(state, rev) {
  if (rev === undefined) return state;
  if (rev > state.rev) throw new HallError('NOT_FOUND', `there is no version ${rev}`);
  return stateAt(state, rev);
}

// How one list differs between two versions, in the list's own order.
function diffTable(table, before, after) {
  const [old, now] = [before, after].map((rows) => new Map(rows.map((row) => [keyOf(table, row), row])));
  return inOrder(table, [...new Map([...old, ...now]).values()]).flatMap((row) => {
    const id = keyOf(table, row), was = old.get(id), is = now.get(id);
    if (!was || !is) return [{ table, id, change: is ? 'added' : 'removed', fields: [] }];
    const fields = Object.keys(is).filter((name) => !isDeepStrictEqual(was[name], is[name])).sort(byText);
    return fields.length ? [{ table, id, change: 'changed', fields }] : [];
  });
}

const within = (at, { from, to }) => at >= from && at < to;

function find(state, table, id) {
  if (!state.tables[table].has(id)) throw new HallError('NOT_FOUND', `${id} is not in ${table}`);
}

export const reports = {
  state: {
    spec: { rev: optional(check.time), at: optional(check.time) },
    check: ({ rev, at }) => { if (rev !== undefined && at !== undefined) check.invalid('give rev or at, not both'); },
    run(state, { rev, at }) {
      const version = versionOf(state, at === undefined ? rev : state.changes.filter((change) => change.at <= at).length);
      return { rev: version.rev, at: version.at, ...lists(version) };
    },
  },

  diff: {
    spec: spanSpec,
    run(state, { from, to }) {
      const [before, after] = [from, to].map((rev) => lists(versionOf(state, rev)));
      return TABLES.flatMap((table) => diffTable(table, before[table], after[table]));
    },
  },

  history: {
    spec: { ...pageSpec, actor: optional(check.id) },
    run: (state, { after, limit, actor }) => state.changes.slice(after)
      .filter((change) => actor === undefined || change.actor === actor)
      .slice(0, limit)
      .map(({ rev, at, actor: by, op, target }) => ({ rev, at, actor: by, op, target })),
  },

  changes: {
    spec: pageSpec,
    run(state, { after, limit }) {
      const changes = state.changes.slice(after, after + limit);
      return { changes, rev: state.rev, more: after + changes.length < state.rev };
    },
  },

  ledger: {
    spec: { ...sinceSpec, account: optional(check.oneOf('points', 'stock')), ownerId: optional(check.id) },
    run: (state, { after, account, ownerId }) => state.ledger.filter((entry) => entry.seq > after
      && (account === undefined || entry.account === account) && (ownerId === undefined || entry.ownerId === ownerId)),
  },

  notices: {
    spec: { ...sinceSpec, memberId: optional(check.personId) },
    run: (state, { after, memberId }) =>
      state.notices.filter((notice) => notice.seq > after && (memberId === undefined || notice.memberId === memberId)),
  },

  statement: {
    spec: { ...spanSpec, memberId: check.personId },
    check: checkOrder,
    run(state, { memberId, from, to }) {
      find(state, 'members', memberId);
      const all = state.ledger.filter((entry) => entry.account === 'points' && entry.ownerId === memberId);
      const total = (until) => sum(all.filter((entry) => entry.at < until), (entry) => entry.amount);
      return { memberId, opening: total(from), closing: total(to), entries: all.filter((entry) => within(entry.at, { from, to })) };
    },
  },

  usage: {
    spec: spanSpec,
    check: checkOrder,
    run(state, span) {
      const bookings = [...state.tables.bookings.values()].filter((row) => row.closedAt !== null && within(row.closedAt, span));
      const spent = state.ledger.filter((entry) => entry.account === 'points' && entry.bookingId !== null && within(entry.at, span));
      return sortedRows(state, 'machines').map(({ id }) => {
        const mine = bookings.filter((row) => row.machineId === id);
        const count = (status) => mine.filter((row) => row.status === status).length;
        const points = sum(spent.filter((entry) => state.tables.bookings.get(entry.bookingId)?.machineId === id), (entry) => -entry.amount);
        return {
          machineId: id, done: count('done'), missed: count('missed'), cancelled: count('cancelled'), expired: count('expired'), points,
        };
      });
    },
  },

  freeSlots: {
    spec: { ...spanSpec, machineId: check.id, slots: check.int(1, 32), memberId: optional(check.personId) },
    check(input) {
      checkOrder(input);
      if (input.to - input.from > 31 * DAY) check.invalid('at most 31 days at a time');
    },
    run(state, { machineId, from, to, slots, memberId }, now) {
      find(state, 'machines', machineId);
      if (memberId !== undefined) find(state, 'members', memberId);
      const free = [];
      for (let start = Math.ceil(from / SLOT) * SLOT; start + slots * SLOT <= to; start += SLOT) {
        const wanted = { id: null, machineId, memberId, start, end: start + slots * SLOT };
        const isBarred = memberId !== undefined && lacksCert(state, wanted);
        if (start > now && !isBarred && !isClosed(state, wanted) && !collides(state, wanted)) free.push(start);
      }
      return free;
    },
  },
};
