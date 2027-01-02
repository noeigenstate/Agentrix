// The answers a question offers, a button for each: one click sends its words. The left column and the conversation draw the same ones; without options there is nothing.
import { useCallback, useState, useSyncExternalStore } from 'react';
import type { OwnerQuestion } from '../../shared/types';
import { t } from '../../shared/i18n';
import { answering, answerOnce, followAnswering } from './answering.ts';
import './question-options.css';

/** Whether an answer to the question is on its way, from wherever it was sent. */
export function useAnswering(id: string) {
  const follow = useCallback((listener: () => void) => followAnswering(id, listener), [id]);
  const now = () => answering(id);
  return useSyncExternalStore(follow, now, now);
}

export function QuestionOptions({ question: { id, options }, onError }: { question: OwnerQuestion; onError?: (message: string) => void }) {
  const busy = useAnswering(id), [picked, setPicked] = useState<number | null>(null);
  if (!options.length) return null;
  const send = async (at: number) => {
    if (answering(id)) return;
    setPicked(at);
    const error = await answerOnce(id, () => window.agentrix.ownerQuestions.answer(id, options[at]));
    if (error) { setPicked(null); onError?.(error); }
  };
  // Shut by aria-disabled, not disabled: the pressed button keeps the focus, for the reason if main refuses.
  return <div className="question-options" role="group" aria-label={t('可选的回答')} aria-busy={busy}>
    {options.map((option, at) => <button key={at} type="button" className={`question-option press-settled${at === 0 ? ' is-recommended' : ''}`} data-option={at}
      aria-disabled={busy || undefined} aria-pressed={busy && picked === at || undefined} onClick={() => void send(at)}>
      <span>{option}</span>{at === 0 && <span className="soft-tag">{t('推荐')}</span>}</button>)}
  </div>;
}
