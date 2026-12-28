import {
  useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type FocusEvent, type KeyboardEvent, type MouseEvent, type ReactNode, type SyntheticEvent,
} from 'react';
import { ArrowClockwise, ArrowUp, Clipboard, Copy, DownloadSimple, FileArrowUp, FolderSimple, SpinnerGap, X } from '@phosphor-icons/react';
import type { DirectoryListing, FileEntry, FileProgress, Project, Result, TransferConflictMode } from '../../shared/types';
import { fileIcon, folderIcon } from './file-icons';
import { addPage } from './explorer-poll.ts';
import { currentLanguage, t } from '../../shared/i18n';
import { commandShortcut } from '../../shared/platform';
import { showModalHeld } from '../../shared/held-turns.ts';
import { backdropClicked, backdropDown, backdropUp } from '../workspace/backdrop-close.ts';
import {
  carriesFiles, conflictNames, isTextField, localPaths, moveSelection, parentOf, pasteGuard, progressPercent, selectRow, shortcutOf,
  type PendingConflict, type Selection,
} from './remote-files-state';

// An SSH project's files, browsed like an SFTP client: folders open in place, a file is copied to this computer through
// the main process's save dialog. Files from this computer arrive by the upload buttons, a drop or a paste; selected rows
// go back by Copy (to paste in the file manager) or Download. Paths are relative to the project folder ('' is its root).

function sizeLabel(bytes?: number) {
  if (bytes === undefined) return '';
  let value = bytes, unit = 'B';
  for (const next of ['KB', 'MB', 'GB', 'TB']) { if (value < 1024) break; value /= 1024; unit = next; }
  return unit === 'B' ? `${value} B` : `${value.toFixed(value < 10 ? 1 : 0)} ${unit}`;
}

// In the interface's language, whatever the system's is.
const timeLabel = (ms?: number) => ms === undefined ? '' : new Date(ms).toLocaleString(currentLanguage() === 'en' ? 'en-US' : 'zh-CN', { dateStyle: 'short', timeStyle: 'short' });
const message = (error: unknown) => String(error instanceof Error ? error.message : error);
const EMPTY: Selection = { selected: [], anchor: '' };
const rowId = (index: number) => `remote-files-row-${index}`;
const pathOf = (file: File) => window.agentrix?.getFilePath?.(file) || '';

type Notice = { text: string; error?: boolean } | null;
type Run = (operation: () => Promise<boolean>, changes: boolean) => Promise<void>;

async function unwrap<T>(promise: Promise<Result<T>> | undefined) {
  if (!promise) throw new Error(t('当前版本不支持该文件操作。'));
  const result = await promise;
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function useRemoteListing(projectId: string, path: string, revision: number) {
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [loading, setLoading] = useState(false), [error, setError] = useState('');
  // Only the latest request lands: a folder left (or refreshed) while it was still being read drops its answer, as does a dialog closed meanwhile.
  const request = useRef(0);
  const load = async (offset: number) => {
    const asked = ++request.current;
    setLoading(true); setError('');
    try {
      const response = await window.agentrix.listDirectory(projectId, path, offset);
      if (asked !== request.current) return;
      if (!response.ok) throw new Error(response.error);
      const page = response.value;
      setListing(previous => offset && previous ? { ...page, entries: addPage(previous.entries, page.entries) } : page);
    } catch (err) { if (asked === request.current) setError(message(err)); }
    finally { if (asked === request.current) setLoading(false); }
  };
  // Another folder starts empty; the same one read again keeps what is listed until the answer is in.
  useEffect(() => { setListing(null); }, [projectId, path]);
  useEffect(() => { void load(0); return () => { request.current += 1; }; }, [projectId, path, revision]);
  return { listing, loading, error, more: () => { if (listing?.nextOffset != null) void load(listing.nextOffset); } };
}

// The shared file progress (copy, paste, upload, download) of this project, pushed by the main process.
function useFileProgress(projectId: string) {
  const [progress, setProgress] = useState<FileProgress>(null);
  useEffect(() => {
    let live = true, pushed = false;
    const off = window.agentrix.onFileProgress?.(value => { pushed = true; setProgress(value); });
    void window.agentrix.getFileProgress?.().then(result => { if (live && !pushed && result.ok) setProgress(result.value); }, () => {});
    return () => { live = false; off?.(); };
  }, [projectId]);
  return progress?.projectId === projectId ? progress : null;
}

// While focus is inside the dialog but outside a text box, the window lets Ctrl/Cmd+A, C and V reach it.
function useShortcutFocus(projectId: string) {
  const claimed = useRef(false);
  const claim = (value: boolean) => { claimed.current = value; window.agentrix?.fileTreeFocus?.(projectId, value); };
  useEffect(() => () => { if (claimed.current) window.agentrix?.fileTreeFocus?.(projectId, false); }, [projectId]);
  return {
    onFocus: (event: FocusEvent<HTMLElement>) => claim(!isTextField(event.target)),
    onBlur: (event: FocusEvent<HTMLElement>) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) claim(false); },
  };
}

function transferActions(project: Project, run: Run, setNotice: (notice: Notice) => void, setPending: (pending: PendingConflict) => void) {
  const place = (directory: string) => directory || t('项目根目录');
  const skipped = (list?: string[]) => list?.length ? ` · ${t('跳过 {count} 项', { count: list.length })}` : '';
  const uploading = async (directory: string, paths: string[], conflict: TransferConflictMode = 'ask') => {
    const result = await unwrap(window.agentrix.uploadRemoteEntries?.(project.id, directory, paths, { conflict }));
    if (result.status === 'conflict') { setPending({ kind: 'upload', directory, paths, conflicts: result.conflicts, totalFiles: result.totalFiles }); return false; }
    setNotice({ text: t('已上传 {count} 项到{place}', { count: result.uploaded.length, place: place(directory) }) + skipped(result.skipped) });
    return true;
  };
  const upload = (directory: string, paths: string[], conflict?: TransferConflictMode) => run(() => uploading(directory, paths, conflict), true);
  const paste = (directory: string, conflict: TransferConflictMode = 'ask') => run(async () => {
    const result = await unwrap(window.agentrix.pasteEntries?.(project.id, directory, { conflict }));
    if (result.status === 'conflict') { setPending({ kind: 'paste', directory, conflicts: result.conflicts || [], totalFiles: result.totalFiles }); return false; }
    setNotice({ text: t('已粘贴 {count} 项到{place}', { count: result.pasted.length, place: place(directory) }) + skipped(result.skipped) });
    return true;
  }, true);
  const download = (paths: string[], options: { token?: string; conflict: TransferConflictMode } = { conflict: 'ask' }) => run(async () => {
    const result = await unwrap(window.agentrix.downloadRemoteEntries?.(project.id, paths, options));
    if (result.cancelled) return false;
    if (result.status === 'conflict') {
      setPending({ kind: 'download', paths, token: result.token, targetName: result.targetName, conflicts: result.conflicts });
      return false;
    }
    setNotice({ text: t('已保存 {count} 项到 {path}', { count: result.saved.length, path: result.targetDir }) + skipped(result.skipped) });
    return true;
  }, false);
  const copy = (paths: string[]) => run(async () => {
    const result = await unwrap(window.agentrix.copyEntries?.(project.id, paths));
    if (!result.superseded) setNotice({ text: t('已复制 {count} 项，可粘贴到其他位置', { count: result.count }) });
    return true;
  }, false);
  // The open picker and the upload it chose are one run: nothing else starts between them.
  const pick = (directory: string, kind: 'files' | 'folders') => run(async () => {
    const result = await unwrap(window.agentrix.pickUploadLocal?.(project.id, kind));
    return !result.cancelled && result.paths.length > 0 && uploading(directory, result.paths);
  }, true);
  const resolve = (pending: PendingConflict, conflict: TransferConflictMode) => pending.kind === 'upload' ? upload(pending.directory, pending.paths, conflict)
    : pending.kind === 'paste' ? paste(pending.directory, conflict) : download(pending.paths, { token: pending.token, conflict });
  return { upload, paste, download, copy, pick, resolve };
}

function useTransfers(project: Project, changed: () => void) {
  const [working, setWorking] = useState(false), [notice, setNotice] = useState<Notice>(null);
  const [pending, setPending] = useState<PendingConflict | null>(null), [downloading, setDownloading] = useState('');
  // One transfer at a time: the ref turns away a second at once (a key, a drop or a click before the state re-renders),
  // leaving the running one's notice, conflict and lock alone. Only a transfer that finished writing refreshes the folder.
  const workingRef = useRef(false);
  const run: Run = async (operation, changes) => {
    if (workingRef.current) return;
    workingRef.current = true;
    setWorking(true); setNotice(null); setPending(null);
    let wrote = false;
    try { wrote = await operation() && changes; }
    catch (error) { setNotice({ text: message(error), error: true }); }
    finally { workingRef.current = false; setWorking(false); if (wrote) changed(); }
  };
  // A file's own download is one of these transfers too: it starts beside no other, and none starts beside it.
  const downloadFile = (entry: FileEntry) => run(async () => {
    setDownloading(entry.path);
    try {
      const response = await window.agentrix.downloadRemoteFile(project.id, entry.path);
      if (!response.ok) throw new Error(response.error);
      if (!response.value.cancelled) setNotice({ text: t('已保存到 {path}', { path: response.value.savedTo }) });
      return true;
    } finally { setDownloading(''); }
  }, false);
  const actions = transferActions(project, run, setNotice, setPending);
  return { ...actions, working, notice, setNotice, pending, dismiss: () => setPending(null), downloading, downloadFile };
}

// Files dragged in from this computer show the drop area and upload into the open folder; a paste the key press missed
// (a menu's Paste) uploads the pasted files, or pastes the file clipboard when the event carries none.
function useDropAndPaste(upload: (paths: string[]) => void, paste: () => void, refuse: () => void) {
  const [dragging, setDragging] = useState(false);
  const guard = useMemo(() => pasteGuard(), []);
  const over = (event: DragEvent<HTMLElement>) => {
    if (!carriesFiles(event.dataTransfer?.types)) return;
    event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; setDragging(true);
  };
  const leave = (event: DragEvent<HTMLElement>) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); };
  const drop = (event: DragEvent<HTMLElement>) => {
    if (!carriesFiles(event.dataTransfer?.types)) return;
    event.preventDefault(); setDragging(false);
    const paths = localPaths(event.dataTransfer.files, pathOf);
    if (paths.length) upload(paths); else refuse();
  };
  const onPaste = (event: ClipboardEvent<HTMLElement>) => {
    if (isTextField(event.target) || guard.handled()) return;
    event.preventDefault();
    const paths = localPaths(event.clipboardData?.files, pathOf);
    if (paths.length) upload(paths); else paste();
  };
  return { dragging, guard, handlers: { onDragEnter: over, onDragOver: over, onDragLeave: leave, onDrop: drop, onPaste } };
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

type ToolbarProps = { working: boolean; count: number; pick: (kind: 'files' | 'folders') => void; copy: () => void; paste: () => void; download: () => void };

function Toolbar({ working, count, pick, copy, paste, download }: ToolbarProps) {
  const tool = (label: string, icon: ReactNode, run: () => void, disabled: boolean, keys?: string) => <button type="button" className="remote-files-tool"
    disabled={disabled} title={keys ? `${label} (${keys})` : label} aria-keyshortcuts={keys} onClick={run}>{icon}<span>{label}</span></button>;
  return <div className="remote-files-toolbar" role="toolbar" aria-label={t('远程文件操作')}>
    {tool(t('上传文件'), <FileArrowUp size={16} />, () => pick('files'), working)}
    {tool(t('上传文件夹'), <FolderSimple size={16} />, () => pick('folders'), working)}
    <span className="remote-files-toolbar-gap" />
    {tool(t('复制'), <Copy size={16} />, copy, working || !count, commandShortcut('C'))}
    {tool(t('粘贴'), <Clipboard size={16} />, paste, working, commandShortcut('V'))}
    {tool(count > 1 ? t('下载所选（{count}）', { count }) : t('下载所选'), <DownloadSimple size={16} />, download, working || !count)}
  </div>;
}

const conflictHeadings = { upload: '上传位置已有同名项', paste: '粘贴位置已有同名项', download: '下载位置已有同名项' } as const;

type ConflictProps = { pending: PendingConflict; path: string; resolve: (pending: PendingConflict, mode: TransferConflictMode) => void; dismiss: () => void };

// path: the folder shown. A conflict that comes after the owner went on to another folder says which one it is about.
function ConflictBar({ pending, path, resolve, dismiss }: ConflictProps) {
  const place = pending.kind === 'download' ? `${pending.targetName}${t('：')}` : pending.directory === path ? '' : `${pending.directory || t('项目根目录')}${t('：')}`;
  return <div className="remote-files-conflict" role="group" aria-label={t(conflictHeadings[pending.kind])}>
    <p role="alert"><strong>{t(conflictHeadings[pending.kind])}</strong>
      <span>{place}{t('{count} 个同名项：{names}', { count: pending.conflicts.length, names: conflictNames(pending.conflicts) })}</span></p>
    <div className="remote-files-conflict-actions">
      <button type="button" className="button primary" autoFocus onClick={() => resolve(pending, 'rename')}>{t('保留两者（重命名）')}</button>
      <button type="button" className="button" onClick={() => resolve(pending, 'overwrite')}>{t('覆盖')}</button>
      <button type="button" className="button" onClick={() => resolve(pending, 'skip')}>{t('跳过')}</button>
      <button type="button" className="text-button" onClick={dismiss}>{t('取消')}</button>
    </div>
  </div>;
}

function TransferProgress({ progress }: { progress: NonNullable<FileProgress> }) {
  const percent = progressPercent(progress);
  const counts = progress.totalFiles ? `${progress.doneFiles || 0} / ${progress.totalFiles}` : '';
  // A text that already names the current file does not show the name twice.
  const name = progress.currentName && !progress.text.includes(progress.currentName) ? progress.currentName : '';
  return <div className="remote-files-progress" aria-live="polite">
    <div className="remote-files-progress-text"><span>{t(progress.text)}</span>
      {name && <span className="remote-files-progress-name" title={name}>{name}</span>}<span>{counts}</span>
      <button type="button" className="text-button" onClick={() => void window.agentrix.cancelFileOperation?.()}>{t('取消')}</button></div>
    <div className="remote-files-progress-track" role="progressbar" aria-label={t('传输进度')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined}>
      <span className={percent == null ? 'is-indeterminate' : undefined} style={percent == null ? undefined : { transform: `scaleX(${percent / 100})` }} /></div>
  </div>;
}

type RowProps = { entry: FileEntry; busy: boolean; open: (path: string) => void; download: (entry: FileEntry) => void; working?: boolean;
  id?: string; selected?: boolean; choose?: (entry: FileEntry, event: MouseEvent) => void; downloadFolder: (entry: FileEntry) => void };

// A row's own button acts alone: its click does not reach the row, which would change the selection.
const alone = (act: () => void) => (event: MouseEvent) => { event.stopPropagation(); act(); };

function Row({ entry, busy, open, download, working = false, id, selected = false, choose, downloadFolder }: RowProps) {
  const directory = entry.kind === 'directory';
  const icon = directory ? folderIcon(false) : fileIcon(entry.name);
  const label = `${t(busy ? '下载中…' : '下载')} ${entry.name}`;
  const turning = <SpinnerGap size={16} className="loading-spinner" />;
  // A click with Ctrl, Cmd or Shift selects the folder (the row handles it) instead of opening it.
  const enter = (event?: MouseEvent) => {
    if (event && (event.ctrlKey || event.metaKey || event.shiftKey)) return;
    event?.stopPropagation(); open(entry.path);
  };
  return <li className={`remote-files-row${selected ? ' is-selected' : ''}`} id={id} role="option" aria-selected={selected} data-entry-path={entry.path}
    onClick={event => choose?.(entry, event)}>
    {directory ? <button type="button" className="remote-files-name" title={entry.path} onClick={enter}>{icon}<span>{entry.name}</span></button>
      : <span className="remote-files-name" title={entry.path}>{icon}<span>{entry.name}</span></span>}
    <span className="remote-files-size">{directory ? '' : sizeLabel(entry.size)}</span>
    <span className="remote-files-time">{timeLabel(entry.mtimeMs)}</span>
    <button type="button" className="icon-button remote-files-download" aria-label={label} title={label} disabled={working}
      onClick={alone(() => directory ? downloadFolder(entry) : download(entry))}>{busy ? turning : <DownloadSimple size={16} />}</button>
  </li>;
}

export function RemoteFilesDialog({ project, onClose, onChanged }: { project: Project; onClose: () => void; onChanged?: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [path, setPath] = useState(''), [revision, setRevision] = useState(0), [selection, setSelection] = useState<Selection>(EMPTY);
  const press = useRef(false);
  const { listing, loading, error, more } = useRemoteListing(project.id, path, revision);
  const transfers = useTransfers(project, () => { setRevision(value => value + 1); onChanged?.(); });
  const progress = useFileProgress(project.id), focus = useShortcutFocus(project.id);
  const drop = useDropAndPaste(paths => void transfers.upload(path, paths), () => void transfers.paste(path),
    () => transfers.setNotice({ text: t('无法读取拖入项目的本地路径。'), error: true }));
  useEffect(() => showModalHeld(dialog.current), []);
  const entries = listing?.entries || [], order = entries.map(entry => entry.path), listed = new Set(order);
  const selected = selection.selected.filter(item => listed.has(item)), chosen = new Set(selected);
  // A conflict asked about the folder left behind is dropped with it.
  const open = (next: string) => { setPath(next); setSelection(EMPTY); transfers.dismiss(); };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const action = isTextField(event.target) ? null : shortcutOf(event);
    if (!action) return;
    event.preventDefault(); event.stopPropagation();
    const text = action === 'copy' ? window.getSelection?.()?.toString() : '';
    if (action === 'all') setSelection({ selected: order, anchor: order[0] || '' });
    else if (text) void window.agentrix.copy?.(text);
    else if (action === 'copy' && selected.length) void transfers.copy(selected);
    else if (action === 'paste') { drop.guard.mark(); void transfers.paste(path); }
  };
  const listKeys = (event: KeyboardEvent<HTMLUListElement>) => {
    if (event.target !== event.currentTarget) return;
    const entry = entries.find(item => item.path === selection.anchor);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = moveSelection(selection, order, event.key === 'ArrowDown' ? 1 : -1, event.shiftKey);
      setSelection(next); event.currentTarget.children[order.indexOf(next.anchor)]?.scrollIntoView({ block: 'nearest' });
    }
    else if (event.key === 'Enter' && entry) { event.preventDefault(); if (entry.kind === 'directory') open(entry.path); else void transfers.downloadFile(entry); }
  };
  // A click on the backdrop lands on the dialog element itself; one inside the content lands on a child.
  const backdrop = (event: MouseEvent<HTMLDialogElement>) => { if (backdropClicked(press, event)) onClose(); };
  // Escape leaves the dialog open while a transfer runs: its conflict, outcome or error is told here. The browser closes it all the same at a second one;
  // onClose tells of it, or the folder button would never open it again.
  const cancel = (event: SyntheticEvent<HTMLDialogElement>) => { if (transfers.working) event.preventDefault(); else onClose(); };
  const active = order.indexOf(selection.anchor);
  return <dialog ref={dialog} className="settings-dialog remote-files-dialog" aria-label={t('远程文件')} onCancel={cancel} onClose={onClose}
    onMouseDown={event => backdropDown(press, event)} onMouseUp={event => backdropUp(press, event)} onClick={backdrop}
    onKeyDown={onKeyDown} {...focus} {...drop.handlers}>
    <div className="dialog-content">
      <div className="dialog-heading"><h2>{t('远程文件')}</h2>
        <button className="icon-button" type="button" aria-label={t('关闭')} title={t('关闭')} onClick={onClose}><X size={16} /></button></div>
      <div className="remote-files-place">
        <button className="icon-button" type="button" aria-label={t('上一级')} title={t('上一级')} disabled={!path}
          onClick={() => open(parentOf(path))}><ArrowUp size={16} /></button>
        <button className="icon-button" type="button" aria-label={t('刷新项目目录')} title={t('刷新项目目录')} disabled={loading}
          onClick={() => setRevision(value => value + 1)}><ArrowClockwise size={16} className={loading ? 'loading-spinner' : undefined} /></button>
        <Crumbs project={project} path={path} open={open} />
      </div>
      <Toolbar working={transfers.working} count={selected.length} pick={kind => void transfers.pick(path, kind)} copy={() => void transfers.copy(selected)}
        paste={() => void transfers.paste(path)} download={() => void transfers.download(selected)} />
      {transfers.pending && <ConflictBar pending={transfers.pending} path={path} resolve={(pending, mode) => void transfers.resolve(pending, mode)} dismiss={transfers.dismiss} />}
      <ul className={`remote-files-list${drop.dragging ? ' is-drop-target' : ''}`} role="listbox" aria-multiselectable="true" aria-label={t('远程文件列表')}
        tabIndex={0} aria-activedescendant={active < 0 ? undefined : rowId(active)} aria-busy={loading} onKeyDown={listKeys}>
        {entries.map((entry, index) => <Row key={entry.path} entry={entry} id={rowId(index)} selected={chosen.has(entry.path)}
          busy={transfers.downloading === entry.path} working={transfers.working} open={open} download={transfers.downloadFile} downloadFolder={item => void transfers.download([item.path])}
          choose={(item, event) => setSelection(selectRow(selection, order, item.path, event))} />)}
        {!error && listing && !listing.entries.length && <li className="remote-files-placeholder" role="presentation">{t('空文件夹')}</li>}
        {!error && !listing && <li className="remote-files-placeholder" role="presentation">{t('正在读取目录…')}</li>}
        {listing?.nextOffset != null && <li className="remote-files-placeholder" role="presentation"><button type="button" className="tree-load-more" disabled={loading} onClick={more}>
          {t('加载更多（{shown} / {total}）', { shown: listing.entries.length, total: listing.total })}</button></li>}
      </ul>
      {progress && <TransferProgress progress={progress} />}
      <p className={`remote-files-status${error || transfers.notice?.error ? ' is-error' : ''}`} role="status">{error || transfers.notice?.text}</p>
    </div>
  </dialog>;
}
