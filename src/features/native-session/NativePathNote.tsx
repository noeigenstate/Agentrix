// The notice over a card about its session's path. While a run-mode change is on its way to a terminal card: the line saying where it goes
// and when, and the question when switching would end background tasks (a native card draws both in its own view). Afterwards, when the path
// did not go as chosen (a switch that went as chosen is the room's switch line, src/features/room): Claude left the API for the terminal (the terminal's reading view takes the same cell and this says why), a switch failed and the
// session stayed on its old path, or a change ended with something to say (a restore, a stop, a warning from the old process). Which of these it is comes
// from the outcome main gives, never from whether a reason is there. The owner dismisses the notes.
import { Info, X } from '@phosphor-icons/react';
import { useState } from 'react';
import { t } from '../../shared/i18n';
import { dismissNote, dismissSwitchNote, resolveSwitch, terminalSwitch, useNativeEntries, useSwitchNoteShown } from './native-store.ts';
import { isCrossCliSwitch, messageText, reasonWords, switchLine, switchNote, switchTargetWord } from './native-words';
import { copyNativeText, nativeBridge, type SwitchState } from './native-bridge.ts';
import { asksChoice, SwitchLine, SwitchQuestion } from './SwitchNotice';
import './native-session.css';

// Why the session went to the terminal, when anything says so; the owner's own choice of the terminal has no reason to tell.
const movedWords = (reason: string | null) => { const words = reasonWords(reason); return words ? t('已改用终端 · {reason}', { reason: words }) : t('已改用终端'); };

// terminalActive: the card shows the terminal, the only place the move to the terminal and a change in flight are told here. A failed switch is
// told wherever the card is. sessionId: the card's native runtime session, when it has one (a terminal session has none).
// The conversation before a switch stays above the current one (src/features/room), so nothing here opens it apart.
export function NativePathNote({ terminalId, terminalActive = true, switchState = null, sessionId = null }: {
  terminalId: string; terminalActive?: boolean; switchState?: SwitchState | null; sessionId?: string | null;
}) {
  const entry = useNativeEntries().get(terminalId), state = resolveSwitch(switchState, entry), shown = useSwitchNoteShown(terminalId, state), told = state && shown && switchNote(state);
  const path = terminalActive && !isCrossCliSwitch(state) ? terminalSwitch(entry) : null, moving = terminalActive ? state : null;
  const [error, setError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState<string | null>(null);
  const switched = isCrossCliSwitch(state) && state.phase === 'stable' && state.outcome === 'switched';
  // A switch to another CLI that went as chosen says nothing here: the room's switch line tells it, and the conversation before it is above. Only a
  // warning main gave with it (the old process ended badly) is told, with where it went; a failed switch is told by switchNote as before.
  const warning = switched ? reasonWords(state.reason) : null;
  const said = switched ? (told && warning ? `${t('已切换到 {target}。', { target: switchTargetWord(state) })} ${warning}` : null) : told;
  const note = state && said ? { text: said, dismiss: () => dismissSwitchNote(terminalId, state) }
    : path ? { text: movedWords(path.reason), dismiss: () => dismissNote(terminalId) } : null;
  const line = switchLine(moving), asking = asksChoice(moving);
  if (!note && !line && !asking) return null;
  const requestId = isCrossCliSwitch(state) && state.phase === 'stable' && state.outcome === 'failed' ? state.requestId : null;
  const binding = sessionId ?? (terminalActive ? terminalId : entry?.model.identity?.runtimeSessionId ?? null);
  const retry = async () => {
    const bridge = nativeBridge();
    if (!state || !requestId || !binding || !bridge || retrying === requestId) return;
    setRetrying(requestId); setError(null);
    try {
      const result = await bridge.answer(terminalId, binding, requestId, { switch: { changeId: state.changeId, requestId, action: 'retry' } });
      if (!result.ok) setError(result.error);
      else if (!(result.value as { accepted?: boolean } | null)?.accepted) setError(t('会话或路由已变化，请查看当前模型路由。'));
    } catch {
      setError(t('无法重试切换，请再试一次。'));
    } finally { setRetrying(null); }
  };
  const unsent = entry?.model.order.map(id => entry.model.items[id]).filter(item => item.kind === 'user-message' && item.content.unsent === true) ?? [];
  const copy = async (text: string) => {
    const result = await copyNativeText(text).catch(error => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
    setError(result.ok ? null : result.error);
  };
  return <div className={`native-path-note${switched ? ' is-switch-complete' : ''}`} role="status">
    {line && <div className="native-path-summary"><Info size={14} aria-hidden="true" /><SwitchLine state={moving} /></div>}
    <SwitchQuestion terminalId={terminalId} sessionId={binding} state={moving} />
    {note && <div className="native-path-summary"><Info size={14} aria-hidden="true" /><span title={switched ? note.text : undefined}>{note.text}</span>
      {requestId && binding && <button type="button" className="button secondary small" disabled={retrying === requestId}
        onClick={() => void retry()}>{t('重试切换')}</button>}
      <button type="button" className="icon-button" title={t('知道了')} aria-label={t('知道了')} onClick={note.dismiss}><X size={13} /></button>
    </div>}
    {note && unsent.map(item => <details key={item.id} className="native-unsent"><summary>{t('未发送的消息')}</summary>
      <textarea readOnly aria-label={t('未发送的消息')} value={messageText(item)} />
      <button type="button" className="button" onClick={() => void copy(messageText(item))}>{t('复制未发送的消息')}</button>
    </details>)}
    {error && <p role="alert">{error}</p>}
  </div>;
}
