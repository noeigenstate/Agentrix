// What a project's state tag tells the owner, the first that holds over all its terminals. Pure: it reads what main published, so no notice or
// unread mark comes of it.
import type { AgentCall, Project, ProjectTerminal } from './types';

type CallItem = AgentCall['items'][number];
// items: the members the state is about; none while the Orchestrator itself works.
export type ProjectState = { kind: 'decide' | 'awaiting' | 'stuck' | 'working' | 'review' | 'error' | 'complete' | 'idle'; items: CallItem[] };

const AT_WORK: ReadonlySet<string> = new Set(['starting', 'preparing', 'running', 'reviewing']);
const leadWorking = (terminal: ProjectTerminal) => terminal.cliActive && (terminal.mainTurn?.state ?? terminal.codexActivity) === 'working';
// A call that failed or ended stays listed for a while, but nobody works on it.
const callsAtWork = (terminals: readonly ProjectTerminal[]) => terminals.flatMap(terminal => (terminal.agentUsage?.calls ?? []).flatMap(call =>
  call.items.filter(item => !item.hidden && AT_WORK.has(item.state) && item.endedAt == null && !item.failure)));

export function projectState(project: Pick<Project, 'terminals' | 'unread' | 'error' | 'cliActive' | 'codexActivity' | 'awaitingDecision'>): ProjectState {
  const { terminals } = project, atWork = callsAtWork(terminals);
  // Main's round leaves out the runs the owner started, so a member (a call with a seat) counts here even when the round is complete.
  const members = atWork.filter(item => item.seat), awaiting = members.filter(item => item.awaiting), stuck = members.filter(item => item.stuck);
  // Asked by a message that calls the owner, or by a question or permission request that holds the round.
  if (project.awaitingDecision || terminals.some(terminal => terminal.cliActive && terminal.needsInput != null)) return { kind: 'decide', items: [] };
  if (awaiting.length) return { kind: 'awaiting', items: awaiting };
  if (stuck.length) return { kind: 'stuck', items: stuck };
  // A working project with nobody found at work stays the Orchestrator's: the tag never declares a round finished itself.
  if (project.cliActive && project.codexActivity === 'working') return { kind: 'working', items: terminals.some(leadWorking) ? [] : atWork };
  if (members.length) return project.error ? { kind: 'error', items: [] } : { kind: 'working', items: members };
  if (project.unread) return { kind: 'review', items: [] };
  if (project.error) return { kind: 'error', items: [] };
  return { kind: project.cliActive && project.codexActivity === 'complete' ? 'complete' : 'idle', items: [] };
}
