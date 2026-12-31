// Everything a caller can do with a booking, and what happens to one when its time is up.
import * as check from '../check.js';
import { HallError } from '../errors.js';
import {
  byNumber, DAY, halfOf, isOccupying, isOpen, lacksMaterial, materialRows, priceOf, refusal, SLOT, slotsOf, TWO_HOURS,
} from '../model.js';
import { checkPatch, guardBase } from './catalog.js';

const { optional } = check;
const WAITABLE = new Set(['BUSY', 'QUOTA', 'PAYER', 'POINTS', 'STOCK']);
const byId = { id: check.numbered('B') };
const slotSpec = {
  memberId: check.personId, machineId: check.id, start: check.slotTime, end: check.slotTime,
  payerId: optional(check.personId), materials: optional(check.quantities(1), {}), note: optional(check.text, ''),
};
const span = (input) => check.checkSpan(input, 32);
const shown = (draft, id) => () => ({ booking: draft.tables.bookings.get(id) });
const wrongState = (booking) => { throw new HallError('STATE', `${booking.id} is ${booking.status}`); };

function findIn(draft, id, ...statuses) {
  const booking = draft.find('bookings', id);
  return statuses.includes(booking.status) ? booking : wrongState(booking);
}

function findNamed(draft, { memberId, payerId, machineId, materials }) {
  draft.find('members', memberId);
  if (payerId) draft.find('members', payerId);
  draft.find('machines', machineId);
  for (const id of Object.keys(materials)) draft.find('materials', id);
}

// Creates a booking, or a waiting one when `mayWait` allows it. Throws the reason when it creates neither.
function place(draft, input, mayWait) {
  const booking = {
    id: null, seriesId: null, payerId: input.memberId, ...input, status: 'booked', cost: 0, charged: null, offerUntil: null, createdAt: draft.now, closedAt: null,
  };
  const reason = refusal(draft, booking, { now: draft.now });
  if (!reason) booking.cost = priceOf(draft, booking);
  else if (mayWait && WAITABLE.has(reason)) booking.status = 'waiting';
  else throw new HallError(reason, `the booking was refused: ${reason}`);
  booking.id = draft.newId('booking');
  return draft.put('bookings', booking.id, booking);
}

// Ends a booking: takes the points and the materials used, and closes it.
export function closeBooking(draft, { id, payerId, materials }, status, charged, used = () => 0) {
  draft.patch('bookings', id, { status, charged, offerUntil: null, closedAt: draft.now });
  draft.post('points', payerId, 'charge', -charged, id);
  for (const [materialId, qty] of materialRows({ materials })) draft.post('stock', materialId, 'use', -used(materialId, qty), id);
}

const allUsed = (materialId, qty) => qty;

// What the passing of time does to a booking whose due time has come.
export const DUE = {
  waiting: { op: 'expire', run: (draft, booking) => closeBooking(draft, booking, 'expired', 0) },
  offered: { op: 'expire', run: (draft, booking) => closeBooking(draft, booking, 'expired', 0) },
  booked: { op: 'miss', run: (draft, booking) => closeBooking(draft, booking, 'missed', halfOf(booking.cost)) },
  active: { op: 'complete', run: (draft, booking) => closeBooking(draft, booking, 'done', booking.cost, allUsed) },
};

function cancelOne(draft, booking) {
  const isLate = booking.status === 'booked' && booking.start - draft.now < TWO_HOURS;
  closeBooking(draft, booking, 'cancelled', isLate ? halfOf(booking.cost) : 0);
}

export const bookings = {
  book: {
    spec: { ...slotSpec, wait: optional(check.flag, false) },
    check: span,
    run(draft, { wait, ...input }) {
      findNamed(draft, input);
      return shown(draft, place(draft, input, wait).id);
    },
  },

  bookSeries: {
    spec: { ...slotSpec, everyDays: check.int(1, 31), count: check.int(2, 12), onBusy: optional(check.oneOf('fail', 'skip', 'wait'), 'fail') },
    check: span,
    run(draft, { everyDays, count, onBusy, start, end, ...input }) {
      findNamed(draft, input);
      const seriesId = draft.newId('series'), ids = [], skipped = [];
      let firstError = null;
      for (let index = 0; index < count; index += 1) {
        const shift = index * everyDays * DAY;
        try {
          ids.push(place(draft, { ...input, seriesId, start: start + shift, end: end + shift }, onBusy === 'wait').id);
        } catch (error) {
          if (onBusy !== 'skip' || !WAITABLE.has(error.code)) throw error;
          firstError ??= error;
          skipped.push(start + shift);
        }
      }
      if (!ids.length) throw firstError;
      return () => ({ seriesId, bookings: ids.map((id) => draft.tables.bookings.get(id)), skipped });
    },
  },

  confirm: {
    spec: byId,
    run(draft, { id }) {
      findIn(draft, id, 'offered');
      draft.patch('bookings', id, { status: 'booked', offerUntil: null });
      return shown(draft, id);
    },
  },

  move: {
    spec: { ...byId, start: check.slotTime, end: check.slotTime, machineId: optional(check.id) },
    check: span,
    run(draft, { id, ...slot }) {
      const booking = draft.find('bookings', id);
      if (slot.machineId) draft.find('machines', slot.machineId);
      findIn(draft, id, 'booked');
      if (booking.start - draft.now < TWO_HOURS) throw new HallError('TOO_LATE', 'the booking starts too soon');
      const moved = { ...booking, ...slot };
      const reason = refusal(draft, moved, { now: draft.now, quota: false });
      if (reason) throw new HallError(reason, `the move was refused: ${reason}`);
      draft.patch('bookings', id, { ...slot, cost: priceOf(draft, moved) });
      return shown(draft, id);
    },
  },

  updateBooking: {
    spec: { ...byId, note: optional(check.text), materials: optional(check.quantities(1)) },
    check: checkPatch,
    mergeable: true,
    run(draft, { id, ...fields }) {
      const booking = draft.find('bookings', id);
      for (const materialId of Object.keys(fields.materials ?? {})) draft.find('materials', materialId);
      guardBase(draft, 'bookings', id, fields);
      if (fields.materials && !isOpen(booking)) wrongState(booking);
      const updated = draft.patch('bookings', id, fields);
      if (fields.materials && isOccupying(updated) && lacksMaterial(draft, updated)) throw new HallError('STOCK', 'not enough material');
      return shown(draft, id);
    },
  },

  cancel: {
    spec: byId,
    run(draft, { id }) {
      cancelOne(draft, findIn(draft, id, 'waiting', 'offered', 'booked'));
      return shown(draft, id);
    },
  },

  cancelSeries: {
    spec: { seriesId: check.numbered('S'), from: optional(check.time, 0) },
    run(draft, { seriesId, from }) {
      const series = [...draft.tables.bookings.values()].filter((row) => row.seriesId === seriesId).sort(byNumber);
      if (!series.length) throw new HallError('NOT_FOUND', `there is no series ${seriesId}`);
      const open = series.filter((row) => isOpen(row) && row.status !== 'active' && row.start >= from);
      if (!open.length) throw new HallError('STATE', 'nothing left to cancel');
      for (const booking of open) cancelOne(draft, booking);
      return () => ({ bookings: open.map(({ id }) => draft.tables.bookings.get(id)) });
    },
  },

  checkIn: {
    spec: byId,
    run(draft, { id }) {
      const booking = findIn(draft, id, 'booked');
      if (draft.now < booking.start - SLOT) throw new HallError('TOO_EARLY', 'the booking has not begun');
      const inUse = [...draft.tables.bookings.values()].some((row) => row.status === 'active' && row.machineId === booking.machineId);
      if (inUse) throw new HallError('BUSY', 'the machine is still in use');
      draft.patch('bookings', id, { status: 'active' });
      return shown(draft, id);
    },
  },

  finish: {
    spec: { ...byId, used: optional(check.quantities(0), {}) },
    run(draft, { id, used }) {
      const booking = draft.find('bookings', id);
      const isOver = ([materialId, qty]) => !Object.hasOwn(booking.materials, materialId) || qty > booking.materials[materialId];
      if (booking.status !== 'active') wrongState(booking);
      if (Object.entries(used).some(isOver)) check.invalid('more was used than was booked');
      const slots = slotsOf(booking), usedSlots = Math.min(slots, Math.max(1, Math.ceil((draft.now - booking.start) / SLOT)));
      closeBooking(draft, booking, 'done', Math.ceil((booking.cost * usedSlots) / slots),
        (materialId, qty) => (Object.hasOwn(used, materialId) ? used[materialId] : qty));
      return shown(draft, id);
    },
  },
};
