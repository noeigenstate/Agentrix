import { useSyncExternalStore } from 'react';
import { CircleNotch, X } from '@phosphor-icons/react';
import { t } from '../../shared/i18n';
import { fileSize } from '../../shared/file-size.ts';
import { fileIcon, folderIcon } from '../files/file-icons';
import type { AttachedFile } from './attached-files.ts';
import { watchReads, type DraftRead } from './draft-reads.ts';
import './file-chips.css';

// Files on their way to where the agent can open them: which, how far, and a way to stop.
function AddingChip({ read, onStop }: { read: DraftRead; onStop: () => void }) {
  const share = () => Math.round(read.share * 100), percent = useSyncExternalStore(watchReads, share, share), { name } = read, stop = t('停止添加 {name}', { name });
  return <li className="file-chip is-adding">
    <span className="file-chip-icon"><CircleNotch size={16} className="loading-spinner" aria-hidden="true" /></span>
    <b title={name}>{t('正在添加 {name}', { name })}</b><small>{percent}%</small>
    <button type="button" className="icon-button" title={stop} aria-label={stop} onClick={onStop}><X size={14} /></button>
    <progress max={100} value={percent} aria-label={t('正在添加 {name}', { name })} />
  </li>;
}

// The files and folders that go with the next message, above the box: each with its icon, name, size and a way to take it off, then those still being added.
export function FileChips({ files, adding, onStop, onRemove }: { files: readonly AttachedFile[]; adding: readonly DraftRead[]; onStop: (read: DraftRead) => void;
  onRemove: (file: AttachedFile) => void }) {
  if (!files.length && !adding.length) return null;
  return <ul className="file-chips" aria-label={t('附加的文件')}>
    {files.map(file => {
      const { name, size, path, folder } = file, remove = t('移除 {name}', { name });
      return <li key={path} className="file-chip"><span className="file-chip-icon">{folder ? folderIcon(false) : fileIcon(name)}</span>
        <b title={path}>{name}</b><small>{folder ? t('文件夹') : size !== null && fileSize(size)}</small>
        <button type="button" className="icon-button" title={remove} aria-label={remove} onClick={() => onRemove(file)}><X size={14} /></button></li>;
    })}
    {adding.map((read, index) => <AddingChip key={`adding ${index}`} read={read} onStop={() => onStop(read)} />)}
  </ul>;
}
