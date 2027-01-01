// One question of the left column: a line with what it waits for and its project, and open under it the question's words with its answers, or a session's
// request with its own choices.
import { memo, useCallback, useId, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import { CaretDown, GitFork, PaperPlaneTilt, Question, Shield } from '@phosphor-icons/react';
import type { OwnerQuestion } from '../../shared/types';
import { t } from '../../shared/i18n';
import { IconButton } from '../../shared/IconButton';
import { WAIT_WORDS } from '../../shared/wait-words.ts';
import { isSecret, NativeRequestCard } from '../native-session/NativeRequestCard';
import { Markdown, openLinkInPopup, openReplyLink } from '../reading/feed-parts';
import { leadCut } from '../reading/lead-cut.ts';
import { answerOnce, followAnswering, refusalOf } from './answering.ts';
import { keepWords, keepWork, useWords, useWork } from './kept-words.ts';
import { QuestionOptions, useAnswering } from './QuestionOptions';
import { questionKey, waitOf, type OpenRequest, type QuestionItem } from './question-list.ts';

export type CardProps = {
  item: QuestionItem; project: string; open: boolean; leaving: boolean;
  // Drawn again in another language.
  language: string;
  onToggle(key: string): void; onShow(item: QuestionItem): void;
};

// The controls the words carry work as in the conversation: a code block's 源码 and 复制, and a link.
function wordsClick(event: MouseEvent, projectId: string, onError: (message: string) => void) {
  const at = (selector: string) => (event.target as Element).closest<HTMLElement>(selector), code = at('.reading-code'), copy = at('[data-copy-code]'), link = at('a[href]');
  if (at('[data-code-source]')) at('[data-code-source]')!.textContent = t(code!.classList.toggle('is-source') ? '预览' : '源码');
  else if (copy) void window.agentrix.copy(code?.querySelector(':scope > pre')?.textContent ?? '').then(result => {
    if (!result.ok) return onError(result.error);
    copy.textContent = t('已复制');
    setTimeout(() => { copy.textContent = t('复制'); }, 1400);
  });
  else if (link) {
    event.preventDefault();
    const href = link.getAttribute('data-reading-path') || link.getAttribute('href') || '';
    if (href) void openReplyLink(projectId, href, new Map(), target => void openLinkInPopup(projectId, target, onError), onError);
  }
}

// The question's first sentence stands out, unless it is long or the text begins with a list, a quote, a heading or code.
const BLOCK = /^\s*(?:(?:[-+*>]|#{1,6}|\d+[.)])\s|```|~~~|\|)/;
function Words({ text }: { text: string }) {
  const cut = BLOCK.test(text) ? 0 : leadCut(text), rest = text.slice(cut).trim();
  return <>{cut > 0 && <div className="owner-question-lead"><Markdown text={text.slice(0, cut)} cards={false} /></div>}{rest && <Markdown text={rest} cards={false} />}</>;
}

// The field for an answer of one's own, apart from the question: a typed character draws nothing else.
export function Reply({ question, errorId, onSend }: { question: OwnerQuestion; errorId?: string; onSend(words: string): void }) {
  const key = questionKey(question.id), words = useWords(key), busy = useAnswering(question.id), answer = words.trim(), own = question.options.length > 0;
  const send = () => { if (answer && !busy) onSend(answer); };
  const pressed = (event: KeyboardEvent) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (!event.repeat) send();
  };
  return <div className="owner-question-field">
    <textarea rows={1} value={words} readOnly={busy} aria-label={own ? t('其他回答…') : t('你的回答')} placeholder={own ? t('其他回答…') : t('你的回答')}
      aria-describedby={errorId} onKeyDown={pressed} onChange={event => keepWords(key, event.target.value)} />
    <IconButton label={busy ? t('正在提交…') : t('发送')} className="press-settled" disabled={busy || !answer} onClick={send}><PaperPlaneTilt size={16} /></IconButton>
  </div>;
}

function useRefusal(id: string) {
  const follow = useCallback((listener: () => void) => followAnswering(id, listener), [id]), now = () => refusalOf(id);
  return useSyncExternalStore(follow, now, now);
}

// fault: a link or a copy in the question's words that did not work.
export function Answer({ question, projectId, showIt }: { question: OwnerQuestion; projectId: string; showIt: ReactNode }) {
  const busy = useAnswering(question.id), refusal = useRefusal(question.id), [fault, setFault] = useState<string | null>(null), refusalId = useId();
  // Taken, the card stays shut until main's next state has let the question go; refused, it opens again with the words and the reason.
  const ask = (call: Parameters<typeof answerOnce>[1]) => { setFault(null); void answerOnce(question.id, call); };
  return <div aria-busy={busy}>
    <div className="owner-question-text conversation-feed" onClick={event => wordsClick(event, projectId, setFault)}><Words text={question.text} /></div>
    <QuestionOptions question={question} />
    <Reply question={question} errorId={refusal ? refusalId : undefined} onSend={words => ask(() => window.agentrix.ownerQuestions.answer(question.id, words))} />
    {refusal && <p id={refusalId} className="form-error" role="alert">{refusal}</p>}
    {fault && <p className="form-error" role="alert">{fault}</p>}
    <div className="owner-question-actions">
      {showIt}
      <button type="button" className="text-button press-settled" disabled={busy} onClick={() => ask(() => window.agentrix.ownerQuestions.settle(question.id))}>{t('不用回答')}</button>
    </div>
  </div>;
}

function Request({ name, asked: { request, terminalId, sessionId }, projectId, showIt }: { name: string; asked: OpenRequest; projectId: string; showIt: ReactNode }) {
  const work = useWork(name), secret = request.questions.some(isSecret);
  return <><NativeRequestCard request={request} terminalId={terminalId} sessionId={sessionId} projectId={projectId} work={work} onWork={change => keepWork(name, secret, change)} />
    <div className="owner-question-actions">{showIt}</div></>;
}

// A name's tooltip, only where the name is cut: on the button it would be read after the same name.
const wholeName = ({ currentTarget: name }: PointerEvent<HTMLElement>) => { name.title = name.scrollWidth > name.clientWidth ? name.textContent! : ''; };

// What tells two folded cards of one project apart by name: how the question begins, or what a request would do, as it is written.
const FIRST_WORDS = 60, MARKS = /^\s*(?:#{1,6}|>|[-*+])\s+|\*\*|~~|==|`/gm;
function firstWords({ question, asked }: QuestionItem) {
  const said = (question?.text ?? String(asked!.request.questions[0]?.question ?? '')).replace(MARKS, '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1');
  const words = [...(said.trim() || asked?.request.preview || '').replace(/\s+/g, ' ').trim()];
  return words.length > FIRST_WORDS ? `${words.slice(0, FIRST_WORDS).join('')}…` : words.join('');
}

const WORDS = { answer: WAIT_WORDS.question, approve: WAIT_WORDS.permission, decide: WAIT_WORDS.task };
export const QuestionCard = memo(function QuestionCard({ item, project, open, leaving, onToggle, onShow }: CardProps) {
  const { key, question, asked, projectId } = item, head = useId(), body = useId(), wait = waitOf(item);
  // Folded too the card stands for its question: an answer that was taken is not sent again from it (answering.ts).
  useAnswering(question?.id ?? key);
  const showIt = <button type="button" className="text-button" onClick={() => onShow(item)}>{t('在对话中查看')}</button>;
  return <article className={`owner-question${open ? ' is-open' : ''}${leaving ? ' is-leaving' : ''}`} data-question={key} tabIndex={-1} aria-labelledby={head} inert={leaving}>
    <h3><button type="button" id={head} className="owner-question-line" aria-expanded={open} aria-controls={open ? body : undefined}
      aria-label={open ? undefined : [t(WORDS[wait]), project, firstWords(item)].filter(Boolean).join(t('，'))} onClick={() => onToggle(key)}>
      {wait === 'answer' ? <Question size={18} weight="fill" /> : wait === 'approve' ? <Shield size={18} /> : <GitFork size={18} />}
      <b>{t(WORDS[wait])}</b><span onPointerEnter={wholeName}>{project}</span>{!open && <CaretDown size={16} />}</button></h3>
    {open && <div id={body} className="owner-question-body">
      {question ? <Answer question={question} projectId={projectId} showIt={showIt} /> : <Request name={key} asked={asked!} projectId={projectId} showIt={showIt} />}</div>}
  </article>;
});
