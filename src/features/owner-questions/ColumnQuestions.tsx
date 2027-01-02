// Everything that waits for the owner's answer, at the top of the left column: a card for each question or request of every project, one of them open. Answered
// there, the open project stays as it is.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import type { OwnerQuestion, Project } from '../../shared/types';
import { t } from '../../shared/i18n';
import { motionReduced } from '../../shared/motion.ts';
import { revealDecision } from '../../shared/owner-mention.ts';
import { useNativeValue } from '../native-session/native-store.ts';
import { settleClicks } from '../native-session/NativeRequestCard';
import { setActiveTerminal } from '../terminal/active-terminal';
import { answering, forgetRefusals } from './answering.ts';
import { columnShown, keepOnly, workOf } from './kept-words.ts';
import { QuestionCard } from './QuestionCard';
import { showInColumn } from './shown-question.ts';
import { askDone, askedKey, askedProject, firstOf, followAsked, NONE_OPENED, nextOpened, nextRows, openKey, openRequests, questionItems, questionKey, requestKey, rowAfter, toggled,
  type OpenRequest, type QuestionItem, type Row } from './question-list.ts';
import './owner-questions.css';

// The fade of a card that leaves (owner-questions.css).
const LEAVE_MS = 160;

// The cards and which one is open, brought up to date in the render that has the news. What has left while the column was away is not there as it comes back: a
// card that only fades then would flash.
function useCards(items: readonly QuestionItem[], projectId: string, away: boolean) {
  const begin = () => { const rows = nextRows([], items, projectId); return { projectId, items, away, rows, opened: nextOpened(NONE_OPENED, rows, projectId) }; };
  const [state, setState] = useState(begin);
  let now = state;
  if (state.projectId !== projectId) now = begin();
  else if (state.items !== items || state.away !== away) {
    const rows = nextRows(state.away ? [] : state.rows, items, projectId);
    now = { projectId, items, away, rows, opened: nextOpened(state.opened, rows, projectId) };
  }
  if (now !== state) setState(now);
  useEffect(() => {
    if (!now.rows.some(row => row.leaving)) return;
    const timer = setTimeout(() => setState(held => ({ ...held, rows: held.rows.filter(row => !row.leaving) })), motionReduced() ? 0 : LEAVE_MS);
    return () => clearTimeout(timer);
  }, [now.rows]);
  const toggle = useCallback((key: string, folded: boolean) => setState(held => ({ ...held, opened: toggled(held.opened, key, folded) })), []);
  return { rows: now.rows, opened: now.opened, toggle };
}

const onPage = (node: Element | null) => !node || node === document.body;
const cardOf = (box: HTMLElement, key: string) => box.querySelector<HTMLElement>(`[data-question="${CSS.escape(key)}"]`);
// Scrolls the cards alone, so that this one is in sight: from its line on where it is taller than they are.
function bringIn(box: HTMLElement, card: HTMLElement) {
  const at = card.getBoundingClientRect(), view = box.getBoundingClientRect();
  box.scrollTop += at.top < view.top || at.height > view.height ? at.top - view.top : Math.max(0, at.bottom - view.bottom);
}
const sentHere = ({ key, question }: QuestionItem) => question ? answering(question.id) : !!workOf(key)?.busy;
// On from the card at this place, which has left, to the one open now, else to the next line. Into its field only where the owner has just answered that card
// here: one that was withdrawn, or answered elsewhere, may leave while they write, and their next words and Enter would go to whoever asked the next question.
// Nor into one that holds words already, which an Enter too many would send. A request is only pointed at, so that Enter never allows a command.
export function goOn(box: HTMLElement, rows: readonly Row[], at: number, open: string | null) {
  const key = open ?? rowAfter(rows, at)?.item.key, card = key === undefined ? null : cardOf(box, key);
  if (!card) return;
  const field = sentHere(rows[at].item) ? card.querySelector<HTMLTextAreaElement>('.owner-question-field > textarea') : null;
  (field && !field.value ? field : card).focus({ preventScroll: true });
  bringIn(box, card);
}

// The focus goes on as the card in hand leaves, and a field in use stays in sight as others come and go. Answers the column's focus listener.
function useFocus(box: RefObject<HTMLElement | null>, rows: readonly Row[], open: string | null) {
  const held = useRef<string | null>(null);
  useLayoutEffect(() => {
    const at = rows.findIndex(({ item }) => item.key === held.current), active = document.activeElement, own = active?.closest<HTMLElement>('[data-question]')?.dataset.question;
    if (at < 0 || !rows[at].leaving) { if (box.current?.contains(active)) active!.scrollIntoView({ block: 'nearest' }); return; }
    if (onPage(active) || own === held.current) goOn(box.current!, rows, at, open);
  }, [rows]);
  // Behind another project's column no card is in hand.
  useLayoutEffect(() => () => { held.current = null; }, []);
  return (target: EventTarget | null) => { if (target) held.current = (target as Element).closest<HTMLElement>('.column-questions [data-question]')?.dataset.question ?? null; };
}

// Each terminal's project, the same map until a terminal or a project comes or goes: other news of the projects then sorts nothing.
function useHomes(projects: readonly Project[]) {
  const pairs = projects.flatMap(({ id, terminals }) => terminals.map((terminal): [string, string] => [terminal.id, id]));
  return useMemo(() => new Map(pairs), [JSON.stringify(pairs)]);
}

// Words typed for a question, and why its answer was refused, go with it. Done once for each list: a column shown again runs its effects before it has the newest one.
function useForget(questions: readonly OwnerQuestion[], requests: readonly OpenRequest[]) {
  const keys = useMemo(() => new Set([...questions.map(({ id }) => questionKey(id)), ...requests.map(requestKey)]), [questions, requests]), done = useRef<ReadonlySet<string>>(null);
  useEffect(() => {
    if (done.current === keys) return;
    keepOnly(done.current = keys); forgetRefusals(id => keys.has(questionKey(id)));
  }, [keys]);
  useLayoutEffect(columnShown, []);
}

type ColumnProps = { projectId: string; questions: readonly OwnerQuestion[]; projects: readonly Project[]; language: string;
  // No card opens by itself: the column shows the files or Git.
  folded: boolean;
  // Another project's column is on screen, or none: this one keeps which card is open and its place in the list, and draws no card.
  away: boolean; onOpenProject(id: string): Promise<boolean> };
export const ColumnQuestions = memo(function ColumnQuestions({ projectId, questions, projects, language, folded, away, onOpenProject }: ColumnProps) {
  const requests = useNativeValue(openRequests), homes = useHomes(projects), box = useRef<HTMLElement>(null);
  const items = useMemo(() => questionItems(questions, requests, homes, projectId), [questions, requests, homes, projectId]);
  const { rows, opened, toggle } = useCards(items, projectId, away), open = openKey(opened, folded), hold = useFocus(box, rows, open), brought = useRef<string | null>(null);
  useForget(questions, requests);
  const click = useCallback((key: string) => { brought.current = key; toggle(key, folded); }, [toggle, folded]);
  const wanted = useSyncExternalStore(followAsked, askedProject, askedProject) === projectId;
  useLayoutEffect(() => {
    if (!wanted) return;
    const key = askedKey(), card = key === null ? firstOf(rows, projectId) : rows.some(({ item, leaving }) => !leaving && item.key === key) ? key : null;
    askDone();
    if (card === null) return;
    if (card !== open) click(card); else bringIn(box.current!, cardOf(box.current!, card)!);
    // Led there from its line in the conversation, the focus goes along: to the card, so that Enter sends nothing.
    if (key !== null) cardOf(box.current!, card)!.focus({ preventScroll: true });
  }, [wanted]);
  // The card opened by a click or asked for is brought into view with its answers.
  useLayoutEffect(() => {
    const card = open !== null && brought.current === open && cardOf(box.current!, open);
    brought.current = null;
    if (card) bringIn(box.current!, card);
  }, [open]);
  const offers = !away && rows.some(({ item }) => item.key === open && (item.asked || item.question.options.length));
  useLayoutEffect(() => {
    const buttons = offers && box.current && cardOf(box.current, open!)?.querySelector('.question-options, .native-request > .reading-question-actions');
    return buttons ? showInColumn(projectId, open!, buttons) : undefined;
  }, [offers, open, projectId]);
  const show = useCallback(async ({ question, asked, projectId: id }: QuestionItem) => {
    if (!await onOpenProject(id)) return;
    setActiveTerminal(id, (question ?? asked!).terminalId);
    if (question) revealDecision(id, { id: question.messageId, at: question.at, excerpt: question.text, speaker: question.speaker });
  }, [onOpenProject]);
  const any = rows.length > 0;
  useLayoutEffect(() => any ? settleClicks(box.current!) : undefined, [any]);
  // The open card scrolls in itself: what grows or moves in it changes no card's size, so the rule for a press is held there too.
  useLayoutEffect(() => {
    const body = box.current && open !== null && !away && cardOf(box.current, open)?.querySelector<HTMLElement>('.owner-question-body');
    return body ? settleClicks(body) : undefined;
  }, [open, away]);
  if (!any) return null;
  return <section ref={box} className="column-questions" aria-label={t('等你回答的问题')} onFocus={event => hold(event.target)} onBlur={event => hold(event.relatedTarget)}>
    {!away && rows.map(({ item, leaving }) => <QuestionCard key={item.key} item={item} project={projects.find(({ id }) => id === item.projectId)?.name ?? ''} open={item.key === open}
      leaving={leaving} language={language} onToggle={click} onShow={show} />)}
  </section>;
});
