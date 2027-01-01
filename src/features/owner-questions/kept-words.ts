// What the owner has begun to answer and not sent, by the key of its card. Every project's column has cards of its own for the same questions, and a folded card
// draws no field: what is typed stands here, in memory alone, until its question goes. A secret one goes too once no column is on screen, where nothing would
// tell that its question has gone.
import { useSyncExternalStore } from 'react';
import type { RequestWork } from '../native-session/NativeRequestCard';

const words = new Map<string, string>(), works = new Map<string, { work: RequestWork; secret: boolean }>(), listeners = new Set<() => void>();
const follow = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const tell = () => listeners.forEach(listener => listener());

export function useWords(key: string) {
  const now = () => words.get(key) ?? '';
  return useSyncExternalStore(follow, now, now);
}
export function keepWords(key: string, text: string) { words.set(key, text); tell(); }

export const workOf = (key: string) => works.get(key)?.work;
export function useWork(key: string) {
  const now = () => workOf(key);
  return useSyncExternalStore(follow, now, now);
}
export function keepWork(key: string, secret: boolean, change: (now: RequestWork | undefined) => RequestWork) { works.set(key, { work: change(workOf(key)), secret }); tell(); }

/** Forgets what was typed for a question that no longer waits. */
export function keepOnly(keys: ReadonlySet<string>) {
  for (const kept of [words, works]) for (const key of kept.keys()) if (!keys.has(key)) kept.delete(key);
}

let columns = 0;
/** A column is on screen until the answer is called. From one project to the next the other column follows at once. */
export function columnShown() {
  columns++;
  return () => {
    columns--;
    queueMicrotask(() => { if (!columns) for (const kept of works.values()) if (kept.secret) kept.work = { ...kept.work, drafts: {} }; });
  };
}
