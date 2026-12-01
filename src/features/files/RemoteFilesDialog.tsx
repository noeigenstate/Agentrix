import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { ArrowClockwise, ArrowUp, X } from '@phosphor-icons/react';
import type { DirectoryListing, FileEntry, Project } from '../../shared/types';
import { fileIcon, folderIcon } from './file-icons';
import { t } from '../../shared/i18n';

// An SSH project's files, browsed like an SFTP client: folders open in place, a file is copied to this computer through
// the main process's save dialog. Paths are relative to the project folder on the remote computer ('' is its root).

const parentOf = (path: string) => path.split('/').slice(0, -1).join('/');

function sizeLabel(bytes?: number) {
  if (bytes === undefined) return '';
  let value = bytes, unit = 'B';
  for (const next of ['KB', 'MB', 'GB', 'TB']) { if (value < 1024) break; value /= 1024; unit = next; }
  return unit === 'B' ? `${value} B` : `${value.toFixed(value < 10 ? 1 : 0)} ${unit}`;
}

const timeLabel = (ms?: number) => ms === undefined ? '' : new Date(ms).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
const message = (error: unknown) => String(error instanceof Error ? error.message : error);

type Notice = { text: string; error?: boolean } | null;

function useRemoteListing(projectId: string, path: string, revision: number) {
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [loading, setLoading] = useState(false), [error, setError] = useState('');
  // Only the latest request lands: a folder left (or refreshed) while it was still being read drops its answer.
  const request = useRef(0);
  const load = async (offset: number) => {
    const asked = ++request.current;
    setLoading(true); setError('');
    try {
      const response = await window.agentrix.listDirectory(projectId, path, offset);
      if (asked !== request.current) return;
      if (!response.ok) throw new Error(response.error);
      const page = response.value;
      setListing(previous => offset && previous ? { ...page, entries: [...previous.entries, ...page.entries] } : page);
    } catch (err) { if (asked === request.current) setError(message(err)); }
    finally { if (asked === request.current) setLoading(false); }
  };
  useEffect(() => { setListing(null); void load(0); }, [projectId, path, revision]);
  return { listing, loading, error, more: () => { if (listing?.nextOffset != null) void load(listing.nextOffset); } };
}

function Crumbs({ project, path, open }: { project: Project; path: string; open: (path: string) => void }) {
  const parts = path ? path.split('/') : [];
  const place = `${project.ssh?.host || ''}:${project.path}${path ? `/${path}` : ''}`;
  return <div className="remote-files-crumbs" title={place}>
    <span className="remote-files-host">{project.ssh?.host}</span>
    <button type="button" onClick={() => open('')} aria-current={path ? undefined : 'location'}>{project.path || '/'}</button>
    {parts.map((part, index) => <span key={index}><span aria-hidden="true">/</span><button type="button" onClick={() => open(parts.slice(0, index + 1).join('/'))}
      aria-current={index === parts.length - 1 ? 'location' : undefined}>{part}</button></span>)}
  </div>;
}

function Row({ entry, busy, open, download }: { entry: FileEntry; busy: boolean; open: (path: string) => void; download: (entry: FileEntry) => void }) {
  const directory = entry.kind === 'directory';
  const icon = directory ? folderIcon(false) : fileIcon(entry.name);
  return <li className="remote-files-row" data-entry-path={entry.path}>
    {directory ? <button type="button" className="remote-files-name" title={entry.path} onClick={() => open(entry.path)}>{icon}<span>{entry.name}</span></button>
      : <span className="remote-files-name" title={entry.path}>{icon}<span>{entry.name}</span></span>}
    <span className="remote-files-size">{directory ? '' : sizeLabel(entry.size)}</span>
    <span className="remote-files-time">{timeLabel(entry.mtimeMs)}</span>
    <span>{!directory && <button type="button" className="remote-files-download" disabled={busy} aria-label={`${t('下载')} ${entry.name}`}
      onClick={() => download(entry)}>{busy ? t('下载中…') : t('下载')}</button>}</span>
  </li>;
}

export function RemoteFilesDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [path, setPath] = useState(''), [revision, setRevision] = useState(0);
  const [downloading, setDownloading] = useState<string[]>([]), [notice, setNotice] = useState<Notice>(null);
  const { listing, loading, error, more } = useRemoteListing(project.id, path, revision);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const download = async (entry: FileEntry) => {
    setDownloading(list => [...list, entry.path]); setNotice(null);
    try {
      const response = await window.agentrix.downloadRemoteFile(project.id, entry.path);
      if (!response.ok) setNotice({ text: response.error, error: true });
      else if (!response.value.cancelled) setNotice({ text: t('已保存到 {path}', { path: response.value.savedTo }) });
    } catch (err) { setNotice({ text: message(err), error: true }); }
    finally { setDownloading(list => list.filter(item => item !== entry.path)); }
  };
  // A click on the backdrop lands on the dialog element itself; one inside the content lands on a child.
  const backdrop = (event: MouseEvent<HTMLDialogElement>) => { if (event.target === event.currentTarget) onClose(); };
  return <dialog ref={dialog} className="settings-dialog remote-files-dialog" aria-label={t('远程文件')} onCancel={onClose} onClick={backdrop}>
    <div className="dialog-content">
      <div className="dialog-heading"><h2>{t('远程文件')}</h2>
        <button className="icon-button" type="button" aria-label={t('关闭')} title={t('关闭')} onClick={onClose}><X size={18} /></button></div>
      <div className="remote-files-place">
        <button className="icon-button" type="button" aria-label={t('上一级')} title={t('上一级')} disabled={!path}
          onClick={() => setPath(parentOf(path))}><ArrowUp size={16} /></button>
        <button className="icon-button" type="button" aria-label={t('刷新项目目录')} title={t('刷新项目目录')} disabled={loading}
          onClick={() => setRevision(value => value + 1)}><ArrowClockwise size={16} /></button>
        <Crumbs project={project} path={path} open={setPath} />
      </div>
      <ul className="remote-files-list" aria-busy={loading}>
        {listing?.entries.map(entry => <Row key={entry.path} entry={entry} busy={downloading.includes(entry.path)} open={setPath} download={download} />)}
        {!error && listing && !listing.entries.length && <li className="remote-files-placeholder">{t('空文件夹')}</li>}
        {!error && !listing && <li className="remote-files-placeholder">{t('正在读取目录…')}</li>}
        {listing?.nextOffset != null && <li className="remote-files-placeholder"><button type="button" className="tree-load-more" disabled={loading} onClick={more}>
          {t('加载更多（{shown} / {total}）', { shown: listing.entries.length, total: listing.total })}</button></li>}
      </ul>
      <p className={`remote-files-status${error || notice?.error ? ' is-error' : ''}`} role="status">{error || notice?.text}</p>
    </div>
  </dialog>;
}
