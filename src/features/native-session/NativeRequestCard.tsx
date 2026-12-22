// What the agent waits for you to decide: allow a command, a file change or a permission once, or answer its questions. Nothing is allowed by
// itself — a card stays until you answer or the main process resolves it (stop and session end deny it there). The answer goes to the main
// process by the request's id; a secret answer lives only in this card's fields until sent.
import { useState, type KeyboardEvent, type ReactNode } from 'react';
import { Check } from '@phosphor-icons/react';
import { t } from '../../shared/i18n';
import { type NativeAnswer, nativeBridge } from './native-bridge.ts';
import type { NativeRequest, Payload } from './native-model.ts';

const KIND_WORDS: Record<string, string> = {
  command: '它要运行命令', 'file-change': '它要修改文件', permissions: '它要更多权限', tool: '它要使用工具', question: '它有问题要问你', elicitation: '它需要你填写信息',
};

type Draft = { picked: string[]; typed: string };
type Drafts = Record<string, Draft>;
const NONE: Draft = { picked: [], typed: '' };
// The ids and kinds are the agent's own words, so only what the record holds itself is read (a question named "constructor" has no draft yet).
const own = <Value,>(record: Readonly<Record<string, Value>>, key: string) => (Object.hasOwn(record, key) ? record[key] : undefined);

const word = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null);
const options = (question: Payload) => (Array.isArray(question.options) ? question.options.map(option => typeof option === 'string' ? { label: option, description: null } : { label: word((option as Payload)?.label) ?? '', description: word((option as Payload)?.description) }).filter(option => option.label) : []);
const keyOf = (question: Payload, index: number) => word(question.id) ?? word(question.question) ?? String(index);
// Two questions may read the same: a draft is kept by the question's place too.
const draftKey = (question: Payload, index: number) => `${index}/${keyOf(question, index)}`;
const isMultiple = (question: Payload) => question.multiSelect === true || question.multiple === true;

// One question's answer: your own words or your pick (a multiple one, both); empty when you gave none.
const answerOf = (question: Payload, draft: Draft): string | string[] | null => {
  const typed = draft.typed.trim();
  if (isMultiple(question)) return [...new Set([...draft.picked, ...(typed ? [typed] : [])])];
  return typed || draft.picked[0] || null;
};
// How far an arrow moves the pick among a single question's options.
const STEPS: Record<string, number> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 };

// One question: its options (a pick, or several for a multiple one) and a field of your own words; a secret one is a password field. A single question has
// one answer at a time, so what is checked is what goes: a pick empties your words and your words un-pick the option. Its options are a radio group: Tab
// reaches the one picked (else the first) and an arrow picks the next one and moves the focus to it.
function Question({ question, draft, onChange, disabled }: { question: Payload; draft: Draft; onChange(draft: Draft): void; disabled: boolean }) {
  const choices = options(question), multiple = isMultiple(question), secret = question.isSecret === true || question.secret === true;
  const title = word(question.question) ?? word(question.header) ?? '', toggle = (label: string) => onChange(multiple
    ? { ...draft, picked: draft.picked.includes(label) ? draft.picked.filter(entry => entry !== label) : [...draft.picked, label] }
    : { picked: draft.picked[0] === label ? [] : [label], typed: '' });
  const type = (typed: string) => onChange({ typed, picked: multiple || !typed.trim() ? draft.picked : [] });
  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = own(STEPS, event.key);
    if (multiple || !step) return;
    event.preventDefault();
    const next = (index + step + choices.length) % choices.length;
    onChange({ picked: [choices[next].label], typed: '' });
    (event.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
  };
  const reached = Math.max(0, choices.findIndex(choice => draft.picked.includes(choice.label)));
  return <fieldset className="native-ask" disabled={disabled}>
    <legend className="reading-question-title">{title}</legend>
    {choices.length > 0 && <div className={`reading-choice-options${multiple ? ' is-multi' : ''}`} role={multiple ? 'group' : 'radiogroup'} aria-label={title}>
      {choices.map((choice, index) => {
        const on = draft.picked.includes(choice.label);
        return <button type="button" key={`${index}/${choice.label}`} role={multiple ? 'checkbox' : 'radio'} aria-checked={on} tabIndex={multiple ? undefined : index === reached ? 0 : -1}
          className={`reading-choice-option reading-question-option${on ? ' is-checked' : ''}`} onClick={() => toggle(choice.label)} onKeyDown={event => move(event, index)}>
          <span className="reading-question-mark">{on ? <Check size={12} weight="bold" /> : index + 1}</span>
          <span className="reading-choice-label"><b>{choice.label}</b>{choice.description && <small>{choice.description}</small>}</span>
        </button>;
      })}
    </div>}
    <label className="reading-question-input">
      <input type={secret ? 'password' : 'text'} autoComplete="off" spellCheck={false} aria-label={choices.length ? t('其他回答：{question}', { question: title }) : title} placeholder={choices.length ? t('或写下你自己的回答') : t('你的回答')}
        value={draft.typed} onChange={event => type(event.target.value)} />
    </label>
  </fieldset>;
}

function QuestionForm({ request, drafts, onDraft, busy, onAnswer }: { request: NativeRequest; drafts: Drafts; onDraft(key: string, draft: Draft): void; busy: boolean; onAnswer(answer: NativeAnswer): void }) {
  const answers = request.questions.map((question, index) => answerOf(question, own(drafts, draftKey(question, index)) ?? NONE));
  const complete = answers.every(answer => (Array.isArray(answer) ? answer.length > 0 : !!answer));
  return <>
    {request.questions.map((question, index) => {
      const key = draftKey(question, index);
      return <Question key={key} question={question} draft={own(drafts, key) ?? NONE} disabled={busy} onChange={draft => onDraft(key, draft)} />;
    })}
    <div className="reading-question-actions">
      <button type="button" className="button primary" disabled={busy || !complete} onClick={() => onAnswer({ answers: Object.fromEntries(request.questions.map((question, index) => [keyOf(question, index), answers[index] ?? ''])) })}>{t('提交回答')}</button>
      <button type="button" className="button" disabled={busy} onClick={() => onAnswer({ decision: 'deny' })}>{t('不回答')}</button>
    </div>
  </>;
}

// who and mark: the speaker that asks, as the conversation names it (the lead's role and the model's mark).
export function NativeRequestCard({ request, terminalId, sessionId, who, mark }: { request: NativeRequest; terminalId: string; sessionId: string; who?: string; mark?: ReactNode }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null), [drafts, setDrafts] = useState<Drafts>({});
  // A sent answer keeps the card shut until the main process resolves the request; a refused one opens it again with the reason.
  const answer = async (value: NativeAnswer) => {
    const bridge = nativeBridge();
    if (busy || !bridge) return;
    setBusy(true); setError(null);
    const result = await bridge.answer(terminalId, sessionId, request.id, value).catch((failure: unknown) => ({ ok: false as const, error: failure instanceof Error ? failure.message : String(failure) }));
    if (!result.ok) { setError(result.error); setBusy(false); }
  };
  // A question has its own words and its options; the tool's name and its raw input are no part of it.
  const asking = request.questions.length > 0, title = asking ? t(KIND_WORDS.question) : t(request.title || own(KIND_WORDS, request.kind) || '它在等你的回答');
  return <section className={`reading-choice native-request${asking ? ' is-question' : ''}`} role="group" aria-label={title} aria-busy={busy}>
    <div className="reading-choice-head">{mark}{who && <span className="reading-choice-who">{who}</span>}<strong>{title}</strong></div>
    {request.preview && !asking && <pre className="reading-choice-context native-preview">{request.preview}</pre>}
    {asking
      ? <QuestionForm request={request} drafts={drafts} onDraft={(key, draft) => setDrafts(current => ({ ...current, [key]: draft }))} busy={busy} onAnswer={value => void answer(value)} />
      : <div className="reading-question-actions">
        <button type="button" className="button primary" disabled={busy} onClick={() => void answer({ decision: 'allow' })}>{t('允许本次')}</button>
        <button type="button" className="button" disabled={busy} onClick={() => void answer({ decision: 'deny' })}>{t('拒绝')}</button>
      </div>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>;
}
