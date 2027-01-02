// What the tasks handed to the manager say on the page (Project.work, electron/app/manager-work.cjs): their groups, their words and what is counted of them. Pure.
import type { ManagerWork, OwnerQuestion, ProjectTerminal, WorkPart, WorkTask } from '../../shared/types';
import { MARK_WORDS } from '../../shared/member-state.ts';
import { WAIT_WORDS } from '../../shared/wait-words.ts';
import { POSITION_WORDS, type PositionState } from '../../shared/position-state.ts';
import { leadWorking } from '../../shared/project-state.ts';

type Translate = (key: string, values?: Record<string, string | number>) => string;
/** What main says on the row of a run that cannot go on by itself. */
export type HeldMark = 'awaiting' | 'stuck';
/** What holds a run: resources: it starts by itself once the computer has room for it. */
export type HeldBy = HeldMark | 'resources';
export type PartMark = WorkPart['state'] | HeldMark;
/** What an open task says: asks: the owner has to answer; settling: the two leads talk it over; unstarted: it waits for a manager that did not start;
    paused: the owner's Stop holds it (state `paused`), or it was begun and nobody is on it. */
export type WorkMark = 'asks' | 'working' | 'settling' | 'waiting' | 'unstarted' | 'paused' | 'done' | 'failed' | HeldMark;
/** A part as it is drawn, and a task with such parts. */
export type ShownPart = Omit<WorkPart, 'state'> & { state: PartMark };
/** unheard: the manager asks, and no Researcher hears it before the owner speaks. noRoom: a member of it waits for system resources. */
export type ShownTask = Omit<WorkTask, 'parts'> & { parts: ShownPart[]; unheard?: boolean; noRoom?: boolean };
/** stopped: when a paused task was stopped, null where nobody knows. why: what kept the manager from starting, in main's words, or that a
    member waits for system resources. */
export type WorkRow = { task: ShownTask; mark: WorkMark; stopped: number | null; why: string | null };
/** The words of each state, in Chinese for t(). */
export const WORK_WORDS: Readonly<Record<WorkMark, string>> = { asks: WAIT_WORDS.task, working: '正在处理', settling: '正在商量', waiting: '等待开始',
  unstarted: '未启动', paused: '已暂停', done: '已完成', failed: '没有完成',
  awaiting: MARK_WORDS.awaiting, stuck: MARK_WORDS.stuck };
export const PART_WORDS: Readonly<Record<PartMark, string>> = { waiting: '等待开始', working: '正在处理', done: '已交回', failed: '没有完成', stopped: '已停止',
  awaiting: MARK_WORDS.awaiting, stuck: MARK_WORDS.stuck };

export const isEnded = ({ state }: Pick<WorkTask, 'state'>) => state === 'done' || state === 'failed';
export const openTasks = (work: ManagerWork | null | undefined) => (work?.tasks ?? []).filter(task => !isEnded(task));
// A Researcher the owner stopped settles nothing. After a restart only main knows of the stop (letters.cjs timedTasks marks the manager's last word).
function isUnheard({ state, last }: WorkTask, researcher: PositionState | undefined) {
  if (state !== 'question' && state !== 'objection' || researcher === 'working') return false;
  return researcher === 'stopped' || last?.unheard === true;
}
/** The task with main's word on each run (held, by run id) in the place of its part's state, which knows only of begun and ended. researcher: its state. */
export const withHeld = (task: WorkTask, held: ReadonlyMap<string, HeldBy>, researcher?: PositionState): ShownTask => {
  const parts = task.parts.map(part => { const by = held.get(part.runId); return { ...part, state: by && by !== 'resources' ? by : part.state }; });
  return { ...task, ...(isUnheard(task, researcher) && { unheard: true }), ...(task.parts.some(({ runId }) => held.get(runId) === 'resources') && { noRoom: true }), parts };
};
const isOpen = ({ state }: Pick<WorkPart, 'state'>) => state === 'working' || state === 'waiting';
/** The task a working manager is on: the newest under way with a member at work, else the newest under way. */
export function taskAtWork(work: ManagerWork | null | undefined) {
  const under = (work?.tasks ?? []).filter(({ state }) => state === 'working').reverse();
  return under.find(({ parts }) => parts.some(isOpen)) ?? under[0] ?? null;
}
/** What a task says, the first that fits. managed: the manager works, and on this one. A state main saved as under way is no proof that anybody is at work. */
export function markOf({ state, asks, unheard, parts }: ShownTask, managed: boolean): WorkMark {
  const has = (mark: PartMark) => parts.some(part => part.state === mark);
  const ended = state === 'done' || state === 'failed';
  if (!ended && has('stuck')) return 'stuck';
  if (!ended && has('awaiting')) return 'awaiting';
  if (asks || unheard) return 'asks';
  // A member that could not be stopped works on.
  if (state === 'paused') return has('working') ? 'working' : 'paused';
  if (ended) return state;
  if (managed || has('working')) return 'working';
  if (state === 'question' || state === 'objection') return 'settling';
  return state === 'waiting' || has('waiting') ? 'waiting' : 'paused';
}
/** When a paused task was stopped: as main says it, else the last of the stops of its members and, under a stopped manager, of the manager's own turn. Its `since` is when the
    work began. Null where main did not say when one of them was. */
export function stoppedAt({ state: saved, since, parts }: ShownTask, manager: PositionState, terminal: Pick<ProjectTerminal, 'mainTurn' | 'codexActivity'> | undefined): number | null {
  if (saved === 'paused') return since;
  const ends = parts.filter(({ state }) => state === 'stopped').map(({ endedAt }) => endedAt), turn = terminal?.mainTurn;
  if (manager === 'stopped' && (turn?.state ?? terminal?.codexActivity) === 'interrupted') ends.push(turn?.updatedAt ?? null);
  return ends.length && ends.every(at => !!at) ? Math.max(...ends as number[]) : null;
}
// An error main gives only as a code (sdk_startup_failed) is told in words by the conversation.
const sentence = (error: string | null) => error && !/^[a-z]+(?:_[a-z0-9]+)+$/.test(error) ? error : null;
/** The tasks as they are drawn. state: the manager's as its card tells it; terminal: its pane, which alone says whether it works itself; researcher: the Researcher's state. */
export function rowsOf(work: ManagerWork | null | undefined, held: ReadonlyMap<string, HeldBy>, state: PositionState, terminal: ProjectTerminal | undefined,
  researcher?: PositionState): WorkRow[] {
  const current = terminal && leadWorking(terminal) ? taskAtWork(work) : null;
  return (work?.tasks ?? []).map(given => {
    const task = withHeld(given, held, researcher), now = markOf(task, given === current), failed = terminal && !terminal.cliActive ? terminal.error : null;
    // Under a stopped manager nobody settles anything, and one that did not start begins nothing.
    const mark = now === 'settling' && state === 'stopped' ? 'paused' : task.state === 'waiting' && now === 'waiting' && failed ? 'unstarted' : now;
    const why = mark === 'unstarted' ? sentence(failed) : mark === 'waiting' && task.noRoom ? POSITION_WORDS.memory : null;
    return { task, mark, stopped: mark === 'paused' ? stoppedAt(task, state, terminal) : null, why };
  });
}
// Its member was sent off and begins by itself: work under way, and not a task that comes next.
const isHeld = ({ mark, task }: WorkRow) => mark === 'waiting' && !!task.noRoom;
const NEEDS: ReadonlySet<WorkMark> = new Set(['asks', 'awaiting', 'stuck']);
/** The rows by where they stand, in the order of the column: what needs the owner, then the oldest first, of the finished ones the one that ended last. */
export function groupsOf(rows: readonly WorkRow[]) {
  const needs = rows.filter(({ mark }) => NEEDS.has(mark)), waiting = rows.filter(row => row.mark === 'waiting' && !isHeld(row) || row.mark === 'unstarted');
  const ended = rows.filter(({ mark }) => mark === 'done' || mark === 'failed').reverse().sort((a, b) => (b.task.since ?? 0) - (a.task.since ?? 0));
  return { needs, under: rows.filter(row => ![needs, waiting, ended].some(group => group.includes(row))), waiting, ended };
}
/** How many of the tasks need the owner. A part that is stuck or waits for a confirmation counts where the tasks carry main's word on it (withHeld). */
export const needsYou = (tasks: readonly ShownTask[]) => tasks.filter(task => NEEDS.has(markOf(task, false))).length;
/** Where a click on a task leads, as the ids its conversation draws them by: the question that waits for the owner, then the task's newest letter. */
export function placesOf({ letter }: Pick<WorkTask, 'letter'>, question?: Pick<OwnerQuestion, 'messageId' | 'speaker'> | null): string[] {
  const [scope, kind, ...rest] = question?.messageId.split(':') ?? [], id = rest.join(':'), run = question?.speaker?.runId;
  const asked = scope === 'role' ? [`${kind === 'handback' ? 'run' : 'talk'}:${id}`, ...run ? [`run:${run}`] : []] : id ? [id] : [];
  // A letter's item (letterItem in router.cjs) is drawn as a notice (native-entries.ts letterEntry).
  return [...asked, ...letter ? [`notice:letter:${letter}`] : []];
}
/** Only what a member handed back counts. */
export const partsBack = ({ parts }: ShownTask) => parts.filter(({ state }) => state === 'done').length;
/** The work begun before the lead was split, and runs that name no task, have neither a number nor a title. */
export const titleOf = ({ no, title }: Pick<WorkTask, 'no' | 'title'>, t: Translate) => title.trim() || (no === null ? t('原来的工作') : t('任务 {no}', { no }));
export const keyOf = ({ no }: Pick<WorkTask, 'no'>) => no ?? 'earlier';
/** The name over the tasks under way, true of at least one of them. */
export function underWord(rows: readonly WorkRow[]) {
  const mark = (['working', 'settling'] as const).find(mark => rows.some(row => row.mark === mark));
  return mark ? WORK_WORDS[mark] : rows.some(isHeld) ? POSITION_WORDS.memory : WORK_WORDS.paused;
}
/** A report or a question without the marks of Markdown, its lines kept; and the first of its lines, no item or quote of a list any more. */
export const plainWords = (text: string) => text.trim().replace(/^#{1,6}\s+/gm, '').replace(/(`+|\*\*|==|!!|\+\+)(?=\S)(.+?)(?<=\S)\1/g, '$2');
export const firstLine = (text: string) => plainWords(text).replace(/\n[^]*/, '').replace(/^(?:[-*+>]|\d+[.)])\s+/, '').trim();
