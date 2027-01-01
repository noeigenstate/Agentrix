// Where the owner left each project while the app runs: the file or diff that was open, and its whole sidebar with the tab, folds and scroll places in it.
import type { ReactNode } from 'react';

// diff: the file is shown as its Git changes (from the Git sidebar) instead of its contents.
export type OpenFile = { projectId: string; path: string; diff?: 'worktree' | 'staged' | 'untracked' };

/** The file on screen as the window goes to a project (null: the overview). path: a file of it, or null for its conversation, which a file would cover; without
    it the project is as it was left, and one already on screen shows its conversation. left holds the files of the projects not shown and takes the one left. */
export function fileAt(left: Map<string, OpenFile>, shown: OpenFile | null, projectId: string | null, path?: string | null): OpenFile | null {
  if (shown && shown.projectId !== projectId) left.set(shown.projectId, shown);
  if (projectId === null) return null;
  const kept = left.get(projectId) ?? null;
  left.delete(projectId);
  if (path === undefined) return kept;
  return path === null ? null : { projectId, path };
}

/** Only what belongs to these projects; the same object where that is all of it. */
export function ofProjects<T>(kept: Readonly<Record<string, T>>, projects: ReadonlySet<string>): Readonly<Record<string, T>> {
  const entries = Object.entries(kept), stay = entries.filter(([id]) => projects.has(id));
  return stay.length === entries.length ? kept : Object.fromEntries(stay);
}

/** What stands open over a sidebar. Hidden with it, a modal dialog would still keep the whole window from the owner, and the shortcuts with it. */
export const LAYERS = '.workspace-layout > :not(.main-workspace) :is(dialog[open], [aria-modal="true"], [role="menu"]), .explorer-context-menu';

/** A project's sidebar as last drawn. */
export type Place = { id: string; view: ReactNode };
/** The sidebar of the project shown and those shown before it, without removed projects'. The shown one is first, where a query of the page finds it. */
export function keepSidebars(places: readonly Place[], shown: Place | null, projects: ReadonlySet<string>): readonly Place[] {
  const others = places.filter(({ id }) => id !== shown?.id && projects.has(id));
  return shown ? [shown, ...others] : others;
}
