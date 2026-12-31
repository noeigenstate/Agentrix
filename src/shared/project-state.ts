// What a project's state tag tells the owner, the first that holds over all its terminals. Pure: it reads what main published, so no notice or
// unread mark comes of it.
import { positionPanes } from '../../electron/shared/positions.mjs';
import type { AgentCall, Project, ProjectTerminal, ResourceWait } from './types';

type CallItem = AgentCall['items'][number];
// items: the members the state is about; none while the Orchestrator itself works. wait: what a 'resources' state waits for.
export type ProjectState = {
  kind: 'decide' | 'awaiting' | 'stuck' | 'resources' | 'working' | 'review' | 'error' | 'complete' | 'idle'; items: CallItem[]; wait?: ResourceWait;
};

const AT_WORK: ReadonlySet<string> = new Set(['starting', 'preparing', 'running', 'reviewing']);
export const leadWorking = (terminal: ProjectTerminal) => !terminal.waitingFor && terminal.cliActive && (terminal.mainTurn?.state ?? terminal.codexActivity) === 'working';
// A call that failed or ended stays listed for a while, but nobody works on it.
export const callsAtWork = (terminals: readonly ProjectTerminal[]) => terminals.flatMap(terminal => (terminal.agentUsage?.calls ?? []).flatMap(call =>
  call.items.filter(item => !item.hidden && AT_WORK.has(item.state) && item.endedAt == null && !item.failure)));

// A start that waits for room, in words. Rounded down: 9.7 % must not read as the 10 % that is kept free.
export function resourceWords({ reason, freePercent }: ResourceWait, t: (key: string, values?: Record<string, string | number>) => string) {
  if (freePercent == null) return t('等待系统资源');
  const percent = Math.floor(freePercent);
  return reason === 'memory' ? t('等待系统资源（内存剩余 {percent}%）', { percent }) : t('等待系统资源（处理器剩余 {percent}%）', { percent });
}

export function projectState(project: Pick<Project, 'terminals' | 'unread' | 'error' | 'cliActive' | 'codexActivity' | 'awaitingDecision'>
  & Partial<Pick<Project, 'kind' | 'positions'>>): ProjectState {
  const { terminals } = project, atWork = callsAtWork(terminals);
  // Main's round leaves out the runs the owner started, so a member (a call with a seat) counts here even when the round is complete.
  const members = atWork.filter(item => item.seat), awaiting = members.filter(item => item.awaiting), stuck = members.filter(item => item.stuck);
  // Asked by a message that calls the owner, or by a question or permission request that holds the round.
  if (project.awaitingDecision || terminals.some(terminal => terminal.cliActive && terminal.needsInput != null)) return { kind: 'decide', items: [] };
  if (awaiting.length) return { kind: 'awaiting', items: awaiting };
  if (stuck.length) return { kind: 'stuck', items: stuck };
  // With two positions the Researcher's answer waits for the owner while the manager works on.
  if (project.unread && positionPanes(project)) return { kind: 'review', items: [] };
  const busy = project.cliActive && project.codexActivity === 'working', leads = terminals.some(leadWorking);
  // Held for room is not at work: the tag says so only while nobody else is.
  const running = atWork.filter(item => !item.waitingFor), held = atWork.filter(item => item.waitingFor);
  const wait = terminals.find(terminal => terminal.waitingFor)?.waitingFor ?? held[0]?.waitingFor;
  if (wait && !leads && !running.length && (busy || !project.error)) return { kind: 'resources', items: held, wait };
  // A working project with nobody found at work stays the Orchestrator's: the tag never declares a round finished itself.
  if (busy) return { kind: 'working', items: leads ? [] : running };
  if (members.length) return project.error ? { kind: 'error', items: [] } : { kind: 'working', items: members.filter(item => !item.waitingFor) };
  if (project.unread) return { kind: 'review', items: [] };
  if (project.error) return { kind: 'error', items: [] };
  return { kind: project.cliActive && project.codexActivity === 'complete' ? 'complete' : 'idle', items: [] };
}
