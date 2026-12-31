import { useCallback, useEffect, useRef, useState } from 'react';
import { X } from '@phosphor-icons/react';
import { t } from '../../shared/i18n';
import { fileSize } from '../../shared/file-size.ts';
import type { AttachedFile } from '../../shared/types';
import { fileIcon, folderIcon } from '../files/file-icons';
import { openAttached } from './open-attached';
import './attached-card.css';

// Where a message's files are opened, and who is told when one cannot be; a view without them shows the files alone.
export type OpensFiles = { projectId?: string; onError?: (message: string) => void };

// The kinds main draws a small copy of (cardKind in electron/features/files/file-kind.cjs).
export const isPictureFile = ({ path, folder }: AttachedFile) => !folder && /\.(?:png|jpe?g|gif|webp|bmp)$/i.test(path);

// A picture that went as a file, drawn as those that went as pictures are (UserImages). Main reads it by its path once it is near the view; one that cannot be
// shown is told to onLost, by its path.
export function PictureFile({ file, projectId, onError, onLost, onRemove }: { file: AttachedFile; projectId: string; onError: (message: string) => void;
  onLost: (path: string) => void; onRemove?: () => void }) {
  const { name, path } = file, root = useRef<HTMLButtonElement>(null), [picture, setPicture] = useState<string | null>(null);
  useEffect(() => {
    const node = root.current; if (!node) return;
    let live = true;
    const observer = new IntersectionObserver(entries => {
      if (!live || !entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      void window.agentrix.fileCard(projectId, path).then(read => read.ok && read.value.kind === 'image' ? read.value.picture : null, () => null)
        .then(read => { if (live) { if (read) setPicture(read); else onLost(path); } });
    }, { rootMargin: '200px' });
    observer.observe(node);
    return () => { live = false; observer.disconnect(); };
  }, [projectId, path, onLost]);
  const remove = t('移除 {name}', { name });
  return <span className="reading-user-image"><button ref={root} type="button" className="reading-user-image-zoom" title={t('点击放大')} aria-label={t('放大 {name}', { name })}
    aria-busy={!picture} onClick={() => void openAttached(projectId, file, onError)}>
    {picture ? <img src={picture} alt={name} decoding="async" onError={() => onLost(path)} /> : <span className="reading-picture-waiting">{fileIcon(name)}</span>}</button>
    {onRemove && <button type="button" className="reading-user-image-remove" title={remove} aria-label={remove} onClick={onRemove}><X size={12} weight="bold" /></button>}</span>;
}

// The files of a message apart: the pictures among them, for the row of its pictures (thumbs, count), and the others, which are cards, with every picture that
// cannot be shown.
export function usePictureFiles(files: readonly AttachedFile[], { projectId, onError }: OpensFiles, onRemove?: (file: AttachedFile) => void) {
  const [lost, setLost] = useState<readonly string[]>([]);
  const onLost = useCallback((path: string) => setLost(had => had.includes(path) ? had : [...had, path]), []);
  const pictures = projectId && onError ? files.filter(file => isPictureFile(file) && !lost.includes(file.path)) : [];
  const thumbs = pictures.length > 0 && pictures.map(file => <PictureFile key={file.path} file={file} projectId={projectId!} onError={onError!} onLost={onLost}
    onRemove={onRemove && (() => onRemove(file))} />);
  return { thumbs, count: pictures.length, others: files.filter(file => !pictures.includes(file)) };
}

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
