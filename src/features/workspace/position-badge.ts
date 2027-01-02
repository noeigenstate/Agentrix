// What a card's badge and the title bar's list tell of a project whose lead is two positions: the more pressing one, and the conversation a click opens. Null with one
// lead, and where a terminal beside the two presses more: that is told as in any project (projectState).
import { POSITIONS, positionPanes, type Position } from '../../../electron/shared/positions.mjs';
import { managerState, positionStates, positionWait, stateOf, type PositionState } from '../../shared/position-state.ts';
import { callsAtWork, projectState, type ProjectState } from '../../shared/project-state.ts';
import { holdsRound } from '../../shared/wait-words.ts';
import type { Project, ProjectTerminal } from '../../shared/types';

const ORDER: readonly PositionState[] = ['decide', 'stuck', 'unread', 'memory', 'working', 'error', 'stopped', 'done', 'idle'];
const KIND: Record<PositionState, ProjectState['kind']> = { decide: 'awaiting', stuck: 'stuck', unread: 'review', memory: 'resources', working: 'working', error: 'error',
  stopped: 'idle', done: 'complete', idle: 'idle' };
export type Pressing = { position: Position; state: PositionState; pane: ProjectTerminal; badge: ProjectState };

// A question to the owner itself comes before a member that waits for a confirmation; both are 'decide'.
const asks = (pane: ProjectTerminal) => !!pane.awaitingDecision || holdsRound(pane);

const rankOf = (state: PositionState, pane: ProjectTerminal) => 2 * ORDER.indexOf(state) + (state === 'decide' && !asks(pane) ? 1 : 0);
// A terminal at rest leaves the word to the two positions.
const AT_REST: ReadonlySet<PositionState> = new Set(['stopped', 'done', 'idle']);

/** asking: as projectState's. */
export function pressingPosition(project: Project, asking = ''): Pressing | null {
  const said = positionStates(project), manager = managerState(project), panes = positionPanes(project);
  if (!said || !manager || !panes) return null;
  const states = { ...said, manager };
  const found = POSITIONS.flatMap(position => {
    const pane = project.terminals.find(({ id }) => id === panes[position]), state = states[position];
    return pane ? [{ position, state, pane, rank: rankOf(state, pane) }] : [];
  }).sort((a, b) => a.rank - b.rank)[0];
  const pressesMore = (pane: ProjectTerminal) => { const state = stateOf(pane, false); return !AT_REST.has(state) && rankOf(state, pane) < found.rank; };
  if (!found || project.terminals.some(pane => pane.id !== panes.researcher && pane.id !== panes.manager && pressesMore(pane))) return null;
  const whole = projectState(project, asking);
  if (whole.kind === 'decide' && !(found.state === 'decide' && asks(found.pane))) return null;
  const { position, state, pane } = found, kind = state === 'decide' && asks(pane) ? 'decide' : KIND[state];
  const wait = kind === 'resources' ? pane.waitingFor ?? callsAtWork([pane]).find(item => item.waitingFor)?.waitingFor ?? undefined : undefined;
  return { position, state, pane, badge: { kind, items: whole.kind === kind ? whole.items : [], ...(wait && { wait }),
    ...(state === 'decide' && { asks: positionWait(project, pane, asking) }) } };
}
