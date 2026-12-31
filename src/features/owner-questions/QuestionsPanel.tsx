// The list of everything that waits for the owner's answer, a column at the right of the page. Not modal: the page stays in use, and the list stays open while the
// owner goes from one question to the next. Closed it is hidden and not taken down, so the words in its fields stay where they are, a secret one too.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { X } from '@phosphor-icons/react';
import type { OwnerQuestion, Project } from '../../shared/types';
import { t } from '../../shared/i18n';
import { IconButton } from '../../shared/IconButton';
import { motionReduced } from '../../shared/motion.ts';
import { revealDecision } from '../../shared/owner-mention.ts';
import { useNativeValue } from '../native-session/native-store.ts';
import { setActiveTerminal } from '../terminal/active-terminal';
import { QuestionCard, type Place } from './QuestionCard';
import { followShown, groupOf, nextRows, openRequests, questionItems, questionsShown, rowAfter, showQuestions, type QuestionItem, type Row } from './question-list.ts';
import './owner-questions.css';

// The fade of a card that leaves (owner-questions.css), and where the panel is as wide as the window, over the conversation it would show.
const LEAVE_MS = 160, FULL_WIDTH = '(max-width: 700px)';

function useRows(items: readonly QuestionItem[], shown: boolean) {
  const [state, setState] = useState(() => ({ items, shown, rows: nextRows([], items) })), same = state.items === items && state.shown === shown;
  const rows = useMemo(() => same ? state.rows : nextRows(state.rows, items, state.shown && shown), [state, items, shown]);
  if (!same) setState({ items, shown, rows });
  useEffect(() => {
    if (!rows.some(row => row.leaving)) return;
    const timer = setTimeout(() => setState(now => ({ ...now, rows: now.rows.filter(row => !row.leaving) })), motionReduced() ? 0 : LEAVE_MS);
    return () => clearTimeout(timer);
  }, [rows]);
  return rows;
}

const onPage = (node: Element | null) => !node || node === document.body;
const cardOf = (panel: HTMLElement, row: Row | undefined) => row && panel.querySelector<HTMLElement>(`[data-question="${CSS.escape(row.item.key)}"]`);
// Into a question's field; a request is only pointed at, so an Enter too many never allows a command.
function goTo(panel: HTMLElement, row: Row | undefined, write = true) {
  const card = cardOf(panel, row), field = write && card?.querySelector<HTMLElement>('.owner-question-answer > textarea');
  (field || card || panel).focus({ preventScroll: true });
  card?.scrollIntoView({ block: 'nearest' });
}
// On from the card at this place, which has left. Into the next field only where the owner has just answered that card here (it is busy until it leaves):
// one that was withdrawn, or answered elsewhere, may leave while they write, and their next words and Enter would go to whoever asked the next question.
export function goOn(panel: HTMLElement, rows: readonly Row[], at: number) {
  goTo(panel, rowAfter(rows, at), !!cardOf(panel, rows[at])?.querySelector('[aria-busy="true"]'));
}

// The focus comes in as the list opens, goes on to the next question as the one in hand leaves, and returns to where it was as the list closes.
function useFocus(panel: RefObject<HTMLElement | null>, rows: readonly Row[], shown: boolean) {
  const held = useRef<string | null>(null), latest = useRef(rows);
  latest.current = rows;
  useLayoutEffect(() => {
    if (!shown) return;
    const before = document.activeElement, back = onPage(before) ? document.querySelector('.questions-toggle') : before, box = panel.current!;
    const open = latest.current.filter(({ item, leaving }) => !leaving && !item.written);
    goTo(box, open.find(({ item }) => item.key === held.current) ?? open[0]);
    return () => { if (onPage(document.activeElement) || box.contains(document.activeElement)) (back as HTMLElement | null)?.focus(); };
  }, [shown]);
  useLayoutEffect(() => {
    if (!shown) return;
    const at = rows.findIndex(({ item }) => item.key === held.current), active = document.activeElement, card = active?.closest<HTMLElement>('[data-question]');
    if (at < 0 || !rows[at].leaving) { if (panel.current!.contains(active)) active!.scrollIntoView({ block: 'nearest' }); return; }
    if (onPage(active) || card?.dataset.question === held.current) goOn(panel.current!, rows, at);
  }, [rows]);
  return (target: Element) => { held.current = target.closest<HTMLElement>('[data-question]')?.dataset.question ?? null; };
}

// An Esc pressed in the list, on its button or with nothing focused closes it; one pressed in a conversation or a terminal is theirs.
function useEscape(shown: boolean) {
  useEffect(() => {
    if (!shown) return;
    const close = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      const from = event.target as Element, own = from.closest('.owner-questions, .questions-toggle');
      if (!own && (from !== document.body || document.querySelector('dialog:modal, [aria-modal="true"]'))) return;
      event.preventDefault(); showQuestions(false);
    };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [shown]);
}

const NOWHERE: Place = { agent: null, model: null };
// Each terminal's project, the same map until a terminal or a project comes or goes: other news of the projects then sorts nothing.
function useHomes(projects: readonly Project[]) {
  const pairs = projects.flatMap(({ id, terminals }) => terminals.map((terminal): [string, string] => [terminal.id, id]));
  return useMemo(() => new Map(pairs), [JSON.stringify(pairs)]);
}
type PanelProps = { questions: readonly OwnerQuestion[]; projects: readonly Project[]; language: string; onOpenProject(id: string): Promise<boolean> };
export function QuestionsPanel({ questions, projects, language, onOpenProject }: PanelProps) {
  const shown = useSyncExternalStore(followShown, questionsShown, questionsShown), requests = useNativeValue(openRequests), homes = useHomes(projects);
  const items = useMemo(() => questionItems(questions, requests, homes), [questions, requests, homes]), rows = useRows(items, shown), heading = useId();
  const panel = useRef<HTMLElement>(null), hold = useFocus(panel, rows, shown);
  useEscape(shown);
  const places = useMemo(() => new Map(projects.flatMap(({ terminals }) => terminals.map((terminal): [string, Place] =>
    [terminal.id, { agent: terminal.agent, model: terminal.agentSettings?.model ?? null }]))), [projects]);
  const show = useCallback(async ({ question, open, projectId }: QuestionItem) => {
    if (!await onOpenProject(projectId)) return;
    if (matchMedia(FULL_WIDTH).matches) showQuestions(false);
    setActiveTerminal(projectId, (question ?? open!).terminalId);
    if (question) revealDecision(projectId, { id: question.messageId, at: question.at, excerpt: question.text, speaker: question.speaker });
  }, [onOpenProject]);
  const waiting = items.filter(item => !item.written).length;
  // Cards and headings are all children of the list itself: a card that changes its group is moved and not made anew, with the words in its field.
  const cards = rows.flatMap(({ item, leaving }, at): ReactNode[] => {
    const before = rows[at - 1]?.item, group = groupOf(item), number = projects.findIndex(({ id }) => id === item.projectId), under = number < 0 ? undefined : `${heading}${group}`;
    const place = places.get((item.question ?? item.open!).terminalId) ?? NOWHERE;
    return [
      item.written && !before?.written && <h3 key="written" className="owner-questions-written">{t('你已在对话里回复过')}</h3>,
      under && (!before || groupOf(before) !== group)
        && <h3 key={group} id={under} className="owner-questions-project"><span>{String(number + 1).padStart(2, '0')}</span>{projects[number].name}</h3>,
      <QuestionCard key={item.key} item={item} leaving={leaving} under={under} {...place} live={shown} language={language} onShow={show} />,
    ];
  });
  return <section ref={panel} id="owner-questions" className="owner-questions" aria-label={t('等你回答的问题')} tabIndex={-1} hidden={!shown} onFocus={event => hold(event.target)}>
    <header className="owner-questions-head"><h2>{t('等你回答')}</h2>{waiting > 0 && <span>{waiting}</span>}
      <IconButton label={t('关闭')} onClick={() => showQuestions(false)}><X size={16} /></IconButton></header>
    <div className="owner-questions-list">
      {cards.length ? cards : <p className="owner-questions-empty" role="status">{t('现在没有问题等你，可以放心忙别的。')}</p>}
    </div>
  </section>;
}
