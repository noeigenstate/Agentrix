import type { FastMode, RoutingConfig, Seat, SeatId, SeatMap, SeatModel, SeatsInfo, TeamRole } from '../../shared/types';
import { fastTiers, isFast } from '../../shared/fast-mode.ts';
import { resolveSeatFast } from '../../../electron/features/routing/seat-rules.mjs';
import { aliasTarget } from '../../shared/routing-command.ts';
import { adapterOfModel } from '../../../electron/features/cli-adapters/registry.mjs';
import { canLead, support } from '../../../electron/features/cli-adapters/capabilities.mjs';
import {
  allowedEffortsFor, allowsUltracode, assignCustom, assignModel, draftRoles, resolveDraftSeats, rowFor, runningFast, sameSeat, setEffort, setFast, unreadSpeed,
  updateDraftSeats, type Edit,
} from './routing-seats.ts';

// One model setting for several roles: what can be picked for them, and what the pick changes, by the rules of a single role's menu. Pure.

// What the owner agreed to change for a role that could not take the choices as they are.
export type Fit = { effort?: string; fast?: FastMode };
// A setting left out stays as each role has it. custom: the model was typed in, not picked from the list. fits: per role, over the choices.
export type ModelChoices = { model?: string; custom?: boolean; effort?: string; fast?: FastMode; ultracode?: boolean; fresh?: boolean; fits?: Record<SeatId, Fit> };
export type TeamDraft = { info: SeatsInfo; catalog: SeatModel[]; config: RoutingConfig; roles: TeamRole[]; working: SeatMap };
type Run = { seat?: Seat; fresh: boolean };
// fit: the one change with which the role could take the choices. It is only told; acceptFit makes it when the owner asks.
type Refusal = { code: Exclude<Extract<Edit, { ok: false }>['reason'], 'same'> | 'lead' | 'ultracode' | 'speed'; model?: string; effort?: string; fit?: Fit };
export type ModelChange = { role: TeamRole; before: Run; after: Run };
// skipped: picked roles that keep all they run with; the plan's config writes on them what a changed role would have passed on.
// followers: roles nobody picked that run with a changed role's model. same: picked roles that have these settings already.
export type ModelPlan = { changed: ModelChange[]; followers: ModelChange[]; skipped: { role: TeamRole; refusal: Refusal }[]; same: TeamRole[]; config: RoutingConfig };

const isLead = (role: TeamRole) => role.kind === 'lead';
function unique<T>(items: T[]) { return [...new Set(items)]; }
function among<T>(items: T[], value: T | undefined) { return value !== undefined && items.includes(value) ? value : undefined; }
const modelsOf = ({ working }: TeamDraft, targets: TeamRole[], model?: string) => model ? [model] : unique(targets.flatMap(role => working[role.id]?.model ?? []));

// What the picked model takes, or without one what any of the roles' own models does.
export function choicesFor(team: TeamDraft, targets: TeamRole[], { model }: ModelChoices) {
  const { catalog, working } = team, models = modelsOf(team, targets, model), lead = targets.find(isLead), leadSeat = lead && working[lead.id];
  const leadModel = lead && (model ?? leadSeat?.model);
  const speeds = models.some(item => support(adapterOfModel(item).manifest, 'fast').ok);
  return {
    efforts: unique(models.flatMap(item => allowedEffortsFor(item, catalog))),
    speeds: speeds ? unique(models.flatMap(item => fastTiers(rowFor(catalog, item)))) : [],
    ultracode: leadModel && allowsUltracode(leadModel, true) ? [true, false] : leadSeat?.ultracode ? [false] : [],
    fresh: targets.some(role => !isLead(role)) ? [true, false] : [],
  };
}
// A choice the picked model no longer offers goes back to 保持各自原样: it is never sent as another one.
export function offeredChoices(team: TeamDraft, targets: TeamRole[], choices: ModelChoices): ModelChoices {
  const offered = choicesFor(team, targets, choices);
  return { ...choices, effort: among(offered.efforts, choices.effort), fast: among(offered.speeds, choices.fast),
    ultracode: among(offered.ultracode, choices.ultracode), fresh: among(offered.fresh, choices.fresh) };
}
// The one value all of them have, or mixed.
export function commonOf<T>(values: T[]): { mixed: boolean; value?: T } {
  const [value, ...rest] = unique(values);
  return rest.length ? { mixed: true } : { mixed: false, value };
}

const DEPTHS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
// The offered depth nearest to this one, the lower of two as near; a model with a single depth has only that. None for a depth without a place among them.
export function closestEffort(effort: string, offered: string[]): string | undefined {
  if (offered.length === 1) return offered[0];
  const place = DEPTHS.indexOf(effort), away = (item: string) => Math.abs(DEPTHS.indexOf(item) - place);
  if (place < 0) return undefined;
  return DEPTHS.filter(item => offered.includes(item)).sort((a, b) => away(a) - away(b))[0];
}
// The owner agreed to the change told for these roles: it joins what they agreed to before.
export const acceptFit = (choices: ModelChoices, ids: SeatId[], fit: Fit): ModelChoices =>
  ({ ...choices, fits: { ...choices.fits, ...Object.fromEntries(ids.map(id => [id, { ...choices.fits?.[id], ...fit }])) } });
// What was agreed to belongs to the model, depth and speed it was told for: with another of these it is asked again.
export const withChoice = (choices: ModelChoices, next: ModelChoices): ModelChoices =>
  ({ ...choices, ...next, ...(['model', 'effort', 'fast'].some(key => key in next) && { fits: undefined }) });

// The seat a role gets. It takes every setting or none: with another model, a depth or speed it is to keep must fit that model too.
function chosenSeat({ info, catalog, working }: TeamDraft, role: TeamRole, choices: ModelChoices): { seat?: Seat; refusal?: Refusal } {
  const { id } = role, before = working[id], { model } = choices;
  if (!before && !model) return {};
  if (model && isLead(role) && !canLead(adapterOfModel(model).manifest)) return { refusal: { code: 'lead', model } };
  let seat = before, moved = false;
  if (model && (!before || (aliasTarget(catalog, before.model) ?? before.model) !== model)) {
    const placed = (choices.custom ? assignCustom : assignModel)(working, id, model, catalog);
    if (placed.ok) { seat = placed.map[id]; moved = true; }
    else if (placed.reason !== 'same') return { refusal: { code: placed.reason, model } };
  }
  const agreed = choices.fits?.[id], effort = agreed?.effort ?? choices.effort ?? (moved ? before?.effort : undefined);
  const fast = agreed?.fast ?? choices.fast ?? (moved && before ? runningFast(info, before) : undefined);
  const refuse = (code: Refusal['code'], fit?: Fit) => ({ refusal: { code, model: seat.model, effort, ...(fit && { fit }) } });
  if (effort !== undefined) {
    const set = setEffort({ [id]: seat }, id, effort, catalog);
    if (!set.ok) {
      const closest = closestEffort(effort, allowedEffortsFor(seat.model, catalog));
      return refuse('effort', closest ? { effort: closest } : undefined);
    }
    seat = set.map[id];
  }
  if (fast !== undefined) {
    if (unreadSpeed(fast)) return refuse('speed');
    const set = setFast({ [id]: seat }, id, fast, catalog);
    // Only a speed the role was to keep can be turned down; one picked for all of them is the owner's to change.
    if (!set.ok) return refuse(set.reason as Refusal['code'], choices.fast === undefined ? { fast: resolveSeatFast(fast, rowFor(catalog, seat.model)) } : undefined);
    seat = set.map[id];
  }
  if (!isLead(role)) return { seat };
  const ultracode = choices.ultracode ?? !!before?.ultracode;
  if (ultracode && !allowsUltracode(seat.model, true)) return moved || choices.ultracode ? refuse('ultracode') : { seat };
  return { seat: { ...seat, ultracode } };
}

type Read = { after: TeamRole[]; now: SeatMap };
// A skipped role that follows a changed one would run with the change: it gets what it runs with now written on itself.
function keepSkipped(skipped: TeamRole[], working: SeatMap, draft: RoutingConfig, read: (config: RoutingConfig) => Read): Read & { config: RoutingConfig } {
  const first = read(draft), held = Object.fromEntries(skipped.flatMap(({ id }) => working[id] ? [[id, working[id]]] : []));
  const config = updateDraftSeats(draft, first.now, held);
  for (const { id, fresh } of skipped) {
    if (first.after.find(role => role.id === id)?.fresh !== fresh) config.roles[id] = { ...config.roles[id], fresh };
  }
  return { config, ...read(config) };
}

export function planModels(team: TeamDraft, targets: TeamRole[], choices: ModelChoices): ModelPlan {
  const { info, catalog, roles, working } = team, seats: SeatMap = {}, skipped: ModelPlan['skipped'] = [];
  for (const role of targets) {
    const { seat, refusal } = chosenSeat(team, role, choices);
    if (refusal) skipped.push({ role, refusal }); else if (seat) seats[role.id] = seat;
  }
  const taken = targets.filter(role => !skipped.some(item => item.role === role));
  const draft = updateDraftSeats(team.config, working, { ...working, ...seats });
  if (choices.fresh !== undefined) for (const role of taken) {
    if (!isLead(role) && role.fresh !== choices.fresh) draft.roles[role.id] = { ...draft.roles[role.id], fresh: choices.fresh };
  }
  // Read back from the new draft, so a role that runs with another's settings tells its change as well.
  const read = (from: RoutingConfig) => { const after = draftRoles(info, from); return { after, now: resolveDraftSeats(info.defaults, after, from, catalog) }; };
  const { config, after, now } = keepSkipped(skipped.map(({ role }) => role), working, draft, read);
  const changes = roles.filter(role => role.enabled).flatMap(role => {
    const fresh = after.find(item => item.id === role.id)?.fresh ?? role.fresh, before = working[role.id], seat = now[role.id];
    return fresh === role.fresh && (before === seat || sameSeat(before, seat)) ? [] : [{ role, before: { seat: before, fresh: role.fresh }, after: { seat, fresh } }];
  });
  const picked = (id: SeatId) => targets.some(role => role.id === id);
  return { config, skipped, changed: changes.filter(({ role }) => picked(role.id)), followers: changes.filter(({ role }) => !picked(role.id)),
    same: taken.filter(role => !changes.some(change => change.role.id === role.id)) };
}

// What a CLI says about the price of its fast mode, for the roles this plan makes faster.
export const fastNotesOf = ({ changed }: ModelPlan) =>
  unique(changed.flatMap(({ after: { seat } }) => seat && isFast(seat.fast) ? adapterOfModel(seat.model).manifest.models.fastNotes?.billing ?? [] : []));
