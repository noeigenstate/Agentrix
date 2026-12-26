import { useEffect, useRef, useState } from 'react';
import { LockKey, X } from '@phosphor-icons/react';
import type { SSHAuthPrompt } from '../../shared/types';
import { t } from '../../shared/i18n';
import { showModalHeld } from '../../shared/held-turns.ts';

export function SSHAuthDialog({ request }: { request: SSHAuthPrompt }) {
  const dialog = useRef<HTMLDialogElement>(null), secret = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // showModal() focuses the first control, the cross, so the password box takes the focus after it opens.
  useEffect(() => {
    const release = showModalHeld(dialog.current);
    secret.current?.focus();
    return release;
  }, []);
  const answer = async (response: string | null) => {
    setBusy(true);
    try { const result = await window.agentrix.answerSSHAuth(request.id, response); if (!result.ok) { setError(result.error); setBusy(false); } }
    catch (error) { setError(String(error)); setBusy(false); }
    setValue('');
  };
  return <dialog className="settings-dialog ssh-auth-dialog" ref={dialog} onCancel={event => { event.preventDefault(); void answer(null); }}>
    <form className="dialog-content" onSubmit={event => { event.preventDefault(); void answer(request.kind === 'confirm' ? 'yes' : value); }}>
      <div className="dialog-heading"><h2><LockKey size={20} />{t('SSH 认证')}</h2><button className="icon-button" type="button" aria-label={t('取消 SSH 认证')} disabled={busy} onClick={() => void answer(null)}><X size={16} /></button></div>
      <p className="ssh-auth-host">{request.host}</p>
      <p className="ssh-auth-message">{request.message}</p>
      {request.kind === 'secret' && <input ref={secret} className="ssh-secret-input" type="password" autoComplete="off" aria-label={t('SSH 密码或口令')} value={value} onChange={event => setValue(event.target.value)} />}
      <p className="project-add-note">{request.kind === 'confirm' ? t('确认主机指纹后再信任此服务器。') : t('仅用于本次 SSH 认证，不会保存到项目配置。')}</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-footer"><button type="button" className="button" disabled={busy} onClick={() => void answer(null)}>{t('取消连接')}</button><button className="button primary" disabled={busy}>{busy ? t('正在认证…') : request.kind === 'confirm' ? t('信任并连接') : t('继续连接')}</button></div>
    </form>
  </dialog>;
}
