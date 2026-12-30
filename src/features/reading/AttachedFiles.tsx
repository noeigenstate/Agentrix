import { t } from '../../shared/i18n';
import { fileSize } from '../../shared/file-size.ts';
import type { AttachedFile } from '../../shared/types';
import { fileIcon, folderIcon } from '../files/file-icons';
import { openAttached } from './open-attached';
import './attached-card.css';

// Where a message's files are opened, and who is told when one cannot be; a view without them shows the files alone.
export type OpensFiles = { projectId?: string; onError?: (message: string) => void };

// The files and folders of a sent message, a card each: its icon, name and size. A click opens it (open-attached.ts).
export function AttachedFiles({ files, projectId, onError }: { files: readonly AttachedFile[] } & OpensFiles) {
  if (!files.length) return null;
  return <ul className="attached-files" aria-label={t('附加的文件')}>{files.map((file, index) => {
    const { name, size, path, folder } = file;
    return <li key={index}><button type="button" className="attached-face" disabled={!projectId || !onError} title={`${t('打开 {name}', { name })}\n${path}`}
      onClick={() => { if (projectId && onError) void openAttached(projectId, file, onError); }}>
      <span className="attached-icon">{folder ? folderIcon(false) : fileIcon(name)}</span>
      <span className="attached-words"><b>{name}</b><small>{folder ? t('文件夹') : size !== null && fileSize(size)}</small></span>
    </button></li>;
  })}</ul>;
}
