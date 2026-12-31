// One question of the list: who asks and when, then a question's words with a field for the answer, or a session's request with its own choices.
import { memo, useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { Robot } from '@phosphor-icons/react';
import type { AgentProvider } from '../../shared/agent-events';
import type { OwnerQuestion } from '../../shared/types';
import { agentShortLabel } from '../../shared/agent-label.ts';
import { t } from '../../shared/i18n';
import { roleName } from '../../shared/role-steps.ts';
import { speakerOf } from '../../shared/speaker.ts';
import { relativeTime, relativeTimeChange } from '../../shared/time.ts';
import { useTeam } from '../../shared/useSeatNames.ts';
import { wakeAt } from '../../shared/useNow.ts';
import { NativeRequestCard } from '../native-session/NativeRequestCard';
import { AgentMark, Markdown, openLinkInPopup, openReplyLink } from '../reading/feed-parts';
import { leadName } from '../reading/user-speaker.ts';
import { answerOnce } from './answering.ts';
import { QuestionOptions, useAnswering } from './QuestionOptions';
import type { QuestionItem } from './question-list.ts';

export type Place = { agent: AgentProvider | null; model: string | null };
export type CardProps = Place & {
  item: QuestionItem; leaving: boolean;
  // The id of the project's heading it stands under, if it has one: the card is read with it.
  under?: string;
  // The list is on screen: only then does a card's time move on.
  live: boolean;
  // Drawn again in another language.
  language: string;
  onShow(item: QuestionItem): void;
};

function Ago({ at, live }: { at: number; live: boolean }) {
  const [, wake] = useState(0), now = Date.now(), wait = live ? relativeTimeChange(at, now) : null;
  useEffect(() => wakeAt(wait === null ? null : now + wait, () => wake(count => count + 1)));
  return <time dateTime={new Date(at).toISOString()}>{relativeTime(at, now)}</time>;
}

function useAsker(projectId: string, terminalId: string, agent: string | null, model: string | null, speaker: OwnerQuestion['speaker']) {
  const team = useTeam(projectId, terminalId), member = speaker && speaker.role !== 'lead' ? speaker : null;
  const role = member ? roleName(team.names, member.seatId ?? undefined, t) ?? member.seatName ?? t('角色') : leadName(team, t);
  const by = (speaker?.agent ?? (member ? null : agent)) as AgentProvider | null, spoken = speaker?.model ?? (member ? null : model);
  return { ...speakerOf(role, spoken, by ? agentShortLabel(by) : t('总指挥')), mark: by ? <AgentMark agent={by} model={spoken} /> : <Robot size={18} /> };
}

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

// The options, where the question has some, over the field for an answer of one's own.
// The field keeps its own words (no key draws the card), and with them a half-typed answer as long as the question is listed.
export function Answer({ question, who, projectId, showIt }: { question: OwnerQuestion; who: string; projectId: string; showIt: ReactNode }) {
  const busy = useAnswering(question.id), [error, setError] = useState<string | null>(null), [filled, setFilled] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null), errorId = useId();
  // Taken, the card stays shut until main's next state has let the question go; refused, it opens again with the words and the reason.
  const ask = async (call: () => Promise<{ ok: true } | { ok: false; error: string }>) => {
    if (busy) return;
    setError(null);
    const reason = await answerOnce(question.id, call);
    if (reason) setError(reason);
  };
  const send = () => {
    const words = field.current!.value.trim();
    if (words) void ask(() => window.agentrix.ownerQuestions.answer(question.id, words));
  };
  const key = (event: KeyboardEvent) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (!event.repeat) send();
  };
  return <div className="owner-question-answer" aria-busy={busy}>
    <div className="owner-question-text conversation-feed" onClick={event => wordsClick(event, projectId, setError)}><Markdown text={question.text} cards={false} /></div>
    <QuestionOptions question={question} onError={setError} />
    <textarea ref={field} rows={1} readOnly={busy} aria-label={t('回答{name}', { name: who })} placeholder={t(question.options.length ? '或者写自己的回答，按 Enter 发送' : '你的回答，按 Enter 发送')}
      aria-describedby={error ? errorId : undefined} onKeyDown={key} onInput={event => setFilled(!!event.currentTarget.value.trim())} />
    {error && <p id={errorId} className="form-error" role="alert">{error}</p>}
    <div className="owner-question-actions">
      <button type="button" className="button primary" disabled={busy || !filled} onClick={send}>{busy ? t('正在提交…') : t('发送')}</button>
      {showIt}
      <button type="button" className="text-button" disabled={busy} onClick={() => void ask(() => window.agentrix.ownerQuestions.settle(question.id))}>{t('不用回答')}</button>
    </div>
  </div>;
}

export const QuestionCard = memo(function QuestionCard({ item, leaving, under, agent, model, live, onShow }: CardProps) {
  const { question, open, projectId } = item, head = useId();
  const { name, detail, mark } = useAsker(projectId, (question ?? open!).terminalId, open?.agent ?? agent, model, question?.speaker);
  const showIt = <button type="button" className="text-button" onClick={() => onShow(item)}>{t('在对话中查看')}</button>;
  return <article className={`owner-question${item.written ? ' is-written' : ''}${leaving ? ' is-leaving' : ''}`} data-question={item.key} tabIndex={-1}
    aria-labelledby={under ? `${under} ${head}` : head} inert={leaving}>
    <header className="owner-question-head">
      <span className={`owner-question-mark is-${question?.speaker?.agent ?? open?.agent ?? agent}`} aria-hidden="true">{mark}</span>
      <div id={head}><h4>{name}{detail && <small>{detail}</small>}</h4><Ago at={item.at} live={live} /></div>
    </header>
    {question ? <Answer question={question} who={name} projectId={projectId} showIt={showIt} />
      : <><NativeRequestCard request={open!.request} terminalId={open!.terminalId} sessionId={open!.sessionId} projectId={projectId} /><div className="owner-question-actions">{showIt}</div></>}
  </article>;
});
