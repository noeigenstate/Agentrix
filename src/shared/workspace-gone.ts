// The terminals and projects the workspace no longer has (a terminal closed, a project removed), told to the stores that keep data for them, so a
// long-lived window holds only what it still shows. The app tells every workspace it receives; the first one sets what is shown, and only what a page before
// left (onFirstWorkspace) can be gone by it.
export type Gone = { terminalIds: readonly string[]; projectIds: readonly string[] };
type Shown = { terminals: ReadonlySet<string>; projects: ReadonlySet<string> };

const listeners = new Set<(gone: Gone) => void>();
let shown: Shown | null = null;
// What was told gone and is not shown again: news about it that comes late (a session event, a room push) takes nothing back into a store.
const removed = { terminals: new Set<string>(), projects: new Set<string>() };
export const terminalGone = (terminalId: string) => removed.terminals.has(terminalId);
export const projectGone = (projectId: string) => removed.projects.has(projectId);
// Which showing of the terminal this is: the main terminal goes and comes back under one id, so work that ends later keeps the number it began with
// and is dropped when it is another by then.
const closings = new Map<string, number>();
export const showingOf = (terminalId: string) => closings.get(terminalId) ?? 0;

export function onWorkspaceGone(listener: (gone: Gone) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
// The terminals the page's first workspace shows, for what outlives the page: a terminal that went while the page loaded is told by no later workspace.
const firsts = new Set<(terminalIds: ReadonlySet<string>) => void>();
export function onFirstWorkspace(listener: (terminalIds: ReadonlySet<string>) => void) { if (shown) listener(shown.terminals); else firsts.add(listener); }

export function workspaceShown(projects: readonly { id: string; terminals: readonly { id: string }[] }[]) {
  const before = shown;
  shown = { terminals: new Set(projects.flatMap(project => project.terminals.map(terminal => terminal.id))), projects: new Set(projects.map(project => project.id)) };
  for (const id of removed.terminals) if (shown.terminals.has(id)) removed.terminals.delete(id);
  for (const id of removed.projects) if (shown.projects.has(id)) removed.projects.delete(id);
  if (!before) { firsts.forEach(listener => listener(shown!.terminals)); firsts.clear(); return; }
  const gone = { terminalIds: [...before.terminals].filter(id => !shown!.terminals.has(id)), projectIds: [...before.projects].filter(id => !shown!.projects.has(id)) };
  gone.terminalIds.forEach(id => { removed.terminals.add(id); closings.set(id, showingOf(id) + 1); }); gone.projectIds.forEach(id => removed.projects.add(id));
  if (gone.terminalIds.length || gone.projectIds.length) listeners.forEach(listener => listener(gone));
}
