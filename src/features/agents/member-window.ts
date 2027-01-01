// The member window's rules, pure so the tests drive them directly: which of a member's tasks it lists and which it shows, the stage row and its
// 经过 line, the counts in words, the step sections and lines, why a run has no steps, and how the log follows new steps. The window is asked
// for through one window event (agentrix:member-window) by the member directory and the conversation; AgentSidebar listens.
import type { Count, Phase, RemoteRunView, RunProgress, RunStep, RunView } from '../../shared/types';
import { memoryLine } from '../../shared/memory-steps.ts';
import { resourceWords } from '../../shared/project-state.ts';
import type { Position } from '../../shared/position-panes.ts';
import { WAIT_WORDS } from '../../shared/wait-words.ts';
import type { CallRow } from './subagent-splits.ts';

type Translate = (key: string, values?: Record<string, string | number>) => string;

// ---- opening it -------------------------------------------------------------------------------------------------------------------------
export const MEMBER_WINDOW = 'agentrix:member-window';
// seat: whose window; runId: the run to show (one opened from the conversation); last: the member's last task, from its card; lead: the position
// that sent the run, where it is not the manager; trigger: where focus returns when it closes.
export type MemberWindowRequest = { projectId: string; seat: string; runId?: string | null; last?: CallRow | null; lead?: Position; trigger?: HTMLElement | null };
export function openMemberWindow(detail: MemberWindowRequest) {
  window.dispatchEvent(new CustomEvent<MemberWindowRequest>(MEMBER_WINDOW, { detail }));
}

// ---- which task ---------------------------------------------------------------------------------------------------------------------------
const DISPATCH = 'dispatch:';
// A dispatched worker's call id is dispatch:<runId>; an in-session helper's has no run of its own.
export const runIdOf = (row: CallRow) => row.item.id.startsWith(DISPATCH) ? row.item.id.slice(DISPATCH.length) : null;
export const taskKey = (row: CallRow) => JSON.stringify([row.terminalId, row.item.id]);
export const isLiveRow = (row: CallRow) => row.item.endedAt == null && row.item.state !== 'done';
// A task the owner can stop: at work, starting or held. An in-session helper has no run of its own and no channel a stop could take.
export const canStop = (row: CallRow) => isLiveRow(row) && runIdOf(row) !== null;

// The tasks the window lists: the member's live ones and those that ended while it was open (kept until it closes), the newest start
// first. An ended task keeps its place, so nothing jumps under the pointer.
export function windowTasks(live: readonly CallRow[], kept: readonly CallRow[]): CallRow[] {
  const rows = new Map<string, CallRow>();
  for (const row of [...kept, ...live]) rows.set(taskKey(row), row);
  return [...rows.values()].sort((a, b) => (b.item.startedAt ?? -Infinity) - (a.item.startedAt ?? -Infinity));
}

export type WindowLayout = { tasks: CallRow[]; selected: CallRow | null; pinned: boolean; list: boolean; runId: string | null };
// pinned: a run asked for by id that is not among the listed tasks (a finished one opened from the conversation) stands alone, with no list; so does the member's last
// task (last), which may have no run of its own.
// Otherwise the chosen task (or the asked-for run) is shown, else the first; the list shows only when there is a choice to make.
export function windowLayout({ live, kept, runId = null, last = null, chosen = null }: {
  live: readonly CallRow[]; kept: readonly CallRow[]; runId?: string | null; last?: CallRow | null; chosen?: string | null;
}): WindowLayout {
  const tasks = windowTasks(live, kept), lastKey = last && taskKey(last);
  if (last && !tasks.some(row => taskKey(row) === lastKey)) return { tasks: [], selected: last, pinned: true, list: false, runId: runIdOf(last) };
  const pinned = !!runId && !tasks.some(row => runIdOf(row) === runId);
  if (pinned) return { tasks: [], selected: null, pinned, list: false, runId };
  const selected = tasks.find(row => taskKey(row) === chosen) ?? tasks.find(row => taskKey(row) === lastKey) ?? tasks.find(row => !!runId && runIdOf(row) === runId) ?? tasks[0] ?? null;
  return { tasks, selected, pinned, list: tasks.length > 1, runId: selected && runIdOf(selected) };
}

// ---- the run's state ----------------------------------------------------------------------------------------------------------------------
export type TaskState = RunView['state'];
const LIVE_STATES: ReadonlySet<TaskState> = new Set(['starting', 'running', 'waiting']);
export const isLiveState = (state: TaskState) => LIVE_STATES.has(state);
export const isRemote = (view: RunView | RemoteRunView | null): view is RemoteRunView => !!view && !('steps' in view);

// A killed run was stopped when a stop was asked for (by the lead, the owner, or an SSH connection that went away) or when main has
// nothing more to say of it; a killed run with only main's words (its process was lost) failed. The room says the same
// (electron/app/room-runs.cjs isStoppedFailure), and so do the Agent tab's rows and the reason line (AgentCalls failureWord).
export const stoppedEnd = (failure: { reason: string; detail?: string | null; stoppedBy?: string }) =>
  failure.reason === 'killed' && (!failure.detail || !!failure.stoppedBy);
// The listed call is the live truth while it runs (waiting when it or its run's record says the owner is to confirm); once it ends (or for a run
// opened by id) the run's record says how it ended. One held until the computer has room for it has not begun, whatever its record says.
export function taskState(row: CallRow | null, view: RunView | null): TaskState {
  if (row && isLiveRow(row)) {
    if (row.item.state === 'starting' || row.item.waitingFor) return 'starting';
    return row.item.failure ? 'failed' : row.item.awaiting || view?.state === 'waiting' ? 'waiting' : 'running';
  }
  if (view && !isLiveState(view.state)) return view.state;
  if (row) return !row.item.failure ? 'done' : stoppedEnd(row.item.failure) ? 'stopped' : 'failed';
  return view?.state ?? 'done';
}
// A run that handed back while a refused step still waits for a decision (main's `openStep` on the listed call and on the run's record): finished
// work in the waiting colour, never a failure.
export const leftOpenStep = (run: object | null | undefined) => !!run && 'openStep' in run && run.openStep === true;
export const openStepWord = (t: Translate) => t('已交回，有一步等确认');
export const STATE_WORDS: Record<TaskState, string> = { starting: '启动中', running: '运行中', waiting: WAIT_WORDS.permission, done: '完成', failed: '未完成', stopped: '已停止' };
// The run's state in words; a held one says what it waits for.
export const heldFor = (row: CallRow | null) => row && isLiveRow(row) ? row.item.waitingFor ?? null : null;
export function stateText(row: CallRow | null, state: TaskState, t: Translate, open = leftOpenStep(row?.item)) {
  const wait = heldFor(row);
  return wait ? resourceWords(wait, t) : open && state === 'done' ? openStepWord(t) : t(STATE_WORDS[state]);
}

// The run as it stands once it ended. Main's list says so before the run's record is read again, and that older record still has a stage in progress, the
// report ahead and a step at work: the stage was passed (or is where a failed run stopped), nothing lies ahead, and the step was cut off (cutAtEnd, run-steps.mjs).
export function settledView(view: RunView | null, state: TaskState): RunView | null {
  if (!view?.progress || isLiveState(state)) return view;
  const phases = view.progress.phases.filter(mark => mark.state !== 'end').map(mark => mark.state !== 'now' ? mark
    : { ...mark, state: state === 'done' || mark.phase === 'report' ? 'passed' as const : 'stopped' as const });
  const steps = view.steps.map(step => step.status === 'running' ? { ...step, status: 'interrupted' as const } : step);
  return { ...view, steps, progress: { ...view.progress, phases, current: null } };
}

// ---- stages, 经过 and the counts ------------------------------------------------------------------------------------------------------------
export const PHASE_WORDS: Record<Phase, string> = {
  learn: '了解情况', research: '查资料', edit: '改文件', command: '运行命令', check: '跑检查', look: '看界面', ask: WAIT_WORDS.permission, report: '写汇报',
};
const phaseVisit = (phase: Phase, visit: number, t: Translate) => visit > 1 ? t('{phase}（第 {count} 次）', { phase: t(PHASE_WORDS[phase]), count: visit }) : t(PHASE_WORDS[phase]);

export type StageMark = { phase: Phase; state: 'passed' | 'now' | 'stopped' | 'end'; word: string; note: string };
// One mark per phase the run went through, in first-seen order, with the report drawn ahead as the end point while it runs.
export function stageMarks(progress: RunProgress, t: Translate): StageMark[] {
  return progress.phases.map(mark => ({ phase: mark.phase, state: mark.state, word: t(PHASE_WORDS[mark.phase]),
    note: mark.state === 'now' ? mark.visits > 1 ? t('第 {count} 次', { count: mark.visits }) : t('进行中')
      : mark.state === 'stopped' ? t('停在这里') : mark.state === 'end' ? t('终点') : t('{count} 步', { count: mark.steps }) }));
}

// 经过: shown once any phase was entered twice; the last six stretches, the one in progress marked.
export function routeOf(progress: RunProgress, t: Translate): { cut: boolean; parts: { word: string; current: boolean }[] } | null {
  if (!progress.phases.some(mark => mark.visits > 1)) return null;
  const tail = progress.stretches.slice(-6);
  return { cut: progress.stretches.length > tail.length,
    parts: tail.map((item, index) => ({ word: phaseVisit(item.phase, item.visit, t), current: !!progress.current && index === tail.length - 1 })) };
}

const JUST_STARTED = 60_000;
// The up-to-three counts main picked, in words; with none yet a run in its first minute (elapsed, ms) reads 刚开始, an older one has no line.
export function countWords(counts: readonly Count[], elapsed: number, t: Translate): { key: string; text: string; bad: boolean }[] {
  if (!counts.length) return elapsed < JUST_STARTED ? [{ key: 'start', text: t('刚开始'), bad: false }] : [];
  const words: Record<Count['key'], (count: Count) => string> = {
    edited: count => t('改了 {count} 个文件', { count: count.value }),
    checks: count => count.failed ? t('检查 {count} 项 · {failed} 项没过', { count: count.value, failed: count.failed }) : t('检查 {count} 项 · 全部通过', { count: count.value }),
    looked: count => t('看了 {count} 处界面', { count: count.value }),
    researched: count => t('查了 {count} 项资料', { count: count.value }),
    read: count => t('读了 {count} 个文件', { count: count.value }),
    commands: count => t('运行了 {count} 条命令', { count: count.value }),
  };
  return counts.map(count => ({ key: count.key, text: words[count.key](count), bad: count.key === 'checks' && count.failed > 0 }));
}

// ---- the log ------------------------------------------------------------------------------------------------------------------------------
export type StepSection = { key: string; title: string | null; steps: RunStep[] };
// The steps by stretch, each under its phase (· 第 N 次 when it came back); a role's words before any phase stand untitled at the top.
export function stepSections(steps: readonly RunStep[], progress: RunProgress, t: Translate): StepSection[] {
  const first = progress.stretches[0]?.from ?? steps.length;
  const lead = first > 0 ? [{ key: 'lead', title: null, steps: steps.slice(0, first) }] : [];
  return [...lead, ...progress.stretches.map(item => ({ key: `${item.phase}:${item.visit}`, steps: steps.slice(item.from, item.to + 1),
    title: item.visit > 1 ? t('{phase} · 第 {count} 次', { phase: t(PHASE_WORDS[item.phase]), count: item.visit }) : t(PHASE_WORDS[item.phase]) }))];
}

// A section's lines: its steps, and the roles' talk the run took part in placed among them by time.
export type LogLine<T> = { kind: 'step'; step: RunStep } | { kind: 'talk'; talk: T };
export type LogSection<T> = { key: string; title: string | null; lines: LogLine<T>[] };
// Each message comes after the last step begun at or before it, in that step's stretch; one before every step opens the first stretch, one with no time
// closes the last, and with no steps the talk stands alone.
export function withTalk<T extends { at: number | null }>(sections: readonly StepSection[], talk: readonly T[]): LogSection<T>[] {
  const after = new Map<string, T[]>(), first: T[] = [], last = sections.at(-1)?.steps.at(-1);
  const steps = sections.flatMap(section => section.steps);
  for (const message of talk) {
    const at = message.at, step = at === null ? last : steps.filter(item => item.at <= at).at(-1);
    if (step) after.set(step.id, [...after.get(step.id) ?? [], message]); else first.push(message);
  }
  const talkLines = (messages: readonly T[]) => messages.map(message => ({ kind: 'talk' as const, talk: message }));
  if (!sections.length) return first.length ? [{ key: 'talk', title: null, lines: talkLines(first) }] : [];
  return sections.map((section, index) => ({ key: section.key, title: section.title, lines: [...index ? [] : talkLines(first),
    ...section.steps.flatMap(step => [{ kind: 'step' as const, step }, ...talkLines(after.get(step.id) ?? [])])] }));
}

const isCheck = (step: RunStep) => step.act === 'check' || step.act === 'run' && step.phase === 'check';
function commandText(step: RunStep, t: Translate) {
  const phrase = t(step.phrase ?? '运行命令');
  if (step.status === 'running') return t('正在{phrase}', { phrase });
  const passed = step.check?.passed, failed = step.check?.failed;
  if (isCheck(step) && passed != null && failed != null) {
    return failed ? t('{phrase}：{passed} 项通过、{failed} 项没过', { phrase, passed, failed }) : t('{phrase}：{passed} 项全部通过', { phrase, passed });
  }
  if (isCheck(step) && step.status !== 'done') return t(step.status === 'failed' ? '{phrase}，没过' : '{phrase}，通过', { phrase });
  // A check whose end was not told (done) has ended, and no more is known of it.
  return t(step.status === 'failed' ? '{phrase}，出错' : '{phrase}，完成', { phrase });
}
// One plain sentence per step: what it did, how many, where; a command or check says whether it passed, and a step cut off before it ended says that instead.
// A memory call reads as the note it kept or took back.
export function stepText(step: RunStep, t: Translate): string {
  if (step.status !== 'interrupted') return endedText(step, t);
  const command = step.act === 'run' || step.act === 'check';
  return t('{step}，已中断', { step: command ? t(step.phrase ?? '运行命令') : endedText(step, t) });
}
function endedText(step: RunStep, t: Translate): string {
  if (step.memory) return memoryLine(step.memory, t);
  const count = step.act === 'edit' || step.act === 'read' ? step.items.length || step.count : step.count, name = step.items[0], area = step.area;
  const running = step.status === 'running';
  switch (step.act) {
    case 'read': return count === 1 && name ? t('读了 {name}', { name }) : area ? t('读了 {area} 的 {count} 个文件', { area, count }) : t('读了 {count} 个文件', { count });
    case 'search': return area ? t('在 {area} 里搜了 {count} 次代码', { area, count }) : t('搜了 {count} 次代码', { count });
    case 'list': return count > 1 ? t('查看了 {count} 次目录或改动', { count }) : t('查看了目录或改动');
    case 'web': return area ? t('在 {area} 查了 {count} 项资料', { area, count }) : t('查了 {count} 项资料', { count });
    case 'edit': return count === 1 && name ? t('改了 {name}', { name }) : area ? t('改了 {area} 的 {count} 个文件', { area, count }) : t('改了 {count} 个文件', { count });
    case 'run': case 'check': return commandText(step, t);
    case 'look': return running ? t('正在看界面') : t('看了 {count} 处界面', { count });
    // Only steps saved by older versions are 'ask' (the retired owner-confirmation wait).
    case 'ask': return running || step.status === 'interrupted' ? t('在等你确认') : t('等你确认过了');
    case 'say': return t('说：{text}', { text: step.said ?? '' });
    case 'report': return t('写了汇报');
    default: return t('用了工具 {name}', { name: step.phrase ?? '' });
  }
}
export const stepMark = (step: RunStep) => step.status === 'running' ? 'run' : step.status === 'ok' ? 'ok' : step.status === 'failed' ? 'bad'
  : step.status === 'interrupted' ? 'cut' : step.act === 'ask' ? 'ask' : step.act === 'say' ? 'say' : 'done';

// The newest words the role said, which a wide window shows beside the steps while there is no report.
export const latestWords = (steps: readonly RunStep[]) => steps.filter(step => step.act === 'say' && step.said).at(-1) ?? null;

// Why a run shows no steps, in words; never an error.
export type Missing = 'remote' | 'not-kept' | 'not-started' | 'helper';
export function missingText(missing: Missing, t: Translate): { title: string; detail: string } {
  if (missing === 'remote') return { title: t('这个项目在另一台电脑上运行'), detail: t('角色在远程电脑上工作，它的处理过程不保存在这台电脑上。') };
  if (missing === 'not-kept') return { title: t('这次的处理过程没有保存下来'), detail: t('它在这个功能上线前运行，Kapelo 只留下了最终汇报和上面的数字。') };
  if (missing === 'not-started') return { title: t('还没开始'), detail: t('确认开始后，这里会按时间一步步出现它在做的事。') };
  return { title: t('这个助手在总指挥的对话里工作'), detail: t('它的处理过程没有单独保存，看总指挥的对话就能看到。') };
}

// The log follows new steps while the owner is at its end; scrolled up, new steps are counted for the "N 个新步骤" button instead.
export type LogFollow = { following: boolean; unread: number };
export const LOG_START: LogFollow = { following: true, unread: 0 };
export const logAfterSteps = (state: LogFollow, added: number): LogFollow => added <= 0 || state.following ? state : { following: false, unread: state.unread + added };
export const logScrolled = (state: LogFollow, atEnd: boolean): LogFollow => atEnd ? LOG_START : state.following ? { following: false, unread: 0 } : state;
export const atLogEnd = (node: { scrollHeight: number; scrollTop: number; clientHeight: number }) => node.scrollHeight - node.scrollTop - node.clientHeight <= 24;

// A step's time of day, 07:02, as the roles' talk among the steps writes it (src/features/room/RoomTalk.tsx).
export const clockOf = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
