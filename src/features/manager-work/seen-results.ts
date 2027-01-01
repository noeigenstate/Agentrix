// Which ended tasks the owner has looked at: their result was opened, or the owner wrote to the Researcher after they ended. Kept over restarts in this window's
// storage, by project: each looked-at task with the time it ended, so one taken up again and ended anew is new again.
import { useEffect, useSyncExternalStore } from 'react';
import { useNativeValue, type NativeEntry } from '../native-session/native-store.ts';
import { positionPanes } from '../../shared/position-panes.ts';
import type { Project, WorkTask } from '../../shared/types';
import { isEnded, keyOf } from './work-list.ts';

type Looked = Readonly<Record<string, number>>;
type Ended = Pick<WorkTask, 'no' | 'state' | 'since' | 'at'>;
const endOf = ({ since, at }: Ended) => since ?? at ?? 0;
const lookedAt = (looked: Looked | null, task: Ended, wroteAt: number) =>
  !looked || (looked[keyOf(task)] ?? -1) >= endOf(task) || wroteAt > endOf(task);
/** What is kept next, only of the tasks there are. looked: null for a project never seen before, whose ended tasks all count as looked at. */
export const nextLooked = (looked: Looked | null, tasks: readonly Ended[], wroteAt: number): Looked =>
  Object.fromEntries(tasks.filter(task => isEnded(task) && lookedAt(looked, task, wroteAt)).map(task => [keyOf(task), endOf(task)]));

const NAME = 'agentrix:seen-results:', kept = new Map<string, Looked | null>(), watchers = new Set<() => void>();
const watch = (changed: () => void) => { watchers.add(changed); return () => { watchers.delete(changed); }; };
function lookedOf(projectId: string) {
  if (!kept.has(projectId)) {
    let saved: unknown = null;
    try { saved = JSON.parse(window.localStorage.getItem(NAME + projectId) ?? 'null'); } catch { /* Unreadable or no storage: as a project not seen before. */ }
    kept.set(projectId, saved && typeof saved === 'object' ? saved as Looked : null);
  }
  return kept.get(projectId)!;
}
function keep(projectId: string, looked: Looked) {
  const text = JSON.stringify(looked);
  if (text === JSON.stringify(lookedOf(projectId))) return;
  kept.set(projectId, looked);
  try { window.localStorage.setItem(NAME + projectId, text); } catch { /* Refused: known until the window closes. */ }
  watchers.forEach(changed => changed());
}

// When the owner last wrote in a conversation, 0 where the page does not know. A list of items is a new one with each item, and is read once.
const wrote = new WeakMap<readonly string[], number>();
export function lastWrote(model: Pick<NativeEntry['model'], 'order' | 'items'> | undefined) {
  if (!model) return 0;
  if (!wrote.has(model.order)) {
    const last = [...model.order].reverse().find(id => {
      const { kind, content } = model.items[id];
      return kind === 'user-message' && !content.internal && !content.discarded;
    });
    wrote.set(model.order, last ? model.items[last].at ?? 0 : 0);
  }
  return wrote.get(model.order)!;
}

/** Whether an ended task is new to the owner, and what says that its result was opened. */
export function useSeenResults(project: Project) {
  const { id, work } = project, researcher = positionPanes(project)?.researcher ?? '';
  const read = () => lookedOf(id), looked = useSyncExternalStore(watch, read, read);
  const wroteAt = useNativeValue(entries => lastWrote(entries.get(researcher)?.model));
  useEffect(() => { if (work) keep(id, nextLooked(looked, work.tasks, wroteAt)); }, [id, work, looked, wroteAt]);
  return { isNew: (task: Ended) => !lookedAt(looked, task, wroteAt), look: (task: Ended) => keep(id, { ...lookedOf(id), [keyOf(task)]: endOf(task) }) };
}
