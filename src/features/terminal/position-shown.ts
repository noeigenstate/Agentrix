// Which terminal of a project was picked last, and for a lead split into two positions which of the two conversations is shown. A third terminal beside them
// may be the one in use while either stays shown, so the picks are kept in order, the last one first. No imports of React: the views follow it with watchPicks.
import { positionOf, positionPanes, type Position, type PositionPanes } from '../../shared/position-panes.ts';

type Lead = { id: string; kind?: string; positions?: PositionPanes | null };
const picks = new Map<string, readonly string[]>();
// The Researcher's terminal each project was last opened on: a new one, of a split or after a restart, is shown first.
const opened = new Map<string, string>();
const listeners = new Set<() => void>();
export const watchPicks = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const pickedOf = (projectId: string) => picks.get(projectId)?.[0] ?? null;

export function pick(projectId: string, terminalId: string) {
  const before = picks.get(projectId) ?? [];
  if (before[0] === terminalId) return;
  picks.set(projectId, [terminalId, ...before.filter(id => id !== terminalId)]);
  listeners.forEach(listener => listener());
}

/** The position whose conversation is shown, the Researcher's until the other is picked; null with one lead. */
export function positionShown(project: Lead | null | undefined): Position | null {
  if (!positionPanes(project)) return null;
  const last = picks.get(project!.id)?.find(id => positionOf(project, id));
  return positionOf(project, last) ?? 'researcher';
}

/** Shows the Researcher as its terminal comes, once for each. */
export function openResearcher(project: Lead) {
  const researcher = positionPanes(project)?.researcher;
  if (!researcher || opened.get(project.id) === researcher) return;
  opened.set(project.id, researcher);
  pick(project.id, researcher);
}
