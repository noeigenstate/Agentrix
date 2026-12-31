// The answers a message offers the owner, as buttons for as long as its question is open: right under the question, in place of the list they come from
// (option-place.ts). Those whose list is not found stand under the message, where one with several questions names each.
import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import type { OwnerQuestion } from '../../shared/types';
import { QuestionOptions } from '../owner-questions/QuestionOptions';
import { useAsked } from './message-questions.ts';
import { asksThis, placeOptions } from './option-place.ts';

// The buttons go once the question is answered: a focus in them stays in the conversation.
function Offered({ question, name, placed = false, onError }: { question: OwnerQuestion; name?: string; placed?: boolean; onError: (message: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = box.current;
    return () => { if (node?.contains(document.activeElement)) node.closest<HTMLElement>('.reading-scroll')?.focus({ preventScroll: true }); };
  }, []);
  return <div ref={box} className={`reading-options${placed ? ' is-placed' : ''}`}>{name && <p>{name}</p>}<QuestionOptions question={question} onError={onError} /></div>;
}

type Drawn = (words: string, slots?: readonly ReactNode[]) => ReactNode;
/** The words of a message that calls the owner, as children draws them with a slot where buttons stand and the buttons of each slot (Markdown's slots), and under them the buttons
 * that found no place. growing: still being written, so no question of it is open yet. runId: the run that said it, for a member's reply, which main names by no id the window has. */
export function MessageOptions({ projectId, entryId, runId, text, growing = false, onError, children }: {
  projectId: string; entryId: string; runId?: string; text: string; growing?: boolean; onError: (message: string) => void; children: Drawn;
}) {
  const open = useAsked(projectId, entryId, runId), asked = useMemo(() => growing ? [] : open.filter(question =>
    !runId || !question.messageId.startsWith('role:message:') || asksThis(text, question)), [growing, open, runId, text]);
  const { text: words, placed } = useMemo(() => placeOptions(text, asked), [text, asked]);
  const rest = asked.filter(question => question.options.length > 0 && !placed.includes(question));
  return <>{children(words, placed.length ? placed.map(question => <Offered key={question.id} question={question} placed onError={onError} />) : undefined)}
    {rest.map(question => <Offered key={question.id} question={question} name={asked.length > 1 ? question.text : undefined} onError={onError} />)}</>;
}
