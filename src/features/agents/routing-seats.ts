import type { CallRow } from './subagent-splits.ts';
import type { AgentProvider } from '../../shared/agent-events';
import type {
  FastMode, RoleAccess, RoleConfig, RoleDefinition, RoutingConfig, Seat, SeatId, SeatIssue, SeatMap, SeatModel,
  SeatRole, SeatsInfo, SeatsSaveError, TeamRole,
} from '../../shared/types';
import { aliasTarget, routingRoleName } from '../../shared/routing-command.ts';
import { effortWord, fastValue, fastWord, isFast } from '../../shared/fast-mode.ts';
import { adapterOf, adapterOfModel, adapters, agentOfModel, canonicalModelId, localModel } from '../../../electron/features/cli-adapters/registry.mjs';
import {
  allowsUltracode, baseSeatId, EFFORT, effortRuledOut, modelSeatFast, namesNoModel, orchestrationMode, rankByName, releaseOf, resolveSeatFast, unsupportedEffort, validModel,
} from '../../../electron/features/routing/seat-rules.mjs';

import { compactOrder, nextRoleId, orderRoles, ROLE_TEXT_LIMITS, roleLocks, validCustomRoleId } from '../../../electron/features/routing/role-rules.mjs';
import { cleanDiscussion, DISCUSSION, sameDiscussion } from './discussion-setting.ts';
import { followsLead, isSplit, RESEARCHER } from './position-seats.ts';
export { DISCUSSION, discussionProblem, discussionRefusal, sameDiscussion } from './discussion-setting.ts';
export { draftLeads, isSplit, namedRoles, RESEARCHER } from './position-seats.ts';
export { privateDraft, projectDraft, unsavedProjects, windowOpens, type DraftBatch, type Drafts, type ScopeDraft } from './seats-draft.ts';
export { takeQuit, takeTab, teamColumn } from './team-column.ts';

export { agentOfModel, allowsUltracode };

// Main sends a saved speed that is none as it was read (model-seats.cjs writtenFast): the role is stopped until the owner sets one, so no edit reads it as off.
export const unreadSpeed = (fast?: FastMode) => fast !== undefined && fast !== fastValue(fast);
const keptSpeed = (fast?: FastMode): FastMode => unreadSpeed(fast) ? fast! : fastValue(fast);
// The speed a saved seat runs at, by the rule main reports an adjusted one with (model-seats.cjs seatIssues): a saved speed the model's list rules out stays saved and is off.
export function runningFast({ catalog = [], routing }: SeatsInfo, seat: Seat): FastMode {
  if (unreadSpeed(seat.fast)) return seat.fast!;
  const { manifest } = adapterOfModel(seat.model), row = modelRow(catalog, seat.model);
  const unread = routing?.remote && manifest.models.sshRoutingCatalog && (!row?.available || !row.listed);
  return fastValue(unread ? seat.fast : modelSeatFast(seat.fast, manifest, row));
}
// An accepted seat as it runs.
function acceptedSeat(info: SeatsInfo, id: SeatId): Seat | undefined {
  const seat = info.effective[id];
  return seat && { ...seat, fast: runningFast(info, seat) };
}
export function displayedSeat(info: SeatsInfo, id: SeatId) {
  return id === info.lead && info.current?.[id] || acceptedSeat(info, id);
}

export const seatSettingText = (seat: Seat, model: string, t: (text: string) => string) =>
  [model, effortWord(seat.effort, t), fastWord(seat.fast, t), seat.ultracode && 'Ultracode'].filter(Boolean).join(' · ');

// The dialog checks seat edits before saving. Main still validates saves and the dialog shows its refusal.
export type SlotId = SeatId;
export type Scope = 'template' | 'project';
type EditRefusal = 'unknown-model' | 'unavailable' | 'same' | 'effort' | 'fast' | 'ultrafast' | 'invalid-id' | 'not-a-model';
export type Edit = { ok: true; map: SeatMap } | { ok: false; reason: EditRefusal };


// A shorter name for a small tile: "Opus (follows latest)" is "Opus (latest)"; the menu and the list keep the full text.
export const shortLabel = (label: string) => label.replace(/\s*\(follows latest\)$/i, ' (latest)');
// Where the menu of a ⋯ goes: under its button and level with its right edge, else above it, else on the roomier side; it never leaves the viewport and scrolls inside it (maxHeight).
export function menuPlacement(anchor: { right: number; top: number; bottom: number }, view: { width: number; height: number }, rows: number) {
  const margin = 16, gap = 4;
  const limit = Math.max(0, view.height - margin * 2);
  const right = Math.max(margin, Math.round(view.width - anchor.right));
  const top = Math.max(margin, Math.ceil(anchor.bottom + gap)), bottom = Math.max(margin, Math.ceil(view.height - anchor.top + gap));
  const below = Math.max(0, view.height - margin - top), above = Math.max(0, view.height - margin - bottom);
  const need = Math.min(rows * 40 + 80, 480, limit);
  if (below >= need || below >= above) return { right, top, maxHeight: Math.min(below, 480) };
  return { right, bottom, maxHeight: Math.min(above, 480) };
}
export const getSlot = (map: SeatMap, slot: SlotId): Seat | undefined => map[slot];
export const withSlot = (map: SeatMap, slot: SlotId, seat: Seat): SeatMap => ({ ...map, [slot]: seat });
export const sameSeat = (a?: Seat, b?: Seat) => !!a && !!b && a.model === b.model && a.effort === b.effort
  && keptSpeed(a.fast) === keptSpeed(b.fast) && !!a.ultracode === !!b.ultracode;
export const modelRow = (catalog: SeatModel[], model: string) => {
  const id = canonicalModelId(model);
  return catalog.find(row => row.model === id);
};
// A model the catalog does not know is not judged unavailable.
export const isAvailable = (catalog: SeatModel[], model: string) => modelRow(catalog, model)?.available !== false;
// An agent that is not installed cannot run its models: its rows are greyed with the reason, whatever the list says.
export const withInstalled = (catalog: SeatModel[], installed: SeatsInfo['installed'] | undefined, reasonOf: (family: AgentProvider) => string): SeatModel[] =>
  catalog.map(row => installed && installed[row.family] === false && row.available ? { ...row, available: false, reason: reasonOf(row.family) } : row);
// The last read of this provider's list failed, and nothing says its program is missing or too old: what was known before stays pickable.
export function listReadFailed(info: SeatsInfo, family: AgentProvider): boolean {
  const error = info.catalogErrors?.[family], state = info.cliStates?.[family] ?? (info.installed[family] ? 'ready' : 'missing');
  return !!error && error !== 'cli_required' && error !== 'cli_outdated' && (state === 'ready' || state === 'refused');
}
// An alias (opus) and the newest listed id of its tier (claude-opus-5-5) are one model; a [1m] or date suffix does not make another.
const bare = (model: string) => model.replace(/\[[^\]]*\]$/, '');
export function canonicalModel(catalog: SeatModel[], model: string): string {
  const id = bare(canonicalModelId(model));
  return bare(aliasTarget(catalog, id) ?? id).replace(/-\d{8}$/, '');
}
export const sameModel = (catalog: SeatModel[], a: string, b: string) => a === b || canonicalModel(catalog, a) === canonicalModel(catalog, b);
// Whether a run used the model it was asked for, as main's runtimes judge it: its CLI picks the release of an alias, so any release of the line is it.
export const ranModel = (catalog: SeatModel[], asked: string, actual: string) => sameModel(catalog, asked, actual) || releaseOf(actual)?.[1] === asked;
// An unlisted model takes its adapter's base efforts. Whether it runs fast is unknown until a model list says so: an adapter that can
// set fast does not mean this model has it, so the dialog does not offer it; a fast chosen before stays chosen.
const customRow = (model: string): SeatModel & { effortsReason: 'unknown' } => {
  const { manifest } = adapterOfModel(model);
  return { model, label: model, family: manifest.id, efforts: [...manifest.models.efforts], fast: false, fastReason: 'unknown',
    effortsReason: 'unknown', rank: rankByName(model), available: true, source: 'custom' };
};
// The catalog's row, or the row a valid typed-in id would get.
export const rowFor = (catalog: SeatModel[], model: string) =>
  modelRow(catalog, model) ?? (validModel(model) ? customRow(canonicalModelId(model)) : undefined);
// The issues main reported for a slot.
export const issuesOf = (info: SeatsInfo, slot: SlotId): SeatIssue[] => (info.issues ?? []).filter(issue => issue.slot === slot);
// How long ago a model list was read, as a unit and a count for the dialog to word.
export function ageOf(at: number | null, now: number): { unit: 'never' | 'now' | 'min' | 'hour' | 'day'; count: number } {
  if (!at) return { unit: 'never', count: 0 };
  const minutes = Math.max(0, Math.floor((now - at) / 60000));
  return minutes < 1 ? { unit: 'now', count: 0 } : minutes < 60 ? { unit: 'min', count: minutes } : minutes < 2880 ? { unit: 'hour', count: Math.floor(minutes / 60) } : { unit: 'day', count: Math.floor(minutes / 1440) };
}
// When ageOf's words for `at` next change: the next whole minute of the age, from an hour on the next whole hour, from two days on the next whole day.
export function ageChange(at: number | null, now: number) {
  if (!at) return null;
  const ms = Math.max(0, now - at), step = ms < 3_600_000 ? 60_000 : ms < 172_800_000 ? 3_600_000 : 86_400_000;
  return at + (Math.floor(ms / step) + 1) * step;
}

export const configFor = (info: SeatsInfo, scope: Scope): RoutingConfig =>
  scope === 'template' ? info.template : info.config ?? info.template;
// What a scope is edited against. The template belongs to this computer, also beside an SSH project, whose own answer tells of its server.
export const infoFor = (info: SeatsInfo, scope: Scope): SeatsInfo => scope === 'template' && info.thisComputer
  ? { ...info, ...info.thisComputer, config: null, remoteRefusals: {}, routing: { ...info.routing, remote: false } } : info;
// The template as it was just written, for a window whose next read has not come.
export const withTemplate = (info: SeatsInfo, template: RoutingConfig): SeatsInfo =>
  ({ ...info, template, ...(info.thisComputer && { thisComputer: { ...info.thisComputer, template } }) });
export const startScope = (_info: SeatsInfo, projectId?: string): Scope => projectId ? 'project' : 'template';
// The saved version a draft of this scope starts from: the project file's digest, or main's digest of the template or an SSH project's settings.
type SavedInfo = SeatsInfo & { savedDigests?: Partial<Record<Scope, string>> };
export const savedDigest = (info: SeatsInfo, scope: Scope): string | null =>
  scope === 'project' && !info.routing.remote ? info.routing.digest : (info as SavedInfo).savedDigests?.[scope] ?? null;
export const withSavedDigest = (info: SeatsInfo, scope: Scope, digest?: string): SeatsInfo =>
  digest ? { ...info, savedDigests: { ...(info as SavedInfo).savedDigests, [scope]: digest } } as SavedInfo : info;

// Main sends the shipped text beside a definition the open project replaced.
type SentRole = TeamRole & { definitionEnglish?: RoleDefinition; shipped?: { definition: RoleDefinition; definitionEnglish: RoleDefinition } };
// A shipped role's text in this draft: the draft's own, else the shipped one. info.roles holds the open project's, which is not the template's.
function draftText({ shipped, ...role }: SentRole, own?: RoleDefinition): TeamRole {
  return own ? { ...role, definition: own, definitionEnglish: own } as SentRole : { ...role, ...shipped };
}

// Copies of a role follow their number, x-qa-2 before x-qa-10, as main orders them (team-roles.cjs byNumber).
const numbers = new Intl.Collator('en', { numeric: true });
const byNumber = (a: SeatId, b: SeatId) => numbers.compare(a, b) || (a < b ? -1 : Number(a > b));

// The draft's roles in shipped order: main sends its roles in the active order, and shippedOrder puts them back.
function shippedDraft(info: SeatsInfo, config: RoutingConfig): TeamRole[] {
  const byId = new Map(info.roles.map(role => [role.id, role]));
  const shipped = (info.shippedOrder ?? info.roles.map(role => role.id)).flatMap(id => {
    const role = byId.get(id);
    return role && role.source !== 'custom' ? [role] : [];
  });
  const overrides = Object.keys(config.roles).sort(byNumber).map(id => [id, config.roles[id]] as const);
  const roles = shipped.flatMap(role => {
    const values = config.roles[role.id];
    const defaultEnabled = role.defaultEnabled === true, defaultFresh = role.defaultFresh === true;
    const base = { ...draftText(role, values?.definition), defaultEnabled, defaultFresh, enabled: role.locked.includes('enabled') ? defaultEnabled : values?.enabled ?? defaultEnabled,
      fresh: role.locked.includes('fresh') ? defaultFresh : values?.fresh ?? defaultFresh };
    const copies = overrides.filter(([, value]) => value.from === role.id).map(([id, value]) => customRole(id, value, base));
    return [base, ...copies];
  });
  // A role made without copying names no parent: it runs with Developer's model until it picks its own, as main resolves it.
  const developer = shipped.find(role => role.id === 'developer') ?? shipped[0];
  const orphans = overrides.filter(([id, value]) => !value.from && value.definition && !shipped.some(role => role.id === id));
  return [...roles, ...(developer ? orphans.map(([id, value]) =>
    customRole(id, value, { ...developer, defaultFresh: false, fresh: false })) : [])];
}

// A custom role keeps its parent's place and seat. As in main's team rules, a role that may change files is an author;
// a read-only one is a reviewer when it starts fresh and a member otherwise.
function customRole(id: SeatId, value: RoleConfig, parent: TeamRole): TeamRole {
  const definition = value.definition ?? parent.definition;
  const fresh = parent.locked.includes('fresh') ? parent.fresh : value.fresh ?? parent.fresh;
  const kind = !definition ? parent.kind : definition.access !== 'read' ? 'author' : fresh ? 'reviewer' : 'member';
  return {
    ...parent, id, kind, source: 'custom', from: value.from, name: value.name ?? '', duty: value.definition?.description ?? value.duty ?? '', detail: '',
    outputs: value.definition ? '' : value.outputs ?? '', defaultEnabled: true, defaultFresh: parent.fresh,
    inherits: parent.id, defaultSeat: undefined,
    enabled: value.enabled ?? true, fresh,
    locked: roleLocks(parent.kind, 'custom'), ...(definition && { definition }),
  };
}

export const draftRoles = (info: SeatsInfo, config: RoutingConfig): TeamRole[] => orderRoles(shippedDraft(info, config), config.order, role => role);

// The team ids after a card moves one place (step -1 or 1), or null at either end.
export function moveRole(ids: readonly SeatId[], id: SeatId, step: -1 | 1): SeatId[] | null {
  const from = ids.indexOf(id), to = from + step;
  if (from < 0 || to < 0 || to >= ids.length) return null;
  const next = [...ids];
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}

export function defaultEffortFor(model: string, catalog?: SeatModel[]): string {
  const row = catalog && modelRow(catalog, model);
  if (row?.defaultEffort) return row.defaultEffort;
  if (row?.efforts.length) return row.efforts.includes('high') ? 'high' : row.efforts[0];
  const { efforts } = adapterOfModel(canonicalModelId(model)).manifest.models;
  return efforts.includes('high') ? 'high' : efforts[0];
}

export function seatOf(value: RoleConfig | undefined, isLead: boolean, catalog?: SeatModel[]): Seat | undefined {
  if (!value?.model) return;
  const model = canonicalModelId(value.model);
  const effort = value.effort || defaultEffortFor(model, catalog);
  return { model, effort, ...(keptSpeed(value.fast) !== false && { fast: value.fast }),
    ...(value.ultracode === true && allowsUltracode(model, isLead) && { ultracode: true }) };
}

function seedSeat(role: TeamRole | undefined, defaults: SeatMap, resolve: (id: SeatId) => Seat | undefined) {
  if (!role) return;
  const parent = role.inherits ?? role.from;
  return parent ? resolve(parent) : role.defaultSeat ?? defaults[role.id];
}

export function resolveDraftSeats(defaults: SeatMap, roles: TeamRole[], config: RoutingConfig, catalog?: SeatModel[]): SeatMap {
  const byId = new Map(roles.map(role => [role.id, role]));
  const map: SeatMap = {};
  const resolve = (id: string): Seat | undefined => {
    if (Object.hasOwn(map, id)) return map[id];
    const role = byId.get(id);
    const seat = seatOf(config.roles[id], role?.kind === 'lead', catalog) ?? seedSeat(role, defaults, resolve);
    if (seat) map[id] = seat;
    return seat;
  };
  roles.forEach(role => resolve(role.id));
  const own = config.roles[RESEARCHER], lead = roles.find(role => role.kind === 'lead'), leadSeat = lead && map[lead.id];
  if (own?.enabled && leadSeat) map[RESEARCHER] = seatOf(own, false, catalog) ?? followsLead(leadSeat);
  return map;
}

export const baselineFor = (info: SeatsInfo, scope: Scope) =>
  resolveDraftSeats(info.defaults, draftRoles(info, configFor(info, scope)), configFor(info, scope), info.catalog);

// Whether the lead (or the Researcher, by its seat) runs with another model, depth or speed under `after` than under `before`: main stops the reply it is at
// when that is saved.
export function movesLead(info: SeatsInfo, before: RoutingConfig, after: RoutingConfig, lead: SeatId = info.lead): boolean {
  const [was, now] = [before, after].map(config => {
    const seat = resolveDraftSeats(info.defaults, draftRoles(info, config), config, info.catalog)[lead];
    return seat && { ...seat, fast: runningFast(info, seat) };
  });
  return !!now && !sameSeat(was, now);
}

// `chosen` is the seat the owner just set: it becomes the role's own choice also when it equals what the role ran by default.
export function updateDraftSeats(config: RoutingConfig, previous: SeatMap, next: SeatMap, chosen?: SlotId): RoutingConfig {
  const roles = { ...config.roles };
  for (const [id, seat] of Object.entries(next)) {
    if (id === chosen || !sameSeat(previous[id], seat)) roles[id] = { ...roles[id], ...seat, fast: keptSpeed(seat.fast), ultracode: !!seat.ultracode };
  }
  return { ...config, roles };
}

// The order a save writes. A retired role only the template holds has no card, so a reorder leaves it out: it stays after the role it followed.
function savedOrder(info: SeatsInfo, config: RoutingConfig, roles: TeamRole[]) {
  const hidden = (id: SeatId) => !!config.roles[id] && config.roles[id].enabled !== false && !roles.some(role => role.id === id);
  const before = config.order?.some(hidden) ? config.order : info.template.order ?? [], kept = before.filter(hidden);
  if (!config.order?.length || !kept.length) return compactOrder(roles, config.order);
  const team = roles.filter(role => role.enabled && role.kind !== 'lead'), ids = orderRoles(team, config.order, role => role).map(role => role.id);
  for (const id of kept) {
    const previous = before.slice(0, before.indexOf(id)).reverse().find(item => ids.includes(item));
    ids.splice(previous ? ids.indexOf(previous) + 1 : 0, 0, id);
  }
  return ids;
}

// The Researcher's settings as a save writes them: on only with conductor mode, and nothing at all while it is off and never had a model of its own.
function cleanResearcher(config: RoutingConfig, catalog: SeatModel[]): [SeatId, RoleConfig][] {
  const enabled = isSplit(config), seat = seatOf(config.roles[RESEARCHER], false, catalog);
  return enabled || seat ? [[RESEARCHER, { enabled, ...seat }]] : [];
}

export function cleanDraft(info: SeatsInfo, config: RoutingConfig): RoutingConfig {
  const roles = shippedDraft(info, config);
  const entries = roles.flatMap(role => {
    const entry = config.roles[role.id];
    if (!entry) return [];
    const { model, effort, fast, ultracode, ...rest } = entry;
    if (rest.enabled === role.defaultEnabled || role.locked.includes('enabled')) delete rest.enabled;
    if (rest.fresh === role.defaultFresh || role.locked.includes('fresh')) delete rest.fresh;
    const seat = seatOf(entry, role.kind === 'lead', info.catalog);
    // Main judges the seat of a role that is off only when the role joins the team, so the entry says it is off.
    const value = { ...rest, ...(seat && !role.enabled && { enabled: false }), ...seat };
    return Object.keys(value).length ? [[role.id, value] as const] : [];
  });
  // The project's info lists no retired role that only the template holds: a save leaves it as it is.
  entries.push(...Object.entries(config.roles).filter(([id]) => id !== RESEARCHER && !roles.some(role => role.id === id)), ...cleanResearcher(config, info.catalog));
  const order = savedOrder(info, config, roles), discussion = cleanDiscussion(config, roles);
  return { roles: Object.fromEntries(entries), ...(order && { order }), ...(config.conductor && { conductor: true }), ...(discussion && { discussion }) };
}

export function sameRoleConfig(a?: RoleConfig, b?: RoleConfig) {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = Object.keys(a) as (keyof RoleConfig)[];
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key)
    && (key === 'definition' ? JSON.stringify(a[key]) === JSON.stringify(b[key]) : a[key] === b[key]));
}

// The name with the next free number: 开发 2 beside another 开发 2 is 开发 3.
function freeName(name: string, used: ReadonlySet<string>) {
  if (!used.has(name)) return name;
  const [, stem, gap] = /^(.*?)(\s*)\d*$/u.exec(name)!, space = gap || ' ';
  for (let number = 2; ; number++) {
    const next = [...stem].slice(0, ROLE_TEXT_LIMITS.name[1] - [...space + number].length).join('').trimEnd() + space + number;
    if (!used.has(next)) return next;
  }
}

// Unsaved edits (`mine`, made on `base`) put on what someone else saved since (`theirs`). A role only one side changed is as that side left it, and so is
// how researchers discuss (DISCUSSION among the names).
// clashes: the roles both changed differently, which stay as the draft has them unless `keep` says otherwise: the owner is asked. taken: what the
// other save changed beside them. followed: every changed role that now is as the other save left it. Two roles made under one ID are no clash: the
// draft's goes on under a new ID and name (`renamed`).
export type DraftMerge = { config: RoutingConfig; clashes: SeatId[]; taken: SeatId[]; followed: SeatId[]; renamed: [SeatId, SeatId][] };
export function mergeDraft(info: SeatsInfo, { base, mine, theirs }: Record<'base' | 'mine' | 'theirs', RoutingConfig>, keep: 'mine' | 'theirs' = 'mine'): DraftMerge {
  const [was, own, other] = [base, mine, theirs].map(config => cleanDraft(info, config));
  const roles = { ...theirs.roles }, clashes: SeatId[] = [], taken: SeatId[] = [], followed: SeatId[] = [], renamed: [SeatId, SeatId][] = [];
  for (const id of new Set([was, own, other].flatMap(config => Object.keys(config.roles)))) {
    const [before, here, there] = [was, own, other].map(config => config.roles[id]);
    const changedThere = !sameRoleConfig(before, there);
    if (sameRoleConfig(before, here)) { if (changedThere) { taken.push(id); followed.push(id); } continue; }
    if (sameRoleConfig(here, there)) { followed.push(id); continue; }
    if (changedThere && !before && here && validCustomRoleId(id)) {
      const next = nextRoleId(id.replace(/^x-|-\d+$/g, ''), Object.keys({ ...mine.roles, ...roles }));
      const name = here.name && freeName(here.name, new Set(Object.values({ ...theirs.roles, ...mine.roles }).flatMap(role => role.name ?? [])));
      roles[next] = { ...mine.roles[id], ...(name && { name }) };
      renamed.push([id, next]);
      continue;
    }
    if (changedThere) { clashes.push(id); if (keep === 'theirs') { followed.push(id); continue; } }
    if (mine.roles[id]) roles[id] = mine.roles[id]; else delete roles[id];
  }
  // A role that is off has no place in a clean order: only the order as the draft holds it tells whether the owner moved one.
  const sameOrder = (a: RoutingConfig, b: RoutingConfig) => String(a.order ?? '') === String(b.order ?? '');
  const ids = new Map(renamed), order = sameOrder(base, mine) || sameOrder(was, own) ? theirs.order : mine.order?.map(id => ids.get(id) ?? id);
  const conductor = !!was.conductor === !!own.conductor ? theirs.conductor : mine.conductor;
  let { discussion } = mine;
  if (!sameDiscussion(was.discussion, other.discussion) && !sameDiscussion(own.discussion, other.discussion)) {
    const untouched = sameDiscussion(was.discussion, own.discussion);
    (untouched ? taken : clashes).push(DISCUSSION);
    if (untouched || keep === 'theirs') ({ discussion } = theirs);
  }
  if (discussion?.members) discussion = { ...discussion, members: discussion.members.map(id => ids.get(id) ?? id) };
  return { config: { roles, ...(order && { order }), ...(conductor && { conductor }), ...(discussion && { discussion }) }, clashes, taken, followed, renamed };
}

// What another save did to one role since `base`, what the owner's own version would undo first.
export type RoleChange = { code: 'removed' | 'disabled' | 'enabled' | 'model' | 'name' | 'text' } | { code: 'access'; access: RoleAccess };
export function roleChanges(info: SeatsInfo, id: SeatId, base: RoutingConfig, theirs: RoutingConfig): RoleChange[] {
  const [was, now] = [base, theirs].map(config => draftRoles(info, config).find(role => role.id === id));
  if (!was || !now) return was ? [{ code: 'removed' }] : [];
  const [before, after] = [base, theirs].map(config => seatOf(config.roles[id], now.kind === 'lead', info.catalog));
  const access = now.definition?.access, text = (role: TeamRole) => JSON.stringify([role.duty, role.outputs, role.definition?.description]);
  return [
    ...(was.enabled !== now.enabled ? [{ code: now.enabled ? 'enabled' : 'disabled' } as const] : []),
    ...(access && access !== was.definition?.access ? [{ code: 'access', access } as const] : []),
    ...((before || after) && !sameSeat(before, after) ? [{ code: 'model' } as const] : []),
    ...(was.name !== now.name ? [{ code: 'name' } as const] : []),
    ...(text(was) !== text(now) ? [{ code: 'text' } as const] : []),
  ];
}

function fitSeat(seat: Seat, row: SeatModel, ultracode = seat.ultracode): Seat {
  const effort = fitEffort(row, seat.effort);
  const fastDefault = adapterOf(row.family)?.manifest.models.fastDefault ?? false;
  // A seat that leaves its speed out is off: only a seat that comes from another CLI takes the new one's default.
  const fast = agentOfModel(seat.model) === row.family ? fastValue(seat.fast) : fastDefault && (seat.fast ?? fastDefault);
  return { model: row.model, effort, ...(row.fast && { fast: resolveSeatFast(fast, row) }), ...(allowsUltracode(row.model, !!ultracode) && { ultracode: true }) };
}

function fitEffort(row: SeatModel, effort?: string) {
  if (effort && rowEfforts(row).includes(effort)) return effort;
  if (row.defaultEffort && row.efforts.includes(row.defaultEffort)) return row.defaultEffort;
  return row.efforts.includes('high') ? 'high' : row.efforts[row.efforts.length - 1];
}

// The seats a slot held in this draft, one per model, so going back to a model brings back its own depth, speed and Ultracode.
export const keepSeat = (kept: Seat[], seat?: Seat): Seat[] => seat ? [...kept.filter(item => item.model !== seat.model), seat] : kept;
// A speed that is none fits no picked model: main refuses it with any model but the saved one.
const speedFits = (fast: FastMode | undefined, row: SeatModel) => !unreadSpeed(fast) && !isFast(fast) || isFast(fast) && modelSeatFast(fast, adapterOfModel(row.model).manifest, row) === fast;

function assignRow(map: SeatMap, slot: SlotId, row: SeatModel | undefined, catalog: SeatModel[], kept: Seat[]): Edit {
  const current = getSlot(map, slot);
  if (!row) return { ok: false, reason: 'unknown-model' };
  if (!row.available) return { ok: false, reason: 'unavailable' };
  if (current?.model === row.model) return { ok: false, reason: 'same' };
  // An alias and the release it runs are one model at work: between the two a role keeps the depth and speed it has now.
  const runs = (id: string) => aliasTarget(catalog, id) ?? id, held = current && runs(current.model) === runs(row.model) ? [current] : kept;
  const before = held.find(seat => seat.model === row.model) ?? held.find(seat => sameModel(catalog, seat.model, row.model));
  const seat = before && rowEfforts(row).includes(before.effort) && speedFits(before.fast, row) ? { ...before, model: row.model }
    : fitSeat(before ?? current ?? { model: row.model, effort: 'high' }, row);
  return { ok: true, map: withSlot(map, slot, seat) };
}
// From a list that shows an alias as the release it runs (the 模型盘): that release picked again leaves the alias.
export function assignModel(map: SeatMap, slot: SlotId, model: string, catalog: SeatModel[], kept: Seat[] = []): Edit {
  const row = modelRow(catalog, model), running = aliasTarget(catalog, getSlot(map, slot)?.model ?? '');
  return row && row.model === running ? { ok: false, reason: 'same' } : assignRow(map, slot, row, catalog, kept);
}
// From the model list, which has a row for the alias and one for its release: the role gets the very row.
export const assignListed = (map: SeatMap, slot: SlotId, model: string, catalog: SeatModel[], kept: Seat[] = []): Edit =>
  assignRow(map, slot, modelRow(catalog, model), catalog, kept);
// 其他模型…: an id typed in by the owner. A listed id is its row; any other valid id takes its family from the id. The owner names the
// model, so a list or a program that cannot be read now does not refuse it; the card says what is wrong.
export function assignCustom(map: SeatMap, slot: SlotId, model: string, catalog: SeatModel[], kept: Seat[] = []): Edit {
  if (!validModel(model)) return { ok: false, reason: 'invalid-id' };
  if (namesNoModel(canonicalModelId(model)) || orchestrationMode(model)) return { ok: false, reason: 'not-a-model' };
  const row = rowFor(catalog, model);
  return assignRow(map, slot, row && { ...row, available: true }, catalog, kept);
}

function moveSeat(seat: Seat, keepUltracode: boolean): Seat {
  return { model: seat.model, effort: seat.effort, ...(keptSpeed(seat.fast) !== false && { fast: seat.fast }),
    ...(keepUltracode && allowsUltracode(seat.model, true) && { ultracode: true }) };
}

export function swapSlots(map: SeatMap, a: SlotId, b: SlotId, _catalog?: SeatModel[]): Edit {
  const first = getSlot(map, a), second = getSlot(map, b);
  if (!first || !second || !validModel(first.model) || !validModel(second.model)) return { ok: false, reason: 'unknown-model' };
  const nextA = moveSeat(second, !!first.ultracode), nextB = moveSeat(first, !!second.ultracode);
  if (a === b || sameSeat(first, nextA) && sameSeat(second, nextB)) return { ok: false, reason: 'same' };
  return { ok: true, map: withSlot(withSlot(map, a, nextA), b, nextB) };
}

export const DEPTHS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
// Each depth once, from the least to the most: 默认 stands first, one without a place among them last.
export function inDepthOrder(efforts: string[]) {
  const place = (effort: string) => effort === 'default' ? -1 : DEPTHS.includes(effort) ? DEPTHS.indexOf(effort) : DEPTHS.length;
  return [...new Set(efforts)].sort((a, b) => place(a) - place(b));
}
// The row's own depths and every other one its CLI knows that no list has ruled out for this model.
function rowEfforts(row: SeatModel): string[] {
  const { efforts, fileEfforts } = adapterOfModel(row.model).manifest.models;
  return inDepthOrder([...row.efforts, ...efforts, ...fileEfforts]).filter(effort => !effortRuledOut(effort, row));
}
// A depth main would refuse: no depth at all, or one a list ruled out for this model.
export const refusedEffort = ({ model, effort }: Seat, catalog: SeatModel[]) => !EFFORT.test(effort) || effortRuledOut(effort, modelRow(catalog, model));
export const allowedEffortsFor = (model: string, catalog: SeatModel[]): string[] => rowEfforts(modelRow(catalog, model) ?? customRow(model));

export function setEffort(map: SeatMap, slot: SlotId, effort: string, catalog: SeatModel[]): Edit {
  const seat = getSlot(map, slot);
  if (!seat) return { ok: false, reason: 'unknown-model' };
  return allowedEffortsFor(seat.model, catalog).includes(effort) ? { ok: true, map: withSlot(map, slot, { ...seat, effort }) } : { ok: false, reason: 'effort' };
}

// Fast and ultrafast turn on only where the model's row offers them; turning them off is always allowed.
export function setFast(map: SeatMap, slot: SlotId, fast: FastMode, catalog: SeatModel[]): Edit {
  const seat = getSlot(map, slot);
  if (!seat) return { ok: false, reason: 'unknown-model' };
  const row = rowFor(catalog, seat.model);
  if (!fast || row && resolveSeatFast(fast, row) === fast) return { ok: true, map: withSlot(map, slot, { ...seat, fast }) };
  return { ok: false, reason: fast === 'ultrafast' ? 'ultrafast' : 'fast' };
}

// The first refusal main would give for this map, or null: 保存 is disabled on it. As main does, what a save leaves as it was in `saved` is not judged again.
// `speed` is a saved speed that is none, as it was read.
export function firstRefusal(map: SeatMap, catalog: SeatModel[], saved: RoutingConfig['roles'] = {}): SeatsSaveError & { speed?: string } | null {
  const refuse = (code: SeatsSaveError['code'], seat: string, message: string): SeatsSaveError => ({ ok: false, code, seat, message });
  for (const seat of Object.keys(map)) {
    const value = getSlot(map, seat);
    if (!value) continue;
    const { id: family } = adapterOfModel(value.model).manifest;
    const row = rowFor(catalog, value.model), prior = saved[seat];
    const kept = prior?.model && canonicalModelId(prior.model) === canonicalModelId(value.model) ? prior : null;
    if (!kept && (!validModel(value.model) || namesNoModel(value.model))) return refuse('invalid-model', seat, 'This name is not a model.');
    if (kept?.effort !== value.effort && refusedEffort(value, catalog)) return refuse('invalid-effort', seat, unsupportedEffort(family));
    if (row && !(kept && keptSpeed(kept.fast) === keptSpeed(value.fast)) && !speedFits(value.fast, row)) {
      if (unreadSpeed(value.fast)) return { ...refuse('fast-not-allowed', seat, 'The saved speed cannot be read.'), speed: String(value.fast) };
      return refuse('fast-not-allowed', seat, value.fast === 'ultrafast' ? 'This model has no ultrafast mode.' : 'This model has no fast mode.');
    }
  }
  return null;
}

// The seats whose slots differ between two maps, in the skill's own order.
export const changedSeats = (seats: SeatId[], working: SeatMap, baseline: SeatMap) =>
  seats.filter(id => !sameSeat(getSlot(working, id), getSlot(baseline, id)));

type SeatsApi = Pick<Window['agentrix'], 'saveRouting'>;

// digest: the version this save wrote, of the project file, the template or an SSH project's settings.
type SeatsSaved = { ok: true; digest?: string } | { ok: false; message: string; error?: SeatsSaveError };

export async function saveSeats(api: SeatsApi, scope: Scope, projectId: string | null, config: RoutingConfig, base: string | null): Promise<SeatsSaved> {
  try {
    const result = await api.saveRouting(scope, scope === 'project' ? projectId : null, config, base);
    return result.ok ? result : { ok: false as const, message: result.message, error: result };
  } catch (error) {
    return { ok: false as const, message: error instanceof Error ? error.message : String(error) };
  }
}

// 模型盘: the catalog grouped by family and then by model line, the line read from the id (never from a list of names, so a new line shows up by itself). Each line shows its aliases
// and its newest version first; older versions fold away. A search keeps only the matching rows.
// latest: the alias that follows the line's newest release, for the model list alone.
type PaletteLine = { name: string; latest?: SeatModel; shown: SeatModel[]; older: SeatModel[] };
type PaletteGroup = { family: AgentProvider; shortLabel: string; total: number; lines: PaletteLine[] };
const idVersion = (model: string): number[] => (model.replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '').match(/\d+(?:\.\d+)*/g) ?? []).flatMap(part => part.split('.').map(Number));
const versionNewer = (a: number[], b: number[]) => { for (let at = 0; at < Math.max(a.length, b.length); at++) if ((a[at] ?? 0) !== (b[at] ?? 0)) return (a[at] ?? 0) > (b[at] ?? 0); return false; };
const isAliasRow = (row: SeatModel) => row.source === 'alias' || /^[a-z]+$/i.test(row.model);
// The line is the first word of the id that is not the vendor prefix or a number ("claude-opus-5" and "opus" are Opus, "gpt-6.2-sol" is Sol, "gpt-5.5" has none).
export function lineOf(row: SeatModel): string {
  const word = localModel(row.model).replace(/\[[^\]]*\]$/, '').split(/[-_\s.:/]+/).find(part => /^[a-z]/i.test(part) && !/^(gpt|claude)$/i.test(part));
  return word ? word[0].toUpperCase() + word.slice(1).toLowerCase() : '';
}
export function paletteGroups(catalog: SeatModel[], query = ''): PaletteGroup[] {
  const q = query.trim().toLowerCase(), match = (row: SeatModel) => !q || row.label.toLowerCase().includes(q) || row.model.toLowerCase().includes(q);
  const groups = adapters().flatMap(({ manifest: { id: family, shortLabel, models: { fallback } } }) => {
    const rows = catalog.filter(row => row.family === family), names: string[] = [], byLine = new Map<string, SeatModel[]>();
    if (!fallback && !rows.some(row => row.available && row.listed !== false)) return [];
    for (const row of rows) { const name = lineOf(row); if (!byLine.has(name)) { byLine.set(name, []); names.push(name); } byLine.get(name)!.push(row); }
    names.sort((a, b) => Number(a === '') - Number(b === ''));
    const lines = names.map(name => {
      const all = byLine.get(name)!, versions = all.filter(row => !isAliasRow(row)).map(row => idVersion(row.model)).filter(version => version.length);
      const top = versions.reduce<number[]>((best, version) => versionNewer(version, best) ? version : best, []);
      const current = (row: SeatModel) => isAliasRow(row) || !idVersion(row.model).length || (!versionNewer(idVersion(row.model), top) && !versionNewer(top, idVersion(row.model)));
      const weight = (row: SeatModel) => isAliasRow(row) ? 0 : idVersion(row.model).length ? 2 : 1;
      // An alias and the release it runs read the same; the release stays.
      const latest = all.find(row => isAliasRow(row) && aliasTarget(catalog, row.model));
      const shown = all.filter(current).filter(row => !(isAliasRow(row) && aliasTarget(catalog, row.model))).sort((a, b) => weight(a) - weight(b));
      const older = all.filter(row => !current(row)).sort((a, b) => versionNewer(idVersion(a.model), idVersion(b.model)) ? -1 : versionNewer(idVersion(b.model), idVersion(a.model)) ? 1 : 0);
      return { name, latest, shown: shown.filter(match), older: older.filter(match) };
    }).filter(line => line.shown.length || line.older.length);
    return [{ family, shortLabel, total: rows.filter(row => !(isAliasRow(row) && aliasTarget(catalog, row.model))).length, lines }];
  });
  return q ? groups.filter(group => group.lines.length) : groups;
}

type CallRole = SeatRole & { source?: TeamRole['source'] };
const DEVELOPER_ROLE: CallRole = { id: 'developer', name: 'Developer', duty: '', detail: '', outputs: '' };

// The team seat a run belongs to, as main launches it (electron/features/agents/call-seat.cjs launchSeat): its recorded baseSeat when it has one,
// else its seat without the replica number; developer/<specialty> is <specialty> when the team has it, else the whole id, else the seat before /.
export function resolveSeatId(seat: string | undefined, knownIds: readonly string[], baseSeat?: string) {
  const base = baseSeatId(baseSeat) || baseSeatId(seat), [head = '', specialty] = base.split('/');
  if (head === 'developer' && specialty && knownIds.includes(specialty)) return specialty;
  return knownIds.includes(base) ? base : head;
}

// A temporary replica (developer#2, developer/frontend#2) is its base seat's role: it groups, takes its mark and counts under that seat; only its name adds the #n.
export function callSeatRole(roles: readonly CallRole[], item: CallRow['item']) {
  const seat = resolveSeatId(item.seat, roles.map(role => role.id), item.baseSeat), knownRole = roles.find(role => role.id === seat);
  const fallback = roles.find(role => role.id === DEVELOPER_ROLE.id) ?? DEVELOPER_ROLE;
  const named = seat && (item.seatName || item.offTeam);
  const role = named ? { ...(knownRole ?? DEVELOPER_ROLE), id: seat, name: item.seatName ?? knownRole?.name ?? seat } : knownRole ?? fallback;
  return { role, inferred: item.seatSource !== 'declared' || !knownRole && !item.seatName && !item.offTeam };
}

/** The name of a call's role: the owner's own as written, a built-in one in the language shown. A call records the built-in's Chinese name, and a role off the team has no source. */
export const callRoleName = ({ id, name, source }: CallRole, t: (key: string) => string) => source === 'custom' || validCustomRoleId(id) ? name : routingRoleName(name, t);

export function roleGroups(roles: readonly CallRole[], rows: CallRow[], selectedRoles = roles) {
  const groups = new Map<string, { role: CallRole; rows: CallRow[]; offTeam: boolean; newest: number }>();
  for (const row of rows) {
    const { role } = callSeatRole(roles, row.item);
    const offTeam = !!row.item.offTeam, key = JSON.stringify([role.id, offTeam]);
    const selected = selectedRoles.find(candidate => candidate.id === role.id);
    const name = selected?.name ?? role.name, started = row.item.startedAt ?? -1;
    const group = groups.get(key);
    if (!group) groups.set(key, { role: { ...(selected ?? role), name }, rows: [row], offTeam, newest: started });
    else {
      group.rows.push(row);
      if (!selected && started > group.newest) { group.role = role; group.newest = started; }
    }
  }
  const order = new Map(selectedRoles.map((role, index) => [role.id, index]));
  const rank = (id: string) => order.get(id) ?? selectedRoles.length;
  return [...groups.values()].sort((a, b) => Number(a.offTeam) - Number(b.offTeam) || rank(a.role.id) - rank(b.role.id));
}

export function routeVerdict(row: CallRow, info?: SeatsInfo | null) {
  const { call, item } = row, declared = item.declared;
  // Main supplies this snapshot for new calls. Older call items have no seat verdict.
  const { expected } = item as typeof item & { expected?: Required<Seat> | null };
  if (item.offTeam || !call.model || call.modelUnconfirmed) return 'unknown';
  const matches = (model: string) => ranModel(info?.catalog ?? [], model, call.model!);
  const differs = (settings: NonNullable<typeof declared>) => !matches(settings.model)
    || settings.effort != null && call.effort != null && settings.effort !== call.effort
    || settings.fast != null && call.fast != null && settings.fast !== call.fast;
  if (expected && differs(expected) || declared && differs(declared)) return 'mismatch';
  if (declared && (declared.effort != null && call.effort == null || declared.fast != null && call.fast == null)) return 'unknown';
  return expected || declared ? 'match' : 'unknown';
}
