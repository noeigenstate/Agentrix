import { useSyncExternalStore } from 'react';
import { paneOf, type Position } from '../../shared/position-panes.ts';
import { pick, pickedOf, watchPicks } from './position-shown.ts';

// The split of a project its reader last picked: the terminal the header actions, the activity pane and the title bar's mode switch follow.
// Until one is picked, the first visible terminal is in use (terminalInUse).
export const setActiveTerminal = pick;
export const useActiveTerminal = (projectId: string) => useSyncExternalStore(watchPicks, () => pickedOf(projectId));
/** Shows the conversation of one of a project's two positions; nothing in a project with one lead. */
export function showPosition(projectId: string, position: Position) {
  const pane = paneOf(projectId, position);
  if (pane) pick(projectId, pane);
}
