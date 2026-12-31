// What waits for the owner's answer, across all projects: the questions main lists (Workspace.ownerQuestions) and the requests the native sessions have open.
// And whether the list is shown: the title bar's button and the panel read it here, so opening it draws no project.
import type { AgentProvider } from '../../shared/agent-events';
import type { OwnerQuestion } from '../../shared/types';
import { nativeShown, type NativeEntry } from '../native-session/native-store.ts';

export type OpenRequest = { terminalId: string; sessionId: string; agent: AgentProvider; request: NativeEntry['model']['requests'][number] };
export type QuestionItem = { key: string; at: number; written: boolean } & ({ question: OwnerQuestion; open?: undefined } | { open: OpenRequest; question?: undefined });

let last: readonly OpenRequest[] = [];
// The same array while the same requests are open: a session's other news then draws nothing that reads them.
export function openRequests(all: ReadonlyMap<string, NativeEntry>) {
  const found: OpenRequest[] = [];
  for (const [terminalId, entry] of all) {
    if (!entry.model.requests.length || !nativeShown(entry)) continue;
    const { runtimeSessionId: sessionId, provider: agent } = entry.model.identity!;
    for (const request of entry.model.requests) found.push({ terminalId, sessionId, agent, request });
  }
  const same = found.length === last.length && found.every(({ request, sessionId, terminalId }, index) =>
    request === last[index].request && sessionId === last[index].sessionId && terminalId === last[index].terminalId);
  return same ? last : last = found;
}

// Newest first; those the owner has written about since come last.
export function questionItems(questions: readonly OwnerQuestion[], requests: readonly OpenRequest[]): QuestionItem[] {
  return [
    ...questions.map(question => ({ key: `question:${question.id}`, at: question.at, written: question.written, question })),
    ...requests.map(open => ({ key: `request:${open.sessionId}:${open.request.id}`, at: open.request.at, written: false, open })),
  ].sort((a, b) => Number(a.written) - Number(b.written) || b.at - a.at);
}

// What stands in the list: an item that has left stays where it was, marked, until its fade is over.
export type Row = { item: QuestionItem; leaving: boolean };
export function nextRows(rows: readonly Row[], items: readonly QuestionItem[]): Row[] {
  const next: Row[] = items.map(item => ({ item, leaving: false })), kept = new Set(items.map(item => item.key));
  rows.forEach((row, at) => { if (!kept.has(row.item.key)) next.splice(at, 0, { ...row, leaving: true }); });
  return next;
}
// The open item to go on with once the one at this place has left: the next one down, else the nearest above.
export function rowAfter(rows: readonly Row[], at: number) {
  const waits = ({ item, leaving }: Row) => !leaving && !item.written;
  return rows.slice(at + 1).find(waits) ?? rows.slice(0, at).reverse().find(waits);
}

let shown = false;
const listeners = new Set<() => void>();
export const followShown = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const questionsShown = () => shown;
export function showQuestions(show: boolean) {
  if (shown === show) return;
  shown = show;
  listeners.forEach(listener => listener());
}
