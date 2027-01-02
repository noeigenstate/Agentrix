// What the owner has begun to answer and not sent, by the key of its card. Every project's column has cards of its own for the same questions, and a folded card
// draws no field: what is typed stands here, in memory alone, until its question goes. Once the column has shown a request, its card in the conversation
// has the same work: an answer on its way shuts both and half an answer is in both. A secret one goes too once neither a column nor that card is on screen, where nothing would tell that its
// question has gone.
import { useSyncExternalStore } from 'react';
import type { RequestWork } from '../native-session/NativeRequestCard';

const words = new Map<string, string>(), works = new Map<string, { work: RequestWork; secret: boolean }>(), listeners = new Set<() => void>();
export const followWork = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const tell = () => listeners.forEach(listener => listener());

export function useWords(key: string) {
  const now = () => words.get(key) ?? '';
  return useSyncExternalStore(followWork, now, now);
}
export function keepWords(key: string, text: string) { words.set(key, text); tell(); }

export const workOf = (key: string) => works.get(key)?.work;
export function useWork(key: string) {
  const now = () => workOf(key);
  return useSyncExternalStore(followWork, now, now);
}
export function keepWork(key: string, secret: boolean, change: (now: RequestWork | undefined) => RequestWork) { works.set(key, { work: change(workOf(key)), secret }); tell(); }

/** Forgets what was typed for a question that no longer waits. */
export function keepOnly(keys: ReadonlySet<string>) {
  for (const kept of [words, works]) for (const key of kept.keys()) if (!keys.has(key)) kept.delete(key);
}

let columns = 0;
const inConversation = new Set<string>();
function dropSecrets() {
  if (!columns) for (const [key, kept] of works) if (kept.secret && !inConversation.has(key)) kept.work = { ...kept.work, drafts: {} };
}
/** A request's card stands in its conversation until the answer is called. */
export function cardShown(key: string) {
  inConversation.add(key);
  return () => {
    inConversation.delete(key);
    dropSecrets();
  };
}
/** A column is on screen until the answer is called. From one project to the next the other column follows at once. */
export function columnShown() {
  columns++;
  return () => {
    columns--;
    queueMicrotask(dropSecrets);
  };
}
