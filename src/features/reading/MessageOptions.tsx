// The answers a message offers the owner, as buttons for as long as its question is open: right under the question, in place of the list they come from
// (option-place.ts). Those whose list is not found stand under the message, where one with several questions names each. While the left column shows a question with
// its buttons it stands here as one line that leads there.
import { useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { ArrowLeft } from '@phosphor-icons/react';
import type { OwnerQuestion } from '../../shared/types';
import { t } from '../../shared/i18n';
import { askQuestion, plainWords, questionKey } from '../owner-questions/question-list.ts';
import { QuestionOptions } from '../owner-questions/QuestionOptions';
import { followQuestionInColumn, questionInColumn } from '../owner-questions/shown-question.ts';
import { useAsked } from './message-questions.ts';
import { asksThis, placeOptions } from './option-place.ts';

// The buttons go once the question is answered, and change places with the line: a focus in them stays in the conversation.
function useFocusKept(box: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const node = box.current;
    return () => { if (node?.contains(document.activeElement)) node.closest<HTMLElement>('.reading-scroll')?.focus({ preventScroll: true }); };
  }, []);
}
function Offered({ question, name, placed = false, onError }: { question: OwnerQuestion; name?: string; placed?: boolean; onError: (message: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  useFocusKept(box);
  return <div ref={box} className={`reading-options${placed ? ' is-placed' : ''}`}>{name && <p>{name}</p>}<QuestionOptions question={question} onError={onError} /></div>;
}
// The words are marked as a reply's are, so that they are found again where the question was being read (keep-words.ts).
function Led({ projectId, question, line }: { projectId: string; question: OwnerQuestion; line?: { token: string; text: string } }) {
  const box = useRef<HTMLButtonElement>(null), words = plainWords(line?.text || question.text);
  useFocusKept(box);
  return <button ref={box} type="button" className="reading-options reading-ask-line" title={words} onClick={() => askQuestion(projectId, question.id)}>
    {line && <span className="reading-room-mark">{line.token}</span>}<span className="reading-markdown"><span>{words}</span></span>
    <span className="reading-ask-there"><ArrowLeft size={12} aria-hidden="true" />{t('在左栏回答')}</span></button>;
}

type Drawn = (words: string, slots?: readonly ReactNode[]) => ReactNode;
/** The words of a message that calls the owner, as children draws them with a slot where buttons stand and the buttons of each slot (Markdown's slots), and under them the buttons
 * that found no place. growing: still being written, so no question of it is open yet. runId: the run that said it, for a member's reply, which main names by no id the window has. */
export function MessageOptions({ projectId, entryId, runId, text, growing = false, onError, children }: {
  projectId: string; entryId: string; runId?: string; text: string; growing?: boolean; onError: (message: string) => void; children: Drawn;
}) {
  const open = useAsked(projectId, entryId, runId), asked = useMemo(() => growing ? [] : open.filter(question =>
    !runId || !question.messageId.startsWith('role:message:') || asksThis(text, question)), [growing, open, runId, text]);
  const inColumn = () => questionInColumn(projectId), there = useSyncExternalStore(followQuestionInColumn, inColumn, inColumn);
  const led = there === null ? undefined : asked.find(({ id }) => questionKey(id) === there);
  const { text: words, placed, line } = useMemo(() => placeOptions(text, asked, led), [text, asked, led]);
  const rest = asked.filter(question => question.options.length > 0 && !placed.includes(question));
  const drawn = (question: OwnerQuestion, at: { name?: string; placed?: boolean }) => question === led ? <Led key={`line:${question.id}`} projectId={projectId} question={question} line={line} />
    : <Offered key={question.id} question={question} {...at} onError={onError} />;
  return <>{children(words, placed.length ? placed.map(question => drawn(question, { placed: true })) : undefined)}
    {rest.map(question => drawn(question, { name: asked.length > 1 ? question.text : undefined }))}</>;
}
