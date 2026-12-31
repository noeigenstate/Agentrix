// The whole hall as one JSON text, and making a hall equal to such a text.
import * as check from '../check.js';
import { HallError } from '../errors.js';
import {
  balanceOf, byText, collides, emptyWorld, heldBy, isClosed, isOccupying, keyOf, lacksCert, numberOf, reservedOf, SHARED, sponsored, stockOf,
} from '../model.js';
import { lists } from '../reports.js';

const COUNTERS = { nextBooking: ['booking', 'bookings'], nextClosure: ['closure', 'closures'], nextSeries: ['series', 'bookings'],
  nextTopup: ['topup', 'topups'] };
const cost = check.int(0, 10_000 * 32);
const isNull = check.oneOf(null);

const ROWS = {
  members: { id: check.personId, name: check.name, tier: check.oneOf('basic', 'pro'), balance: check.int(0) },
  machines: { id: check.id, name: check.name, rate: check.int(0, 10_000), buffer: check.buffer, guarded: check.flag },
  materials: { id: check.id, name: check.name, stock: check.int(0) },
  certs: { memberId: check.personId, machineId: check.id, until: check.time },
  rates: { machineId: check.id, from: check.slotTime, rate: check.int(0, 10_000) },
  allowances: { payerId: check.personId, memberId: check.personId, limit: check.int(1, 1_000_000) },
  topups: {
    id: check.numbered('P'), memberId: check.personId, points: check.int(1, 1_000_000), everyDays: check.int(1, 31),
    nextAt: check.slotTime, left: check.int(1, 100),
  },
  closures: { id: check.numbered('C'), machineId: check.id, start: check.slotTime, end: check.slotTime, reason: check.text },
  bookings: {
    id: check.numbered('B'), seriesId: check.nullOr(check.numbered('S')), memberId: check.personId, payerId: check.personId, machineId: check.id,
    start: check.slotTime, end: check.slotTime, materials: check.quantities(1), note: check.text,
    status: check.oneOf('waiting', 'offered', 'booked', 'active', 'done', 'missed', 'cancelled', 'expired'),
    cost, charged: check.nullOr(cost), offerUntil: check.nullOr(check.time), createdAt: check.time, closedAt: check.nullOr(check.time),
  },
};

const ended = { cost, charged: cost, offerUntil: isNull, closedAt: check.time };
const running = { cost, charged: isNull, offerUntil: isNull, closedAt: isNull };
const BY_STATUS = {
  waiting: { ...running, cost: check.oneOf(0) }, offered: { ...running, offerUntil: check.time }, booked: running, active: running,
  done: ended, missed: ended, cancelled: ended, expired: { ...ended, charged: check.oneOf(0) },
};

export function exportJson(state) {
  const counters = Object.fromEntries(Object.entries(COUNTERS).map(([name, [kind]]) => [name, state.next[kind]]));
  const { drafts, ...shared } = lists(state, false);
  return `${JSON.stringify({ format: 'makerhall', version: 1, rev: state.rev, at: state.at, ...counters, ...shared }, null, 2)}\n`;
}

const refuse = (problems) => { throw new HallError('IMPORT', 'the file has problems', { problems }); };

function readRoot(text) {
  const spec = {
    format: check.oneOf('makerhall'), version: check.oneOf(1), rev: check.time, at: check.time,
    ...Object.fromEntries(Object.keys(COUNTERS).map((name) => [name, check.int(1)])),
    ...Object.fromEntries(SHARED.map((name) => [name, { test: Array.isArray }])),
  };
  try {
    return check.shape(JSON.parse(text.replace(/^\uFEFF/, '')), spec);
  } catch {
    return refuse([{ path: '' }]);
  }
}

function checkCounters(root) {
  for (const [name, [kind, table]] of Object.entries(COUNTERS)) {
    const pattern = kind === 'series' ? check.numbered('S') : ROWS[table].id;
    const used = root[table].map((row) => (kind === 'series' ? row?.seriesId : row?.id)).filter(pattern.test).map(numberOf);
    if (used.some((number) => number >= root[name])) refuse([{ path: '' }]);
  }
}

function checkRow(table, row) {
  check.shape(row, ROWS[table]);
  if (table === 'closures') check.checkSpan(row);
  if (table === 'allowances' && row.payerId === row.memberId) check.invalid();
  if (table !== 'bookings') return;
  check.checkSpan(row, 32);
  const { cost: price, charged, offerUntil, closedAt, status } = row;
  check.shape({ cost: price, charged, offerUntil, closedAt }, BY_STATUS[status]);
  if (charged > price || offerUntil > row.start) check.invalid();
}

const isSound = (step) => {
  try {
    step();
    return true;
  } catch (error) {
    if (error instanceof HallError) return false;
    throw error;
  }
};

// Reads the file into a world of its own, or throws every object that is wrong.
function readWorld(root) {
  const world = emptyWorld(), problems = new Set();
  const items = SHARED.flatMap((table) => root[table].map((row, index) => ({ table, row, path: `${table}[${index}]` })));
  const drop = (item) => problems.add(item.path);
  const sound = () => items.filter((item) => !problems.has(item.path));

  const seen = Object.fromEntries(SHARED.map((table) => [table, new Set()]));
  for (const item of items) {
    const key = check.isObject(item.row) ? keyOf(item.table, item.row) : null;
    if (!isSound(() => checkRow(item.table, item.row)) || seen[item.table].has(key)) drop(item);
    seen[item.table].add(key);
  }

  for (const item of sound()) {
    const { memberId, payerId, machineId, materials = {} } = item.row;
    const known = [memberId, payerId].every((id) => id === undefined || seen.members.has(id)) && (machineId === undefined || seen.machines.has(machineId))
      && Object.keys(materials).every((id) => seen.materials.has(id));
    if (!known) drop(item);
  }

  for (const { table, row } of sound()) if (table !== 'bookings') world.tables[table].set(keyOf(table, row), row);
  for (const item of sound().filter(({ table }) => table === 'bookings')) {
    const { row } = item;
    const isUnpaid = row.payerId !== row.memberId && !world.tables.allowances.has(keyOf('allowances', row));
    const isJudged = isOccupying(row) && world.tables.machines.has(row.machineId);
    if (isJudged && (isUnpaid || lacksCert(world, row) || isClosed(world, row) || collides(world, row))) drop(item);
    else world.tables.bookings.set(row.id, row);
  }

  for (const { id, balance } of world.tables.members.values()) world.points.set(id, balance);
  for (const { id, stock } of world.tables.materials.values()) world.stock.set(id, stock);
  for (const item of sound()) {
    const { id } = item.row;
    if (item.table === 'members' && balanceOf(world, id) < heldBy(world, id)) drop(item);
    if (item.table === 'allowances' && item.row.limit < sponsored(world, item.row)) drop(item);
    if (item.table === 'materials' && stockOf(world, id) < reservedOf(world, id)) drop(item);
  }
  if (problems.size) refuse(items.filter((item) => problems.has(item.path)).map(({ path }) => ({ path })));
  return world;
}

const QUANTITIES = { members: ['points', 'balance'], materials: ['stock', 'stock'] };

export function importJson(draft, text) {
  const root = readRoot(text);
  checkCounters(root);
  const world = readWorld(root);
  const counts = { added: 0, updated: 0, removed: 0, unchanged: 0 };
  const changedIds = {};
  for (const [table, [account]] of Object.entries(QUANTITIES)) {
    const ids = [...new Set([...draft[account].keys(), ...world[account].keys()])].sort(byText);
    const differing = ids.map((id) => [id, (world[account].get(id) ?? 0) - (draft[account].get(id) ?? 0)]).filter(([, amount]) => amount !== 0);
    for (const [id, amount] of differing) draft.post(account, id, 'import', amount);
    changedIds[table] = new Set(differing.map(([id]) => id));
  }
  for (const table of SHARED) {
    for (const id of [...draft.tables[table].keys()].filter((key) => !world.tables[table].has(key))) {
      draft.put(table, id, null);
      counts.removed += 1;
    }
    for (const [id, { ...row }] of world.tables[table]) {
      if (QUANTITIES[table]) delete row[QUANTITIES[table][1]];
      const isNew = !draft.tables[table].has(id);
      draft.put(table, id, row);
      if (isNew) counts.added += 1;
      else counts[draft.differs(table, id) || changedIds[table]?.has(id) ? 'updated' : 'unchanged'] += 1;
    }
  }
  for (const [name, [kind]] of Object.entries(COUNTERS)) draft.next[kind] = Math.max(draft.next[kind], root[name]);
  return () => counts;
}
