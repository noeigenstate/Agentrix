import { useEffect, useRef } from 'react';
import { t } from '../../shared/i18n';
import { escapeFrom, showPanel } from './panel-keys.ts';
import './new-conversation-ask.css';

// The question above the message box when a new conversation would stop members at work: main has done nothing yet (useComposerActions). Its Esc is the
// result window's (panel-keys.ts), so one pressed in another project is never its. 停止并新建 takes a press only once it has stood still: the conversation view
// holds the question to that (settleClicks); 取消 changes nothing and is always free.
export function NewConversationAsk({ count, onAnswer }: { count: number; onAnswer: (stop: boolean) => void }) {
  const card = useRef<HTMLElement>(null), answer = useRef(onAnswer);
  answer.current = onAnswer;
  useEffect(() => {
    // The message box opens again with this question and takes the focus in the same pass, so the question takes it after that. The card itself does, not a
    // button: an Enter still held from the command must not answer. A focus the owner has put elsewhere stays there.
    queueMicrotask(() => {
      const { activeElement: focused, body } = document;
      if (!focused || focused === body || card.current?.closest('[data-native-session]')?.contains(focused)) card.current?.focus();
    });
    const forget = showPanel(card);
    const keys = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || !escapeFrom(card, event.target)) return;
      event.preventDefault(); event.stopPropagation(); answer.current(false);
    };
    window.addEventListener('keydown', keys, true);
    return () => { window.removeEventListener('keydown', keys, true); forget(); };
  }, []);
  const words = t('还有 {count} 位成员在工作，开始新对话会停止他们。', { count });
  return <section ref={card} tabIndex={-1} className="reading-choice new-conversation-ask" role="group" aria-label={words}>
    <p>{words}</p>
    <div className="reading-question-actions">
      <button type="button" className="button primary press-settled" onClick={() => onAnswer(true)}>{t('停止并新建')}</button>
      <button type="button" className="button" onClick={() => onAnswer(false)}>{t('取消')}</button>
    </div>
  </section>;
}
