import { useEffect, useRef, useState } from 'react';
import { ArrowCounterClockwise } from '@phosphor-icons/react';
import { currentLanguage, t } from '../../shared/i18n';
import { moveInMenu } from './ExplorerFileActions';
import type { Version } from './save-conflict.ts';

const timeOf = (at: number) => new Date(at).toLocaleString(currentLanguage() === 'en' ? 'en-US' : 'zh-CN', { dateStyle: 'medium', timeStyle: 'medium' });

// Gives back a version of the file that was given up. One is given back by the button itself; more are listed, the newest first.
export function RestoreVersions({ versions, disabled, onRestore }: { versions: Version[]; disabled: boolean; onRestore: (id: string) => void }) {
  const box = useRef<HTMLDivElement>(null), [open, setOpen] = useState(false);
  const [newest] = versions, many = versions.length > 1;
  const close = () => { setOpen(false); box.current?.querySelector<HTMLButtonElement>('[aria-haspopup]')?.focus(); };
  useEffect(() => {
    if (!open) return;
    box.current?.querySelector<HTMLButtonElement>('[role="menu"] button')?.focus();
    const dismiss = (event: Event) => { if (!box.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);
  if (!many) return <button className="preview-option editor-action" disabled={disabled} title={t('{time} 放弃的那一份', { time: timeOf(newest.at) })} onClick={() => onRestore(newest.id)}>
    <ArrowCounterClockwise size={16} />{newest.mine ? t('恢复我之前的内容') : t('恢复被覆盖的版本')}</button>;
  return <div className="file-versions" ref={box}>
    <button className="preview-option editor-action" disabled={disabled} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <ArrowCounterClockwise size={16} />{t('恢复之前的版本')}</button>
    {open && <div className="dropdown file-versions-menu" role="menu" aria-label={t('恢复之前的版本')}
      onKeyDown={event => { if (event.key === 'Escape' || event.key === 'Tab') { event.stopPropagation(); close(); } else moveInMenu(event); }}>
      {versions.map(({ id, mine, at }) => <button key={id} role="menuitem" disabled={disabled} onClick={() => { setOpen(false); onRestore(id); }}>
        <span>{mine ? t('我的内容') : t('磁盘上的版本')}</span><time className="menu-shortcut">{timeOf(at)}</time></button>)}
    </div>}
  </div>;
}
