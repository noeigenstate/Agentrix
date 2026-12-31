import type { ProjectTerminal, RoleConfig, RoutingConfig, Seat, SeatId, SeatMap, SeatModel, TeamRole } from '../../shared/types';
import { nextRoleId, validCustomRoleId } from '../../../electron/features/routing/role-rules.mjs';
import { adapterOfModel, modelSeatFast } from '../../../electron/features/routing/seat-rules.mjs';
import { callSources, isRunning, type RowItem } from './subagent-splits.ts';
import { resolveSeatId, rowFor } from './routing-seats.ts';
import { RESEARCHER } from './position-seats.ts';
import type { PositionPanes } from '../../../electron/shared/positions.mjs';

// Adding, removing and setting several team roles as one change of the draft: what a batch changes and puts back. Pure.

// The most of one role a single batch adds: a slip of the number box cannot fill the team.
export const MAX_COPIES = 20;

// The library's ticked roles, each with the text of its number box; anchor is the one ticked last, where a Shift range starts.
export type LibraryPicks = { counts: Record<SeatId, string>; anchor: SeatId | null };
export const NO_PICKS: LibraryPicks = { counts: {}, anchor: null };
export type RolePick = { role: TeamRole; count: number };

export const canCopy = (role: TeamRole) => role.kind !== 'lead' && !role.locked.includes('copy') && !role.deprecated;
// A retired role can come back to the team, but takes no copies.
export const canAdd = (role: TeamRole) => canCopy(role) || !role.enabled && !role.locked.includes('enabled');
export const copyCount = (text: string) => Math.min(MAX_COPIES, Math.max(1, Math.trunc(Number(text)) || 1));
export const pickedRoles = (roles: readonly TeamRole[], { counts }: LibraryPicks): RolePick[] => roles.flatMap(role =>
  Object.hasOwn(counts, role.id) && canAdd(role) ? [{ role, count: canCopy(role) ? copyCount(counts[role.id]) : 1 }] : []);

// The ids after one is pressed: it alone turns, or with Shift every one from the anchor to it takes its new state.
export function pickRange(order: readonly SeatId[], picked: readonly SeatId[], anchor: SeatId | null, id: SeatId, shift: boolean): SeatId[] {
  const from = shift && anchor !== null ? order.indexOf(anchor) : -1, to = order.indexOf(id);
  const turned = from < 0 || to < 0 ? [id] : order.slice(Math.min(from, to), Math.max(from, to) + 1);
  const rest = picked.filter(item => !turned.includes(item));
  return picked.includes(id) ? rest : [...rest, ...turned];
}

export function tickRoles(picks: LibraryPicks, order: readonly SeatId[], id: SeatId, shift: boolean): LibraryPicks {
  const ids = pickRange(order, Object.keys(picks.counts), picks.anchor, id, shift);
  return { counts: Object.fromEntries(ids.map(item => [item, picks.counts[item] ?? '1'])), anchor: id };
}

// A copy is numbered after the shipped role it comes from.
export const copyId = (from: TeamRole, taken: Iterable<SeatId>): SeatId => nextRoleId(from.source === 'custom' ? from.from ?? 'role' : from.id, taken);

// What the team's seat file may hold, and how main measures it for a save (call-seat.cjs SEAT_BYTES, team-roles.cjs maxSeatSnapshotBytes): the
// largest lead there can be, then every enabled role. tests/seats-batch-models.test.cjs holds the two together. Its text is plain ASCII.
const SEAT_BYTES = 15360;
const LARGEST_LEAD = { model: 'm'.repeat(160), effort: 'e'.repeat(32), fast: 'ultrafast', ultracode: true, agentModel: 'sonnet' };
function seatBytes(id: SeatId, { definition, fresh }: TeamRole, seat: Seat | undefined, catalog: SeatModel[]) {
  if (!seat) return 0;
  const { manifest } = adapterOfModel(seat.model), { aliases } = manifest.models;
  const alias = seat.model.includes('[') ? undefined : aliases.find(item => item === seat.model) ?? [...aliases].sort((a, b) => b.length - a.length)[0];
  const fast = seat.fast && seat.fast !== 'ultrafast' ? modelSeatFast(seat.fast, manifest, rowFor(catalog, seat.model)) : seat.fast;
  // Without its braces, with a comma.
  return JSON.stringify({ [id]: { ...seat, fast, agentModel: alias ?? null, access: definition?.access ?? 'scoped', fresh, card: '0'.repeat(32) } }).length - 1;
}
type Team = { enabled: TeamRole[]; working: SeatMap; catalog: SeatModel[]; taken: readonly SeatId[]; remote: boolean };
// How many of the picked roles and copies the team still takes, in their order.
export function roomFor(picks: readonly RolePick[], { enabled, working, catalog, taken, remote }: Team): number {
  const lead = { ...LARGEST_LEAD, ...(!remote && { roleDir: 'x'.repeat(512) }) }, ids = new Set(taken);
  let bytes = JSON.stringify({ format: 'agentrix.seat-map', version: 1, seats: { orchestrator: lead } }).length, room = 0;
  for (const role of enabled) if (role.kind !== 'lead') bytes += seatBytes(role.id, role, working[role.id], catalog);
  for (const { role, count } of picks) for (let index = 0; index < count; index++) {
    const id = role.enabled || index ? copyId(role, ids) : role.id;
    bytes += seatBytes(id, role, working[role.id], catalog);
    if (bytes > SEAT_BYTES) return room;
    ids.add(id); room++;
  }
  return room;
}

// As one role leaves by its own menu: the owner's own role is deleted, a shipped one leaves the team and stays in the library.
export function withoutRoles(config: RoutingConfig, removed: readonly TeamRole[]): RoutingConfig {
  const roles = { ...config.roles };
  for (const role of removed) {
    if (role.source === 'custom') delete roles[role.id];
    else roles[role.id] = { ...roles[role.id], enabled: false };
  }
  return { ...config, roles };
}

// The draft's last batch, kept with the draft until it is saved or taken back: the names it is told by, each role it changed as it was before and
// after, and the seats, the team and the order it was made in.
type Entries = Record<SeatId, RoleConfig | undefined>;
export type Batch = {
  kind: 'add' | 'remove' | 'set'; names: Record<SeatId, string>; before: Entries; after: Entries; seats: SeatMap; team: SeatId[]; order: { before?: SeatId[]; after?: SeatId[] };
};
export function batchOf(kind: Batch['kind'], names: Batch['names'], draft: { config: RoutingConfig; working: SeatMap; team: SeatId[] }, next: RoutingConfig): Batch {
  const { config, working, team } = draft, ids = Object.keys({ ...config.roles, ...next.roles }).filter(id => config.roles[id] !== next.roles[id]);
  const held = ({ roles }: RoutingConfig) => Object.fromEntries(ids.map(id => [id, roles[id]]));
  return { kind, names, before: held(config), after: held(next), seats: working, team, order: { before: config.order, after: next.order } };
}
// A merge gave one of its roles another id and name: the name is no change of the owner's own.
export function renamedBatch(batch: Batch, from: SeatId, to: SeatId, name?: string): Batch {
  const now = (id: SeatId) => id === from ? to : id, moved = <T,>(map: Record<SeatId, T>) => Object.fromEntries(Object.entries(map).map(([id, value]) => [now(id), value]));
  const entries = (map: Entries): Entries => { const next = moved(map); return name && next[to] ? { ...next, [to]: { ...next[to], name } } : next; };
  const names = moved(batch.names), { before, after } = batch.order;
  return { ...batch, names: name && names[to] ? { ...names, [to]: name } : names, before: entries(batch.before), after: entries(batch.after),
    seats: moved(batch.seats), team: batch.team.map(now), order: { before: before?.map(now), after: after?.map(now) } };
}
// Roles that now are as another save left them are no longer the batch's to take back. None left: no batch.
export function batchWithout(batch: Batch, ids: readonly SeatId[]): Batch | null {
  if (!ids.some(id => Object.hasOwn(batch.before, id))) return batch;
  const left = <T,>(map: Record<SeatId, T>) => Object.fromEntries(Object.entries(map).filter(([id]) => !ids.includes(id))), names = left(batch.names);
  return Object.keys(names).length ? { ...batch, names, before: left(batch.before), after: left(batch.after) } : null;
}

type Field = keyof RoleConfig;
const SEAT_FIELDS = ['model', 'effort', 'fast', 'ultracode'] as const;
const fieldsOf = (...roles: RoleConfig[]) => Object.keys(Object.assign({}, ...roles)) as Field[];
const isSeatField = (field: Field) => (SEAT_FIELDS as readonly Field[]).includes(field);
// A speed or Ultracode left out is off.
const sameField = (field: Field, a: RoleConfig, b: RoleConfig) => field === 'fast' || field === 'ultracode' ? (a[field] || false) === (b[field] || false)
  : JSON.stringify(a[field]) === JSON.stringify(b[field]);
const some = <T extends Field>(fields: readonly T[], from: RoleConfig, take: (field: T) => boolean): RoleConfig =>
  Object.fromEntries(fields.filter(field => take(field) && from[field] !== undefined).map(field => [field, from[field]]));

// A depth or speed belongs to the model it was set for. Once one of the four was set after the batch, the others go back to what the role ran with only
// while that is still its model; on another one everything stays as it is now, since the two models' settings need not fit together.
function undoneSeat(now: RoleConfig, before: RoleConfig, after: RoleConfig, seat?: Seat): RoleConfig {
  const same = (a: RoleConfig, b: RoleConfig) => SEAT_FIELDS.every(field => sameField(field, a, b));
  if (same(now, after)) return some(SEAT_FIELDS, before, () => true);
  const later = (field: Field) => !sameField(field, now, after);
  if (same(before, after) || !seat || later('model') || now.model !== seat.model) return some(SEAT_FIELDS, now, () => true);
  return { ...some(SEAT_FIELDS, seat, field => !later(field)), ...some(SEAT_FIELDS, now, later) };
}
function undoneRole(id: SeatId, now: RoleConfig | undefined, { before: { [id]: was }, after: { [id]: made }, seats }: Batch): RoleConfig | undefined {
  if (!now) return made ? undefined : was;
  if (!made) return now;
  if (!was && validCustomRoleId(id)) return undefined;
  const before = was ?? {}, back = (field: Field) => !sameField(field, before, made) && sameField(field, now, made);
  const fields = fieldsOf(now, before).filter(field => !isSeatField(field));
  const role = { ...some(fields, now, field => !back(field)), ...some(fields, before, back), ...undoneSeat(now, before, made, seats[id]) };
  return was || Object.keys(role).length ? role : undefined;
}
// A removed role the order has lost since goes back after the one it followed.
function undoneOrder(now: SeatId[] | undefined, { kind, before, team, order }: Batch) {
  if (String(now ?? '') === String(order.after ?? '')) return order.before;
  if (!now || kind === 'set') return now;
  if (kind === 'add') return now.filter(id => !Object.hasOwn(before, id));
  const next = [...now];
  team.forEach((id, index) => {
    if (!Object.hasOwn(before, id) || next.includes(id)) return;
    const previous = team.slice(0, index).reverse().find(item => next.includes(item));
    next.splice(previous ? next.indexOf(previous) + 1 : 0, 0, id);
  });
  return next;
}
// Takes back what the batch itself changed. Whatever was set after it stays, on its roles too, except on a role the batch added, which goes: see undoLosses.
export function undoBatch({ order: now, ...config }: RoutingConfig, batch: Batch): RoutingConfig {
  const roles = { ...config.roles }, order = undoneOrder(now, batch);
  for (const id of Object.keys(batch.before)) {
    const role = undoneRole(id, roles[id], batch);
    if (role) roles[id] = role; else delete roles[id];
  }
  return { ...config, roles, ...(order && { order }) };
}
// The added roles that were changed since, with the fields taking the batch back would lose.
export type Loss = { name: string; fields: Field[] };
export const undoLosses = ({ roles }: RoutingConfig, { before, after }: Batch): Loss[] => Object.entries(after).flatMap(([id, made]) => {
  const now = roles[id];
  if (!now || !made || before[id] || !validCustomRoleId(id)) return [];
  const fields = fieldsOf(made, now).filter(field => !sameField(field, now, made));
  return fields.length ? [{ name: now.name ?? id, fields }] : [];
});

// A save stops the turn of a lead's conversation Agentrix runs, also one that waits for the owner's answer.
const inTurn = ({ cliActive, nativeMode, needsInput, mainTurn, codexActivity }: ProjectTerminal) =>
  cliActive && !!nativeMode && (needsInput != null || (mainTurn?.state ?? codexActivity) === 'working');
// working: a call of the role runs now, or the lead is in a turn; open: it has only calls held or waiting for the owner, not handed back yet.
export type BusyRoles = Record<SeatId, 'working' | 'open'>;
// panes: with two positions each lead is told by its own pane.
export function busyRoles(terminals: readonly ProjectTerminal[], ids: readonly SeatId[], panes?: PositionPanes | null): BusyRoles {
  const busy: BusyRoles = {}, lead = 'orchestrator', turnIn = (pane?: string) => terminals.some(terminal => (!pane || terminal.id === pane) && inTurn(terminal));
  if (ids.includes(lead) && turnIn(panes?.manager)) busy[lead] = 'working';
  if (panes && ids.includes(RESEARCHER) && turnIn(panes.researcher)) busy[RESEARCHER] = 'working';
  for (const { calls } of callSources(terminals)) for (const { items } of calls) for (const item of items as RowItem[]) {
    if (!item.seat || item.state === 'done' || item.endedAt != null) continue;
    const id = resolveSeatId(item.seat, ids, item.baseSeat);
    if (ids.includes(id) && busy[id] !== 'working') busy[id] = isRunning(item) && !item.awaiting ? 'working' : 'open';
  }
  return busy;
}
