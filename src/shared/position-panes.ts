// The panes the two positions of a project talk in, so that what draws a conversation can name who leads it, and a position is shown by its name. Written before a pane is
// first drawn (ProjectTerminals), and read only.
import { POSITIONS, positionPanes, type Position, type PositionPanes } from '../../electron/shared/positions.mjs';
export { POSITION_NAMES, POSITIONS, SEAT_OF, positionOf, positionPanes, type Position, type PositionPanes } from '../../electron/shared/positions.mjs';

const known = new Map<string, PositionPanes>();
// The projects drawn with one lead, and the panes of a split since then that main still opens: it starts the conversations of a split itself (electron/app/lead-positions.cjs).
const single = new Set<string>(), opening = new Set<string>();
type Pane = { id: string; error?: string | null; nativeRuntimeSessionId?: string | null };
/** The project's two panes from now on; none once its lead is one conversation again. */
export function notePanes(project: { id: string; kind?: string; positions?: PositionPanes | null; terminals?: readonly Pane[] }) {
  const panes = positionPanes(project);
  if (panes) known.set(project.id, panes); else { known.delete(project.id); single.add(project.id); }
  if (panes && single.delete(project.id)) POSITIONS.forEach(position => opening.add(panes[position]));
  for (const { id, error, nativeRuntimeSessionId } of project.terminals ?? []) if (!panes || error || nativeRuntimeSessionId) opening.delete(id);
}
/** Whether main still opens the pane's conversation after a split: the page starts none there, and a message sent meanwhile waits for it. */
export const opensInMain = (terminalId: string) => opening.has(terminalId);
export const paneOf = (projectId: string, position: Position) => known.get(projectId)?.[position] ?? null;
export const isResearcher = (projectId: string, terminalId: string | null | undefined) => !!terminalId && paneOf(projectId, 'researcher') === terminalId;
