// What each of a project's two positions is doing, for the row above its conversations and the cards in the sidebar. Pure, as project-state.ts: no notice or
// unread mark comes of it.
import { POSITIONS, positionPanes, type Position } from '../../electron/shared/positions.mjs';
import { callsAtWork, leadWorking } from './project-state.ts';
import { holdsRound, isAsking, paneWait, taskMessages, WAIT_WORDS, type WaitKind } from './wait-words.ts';
import type { Project, ProjectTerminal, WorkPart } from './types';

export type PositionState = 'decide' | 'stuck' | 'unread' | 'memory' | 'working' | 'error' | 'stopped' | 'done' | 'idle';
/** The words of each state, in Chinese for t(). A 'decide' has the word of what is asked: positionWord. */
export const POSITION_WORDS: Readonly<Record<PositionState, string>> = { decide: WAIT_WORDS.question, stuck: '卡住了', unread: '有新回复', memory: '等待系统资源', working: '正在处理',
  error: '需要检查', stopped: '已停止', done: '本轮已完成', idle: '待命' };

/** What a position that is to 'decide' wants of the owner: its own question or request, else what a member of it waits with. asking: as projectState's. */
export const positionWait = (project: Partial<Pick<Project, 'work'>>, pane: ProjectTerminal | undefined, asking = ''): WaitKind =>
  pane && paneWait(pane, taskMessages(project.work), isAsking(asking, pane)) || 'permission';
/** The word of a position's state. */
export const positionWord = (state: PositionState, ...given: Parameters<typeof positionWait>) =>
  state === 'decide' ? WAIT_WORDS[positionWait(...given)] : POSITION_WORDS[state];

// The first that holds, the most pressing one; of any terminal. unread: an answer to the owner not seen yet.
export function stateOf(terminal: ProjectTerminal, unread: boolean): PositionState {
  const atWork = callsAtWork([terminal]), members = atWork.filter(item => item.seat), turn = terminal.mainTurn?.state ?? terminal.codexActivity;
  if (terminal.awaitingDecision || holdsRound(terminal) || members.some(item => item.awaiting)) return 'decide';
  if (members.some(item => item.stuck)) return 'stuck';
  if (unread) return 'unread';
  const working = leadWorking(terminal) || atWork.some(item => !item.waitingFor);
  if (!working && (terminal.waitingFor || atWork.length)) return 'memory';
  if (working) return 'working';
  if (terminal.error) return 'error';
  if (turn === 'interrupted') return 'stopped';
  return terminal.cliActive && turn === 'complete' ? 'done' : 'idle';
}

/** Whether the owner sees the Researcher's answer now, with its conversation the one shown (a question of its own is not seen by being on the page). */
export const answerSeen = (project: Parameters<typeof positionStates>[0], shown: Position) => shown === 'researcher' && project.unread > 0
  && positionStates(project)?.researcher !== 'decide';

type Shown = Pick<Project, 'kind' | 'positions' | 'terminals' | 'unread'> & Partial<Pick<Project, 'work'>>;
const managerPane = (project: Shown) => project.terminals.find(({ id }) => id === positionPanes(project)?.manager);
const isOpen = ({ state }: WorkPart) => state === 'waiting' || state === 'working';
const partsOf = ({ work }: Shown) => (work?.tasks ?? []).flatMap(task => task.parts);

/** Both positions' states, or null for a project with one lead. Only the Researcher answers the owner, so the project's unread mark is the Researcher's. */
export function positionStates(project: Pick<Project, 'kind' | 'positions' | 'terminals' | 'unread'>): Record<Position, PositionState> | null {
  const panes = positionPanes(project);
  if (!panes) return null;
  const [researcher, manager] = POSITIONS.map(position => {
    const terminal = project.terminals.find(({ id }) => id === panes[position]);
    return terminal ? stateOf(terminal, position === 'researcher' && project.unread > 0) : 'idle';
  });
  return { researcher, manager };
}

/** Whether the manager or a member it started works, waits to start or waits for the owner: all that its Stop ends. */
export function managerAtWork(project: Shown) {
  const own = managerPane(project);
  return !!own && (leadWorking(own) || !!own.waitingFor || holdsRound(own) || callsAtWork([own]).length > 0 || partsOf(project).some(isOpen));
}

// Its members were stopped after its last turn had ended: a stop that found it waiting for them leaves that turn as it was, and their tasks paused.
function membersStopped(project: Shown, turnEnded: number) {
  const parts = (project.work?.tasks ?? []).filter(({ state }) => state === 'working' || state === 'paused').flatMap(task => task.parts);
  return !partsOf(project).some(isOpen) && parts.some(({ state, endedAt }) => state === 'stopped' && endedAt !== null && endedAt >= turnEnded);
}

/** The manager's state as its card, its line and its tasks tell it: one the owner stopped is stopped, also while its members still end. Null with one lead. */
export function managerState(project: Shown): PositionState | null {
  const state = positionStates(project)?.manager ?? null, own = managerPane(project);
  if (!own) return state;
  if (state === 'working' && !leadWorking(own) && (own.mainTurn?.state ?? own.codexActivity) === 'interrupted') return 'stopped';
  return (state === 'done' || state === 'idle') && membersStopped(project, own.mainTurn?.updatedAt ?? 0) ? 'stopped' : state;
}
