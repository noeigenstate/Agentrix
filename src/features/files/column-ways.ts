// The ways from elsewhere into the column of the project on screen: a changed file, and its Git tab. Only the sidebar shown offers them (ProjectExplorer.tsx);
// for any other project they lead nowhere.
import type { GitStatus } from '../../shared/types';

type Ways = { change: (path: string) => void; git: () => void };
const columns = new Map<string, Ways>();

/** A sidebar offers its ways for as long as it is shown; gives what takes them back. */
export function offerWays(projectId: string, ways: Ways) {
  columns.set(projectId, ways);
  return () => { if (columns.get(projectId) === ways) columns.delete(projectId); };
}
/** Opens a changed file of the project, by its path from the project's folder: its diff while it has uncommitted changes, else the file. */
export function showChange(projectId: string, path: string): void { columns.get(projectId)?.change(path); }
/** Shows the project's Git tab. */
export function showGit(projectId: string): void { columns.get(projectId)?.git(); }

/** How a path opens by what Git says of it, as its row in the Git tab does: a conflict is settled in the file itself. */
export function changeMode(status: Pick<GitStatus, 'files'> | null, path: string) {
  const change = status?.files.find(file => file.path === path);
  if (!change || change.conflict) return 'file';
  return change.untracked ? 'untracked' : change.worktree !== '.' ? 'worktree' : 'staged';
}
