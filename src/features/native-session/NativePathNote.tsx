// The notice over a card about its session's switch, once it is over and did not go as chosen (a switch that went as chosen is the room's switch
// line, src/features/room; a change in flight and its question are drawn by the native view): a switch failed and the session stayed on its old
// path, or a change ended with something to say (a restore, a stop, a warning from the old process). Which of these it is comes
// from the outcome main gives, never from whether a reason is there. The owner dismisses the notes.
import { Info, X } from '@phosphor-icons/react';
import { useState } from 'react';
import { t } from '../../shared/i18n';
import { dismissSwitchNote, resolveSwitch, useNativeEntry, useSwitchNoteShown } from './native-store.ts';
import { itemsInOrder } from './native-model.ts';
import { isCrossCliSwitch, messageText, reasonWords, switchNote, switchNoteCode, switchTargetWord } from './native-words';
import { copyNativeText, nativeBridge, type SwitchState } from './native-bridge.ts';
import './native-session.css';

// sessionId: the card's native runtime session, when it has one. The conversation before a switch stays above the current one (src/features/room),
// so nothing here opens it apart.
export function NativePathNote({ terminalId, switchState = null, sessionId = null }: {
  terminalId: string; switchState?: SwitchState | null; sessionId?: string | null;
}) {
  const entry = useNativeEntry(terminalId), state = resolveSwitch(switchState, entry), shown = useSwitchNoteShown(terminalId, state), told = state && shown && switchNote(state);
  const [failure, setFailure] = useState<{ of: string; text: string } | null>(null);
  const [retrying, setRetrying] = useState<string | null>(null);
  const switched = isCrossCliSwitch(state) && state.phase === 'stable' && state.outcome === 'switched';
  // A switch to another CLI that went as chosen says nothing here: the room's switch line tells it, and the conversation before it is above. Only a
  // warning main gave with it (the old process ended badly) is told, with where it went; a failed switch is told by switchNote as before.
  const warning = switched ? reasonWords(state.reason) : null;
  const said = switched ? (told && warning ? `${t('已切换到 {target}。', { target: switchTargetWord(state) })} ${warning}` : null) : told;
  if (!state || !said) return null;
  // An error is for the state it came in: another change, request or phase does not show it.
  const of = `${state.changeId}/${state.requestId}/${state.phase}`, error = failure?.of === of ? failure.text : null;
  const setError = (text: string | null) => setFailure(text === null ? null : { of, text });
  const note = { text: said, dismiss: () => dismissSwitchNote(terminalId, state) };
  const requestId = state.phase === 'stable' && state.outcome === 'failed' ? state.requestId : null;
  const binding = sessionId ?? entry?.model.identity?.runtimeSessionId ?? null;
  const retry = async () => {
    const bridge = nativeBridge();
    if (!requestId || !binding || !bridge || retrying === requestId) return;
    setRetrying(requestId); setError(null);
    try {
      const result = await bridge.answer(terminalId, binding, requestId, { switch: { changeId: state.changeId, requestId, action: 'retry' } });
      if (!result.ok) setError(result.error);
      else if (!(result.value as { accepted?: boolean } | null)?.accepted) setError(t('会话或路由已变化，请查看当前模型路由。'));
    } catch {
      setError(t('无法重试切换，请再试一次。'));
    } finally { setRetrying(null); }
  };
  const unsent = entry && itemsInOrder(entry.model).filter(item => item.kind === 'user-message' && item.content.unsent === true);
  const copy = async (text: string) => {
    const result = await copyNativeText(text).catch(error => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
    setError(result.ok ? null : result.error);
  };
  return <div className={`native-path-note${switched ? ' is-switch-complete' : ''}`} role="status">
    <div className="native-path-summary"><Info size={14} aria-hidden="true" /><span title={switchNoteCode(state)}>{note.text}</span>
      {requestId && binding && <button type="button" className="button secondary small" disabled={retrying === requestId}
        onClick={() => void retry()}>{t('重试切换')}</button>}
      <button type="button" className="icon-button" title={t('知道了')} aria-label={t('知道了')} onClick={note.dismiss}><X size={13} /></button>
    </div>
    {unsent?.map(item => <details key={item.id} className="native-unsent"><summary>{t('未发送的消息')}</summary>
      <textarea readOnly aria-label={t('未发送的消息')} value={messageText(item)} />
      <button type="button" className="button" onClick={() => void copy(messageText(item))}>{t('复制未发送的消息')}</button>
    </details>)}
    {error && <p role="alert">{error}</p>}
  </div>;
}
