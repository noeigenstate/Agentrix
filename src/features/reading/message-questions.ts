// The owner's open questions as main lists them (Workspace.ownerQuestions), for the messages that asked them. Listened for only while a message that calls the owner is drawn.
import { useMemo, useSyncExternalStore } from 'react';
import type { ConversationEntry, OwnerDecision, OwnerQuestion, Workspace } from '../../shared/types';
import { keepWords } from './keep-words.ts';
import { mainHides, type blocks } from './useVisibleTail.ts';

const NONE: readonly OwnerQuestion[] = [];
let questions = NONE, stop: (() => void) | null = null;
const listeners = new Set<() => void>();

function take({ ownerQuestions = [] }: Workspace) {
  if (JSON.stringify(questions) === JSON.stringify(ownerQuestions)) return;
  keepWords();
  questions = ownerQuestions;
  listeners.forEach(listener => listener());
}
// As run-waits.ts: the state as it is now is asked for once, and a push that came meanwhile is the newer word.
function listen() {
  const { onState, getState } = window.agentrix;
  let fresh = true;
  const off = onState?.(state => { fresh = false; take(state); });
  void getState?.().then(result => { if (fresh && result.ok) take(result.value); }, () => {});
  return () => { fresh = false; off?.(); questions = NONE; };
}
export function subscribeQuestions(listener: () => void) {
  listeners.add(listener);
  stop ??= listen();
  return () => { listeners.delete(listener); if (!listeners.size) { stop?.(); stop = null; } };
}
/** The open questions of a message, a list of one identity while they are the same. runId: a member's reply is known by the run that said it, so other replies of that run
 * may be meant by a question too. */
export function useAsked(projectId: string, entryId: string, runId?: string) {
  const all = useSyncExternalStore(subscribeQuestions, () => questions, () => NONE);
  return useMemo(() => all.filter(({ projectId: project, written, messageId, speaker }) => project === projectId && !written
    && (isMessage(messageId, entryId) || !!runId && messageId.startsWith('role:message:') && speaker?.runId === runId)), [all, projectId, entryId, runId]);
}

/** Whether the message main names (OwnerDecision.id) is the one drawn under this id: a conversation's entry, a member's report (run:) or its words (talk:). */
export function isMessage(messageId: string, entryId: string) {
  const [scope, kind, ...rest] = messageId.split(':'), id = rest.join(':');
  if (scope === 'role') return entryId === `${kind === 'handback' ? 'run' : 'talk'}:${id}`;
  return !!id && entryId === id;
}

/** Whether the message that waits for the owner is the last one said, so nothing has to lead to it. inserts: the room's items in the conversation, by their time; a run at work says nothing. */
export function asksLast({ id }: OwnerDecision, grouped: ReturnType<typeof blocks>, inserts: readonly { key: string; at: number | null; runId?: string; keep?: boolean }[]) {
  const said = grouped.flatMap((block): ConversationEntry[] => block.kind === 'message' && !mainHides(block.entry) ? [block.entry] : []).at(-1);
  const last = inserts.filter(({ runId, keep }) => !runId || !keep).reduce((newest, { key, at }) => (at ?? 0) > newest.at ? { id: key, at: at ?? 0 } : newest, { id: said?.id ?? '', at: said?.at ?? 0 });
  return isMessage(id, last.id);
}
