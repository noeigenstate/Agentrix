import { useRef, useState } from 'react';
import { UserCircle } from '@phosphor-icons/react';
import { t } from '../../shared/i18n';
import { AVATAR_MAX_BYTES, AVATAR_TYPES, avatarFromFile } from './avatar-image';

// The picture shown wherever the user speaks: the reading view's timeline, queued messages. It is stored in settings,
// so every place changes the moment it is picked.
export function UserAvatarSetting({ avatar, update }: { avatar: string; update: (avatar: string) => void }) {
  const input = useRef<HTMLInputElement>(null), upload = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState('');
  // Reading a large picture takes a moment: only the owner's last choice (a picture or the default) counts.
  const choice = useRef(0);
  const pick = async (file: File | undefined) => {
    if (!file) return;
    const mine = ++choice.current;
    if (!AVATAR_TYPES.includes(file.type) || file.size > AVATAR_MAX_BYTES) { setError(t('请选择 10 MB 以内的 PNG、JPG、WebP 或 GIF 图片')); return; }
    try {
      const picture = await avatarFromFile(file);
      if (mine === choice.current) { update(picture); setError(''); }
    } catch { if (mine === choice.current) setError(t('这张图片无法读取')); }
  };
  // The button pressed goes away with the picture: the focus moves on first.
  const restore = () => { choice.current++; upload.current?.focus(); update(''); setError(''); };
  return <div className="setting-row user-avatar-row">
    <span>
      {avatar ? <img className="user-avatar user-avatar-preview" src={avatar} alt="" /> : <UserCircle size={19} />}
      <span><b>{t('用户头像')}</b><small>{error || t('显示在对话等所有出现你的地方；图片只在本机处理')}</small></span>
    </span>
    <span className="user-avatar-actions">
      <input ref={input} type="file" accept={AVATAR_TYPES.join(',')} hidden aria-label={t('上传图片')} onChange={event => { void pick(event.target.files?.[0]); event.target.value = ''; }} />
      <button ref={upload} type="button" className="button secondary" onClick={() => input.current?.click()}>{t('上传图片')}</button>
      {avatar && <button type="button" className="button secondary" onClick={restore}>{t('恢复默认')}</button>}
    </span>
  </div>;
}
