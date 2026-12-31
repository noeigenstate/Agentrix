// What the tasks handed to the manager say on the page (Project.work, electron/app/manager-work.cjs): their groups, their words and what is counted of them. Pure.
import type { ManagerWork, ProjectTerminal, WorkPart, WorkTask } from '../../shared/types';
import { MARK_WORDS } from '../../shared/member-state.ts';
import type { PositionState } from '../../shared/position-state.ts';

type Translate = (key: string, values?: Record<string, string | number>) => string;
/** What main says on the row of a run that cannot go on by itself. */
export type HeldMark = 'awaiting' | 'stuck';
export type PartMark = WorkPart['state'] | HeldMark;
export type WorkMark = WorkTask['state'] | PartMark;
/** A part as it is drawn, and a task with such parts. */
export type ShownPart = Omit<WorkPart, 'state'> & { state: PartMark };
export type ShownTask = Omit<WorkTask, 'parts'> & { parts: ShownPart[] };
/** The words of each state, in Chinese for t(). */
export const WORK_WORDS: Readonly<Record<WorkMark, string>> = { waiting: '等待开始', working: '进行中', question: '等你决定', objection: '有不同意见', done: '已完成', failed: '没有完成', stopped: '已停止',
  awaiting: MARK_WORDS.awaiting, stuck: MARK_WORDS.stuck };
export const PART_WORDS: Readonly<Record<PartMark, string>> = { ...WORK_WORDS, done: '已交回' };

export const isEnded = ({ state }: Pick<WorkTask, 'state'>) => state === 'done' || state === 'failed';
export const openTasks = (work: ManagerWork | null | undefined) => (work?.tasks ?? []).filter(task => !isEnded(task));
/** The tasks by where they stand: one that waits for the owner before all others, then the oldest first, of the finished ones the newest. */
export function groupsOf(work: ManagerWork | null | undefined) {
  const tasks = work?.tasks ?? [], open = openTasks(work);
  const asks = open.filter(({ state }) => state === 'question'), others = open.filter(({ state }) => state !== 'question' && state !== 'waiting');
  return { under: [...asks, ...others], waiting: open.filter(({ state }) => state === 'waiting'), ended: tasks.filter(isEnded).reverse() };
}
/** The task with main's word on each run (held, by run id) in the place of its part's state, which knows only of begun and ended. */
export const withHeld = (task: WorkTask, held: ReadonlyMap<string, HeldMark>): ShownTask =>
  ({ ...task, parts: task.parts.map(part => ({ ...part, state: held.get(part.runId) ?? part.state })) });
const isOpen = ({ state }: Pick<WorkPart, 'state'>) => state === 'working' || state === 'waiting';
/** The task a working manager is on: the newest under way with a member at work, else the newest under way. */
export function taskAtWork(work: ManagerWork | null | undefined) {
  const under = (work?.tasks ?? []).filter(({ state }) => state === 'working').reverse();
  return under.find(({ parts }) => parts.some(isOpen)) ?? under[0] ?? null;
}
/** An open task with a stuck part is stuck, unless it waits for the owner's decision; under a stopped manager one under way is stopped as well, and
    one whose members were cut off stays so while the manager is on another (current: the number of the one it is on). */
export function markOf({ no, state, parts }: ShownTask, manager: PositionState, current?: number | null): WorkMark {
  if (!isEnded({ state }) && state !== 'question' && parts.some(part => part.state === 'stuck')) return 'stuck';
  const cutOff = no !== current && parts.some(part => part.state === 'stopped') && parts.every(part => part.state === 'stopped' || part.state === 'done');
  return state === 'working' && (manager === 'stopped' || cutOff) ? 'stopped' : state;
}
/** When a task marked stopped was stopped: the last of the stops of its members and, under a stopped manager, of the manager's own turn. Its `since` is when the
    work began. Null where main did not say when one of them was. */
export function stoppedAt({ parts }: ShownTask, manager: PositionState, terminal: Pick<ProjectTerminal, 'mainTurn' | 'codexActivity'> | undefined): number | null {
  const ends = parts.filter(({ state }) => state === 'stopped').map(({ endedAt }) => endedAt), turn = terminal?.mainTurn;
  if (manager === 'stopped' && (turn?.state ?? terminal?.codexActivity) === 'interrupted') ends.push(turn?.updatedAt ?? null);
  return ends.length && ends.every(at => !!at) ? Math.max(...ends as number[]) : null;
}
/** Only what a member handed back counts. */
export const partsBack = ({ parts }: ShownTask) => parts.filter(({ state }) => state === 'done').length;
/** The work begun before the lead was split, and runs that name no task, have neither a number nor a title. */
export const titleOf = ({ no, title }: Pick<WorkTask, 'no' | 'title'>, t: Translate) => title.trim() || (no === null ? t('原来的工作') : t('任务 {no}', { no }));
export const keyOf = ({ no }: Pick<WorkTask, 'no'>) => no ?? 'earlier';
