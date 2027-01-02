import { commandShortcut } from '../../shared/platform';
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import { Copy, Clipboard, FilePlus, FolderOpen, FolderPlus, PencilSimple, Trash, X, SpinnerGap } from '@phosphor-icons/react';
import type { FileEntry, FileProgress, Project, Result } from '../../shared/types';
import { t } from '../../shared/i18n';
import { showModalHeld } from '../../shared/held-turns.ts';
import { changeFile } from './file-change.ts';
import { closeDeleted, followRename, placesBeside } from './list-focus.ts';

type Edit = { kind: 'file' | 'directory' | 'rename'; directory: string; entry?: FileEntry };
const parentOf = (value: string) => value.includes('/') ? value.slice(0, value.lastIndexOf('/')) : '';

const MENU_EDGE = 8;
// The arrows, Home and End move between the items of the menu the key was pressed in.
export function moveInMenu(event: KeyboardEvent<HTMLElement>) {
  const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')], at = items.indexOf(document.activeElement as HTMLButtonElement);
  const target = ({ ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 } as Record<string, number>)[event.key];
  if (target === undefined || !items.length) return;
  event.preventDefault(); event.stopPropagation();
  items[(target + items.length) % items.length].focus();
}

export function EditDialog({ edit, save, close, failedLater }: { edit: Edit; save: (name: string) => Promise<void>; close: () => void; failedLater: (text: string) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null), live = useRef(true);
  const [name, setName] = useState(edit.entry?.name || '');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  useEffect(() => {
    live.current = true;
    const release = showModalHeld(dialog.current);
    input.current?.select();
    return () => { live.current = false; release?.(); };
  }, []);
  const title = edit.kind === 'rename' ? t('重命名') : edit.kind === 'directory' ? t('新建文件夹') : t('新建文件');
  // While the name is being written the dialog stays: Esc, × and 取消 would leave the answer (its error) nowhere to show.
  // The browser closes a dialog all the same at a second Esc; onClose tells of it, or the next one would never open.
  // An answer that comes after that closes no later dialog, and its error goes to the line under the tree.
  const cancel = (event: SyntheticEvent) => { if (busy) event.preventDefault(); else close(); };
  return <dialog ref={dialog} className="settings-dialog file-edit-dialog" onCancel={cancel} onClose={close}><form className="dialog-content" onSubmit={async event => {
    event.preventDefault(); setBusy(true); setError('');
    try { await save(name); if (live.current) close(); }
    catch (error) { (live.current ? setError : failedLater)(String((error as Error).message || error)); }
    finally { setBusy(false); }
  }}><div className="dialog-heading"><h2>{title}</h2><button className="icon-button" type="button" aria-label={t('关闭文件操作')} disabled={busy} onClick={close}><X size={16} /></button></div>
    <label className="file-name-label">{t('名称')}<input ref={input} autoFocus value={name} onChange={event => setName(event.target.value)} required aria-label={t('文件或文件夹名称')} autoComplete="off" /></label>
    <p className="project-add-note" title={edit.directory || '/'}>{t('位置：{place}', { place: edit.directory || t('项目根目录') })}</p>{error && <p className="form-error" role="alert">{error}</p>}
    <div className="dialog-footer"><button type="button" className="button" disabled={busy} onClick={close}>{t('取消')}</button>
      <button className="button primary" disabled={busy}>{busy ? t('处理中…') : edit.kind === 'rename' ? t('保存') : t('创建')}</button></div>
  </form></dialog>;
}

export function useExplorerFileActions(project: Project, changed: (directory?: string) => void, select: (path: string) => void,
  removed: (paths: string[]) => void, renamed: (oldPath: string, newPath: string) => void, showFolder: (path: string) => void,
  setTabStop: (path: string) => void) {
  const tree = useRef<HTMLDivElement>(null), menuElement = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const anchor = useRef<string>('');
  const [menu, setMenu] = useState<{ x: number; y: number; entry: FileEntry; targets: string[] } | null>(null);
  const [edit, setEdit] = useState<Edit | null>(null);
  // A row just renamed, and where the focus goes as it leaves the list: looked for once the dialog is gone, which gives the old row the focus back.
  const leaving = useRef<{ from: string; places: string[] } | null>(null);
  useEffect(() => {
    const row = leaving.current;
    if (edit || !row) return;
    leaving.current = null;
    return tree.current ? followRename(tree.current, row.from, row.places, setTabStop) : undefined;
  }, [edit]);
  const [message, setMessage] = useState('');
  const [progress, setProgress] = useState<FileProgress>(null);
  useEffect(() => {
    let live = true, pushed = false;
    const off = window.agentrix.onFileProgress(value => { pushed = true; setProgress(value); });
    const failed = (error: unknown) => { if (live && !pushed) setMessage(error instanceof Error ? error.message : String(error)); };
    void window.agentrix.getFileProgress().then(result => {
      if (!result.ok) { failed(result.error); return; }
      if (live && !pushed) setProgress(result.value);
    }, failed);
    return () => { live = false; off(); window.agentrix.fileTreeFocus(project.id, false); };
  }, [project.id]);
  useEffect(() => {
    if (!menu) return;
    // The menu goes with the focus in it, which tells no blur: main hears here that the file keys are no longer the tree's.
    const dismiss = (event: PointerEvent) => { if (!menuElement.current?.contains(event.target as Node)) { setMenu(null); window.agentrix.fileTreeFocus(project.id, false); } };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' && event.key !== 'Tab') return;
      event.preventDefault(); event.stopPropagation(); closeMenu();
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', escape, true);
    return () => { document.removeEventListener('pointerdown', dismiss); document.removeEventListener('keydown', escape, true); };
  }, [menu]);
  // Held inside the window at its measured layout size, which the opening animation does not scale, with its first usable item focused.
  useLayoutEffect(() => {
    const box = menuElement.current;
    if (!menu || !box) return;
    box.style.left = `${Math.max(MENU_EDGE, Math.min(menu.x, window.innerWidth - box.offsetWidth - MENU_EDGE))}px`;
    box.style.top = `${Math.max(MENU_EDGE, Math.min(menu.y, window.innerHeight - box.offsetHeight - MENU_EDGE))}px`;
    box.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
  }, [menu]);
  useEffect(() => { if (!message) return; const timer = setTimeout(() => setMessage(''), 5000); return () => clearTimeout(timer); }, [message]);
  const unwrap = async <T,>(promise: Promise<Result<T>>) => { const result = await promise; if (!result.ok) throw new Error(result.error); return result.value; };
  const run = async (operation: () => Promise<void>, refresh = true) => {
    closeMenu(); setMessage('');
    try { await operation(); }
    catch (error) { setMessage(String((error as Error).message || error)); }
    finally { if (refresh) changed(); }
  };
  const rows = () => [...(tree.current?.querySelectorAll<HTMLElement>('[data-node-path]') || [])];
  // Closes the menu and gives the focus back to the row it was opened on.
  const closeMenu = () => {
    if (!menu) return;
    setMenu(null);
    (rows().find(row => row.dataset.nodePath === menu.entry.path) ?? tree.current)?.focus({ preventScroll: true });
  };
  const entryFor = (path: string): FileEntry => {
    const row = rows().find(row => row.dataset.nodePath === path);
    return { path, name: row?.getAttribute('aria-label') || path.split('/').at(-1) || project.name, kind: (row?.dataset.nodeKind || 'file') as FileEntry['kind'] };
  };
  const focused = () => {
    const row = document.activeElement?.closest<HTMLElement>('[data-node-path]');
    return entryFor(row && tree.current?.contains(row) ? row.dataset.nodePath! : selected[0] || '');
  };
  const folder = (entry: FileEntry) => entry.kind === 'directory' || !entry.path ? entry.path : parentOf(entry.path);
  // Only what the tree shows as selected: a path without a row (the project's own folder, a file in a folder closed since or deleted elsewhere) is left out.
  const targets = (entry: FileEntry) => {
    if (!selected.includes(entry.path)) return [entry.path];
    const shown = new Set(rows().map(row => row.dataset.nodePath));
    return selected.filter(path => path === entry.path || shown.has(path));
  };
  const copy = (paths: string[]) => run(async () => { const result = await unwrap(window.agentrix.copyEntries(project.id, paths)); if (!result.superseded) setMessage(t('已复制 {count} 项，可粘贴到其他位置', { count: result.count })); });
  const copyPaths = (paths: string[], format: 'absolute' | 'relative') => run(async () => {
    const result = await unwrap(window.agentrix.copyPaths(project.id, paths, format));
    if (!result.superseded) setMessage(format === 'absolute' ? t('已复制绝对路径') : t('已复制相对路径'));
  }, false);
  // In the file manager of this computer (a local project's only): the item selected in its folder.
  const reveal = (path: string) => run(async () => { await unwrap(window.agentrix.revealEntry(project.id, path)); }, false);
  const paste = (directory: string) => run(async () => {
    const result = await unwrap(window.agentrix.pasteEntries(project.id, directory));
    setSelected(result.pasted); anchor.current = result.pasted[0] || directory;
    changed(directory); setMessage(t('已粘贴 {count} 项到{place}', { count: result.pasted.length, place: directory || t('项目根目录') }));
  });
  const touching = (paths: string[]) => ({ projectId: project.id, paths, local: project.kind !== 'ssh' });
  const remove = (paths: string[]) => run(async () => {
    const places = placesBeside(tree.current, paths);
    const { deleted } = await changeFile(touching(paths), () => unwrap(window.agentrix.deleteEntries(project.id, paths)), result => !!result.deleted.length);
    closeDeleted(tree, deleted, places, setTabStop, () => { removed(deleted); setSelected([]); });
  });
  // A link's row opens what it names, as the popup does: a folder in its own place in the tree. Main refuses one that leaves the project.
  const linkAsked = useRef(0);
  const openLink = (path: string) => run(async () => {
    const asked = ++linkAsked.current, link = await unwrap(window.agentrix.openLink(project.id, `./${path}`));
    if (asked !== linkAsked.current) return;
    if (link.kind === 'directory') showFolder(link.path); else if (link.kind === 'file') select(path);
  }, false);
  const choose = (entry: FileEntry, event: MouseEvent) => {
    linkAsked.current++;
    if (event.shiftKey) {
      const paths = rows().map(row => row.dataset.nodePath!); const from = paths.indexOf(anchor.current), to = paths.indexOf(entry.path);
      setSelected(from < 0 || to < 0 ? [entry.path] : paths.slice(Math.min(from, to), Math.max(from, to) + 1)); return true;
    }
    if (event.ctrlKey || event.metaKey) { setSelected(values => values.includes(entry.path) ? values.filter(path => path !== entry.path) : [...values, entry.path]); anchor.current = entry.path; return true; }
    setSelected([entry.path]); anchor.current = entry.path; return false;
  };
  const contextMenu = (entry: FileEntry, event: MouseEvent) => {
    event.preventDefault(); event.stopPropagation();
    const paths = targets(entry); if (!selected.includes(entry.path)) setSelected(paths);
    window.agentrix.fileTreeFocus(project.id, true);
    setMenu({ x: event.clientX, y: event.clientY, entry, targets: paths });
  };
  const backgroundEntry = (event: MouseEvent) => entryFor((event.target as Element).closest<HTMLElement>('[data-directory-path]')?.dataset.directoryPath || '');
  const onBackgroundClick = (event: MouseEvent) => {
    if ((event.target as Element).closest('button')) return;
    const entry = backgroundEntry(event);
    setSelected([entry.path]); anchor.current = entry.path; tree.current?.focus();
  };
  const onBackgroundContextMenu = (event: MouseEvent) => { contextMenu(backgroundEntry(event), event); tree.current?.focus(); };
  const onKeyDown = (event: KeyboardEvent) => {
    const entry = menu?.entry || focused(); const control = event.ctrlKey || event.metaKey;
    // Words selected elsewhere stay selected after a click in the tree, whose own cannot be: here the keys copy files, never those words.
    if (control && event.shiftKey && event.key.toLowerCase() === 'c') { event.preventDefault(); event.stopPropagation(); void copyPaths(targets(entry), 'absolute'); }
    else if (control && (event.key.toLowerCase() === 'c' || event.key === 'Insert')) { event.preventDefault(); event.stopPropagation(); void copy(targets(entry)); }
    else if ((control && event.key.toLowerCase() === 'v') || (event.shiftKey && event.key === 'Insert')) { event.preventDefault(); event.stopPropagation(); void paste(folder(entry)); }
    else if (control && event.key.toLowerCase() === 'a') { event.preventDefault(); event.stopPropagation(); setSelected(rows().map(row => row.dataset.nodePath!).filter(Boolean)); }
    else if (event.key === 'Delete' && entry.path) { event.preventDefault(); event.stopPropagation(); void remove(targets(entry)); }
    else if (event.key === 'F2' && entry.path) { event.preventDefault(); event.stopPropagation(); closeMenu(); setEdit({ kind: 'rename', directory: parentOf(entry.path), entry }); }
    else if (event.key === 'Escape') setMenu(null);
  };
  const openCreate = (kind: 'file' | 'directory', entry = focused()) => { closeMenu(); setEdit({ kind, directory: folder(entry) }); };
  const save = async (name: string) => {
    if (!edit) return;
    const result = await (edit.kind === 'rename'
      ? changeFile(touching([edit.entry!.path]), () => unwrap(window.agentrix.renameEntry(project.id, edit.entry!.path, name)))
      : unwrap(window.agentrix.createEntry(project.id, edit.directory, name, edit.kind)));
    if (edit.kind === 'rename') {
      const from = edit.entry!.path;
      if (result.path !== from) leaving.current = { from, places: [result.path, ...placesBeside(tree.current, [from])] };
      renamed(from, result.path);
    }
    setSelected([result.path]); anchor.current = result.path;
    if (edit.kind === 'file') select(result.path);
    changed(edit.directory);
  };
  const overlays = <>{menu && createPortal(<div ref={menuElement} className="dropdown explorer-context-menu" role="menu" aria-label={t('文件操作')} style={{ left: menu.x, top: menu.y }}
    onKeyDown={event => { moveInMenu(event); if (!event.defaultPrevented) onKeyDown(event); }} onFocus={() => window.agentrix.fileTreeFocus(project.id, true)}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) window.agentrix.fileTreeFocus(project.id, false); }}>
    {project.kind !== 'ssh' && <><button role="menuitem" onClick={() => void reveal(menu.entry.path)}><FolderOpen size={16} />{t('打开文件位置')}</button>
      <div className="menu-divider" role="separator" /></>}
    <button role="menuitem" onClick={() => void copy(menu.targets)}><Copy size={16} />{t('复制')}<span>{commandShortcut('C')}</span></button>
    <button role="menuitem" onClick={() => void copyPaths(menu.targets, 'absolute')}><Copy size={16} />{t('复制绝对路径')}<span>{commandShortcut('Shift+C')}</span></button>
    <button role="menuitem" onClick={() => void copyPaths(menu.targets, 'relative')}><Copy size={16} />{t('复制相对路径')}</button>
    <button role="menuitem" onClick={() => void paste(folder(menu.entry))}><Clipboard size={16} />{t('粘贴')}<span>{commandShortcut('V')}</span></button>
    <div className="menu-divider" role="separator" />
    <button role="menuitem" onClick={() => openCreate('file', menu.entry)}><FilePlus size={16} />{t('新建文件')}</button>
    <button role="menuitem" onClick={() => openCreate('directory', menu.entry)}><FolderPlus size={16} />{t('新建文件夹')}</button>
    <button role="menuitem" disabled={!menu.entry.path || menu.targets.length !== 1}
      onClick={() => { setEdit({ kind: 'rename', directory: parentOf(menu.entry.path), entry: menu.entry }); closeMenu(); }}><PencilSimple size={16} />{t('重命名')}<span>F2</span></button>
    <div className="menu-divider" role="separator" />
    <button role="menuitem" className="danger-text" disabled={menu.targets.includes('')} onClick={() => void remove(menu.targets)}><Trash size={16} />{t('删除')}<span>Delete</span></button>
  </div>, document.body)}{edit && <EditDialog edit={edit} save={save} close={() => setEdit(null)} failedLater={setMessage} />}</>;
  const status = progress?.projectId === project.id ? <div className="explorer-file-status" role="status"><SpinnerGap className="loading-spinner" size={12} /><span>{t(progress.text)}</span><button className="icon-button" aria-label={t('取消文件操作')} onClick={() => void window.agentrix.cancelFileOperation()}><X size={12} /></button></div>
    : message ? <div className="explorer-file-status" role="status">{message}</div> : null;
  return { tree, selected: new Set(selected), choose, openLink, contextMenu, onKeyDown, openCreate, onBackgroundClick, onBackgroundContextMenu,
    pasteHere: () => void paste(folder(focused())), overlays, status };
}
