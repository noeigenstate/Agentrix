// What a card's badge tells of a project whose lead is two positions: the more pressing one, and the conversation a click opens. Null with one lead.
import { POSITIONS, positionPanes, type Position } from '../../../electron/shared/positions.mjs';
import { positionStates, positionWait, type PositionState } from '../../shared/position-state.ts';
import { callsAtWork, projectState, type ProjectState } from '../../shared/project-state.ts';
import { holdsRound } from '../../shared/wait-words.ts';
import type { Project, ProjectTerminal } from '../../shared/types';

const ORDER: readonly PositionState[] = ['decide', 'stuck', 'unread', 'memory', 'working', 'error', 'stopped', 'done', 'idle'];
const KIND: Record<PositionState, ProjectState['kind']> = { decide: 'awaiting', stuck: 'stuck', unread: 'review', memory: 'resources', working: 'working', error: 'error',
  stopped: 'idle', done: 'complete', idle: 'idle' };
export type Pressing = { position: Position; state: PositionState; pane: ProjectTerminal; badge: ProjectState };

// A question to the owner itself comes before a member that waits for a confirmation; both are 'decide'.
const asks = (pane: ProjectTerminal) => !!pane.awaitingDecision || holdsRound(pane);

/** asking: as projectState's. */
export function pressingPosition(project: Project, asking = ''): Pressing | null {
  const states = positionStates(project), panes = positionPanes(project);
  if (!states || !panes) return null;
  const found = POSITIONS.flatMap(position => {
    const pane = project.terminals.find(({ id }) => id === panes[position]), state = states[position];
    return pane ? [{ position, state, pane, rank: 2 * ORDER.indexOf(state) + (state === 'decide' && !asks(pane) ? 1 : 0) }] : [];
  }).sort((a, b) => a.rank - b.rank)[0];
  const whole = projectState(project, asking);
  // A terminal beside the two that asks for the owner is told as in any project.
  if (!found || whole.kind === 'decide' && !(found.state === 'decide' && asks(found.pane))) return null;
  const { position, state, pane } = found, kind = state === 'decide' && asks(pane) ? 'decide' : KIND[state];
  const wait = kind === 'resources' ? pane.waitingFor ?? callsAtWork([pane]).find(item => item.waitingFor)?.waitingFor ?? undefined : undefined;
  return { position, state, pane, badge: { kind, items: whole.kind === kind ? whole.items : [], ...(wait && { wait }),
    ...(state === 'decide' && { asks: positionWait(project, pane, asking) }) } };
}
