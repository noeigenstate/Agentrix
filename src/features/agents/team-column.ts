// The right column of a project, its team at work and its settings: which project has one now (App tells), and what happens to changes not saved in them as the
// app quits. No React here.
import { openSeats } from '../../shared/routing-command.ts';
import { followUnsaved, unsavedProjects, windowOpen } from './seats-draft.ts';

// over: it lies over the conversation, and close takes it away.
export type ColumnPlace = { projectId: string; over: boolean; close: () => void; onError: (message: string) => void };
let place: ColumnPlace | null = null;
const listeners = new Set<() => void>();
/** The expanded project's right column, folded or not; null in the overview. */
export const teamColumn = () => place;
export const followColumn = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export function placeColumn(next: ColumnPlace | null) {
  if (place === next) return;
  place = next;
  for (const listener of [...listeners]) listener();
}

type Tab = 'team' | 'library' | 'memory';
let tab: Tab | null = null, quit: string | null = null;
/** Opens the team window on one of its tabs. */
export function openTeamTab(projectId: string, next: Tab) { tab = next; openSeats({ projectId }); }
export const takeTab = () => { const next = tab; tab = null; return next; };
/** The app's question about unsaved changes that this window was opened to ask. */
export const takeQuit = () => { const id = quit; quit = null; return id; };

/** While no team window is open, tells main what the columns hold unsaved; asked before the app goes, the window opens and asks for all of them. */
export function guardDrafts() {
  const api: Window['agentrix'] | undefined = window.agentrix;
  let told = false;
  const tell = () => {
    if (windowOpen()) { told = false; return; }
    const unsaved = unsavedProjects().length > 0;
    if (unsaved !== told) api?.teamDirty?.(unsaved);
    told = unsaved;
  };
  const offTeam = api?.onTeamClose?.(id => {
    if (windowOpen()) return;
    const [projectId] = unsavedProjects();
    if (id === null) quit = null; else if (projectId) { quit = id; openSeats({ projectId }); } else api.editorCloseResult(id, true);
  }), offDrafts = followUnsaved(tell);
  tell();
  return () => { offTeam?.(); offDrafts(); };
}
