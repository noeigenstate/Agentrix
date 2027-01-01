// A run-mode change on its way to a running session (contract addendum): the header's line saying where it goes and when, and the question
// the owner answers when switching would end background tasks. Both read one SwitchState — ProjectTerminal's, or a newer copy from the event
// stream (resolveSwitch) — so a native card and a terminal card say the same thing. Nothing here is a notification or a completion.
// The owner's mode switch on a session with background work asks the same question on the same card (ModeQuestion).
import { useState } from 'react';
import { t } from '../../shared/i18n';
import { nativeBridge, type ModeChange, type NativeAnswer, type SwitchState } from './native-bridge.ts';
import { backgroundWords, modeBackgroundWords, switchLine, switchTargetWord } from './native-words';
import './native-session.css';

// Read out as it moves on (stopping, then switching), for every screen reader.
export function SwitchLine({ state }: { state: SwitchState | null }) {
  const line = switchLine(state);
  return line ? <small className="native-switch" role="status" aria-live="polite" title={line}>{line}</small> : null;
}

// Whether main is asking the owner now: awaiting-choice with its request id, and while it waits for background tasks (which keeps the request id) the
// owner can still switch at once.
export const asksChoice = (state: SwitchState | null): state is SwitchState & { requestId: string } =>
  !!state?.requestId && ['awaiting-choice', 'waiting-background'].includes(state.phase);

// The question card, only while main asks (while it waits, only the choice to switch now is left). It looks like a request card but is no
// request: a terminal session has no request list. An answer shuts the card until main moves the change on (the phase changes: waiting for
// the tasks to end opens the choice to switch at once); a refused one opens it again with the reason. A late answer is ignored by main.
type Choice = { changeId: number; requestId: string; phase: string; answerOf(action: 'wait' | 'now'): NativeAnswer; title: string; text: string; now: string; warning?: string | null };
function useChoiceCard(terminalId: string, sessionId: string | null, choice: Choice | null) {
  const [answeredFor, setAnsweredFor] = useState<string | null>(null), [error, setError] = useState<{ asked: string; text: string } | null>(null);
  if (!choice) return null;
  // The answer, and the reason one was refused, are only for the question as it was asked: the same request in another phase (after 等它们结束) is a new question.
  const asked = `${choice.changeId}/${choice.requestId}/${choice.phase}`, busy = answeredFor === asked, choosing = choice.phase === 'awaiting-choice';
  const answer = async (action: 'wait' | 'now') => {
    const bridge = nativeBridge();
    if (busy || !bridge) return;
    setAnsweredFor(asked); setError(null);
    // A terminal session has no runtime session id; main finds it by the terminal.
    const result = await bridge.answer(terminalId, sessionId ?? terminalId, choice.requestId, choice.answerOf(action))
      .catch((failure: unknown) => ({ ok: false as const, error: failure instanceof Error ? failure.message : String(failure) }));
    // Main ignores an answer to a change or a question that has moved on: that is not an answer taken.
    const ignored = result.ok && (result.value as { accepted?: boolean } | null)?.accepted === false;
    if (!result.ok || ignored) {
      setError({ asked, text: result.ok ? t('这个选择已经过期，没有生效。') : result.error });
      setAnsweredFor(current => (current === asked ? null : current));
    }
  };
  const told = error?.asked === asked ? error.text : choice.warning;
  // Another question is another card: its buttons are new to the rule for a press (settleClicks, NativeRequestCard.tsx).
  return <section key={`${choice.changeId}/${choice.requestId}`} className="reading-choice native-request native-switch-question" role="group" aria-label={choice.title} aria-busy={busy}>
    <div className="reading-choice-head"><strong>{choice.title}</strong></div>
    <p className="native-switch-text">{choice.text}</p>
    <div className="reading-question-actions">
      {choosing && <button type="button" className="button primary press-settled" disabled={busy} onClick={() => void answer('wait')}>{t('等它们结束')}</button>}
      <button type="button" className={`button press-settled${choosing ? '' : ' primary'}`} disabled={busy} onClick={() => void answer('now')}>
        {choice.now}
      </button>
    </div>
    {told && <p className="form-error" role="alert">{told}</p>}
  </section>;
}

export function SwitchQuestion({ terminalId, sessionId, state }: { terminalId: string; sessionId: string | null; state: SwitchState | null }) {
  return useChoiceCard(terminalId, sessionId, asksChoice(state) ? {
    changeId: state.changeId, requestId: state.requestId, phase: state.phase, answerOf: action => ({ switch: { changeId: state.changeId, requestId: state.requestId, action } }),
    title: t('现在切到 {path}？', { path: switchTargetWord(state) }), text: backgroundWords(state.background), now: t('现在切换'),
  } : null);
}

// The owner switched this session's mode while it has work in the background: main holds the stop and the note until this is answered.
export const asksMode = (state: ModeChange | null): state is ModeChange & { requestId: string } => !!state?.requestId && state.phase !== 'stable';

// Stopping ends the background tasks and the running turn, and the session goes on in the new mode; waiting leaves them to end by
// themselves (the choice to stop stays). The card goes when main settles the change, or drops it because the owner switched back.
export function ModeQuestion({ terminalId, sessionId, state }: { terminalId: string; sessionId: string | null; state: ModeChange | null }) {
  return useChoiceCard(terminalId, sessionId, asksMode(state) ? {
    changeId: state.changeId, requestId: state.requestId, phase: state.phase, answerOf: action => ({ mode: { changeId: state.changeId, requestId: state.requestId, action } }),
    title: state.phase === 'awaiting-choice' ? t('后台任务还在运行，现在切换模式？') : t('等后台任务结束后切换模式'),
    text: modeBackgroundWords(state.background), now: t('停止并切换'),
    warning: state.reason === 'stop_unconfirmed' ? t('后台任务没有确认停止，还在运行。') : null,
  } : null);
}
