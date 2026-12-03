// The line under a session that was cut off without the owner's stop: why, in plain words, and the way back into the same conversation.
// Its provider still holds the conversation, so a new one is never offered here; a reconnection that fails says main's reason and can be tried again.
import { useState } from 'react';
import { CircleNotch } from '@phosphor-icons/react';
import { t } from '../../shared/i18n';
import type { NativeAgent } from './native-bridge.ts';
import { reconnectNative } from './native-reconnect.ts';
import { cutOffWords, reasonWords } from './native-words';

type Props = { terminalId: string; agent: NativeAgent; name: string; reason: string | null; conversation: string | null };

export function NativeCutOff({ terminalId, agent, name, reason, conversation }: Props) {
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  // A reconnection that works brings a new session to this terminal, which takes the view's place; until then the button stays busy.
  const reconnect = async () => {
    setBusy(true); setError(null);
    const resumed = await reconnectNative(terminalId, agent, conversation);
    if (resumed.ok) return;
    setError(reasonWords(resumed.error) ?? t('没有重新连接上，请再试一次。')); setBusy(false);
  };
  return <div className="native-ended">
    <span role="status">{cutOffWords(reason, name)} {t('对话内容还在，可以重新连接后接着聊。')}
      {error && <span className="form-error" role="alert"> {error}</span>}</span>
    <button type="button" className="button small" disabled={busy} aria-busy={busy} onClick={() => void reconnect()}>
      {busy ? <><CircleNotch size={14} className="loading-spinner" />{t('正在重新连接…')}</> : t('重新连接此对话')}
    </button>
  </div>;
}
