// The hall's data and the rules that hold for any version of it. A world is { tables, points, stock }.
export const SLOT = 900_000;
export const HALF_HOUR = 2 * SLOT;
export const TWO_HOURS = 8 * SLOT;
export const DAY = 96 * SLOT;
// The lists that travel in an export; drafts stay with their hall.
export const SHARED = ['members', 'machines', 'materials', 'certs', 'rates', 'allowances', 'topups', 'closures', 'bookings'];
export const TABLES = [...SHARED, 'drafts'];
export const OCCUPYING = new Set(['offered', 'booked', 'active']);
export const QUOTA = { basic: 2, pro: 5 };

export const isOccupying = (booking) => OCCUPYING.has(booking.status);
export const isOpen = (booking) => booking.status === 'waiting' || isOccupying(booking);
export const numberOf = (id) => Number(id.slice(1));
export const byNumber = (a, b) => numberOf(a.id) - numberOf(b.id);
export const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const KEYS = {
  certs: ({ memberId, machineId }) => `${memberId}:${machineId}`,
  rates: ({ machineId, from }) => `${machineId}:${from}`,
  allowances: ({ payerId, memberId }) => `${payerId}:${memberId}`,
};
export const keyOf = (table, row) => (KEYS[table] ? KEYS[table](row) : row.id);
export const halfOf = (cost) => Math.ceil(cost / 2);
export const slotsOf = ({ start, end }) => (end - start) / SLOT;
export const overlaps = (a, b) => a.start < b.end && b.start < a.end;
export const sum = (items, amount) => items.reduce((total, item) => total + amount(item), 0);

export function emptyWorld() {
  return { tables: Object.fromEntries(TABLES.map((name) => [name, new Map()])), points: new Map(), stock: new Map() };
}

export function forkWorld({ tables, points, stock }) {
  return {
    tables: Object.fromEntries(TABLES.map((name) => [name, new Map(tables[name])])),
    points: new Map(points),
    stock: new Map(stock),
  };
}

const SORTERS = {
  certs: (a, b) => byText(a.memberId, b.memberId) || byText(a.machineId, b.machineId),
  rates: (a, b) => byText(a.machineId, b.machineId) || a.from - b.from,
  allowances: (a, b) => byText(a.payerId, b.payerId) || byText(a.memberId, b.memberId),
  topups: byNumber,
  closures: byNumber,
  bookings: byNumber,
};

export const inOrder = (table, rows) => rows.sort(SORTERS[table] ?? ((a, b) => byText(a.id, b.id)));
export const sortedRows = (world, table) => inOrder(table, [...world.tables[table].values()]);

export function occupying(world, exceptId) {
  return [...world.tables.bookings.values()].filter((row) => isOccupying(row) && row.id !== exceptId);
}

// Numeric-looking ids come first when an object is listed, so every list of materials is sorted here.
export const materialRows = (booking) => Object.entries(booking.materials).sort(([a], [b]) => byText(a, b));
const quantity = (booking, materialId) => (Object.hasOwn(booking.materials, materialId) ? booking.materials[materialId] : 0);

export const heldBy = (world, memberId, exceptId) =>
  sum(occupying(world, exceptId), (row) => (row.payerId === memberId ? row.cost : 0));
// What one member's bookings hold of another member's points.
export const sponsored = (world, { payerId, memberId }, exceptId) =>
  sum(occupying(world, exceptId), (row) => (row.payerId === payerId && row.memberId === memberId ? row.cost : 0));
export const reservedOf = (world, materialId, exceptId) =>
  sum(occupying(world, exceptId), (row) => quantity(row, materialId));
export const balanceOf = (world, memberId) => world.points.get(memberId) ?? 0;
export const stockOf = (world, materialId) => world.stock.get(materialId) ?? 0;

// The rate that holds when a booking starts: the last scheduled one by then, or the machine's own.
function rateAt(world, machineId, start) {
  const scheduled = [...world.tables.rates.values()].filter((row) => row.machineId === machineId && row.from <= start);
  return (scheduled.sort((a, b) => b.from - a.from)[0] ?? world.tables.machines.get(machineId)).rate;
}

export function priceOf(world, booking) {
  const rate = rateAt(world, booking.machineId, booking.start);
  const { tier } = world.tables.members.get(booking.memberId);
  return Math.ceil((rate * slotsOf(booking) * (tier === 'pro' ? 80 : 100)) / 100);
}

export function lacksCert(world, { memberId, machineId, end }) {
  if (!world.tables.machines.get(machineId).guarded) return false;
  const cert = world.tables.certs.get(keyOf('certs', { memberId, machineId }));
  return !cert || cert.until < end;
}

export const isClosed = (world, booking) =>
  [...world.tables.closures.values()].some((row) => row.machineId === booking.machineId && overlaps(row, booking));

export function collides(world, booking) {
  const gap = world.tables.machines.get(booking.machineId).buffer * 60_000;
  return occupying(world, booking.id).some((row) =>
    row.machineId === booking.machineId && booking.start < row.end + gap && row.start < booking.end + gap);
}

export const lacksMaterial = (world, booking) => Object.entries(booking.materials)
  .some(([id, qty]) => stockOf(world, id) - reservedOf(world, id, booking.id) < qty);

export const isUnsponsored = (world, booking, cost) => booking.payerId !== booking.memberId
  && sponsored(world, booking, booking.id) + cost > (world.tables.allowances.get(keyOf('allowances', booking))?.limit ?? -1);

// The first reason a booking may not take its slot, in the order callers are promised; null when it may.
export function refusal(world, booking, { now, quota = true }) {
  if (booking.start <= now) return 'TOO_LATE';
  if (lacksCert(world, booking)) return 'CERT';
  if (isClosed(world, booking) || collides(world, booking)) return 'BUSY';
  const member = world.tables.members.get(booking.memberId);
  if (quota && occupying(world, booking.id).filter((row) => row.memberId === member.id).length >= QUOTA[member.tier]) return 'QUOTA';
  const cost = priceOf(world, booking);
  if (isUnsponsored(world, booking, cost)) return 'PAYER';
  if (balanceOf(world, booking.payerId) - heldBy(world, booking.payerId, booking.id) < cost) return 'POINTS';
  return lacksMaterial(world, booking) ? 'STOCK' : null;
}

// When time changes a booking or a standing top-up, the only rows with a `nextAt`.
export function dueAt(row) {
  if (row.nextAt !== undefined) return row.nextAt;
  switch (row.status) {
    case 'waiting': return row.start;
    case 'offered': return row.offerUntil;
    case 'booked': return row.start + SLOT;
    case 'active': return row.end;
    default: return Infinity;
  }
}

// Whether anything breaks the rules every version has to meet: references, slots, points and stock.
export function isBroken(world) {
  const { members, machines, materials, certs, rates, allowances, topups, closures, bookings } = world.tables;
  const known = (row) => members.has(row.memberId) && machines.has(row.machineId);
  if (![...certs.values(), ...bookings.values()].every(known)) return true;
  if (![...allowances.values(), ...bookings.values()].every((row) => members.has(row.payerId) && members.has(row.memberId))) return true;
  if (![...closures.values(), ...rates.values()].every((row) => machines.has(row.machineId))) return true;
  if (![...topups.values()].every((row) => members.has(row.memberId))) return true;
  if ([...bookings.values()].some((row) => Object.keys(row.materials).some((id) => !materials.has(id)))) return true;
  if ([...world.points].some(([id, amount]) => amount !== 0 && !members.has(id))) return true;
  if ([...world.stock].some(([id, amount]) => amount !== 0 && !materials.has(id))) return true;
  if (occupying(world).some((row) => lacksCert(world, row) || isClosed(world, row) || collides(world, row) || isUnsponsored(world, row, row.cost))) return true;
  return [...members.keys()].some((id) => balanceOf(world, id) < heldBy(world, id))
    || [...materials.keys()].some((id) => stockOf(world, id) < reservedOf(world, id));
}
