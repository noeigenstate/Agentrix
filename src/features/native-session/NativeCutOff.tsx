// The line under a session that was cut off, or failed, without the owner's stop: why, in plain words, and the way back into the same conversation.
// Its provider still holds the conversation; a failed session adds its way to a new one (children). A reconnection that fails says main's reason, once
// when it is the one already told, and can be tried again.
import { useState, type ReactNode } from 'react';
import { CircleNotch } from '@phosphor-icons/react';
import { t } from '../../shared/i18n';
import type { NativeAgent } from './native-bridge.ts';
import { reconnectNative } from './native-reconnect.ts';
import { cutOffWords, reasonWords } from './native-words';

// A reason another sentence follows ends as one: some are written without their full stop.
const sentence = (words: string) => (/[\p{L}\p{N})）」”]$/u.test(words) ? words + (/[\u3400-\u9fff）」]$/.test(words) ? '。' : '.') : words);

type Props = { terminalId: string; agent: NativeAgent; name: string; reason: string | null; conversation: string | null; children?: ReactNode };

export function NativeCutOff({ terminalId, agent, name, reason, conversation, children }: Props) {
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null), why = cutOffWords(reason, name);
  // A reconnection that works brings a new session to this terminal, which takes the view's place; until then the button stays busy.
  const reconnect = async () => {
    setBusy(true); setError(null);
    const resumed = await reconnectNative(terminalId, agent, conversation);
    if (resumed.ok) return;
    setError(reasonWords(resumed.error) ?? t('没有重新连接上，请再试一次。')); setBusy(false);
  };
  const again = <button type="button" className="button small" disabled={busy} aria-busy={busy} onClick={() => void reconnect()}>
    {busy ? <><CircleNotch size={14} className="loading-spinner" />{t('正在重新连接…')}</> : t('重新连接此对话')}
  </button>;
  return <div className="native-ended">
    <span role="status">{error !== why && `${sentence(why)} `}{t('对话内容还在，可以重新连接后接着聊。')}
      {error && <span className="form-error" role="alert"> {error}</span>}</span>
    {children ? <div>{again}{children}</div> : again}
  </div>;
}
