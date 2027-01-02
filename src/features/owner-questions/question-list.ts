// What waits for the owner's answer, across all projects: the questions main lists (Workspace.ownerQuestions) and the requests the native sessions have open,
// in the order of the left column, and which one of them is open there.
import type { AgentProvider } from '../../shared/agent-events';
import type { OwnerQuestion } from '../../shared/types';
import { nativeShown, type NativeEntry } from '../native-session/native-store.ts';

export type OpenRequest = { terminalId: string; sessionId: string; agent: AgentProvider; request: NativeEntry['model']['requests'][number] };
// projectId: '' where no project is known for it.
export type QuestionItem = { key: string; at: number; projectId: string } & ({ question: OwnerQuestion; asked?: undefined } | { asked: OpenRequest; question?: undefined });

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

export const questionKey = (id: string) => `question:${id}`;
export const requestKey = ({ sessionId, request }: Pick<OpenRequest, 'sessionId' | 'request'>) => `request:${sessionId}:${request.id}`;

// own: the project whose column it is. Its items come first, then those of all others, each by the newest; after them, in the same order, the questions the owner
// has written about in their conversation without answering them.
const isWritten = ({ question }: QuestionItem) => !!question?.written;
const inOrder = (own: string) => (a: QuestionItem, b: QuestionItem) =>
  Number(isWritten(a)) - Number(isWritten(b)) || Number(b.projectId === own) - Number(a.projectId === own) || b.at - a.at;

// homes: each terminal's project. A question names its project itself: its terminal may be closed by now. Written about, it has a card of another key: the one it
// had leaves as if it were answered, with the focus going on, and a folded one comes at the end. Its typed words go by questionKey and are in both.
export function questionItems(questions: readonly OwnerQuestion[], requests: readonly OpenRequest[], homes: ReadonlyMap<string, string>, own: string): QuestionItem[] {
  const items: QuestionItem[] = [
    ...questions.map(question => ({ key: question.written ? `written:${question.id}` : questionKey(question.id), at: question.at,
      projectId: homes.get(question.terminalId) ?? question.projectId, question })),
    ...requests.map(asked => ({ key: requestKey(asked), at: asked.request.at, projectId: homes.get(asked.terminalId) ?? '', asked })),
  ];
  return items.sort(inOrder(own));
}

/** answer: a question. approve: a request to allow something. decide: a question about a task. */
export function waitOf({ question, asked }: QuestionItem): 'answer' | 'approve' | 'decide' {
  if (question) return question.task === null ? 'answer' : 'decide';
  const { kind, questions, link } = asked!.request;
  return questions.length || link !== undefined || kind === 'question' || kind === 'elicitation' ? 'answer' : 'approve';
}

const MARKS = /^\s*(?:#{1,6}|>|[-*+])\s+|\*\*|~~|==|`/gm;
/** Words as one line, without the marks they are written with. */
export const plainWords = (text: string) => text.replace(MARKS, '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim();

// What stands in the column: an item that has left stays where it was, marked, until its fade is over.
export type Row = { item: QuestionItem; leaving: boolean };
export function nextRows(rows: readonly Row[], items: readonly QuestionItem[], own: string): Row[] {
  const kept = new Set(items.map(item => item.key)), next = items.map(item => ({ item, leaving: false })), order = inOrder(own);
  rows.forEach((row, at) => { if (!kept.has(row.item.key)) next.splice(at, 0, { ...row, leaving: true }); });
  return next.sort((a, b) => order(a.item, b.item));
}
// The item to go on with once the one at this place has left: the next one down, else the nearest above.
export function rowAfter(rows: readonly Row[], at: number) {
  const waits = ({ leaving }: Row) => !leaving;
  return rows.slice(at + 1).find(waits) ?? rows.slice(0, at).reverse().find(waits);
}

/** The project's first card that may open without a click on it: not one of a question already written about. */
export const firstOf = (rows: readonly Row[], own: string) => rows.find(({ item, leaving }) => !leaving && item.projectId === own && !isWritten(item))?.item.key ?? null;

// Which card is open. first: the project's first one, which opens by itself and stays the one while it waits, so a newer question closes nothing under the
// owner's hands. picked: one they opened. shut: they folded what was open, and nothing opens by itself before `first` is another one.
export type Opened = { first: string | null; picked: string | null; shut: boolean };
export const NONE_OPENED: Opened = { first: null, picked: null, shut: false };
export function nextOpened({ first: before, picked, shut }: Opened, rows: readonly Row[], own: string): Opened {
  const waits = (key: string | null) => rows.some(({ item, leaving }) => !leaving && item.key === key);
  const first = waits(before) ? before : firstOf(rows, own);
  return { first, picked: waits(picked) ? picked : null, shut: shut && first === before };
}
export const openKey = ({ first, picked, shut }: Opened, folded: boolean) => picked ?? (folded || shut ? null : first);
/** A click on a card's line: opens it, or folds the open one. */
export const toggled = (opened: Opened, key: string, folded: boolean): Opened =>
  openKey(opened, folded) === key ? { ...opened, picked: null, shut: true } : { ...opened, picked: key, shut: false };

// The project whose card is asked for, until its column has opened it. key: which card, null for its first one.
let asked: { projectId: string; key: string | null } | null = null;
const listeners = new Set<() => void>();
const ask = (next: typeof asked) => { asked = next; listeners.forEach(listener => listener()); };
export const followAsked = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const askedProject = () => asked?.projectId ?? null;
export const askedKey = () => asked?.key ?? null;
export const askDone = () => ask(null);
/** Opens a question's card in the project's column and brings it into view: the one of this id, which takes the focus too, else the project's first. */
export const askQuestion = (projectId: string, id?: string) => ask({ projectId, key: id === undefined ? null : questionKey(id) });
/** The same for a request's card, by its key. */
export const askRequest = (projectId: string, key: string) => ask({ projectId, key });
