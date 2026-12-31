// How the project's researchers discuss a question together: how many, which members and on which models. What is left out has its default: as many
// researchers as members chosen, 3 where fewer than two are, the enabled read-only members in team order, each on its own model. The team's draft holds it beside the roles. No React here.
import type { DiscussionModel, DiscussionSetting, RoutingConfig, SeatModel, TeamRole } from '../../shared/types';

export const DEFAULT_PEOPLE = 3, PEOPLE = { min: 2, max: 12 };
/** The name a merge gives the setting among the roles; no role's id starts so. */
export const DISCUSSION = '#discussion';
const sum = (models: readonly DiscussionModel[]) => models.reduce((total, { count = 1 }) => total + count, 0);
/** How many discuss: the sum where the models are shared out, else the number set, else the members where several are chosen. */
export const people = ({ count, members = [], models = [] }: DiscussionSetting = {}) => models.some(model => model.count !== undefined) ? sum(models)
  : count ?? (members.length > 1 ? members.length : DEFAULT_PEOPLE);

// The setting as the draft keeps it: only what is set. One model is everyone's and has no share; with several each has one, and their sum is the number.
type Kept = DiscussionSetting | undefined;
function kept({ count, members, models = [] }: DiscussionSetting): Kept {
  const several = models.length > 1, number = several ? undefined : models[0]?.count ?? count;
  const next = { ...(number && { count: number }), ...(members?.length && { members }),
    ...(models.length && { models: several ? models : models.map(({ count: _, ...model }) => model) }) };
  return Object.keys(next).length ? next : undefined;
}
export const withDiscussion = ({ discussion: _, ...config }: RoutingConfig, next: Kept): RoutingConfig => next ? { ...config, discussion: next } : config;
export const setPeople = (setting: Kept, count: number) => kept({ ...setting, count });

/** A member takes part or does so no more; none left is every read-only member again. */
export function toggleMember(setting: DiscussionSetting = {}, id: string): Kept {
  const { members = [] } = setting;
  return kept({ ...setting, members: members.includes(id) ? members.filter(member => member !== id) : [...members, id] });
}
/** The first model is everyone's. One that joins takes a researcher from the largest share; where each has one alone it comes on top. */
export function addModel(setting: DiscussionSetting = {}, model: string): Kept {
  const { models = [] } = setting, total = people(setting);
  if (!models.length) return kept({ ...setting, models: [{ model }] });
  const shares = models.length === 1 ? [{ ...models[0], count: total }] : models, most = Math.max(...shares.map(({ count = 1 }) => count));
  const giver = most > 1 ? shares.findIndex(({ count = 1 }) => count === most) : -1;
  return kept({ ...setting, models: [...shares.map((item, at) => at === giver ? { ...item, count: most - 1 } : item), { model, count: 1 }] });
}
/** The model goes and the number stays: the first one left takes its share. */
export function removeModel(setting: DiscussionSetting, index: number): Kept {
  const { models = [] } = setting, { count: share } = models[index];
  return kept({ ...setting, models: models.filter((_, at) => at !== index).map((item, at) => at || !share ? item : { ...item, count: (item.count ?? 1) + share }) });
}
export function setModel(setting: DiscussionSetting, index: number, change: Partial<DiscussionModel>): Kept {
  return kept({ ...setting, models: setting.models?.map((item, at) => {
    if (at !== index) return item;
    const { effort, ...next } = { ...item, ...change };
    return effort ? { ...next, effort } : next;
  }) });
}

// The same setting, in whichever order its fields came.
const plain = ({ count, members, models }: DiscussionSetting = {}) => JSON.stringify([count, members, models?.map(item => [item.model, item.effort, item.count])]);
export const sameDiscussion = (a?: DiscussionSetting, b?: DiscussionSetting) => plain(a) === plain(b);
/** What a save writes: a member that is gone from the team's file and list is in it no more. */
export function cleanDiscussion({ discussion, roles }: RoutingConfig, listed: readonly TeamRole[]): Kept {
  if (!discussion?.members) return discussion;
  const { members, ...rest } = discussion, left = members.filter(id => Object.hasOwn(roles, id) || listed.some(role => role.id === id));
  return left.length ? { ...rest, members: left } : Object.keys(rest).length ? rest : undefined;
}

export type DiscussionProblem = { code: 'nobody' | 'number' | 'crowd' } | { code: 'members'; ids: string[] } | { code: 'model'; model: string; reason?: string }
  | { code: 'effort'; model: string; effort: string };
/** The words for more members than researchers, translated where they are shown. */
export const CROWD = '选中的成员比人数多。请加人数，或少选几个成员。';
/** Why no discussion could start as the draft has it, or null. */
export function discussionProblem(setting: DiscussionSetting | undefined, readers: readonly TeamRole[],
  rowOf: (model: string) => SeatModel | undefined, effortsOf: (model: string) => string[]): DiscussionProblem | null {
  const { count, members = [], models = [] } = setting ?? {}, total = people(setting), shared = models.filter(item => item.count !== undefined).length;
  if (total < PEOPLE.min || total > PEOPLE.max || (models.length > 1 || shared) && shared < models.length || shared && count && count !== total) return { code: 'number' };
  if (members.length > total) return { code: 'crowd' };
  for (const { model, effort } of models) {
    if (effort && !effortsOf(model).includes(effort)) return { code: 'effort', model, effort };
    const row = rowOf(model);
    if (row?.available === false) return { code: 'model', model, reason: row.reason };
  }
  const away = members.filter(id => !readers.some(role => role.id === id));
  return away.length ? { code: 'members', ids: away } : readers.length ? null : { code: 'nobody' };
}
/** A wrong number, more members than it or a wrong depth is one main refuses: it stands in the way of the save. What is only away now does not. */
export const discussionRefusal = (problem: DiscussionProblem | null) => problem?.code === 'number' ? { code: 'discussion-number', seat: DISCUSSION }
  : problem?.code === 'crowd' ? { code: 'discussion-crowd', seat: DISCUSSION, message: CROWD }
  : problem?.code === 'effort' ? { code: 'invalid-effort', seat: DISCUSSION } : null;
