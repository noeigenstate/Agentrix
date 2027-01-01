import { Activity, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type Dispatch, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode,
  type RefObject, type SetStateAction, type UIEvent } from 'react';
import { flushSync } from 'react-dom';
import {
  ArrowsInLineVertical, ArrowClockwise, ArrowUpRight,
  CaretDown, CaretRight, CaretUpDown, ChatCircleText, Check, Folder, FolderOpen, GitBranch, ListChecks, Question, UsersThree, Warning,
  DotsThree, Eye, EyeSlash, LinkSimple, SpinnerGap, FilePlus, FolderPlus, Clipboard,
} from '@phosphor-icons/react';
import type { DirectoryListing, FileEntry, Project } from '../../shared/types';
import { fileIcon, folderIcon } from './file-icons';
import { isCache, isQuiet } from './entry-noise';
import { moveInMenu, useExplorerFileActions } from './ExplorerFileActions';
import { useTreeReveal } from './tree-reveal.ts';
import { addPage, foregroundPoll, listingKey } from './explorer-poll.ts';
import { GitBadge, GitPanel, type GitOpenMode } from '../git/GitPanel';
import { gitDecorations, gitMark, type GitDecoration } from '../git/git-status';
import { useGitStatus } from '../git/useGitStatus';
import { readyView } from '../../shared/ready-view';
import { t } from '../../shared/i18n';
import { askForTask, offerTasks } from '../../shared/message-jump.ts';
import { positionPanes } from '../../shared/position-panes.ts';
import type { ProjectState } from '../../shared/project-state.ts';
import { changeMode, offerWays } from './column-ways.ts';
import './column-head.css';

// Git titles come from git-status.ts in Chinese, joined with " · " (status · staged · rename); each part is translated.
const gitTitle = (title: string) => title.split(' · ').map(part => t(part)).join(' · ');

function FileIcon({ entry, open = false }: { entry: FileEntry; open?: boolean }) {
  if (entry.kind === 'directory') return folderIcon(open);
  if (entry.kind === 'link') return <LinkSimple className="file-icon" size={16} />;
  return fileIcon(entry.name);
}

function navigateTree(event: KeyboardEvent<HTMLButtonElement>, open: boolean, directory: boolean, toggle: () => void, setStop: (path: string) => void) {
  const tree = event.currentTarget.closest('[role="tree"]');
  const rows = [...(tree?.querySelectorAll<HTMLButtonElement>('[role="treeitem"]') || [])];
  const index = rows.indexOf(event.currentTarget);
  const level = Number(event.currentTarget.getAttribute('aria-level'));
  let target: HTMLButtonElement | undefined;
  if (event.key === 'ArrowDown') target = rows[index + 1];
  else if (event.key === 'ArrowUp') target = rows[index - 1];
  else if (event.key === 'Home') target = rows[0];
  else if (event.key === 'End') target = rows.at(-1);
  else if (event.key === 'ArrowRight') {
    if (directory && !open) toggle();
    else if (open && Number(rows[index + 1]?.getAttribute('aria-level')) > level) target = rows[index + 1];
  } else if (event.key === 'ArrowLeft') {
    if (directory && open) toggle();
    else target = rows.slice(0, index).reverse().find(row => Number(row.getAttribute('aria-level')) < level);
  } else return;
  event.preventDefault();
  event.stopPropagation();
  if (!target) return;
  // The row is drawn as the Tab stop before it takes the focus: away from the view it is not.
  const path = target.getAttribute('data-node-path')!;
  flushSync(() => setStop(path));
  target.focus();
}

// With the focus on the tree itself (a click beside its rows) these keys go to the row that is its Tab stop.
function enterTree(event: KeyboardEvent<HTMLDivElement>) {
  if (event.target !== event.currentTarget || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const stop = event.currentTarget.querySelector<HTMLButtonElement>('[role="treeitem"][tabindex="0"]');
  if (stop) { event.preventDefault(); stop.focus(); }
}

// The file actions stay a moment after the pointer has left the bar (files.css, --stay). A move over the tree that brings it nearer to them starts that
// moment again, so a pointer on its way from a tab finds them however slow it is; one that rests or turns away lets it run out.
export function keepTools(tools: HTMLElement | null, { clientX: x, clientY: y, movementX, movementY }: Pick<PointerEvent, 'clientX' | 'clientY' | 'movementX' | 'movementY'>) {
  const stay = (tools?.getAnimations() ?? []) as CSSTransition[];
  if (!tools || !stay.some(part => part.transitionProperty === 'pointer-events')) return;
  const box = tools.getBoundingClientRect();
  const right = Math.max(box.left - x, 0) + Math.min(box.right - x, 0), down = Math.max(box.top - y, 0) + Math.min(box.bottom - y, 0);
  if (right * movementX + down * movementY > 0) for (const part of stay) part.currentTime = 0;
}

// A row: its indent, a 12px chevron, a 16px icon and the name, 6px apart; a folder's guide runs down from the middle of its chevron.
const indent = (depth: number) => 8 + depth * 14, iconAt = (depth: number) => indent(depth) + 18, nameAt = (depth: number) => indent(depth) + 40;
const guide = (depth: number) => ({ '--tree-guide': `${indent(depth) + 6}px` }) as CSSProperties;

// Only SSH projects open it, so its code is a chunk of its own.
const RemoteFilesDialog = readyView(() => import('./RemoteFilesDialog'), module => module.RemoteFilesDialog, { place: 'overlay', close: dialog => dialog.onClose() });

// A file or folder being shown in the tree (tree-reveal.ts): found once its row is drawn and scrolled to. The folder
// holding it judges only a listing read since the request (revision), and loads more pages until it is listed, at
// most this many.
type Reveal = { path: string; found: boolean; revision: number };
const REVEAL_PAGES = 10;
const parentOf = (path: string) => path.split('/').slice(0, -1).join('/');

type NodeProps = {
  projectId: string; entry: FileEntry; depth: number; expanded: Set<string>;
  revision: number; enabled: boolean; selectedFile: string | null; hideNoise: boolean;
  onToggle: (path: string) => void; onSelect: (path: string) => void; onOpenLink: (path: string) => void;
  selected: Set<string>; choose: (entry: FileEntry, event: MouseEvent) => boolean; contextMenu: (entry: FileEntry, event: MouseEvent) => void;
  decorations: Map<string, GitDecoration>;
  reveal: Reveal | null; onRevealed: () => void;
  // A read found this open folder's listing changed since its last read.
  onListingChanged: () => void;
  // The tree is one Tab stop: the row last focused, or its first row (first) while there is none (null). The root tells whether it has rows (setFilled).
  tabStop: string | null; setTabStop: Dispatch<SetStateAction<string | null>>; first?: boolean; setFilled?: (filled: boolean) => void;
  // Its place among the rows of its folder and how many they are: a screen reader cannot count rows that are not drawn.
  place?: number; count?: number;
};

// What a folder holds, as last read; a read that fails keeps it, beside the error.
function useListing({ projectId, entry, revision, enabled, onListingChanged }: NodeProps, open: boolean, pages: number) {
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [error, setError] = useState(''), [loading, setLoading] = useState(false), [listedAt, setListedAt] = useState(-1);
  const requestRefresh = useRef<(() => void) | null>(null), requestMore = useRef<(() => void) | null>(null);
  const lastRevision = useRef(revision), currentRevision = useRef(revision);
  currentRevision.current = revision;
  const listed = useRef<string | null>(null), wanted = useRef(pages), askedPages = useRef(pages);
  wanted.current = pages;

  // A refresh (the poll, the refresh button, a reveal) or a folder opened again reads the pages shown from the start; loading more reads on from the
  // last page's end and adds to what is listed.
  useEffect(() => {
    if (!open || !enabled) return;
    let active = true, running = false, queued = false, fresh = true;
    let entries: FileEntry[] = [], offset: number | null = 0, read = 0;
    // This read is of the newest revision; a closed row may have been kept from an older one.
    lastRevision.current = currentRevision.current;
    const refresh = async () => {
      if (!active) return;
      if (running) { queued = true; return; }
      if (!fresh && (offset === null || read >= wanted.current)) return;
      running = true; setLoading(true);
      const asked = currentRevision.current;
      const restart = fresh;
      fresh = false;
      try {
        let next = restart ? [] : entries, at = restart ? 0 : offset, count = restart ? 0 : read;
        let result: DirectoryListing | null = null;
        while (count < wanted.current && at !== null) {
          const response = await window.agentrix.listDirectory(projectId, entry.path, at);
          if (!active) return;
          if (!response.ok) throw new Error(response.error);
          result = response.value;
          next = addPage(next, result.entries); count++;
          if (result.nextOffset !== null && result.nextOffset <= at) throw new Error(t('目录分页未前进，请刷新重试。'));
          at = result.nextOffset;
        }
        if (active && result) {
          entries = next; offset = at; read = count;
          const key = listingKey(next);
          if (listed.current !== null && listed.current !== key) onListingChanged();
          listed.current = key; setListing({ ...result, entries: next }); setListedAt(asked); setError('');
        }
      } catch (err) { fresh = true; if (active) setError(String(err instanceof Error ? err.message : err)); }
      finally {
        running = false;
        if (active) { setLoading(false); if (queued) { queued = false; void refresh(); } }
      }
    };
    requestRefresh.current = () => { fresh = true; void refresh(); };
    requestMore.current = () => { void refresh(); };
    void refresh();
    return () => { active = false; requestRefresh.current = null; requestMore.current = null; };
  }, [projectId, entry.path, open, enabled]);
  useEffect(() => { if (askedPages.current !== pages) { askedPages.current = pages; requestMore.current?.(); } }, [pages]);
  useEffect(() => { if (lastRevision.current !== revision) { lastRevision.current = revision; requestRefresh.current?.(); } }, [revision]);
  return { listing, error, loading, listedAt };
}

// What a row with nothing open below it draws. While all of it stays the same the row keeps its element, and React skips it: in a folder of a
// thousand files a poll, an arrow key or a click redraws the rows it changes and not every one.
function rowLook({ projectId, entry, depth, place, count, decorations, selected, selectedFile, reveal, tabStop, setTabStop, first,
  onToggle, onSelect, onOpenLink, choose, contextMenu, onRevealed }: NodeProps) {
  const decoration = decorations.get(entry.path);
  return [projectId, entry.name, entry.kind, depth, place, count, decoration?.code, decoration && gitTitle(decoration.title), selected.has(entry.path),
    !selected.size && selectedFile === entry.path, reveal?.path === entry.path && reveal, tabStop === entry.path || first && tabStop === null,
    setTabStop, onToggle, onSelect, onOpenLink, choose, contextMenu, onRevealed];
}
// The rows stand in blocks of this many, drawn or not together (useFarRows). A block may go undrawn (can-rest) unless a folder is open in it, whose height
// it does not know, or it holds the Tab stop or the row being shown. A row stays in its block for as long as it is listed, as
// one moved to another would lose the focus and what is open in it: a new row joins the block it comes in, and only rows after all others start new ones.
const BLOCK_ROWS = 20;
function useRows(rows: NodeProps[]) {
  const kept = useRef(new Map<string, { look: unknown[] | null; element: ReactNode; block: number }>());
  const next: typeof kept.current = new Map(), blocks = new Map<number, { rows: ReactNode[]; rests: boolean }>();
  const lastKept = rows.map(row => kept.current.has(row.entry.path)).lastIndexOf(true);
  let block = 0;
  rows.forEach((row, index) => {
    const { entry, expanded, tabStop, reveal } = row, last = kept.current.get(entry.path);
    const look = entry.kind === 'directory' && expanded.has(entry.path) ? null : rowLook(row);
    const same = look && last?.look && look.every((value, part) => Object.is(value, last.look![part]));
    if (last) block = Math.max(block, last.block);
    else if (index > lastKept && (blocks.get(block)?.rows.length ?? 0) >= BLOCK_ROWS) block++;
    const element = same ? last.element : <TreeNode key={entry.path} {...row} />, held = blocks.get(block) ?? { rows: [], rests: true };
    next.set(entry.path, { look, element, block });
    held.rows.push(element); held.rests &&= !!look && tabStop !== entry.path && !(row.first && tabStop === null) && reveal?.path !== entry.path;
    blocks.set(block, held);
  });
  kept.current = next;
  return [...blocks].map(([key, { rows, rests }]) =>
    <div key={key} className={`tree-block${rests ? ' can-rest' : ''}`} style={{ '--rows': rows.length } as CSSProperties}>{rows}</div>);
}

// Marks the blocks more than this many views away from the view, which then keep their height alone (files.css): at each scroll the browser walks every row it
// has laid out. Their rows stay in the page for the keys and a selection over them. The blocks' places are read only as the rows or the view change size, so
// a scroll reads no layout and draws a block at a time.
const FAR_VIEWS = 3;
function useFarRows(tree: RefObject<HTMLElement | null> | undefined) {
  useEffect(() => {
    const node = tree?.current;
    if (!node) return;
    let height = 0, places: { block: Element; top: number; bottom: number }[] = [];
    const mark = () => {
      const top = node.scrollTop - FAR_VIEWS * height, bottom = node.scrollTop + (FAR_VIEWS + 1) * height;
      for (const place of places) place.block.toggleAttribute('data-far', place.bottom < top || place.top > bottom);
    };
    const measure = () => {
      const view = node.getBoundingClientRect(), start = view.top - node.scrollTop;
      if (!view.height) return;
      height = view.height;
      places = Array.from(node.querySelectorAll('.tree-block'), block => {
        const { top, bottom } = block.getBoundingClientRect();
        return { block, top: top - start, bottom: bottom - start };
      });
      mark();
    };
    // The tree itself, and all its rows: a folder opened, closed or read again.
    const resize = new ResizeObserver(measure);
    resize.observe(node); if (node.firstElementChild) resize.observe(node.firstElementChild);
    node.addEventListener('scroll', mark);
    return () => { resize.disconnect(); node.removeEventListener('scroll', mark); };
  }, [tree]);
}

export function TreeNode(props: NodeProps) {
  const { entry, depth, expanded, selectedFile, hideNoise, onToggle, onSelect, onOpenLink, selected, choose, contextMenu, reveal } = props;
  const isDirectory = entry.kind === 'directory';
  const root = depth < 0;
  const open = isDirectory && (root || expanded.has(entry.path));
  const [pages, setPages] = useState(1);
  const { listing, error, loading, listedAt } = useListing(props, open, pages);
  const decoration = props.decorations.get(entry.path);
  const row = useRef<HTMLButtonElement>(null);
  const revealed = reveal?.path === entry.path;
  const seeking = !!reveal && !reveal.found && open && parentOf(reveal.path) === entry.path && !!listing && listedAt >= reveal.revision
    && !listing.entries.some(child => child.path === reveal.path);
  useEffect(() => { if (revealed && !reveal.found) { row.current?.scrollIntoView({ block: 'center' }); props.onRevealed(); } }, [revealed, reveal?.found]);
  useEffect(() => { if (seeking && !loading && listing!.nextOffset !== null && pages < REVEAL_PAGES) setPages(value => value + 1); }, [seeking, loading, listing, pages]);
  // A row that goes (deleted, hidden, its folder closed) leaves the stop to the first row, unless another row has taken it.
  const holdsStop = !root && props.tabStop === entry.path;
  useEffect(() => holdsStop ? () => props.setTabStop(stop => stop === entry.path ? null : stop) : undefined, [holdsStop]);
  // Hiding leaves out caches only: never one that holds a Git change or the open file, so nothing in use disappears.
  const holds = (child: FileEntry, path?: string | null) => path === child.path || !!path?.startsWith(`${child.path}/`);
  const hidden = (child: FileEntry) => hideNoise && isCache(child) && !props.decorations.has(child.path) && !holds(child, selectedFile) && !holds(child, reveal?.path);
  const shown = listing?.entries.filter(child => !hidden(child)) ?? [];
  const filled = shown.length > 0, rows = useRows(shown.map((child, index) => ({ ...props, entry: child, depth: depth + 1, first: root && index === 0, place: index + 1, count: shown.length })));
  useEffect(() => { if (root) props.setFilled?.(filled); }, [root, filled]);
  // Empty only once read to its last page with no row to show: nothing in it at all, or only the caches hidden.
  const empty = !error && listing && !shown.length && listing.nextOffset === null && (listing.entries.length ? t('缓存和临时文件已隐藏') : t('空文件夹'));
  const unseen = seeking && !loading && listing && (listing.nextOffset === null ? t('这个文件夹里没有 {name}。', { name: reveal.path.split('/').at(-1)! })
    : pages >= REVEAL_PAGES ? t('前 {count} 页里没有 {name}，可继续加载更多。', { count: REVEAL_PAGES, name: reveal.path.split('/').at(-1)! }) : '');

  return <div className="tree-node" data-directory-path={isDirectory ? entry.path : undefined}>
    {!root && <button ref={row} className={`tree-row ${selected.has(entry.path) || !selected.size && !isDirectory && selectedFile === entry.path ? 'file-selected' : ''} ${isQuiet(entry) ? 'is-quiet' : ''}${revealed && reveal.found ? ' is-revealed' : ''}`}
      role="treeitem" aria-expanded={isDirectory ? open : undefined} aria-selected={selected.has(entry.path)}
      aria-level={depth + 1} aria-posinset={props.place} aria-setsize={props.count}
      aria-label={entry.name} title={`${entry.path || entry.name}${decoration ? ` · ${gitTitle(decoration.title)}` : ''}`} data-node-path={entry.path} data-node-kind={entry.kind} data-git-tone={decoration ? gitMark(decoration.code).tone : undefined}
      style={{ paddingLeft: indent(depth) }} tabIndex={holdsStop || props.first && props.tabStop === null ? 0 : -1} onFocus={() => props.setTabStop(entry.path)}
      onClick={event => { if (choose(entry, event)) return; if (isDirectory) onToggle(entry.path); else if (entry.kind === 'link') onOpenLink(entry.path); else onSelect(entry.path); }}
      onContextMenu={event => contextMenu(entry, event)}
      onKeyDown={event => navigateTree(event, open, isDirectory, () => onToggle(entry.path), props.setTabStop)}>
      <span className="tree-chevron">{isDirectory && (open ? <CaretDown size={12} /> : <CaretRight size={12} />)}</span>
      <FileIcon entry={entry} open={open} />
      <span className="tree-name">{entry.name}</span>
      {decoration && (isDirectory ? <span className={`git-badge git-${gitMark(decoration.code).tone}`} aria-hidden="true" title={gitTitle(decoration.title)} /> : <GitBadge code={decoration.code} />)}
      {loading && !listing && <SpinnerGap size={12} className="loading-spinner" />}
    </button>}
    {open && <div role="group" className="tree-children" style={guide(depth)}>
      {error && <div className="tree-error" role="status" style={root ? undefined : { marginLeft: iconAt(depth + 1) }}>{error}</div>}
      {(!error || listing) && <>
        {rows}
        {empty && <div className="tree-placeholder" style={root ? undefined : { paddingLeft: nameAt(depth + 1) }}>{empty}</div>}
        {/* The project's first read is one quiet 28px row (a folder's own row turns instead); a read again keeps the tree as it is. */}
        {!listing && (root
          ? <div className="tree-placeholder tree-loading" role="status"><SpinnerGap size={12} className="loading-spinner" />{t('正在读取目录…')}</div>
          : !loading && <div className="tree-placeholder" style={{ paddingLeft: nameAt(depth + 1) }}>{t('正在读取目录…')}</div>)}
        {unseen && <div className="tree-placeholder" role="status" style={{ paddingLeft: nameAt(depth + 1) }}>{unseen}</div>}
        {listing?.nextOffset != null && <button className="tree-load-more" disabled={loading} onClick={() => setPages(p => p + 1)}
          style={{ marginLeft: iconAt(depth + 1) }}>{t('加载更多（{shown} / {total}）', { shown: listing.entries.length, total: listing.total })}</button>}
      </>}
    </div>}
  </div>;
}

// A project as the head of the column tells it: its name and the one state its card shows too (projectState).
export type ProjectLine = { id: string; name: string; state: ProjectState['kind'] };
// talk: to its conversation, which a file left open would cover; without it the project is as it was left.
type OpenProject = (id: string, talk: boolean) => void;
// A project at rest has no word.
const STATE_WORDS: Record<ProjectLine['state'], string> = { decide: '需要你回答', awaiting: '等你确认', stuck: '卡住了', resources: '等待系统资源', working: '正在处理',
  review: '等待你查看', error: '需要检查', complete: '本轮已完成', idle: '' };
const needsOwner = ({ state }: ProjectLine) => state === 'decide' || state === 'awaiting' || state === 'stuck';
const StateMark = ({ state, size }: { state: ProjectLine['state']; size: number }) => <span className={`column-mark is-${state}`} aria-hidden="true">
  {state === 'decide' || state === 'awaiting' ? <Question size={size} weight="fill" /> : state === 'stuck' ? <Warning size={size} weight="fill" /> : <i />}</span>;

// The project's name, and under it the list of every project while it is open. Another button may open the list too: the focus goes back to the one that did.
export function ProjectSwitcher({ id, name, projects, open, setOpen, onOpenProject }: {
  id: string; name: string; projects: readonly ProjectLine[]; open: boolean; setOpen: (open: boolean) => void; onOpenProject: OpenProject;
}) {
  const box = useRef<HTMLDivElement>(null), opener = useRef<HTMLElement | null>(null);
  const close = () => {
    setOpen(false);
    (opener.current?.isConnected ? opener.current : box.current?.querySelector<HTMLElement>('.column-name'))?.focus();
  };
  useEffect(() => {
    if (!open) return;
    opener.current = document.activeElement === document.body ? null : document.activeElement as HTMLElement | null;
    box.current?.querySelector<HTMLElement>('[role="menu"] [aria-checked="true"], [role="menu"] button')?.focus();
    const dismiss = (event: Event) => { if (!box.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);
  const keys = (event: KeyboardEvent<HTMLElement>) => {
    moveInMenu(event);
    // Tab goes on from the button.
    if (event.key === 'Tab') close();
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
  };
  return <div ref={box} className="column-switch">
    <h2><button type="button" className="column-name" aria-haspopup="menu" aria-expanded={open}
      onClick={() => open ? close() : setOpen(true)}><span>{name}</span><CaretUpDown size={16} /></button></h2>
    {open && <div className="dropdown column-projects" role="menu" tabIndex={-1} aria-label={t('项目列表')} onKeyDown={keys}>
      <p aria-hidden="true">{t('项目列表')}</p>
      {projects.map(project => <button key={project.id} type="button" role="menuitemradio" aria-checked={project.id === id} title={project.name}
        onClick={() => { close(); if (project.id !== id) onOpenProject(project.id, false); }}>
        {project.id === id ? <FolderOpen size={16} /> : <Folder size={16} />}
        <span><b>{project.name}</b>{STATE_WORDS[project.state] && <small><StateMark state={project.state} size={12} />{t(STATE_WORDS[project.state])}</small>}</span>
        {project.id === id && <Check size={16} />}</button>)}
    </div>}
  </div>;
}

// The other projects that need the owner, this many of them; the rest are in the list.
const WAITS = 3;
export function WaitingProjects({ id, projects, onMore, onOpenProject }: { id: string; projects: readonly ProjectLine[]; onMore: () => void; onOpenProject: OpenProject }) {
  const waits = projects.filter(project => project.id !== id && needsOwner(project));
  return waits.length > 0 && <div className="column-waits">
    {waits.slice(0, WAITS).map(project => <button key={project.id} type="button" className="column-row" title={t('进入 {name}', { name: project.name })}
      onClick={() => onOpenProject(project.id, true)}>
      <StateMark state={project.state} size={16} /><span>{project.name}</span><small className={`is-${project.state}`}>{t(STATE_WORDS[project.state])}</small><ArrowUpRight size={16} /></button>)}
    {waits.length > WAITS && <button type="button" className="column-row column-more" aria-haspopup="menu" onClick={onMore}>
      <span>{t('还有 {count} 个项目', { count: waits.length - WAITS })}</span></button>}
  </div>;
}

// The three contents of the bar; a project opens on Agent and keeps the last one chosen (kept-place.ts).
type Tab = 'agent' | 'files' | 'git';

// Where each list of the sidebar was left, noted as it scrolls and put back once as it shows again, by its tab or with its project. A list not shown has
// no height and tells no place. Answers the sidebar's scroll listener.
function useScrollPlaces(tab: Tab) {
  const places = useRef(new Map<HTMLElement, number>());
  useLayoutEffect(() => {
    for (const [list, top] of places.current) {
      if (!list.isConnected) places.current.delete(list);
      else if (list.clientHeight && list.scrollTop !== top) list.scrollTop = top;
    }
  }, [tab]);
  return ({ target }: UIEvent) => { const list = target as HTMLElement; if (list.clientHeight) places.current.set(list, list.scrollTop); };
}

const NO_PROJECTS: readonly ProjectLine[] = [], nowhere = () => {};
export function ProjectExplorer({ project, projects = NO_PROJECTS, onOpenProject = nowhere, talk, foot,
  agentPanel, agentRunning, hideNoise, expandedPaths, selectedFile, changeRevision, onHideNoiseChange, onExpandedChange, onSelectFile, onOpenChange, onFilesRemoved, onPathRenamed }: {
  project: Project;
  projects?: readonly ProjectLine[]; onOpenProject?: OpenProject;
  // With two positions: whether the Researcher's conversation is on screen, and the way to it; and what stands under every tab.
  talk?: { shown: boolean; open: () => void } | null; foot?: ReactNode;
  // The Agent tab's content (the models every terminal of the project called) arrives as a ready node, with how many of those calls are running; this module knows nothing of the agents behind it.
  // With two positions it is the tab 任务, counted by what needs the owner.
  agentPanel: ReactNode; agentRunning: number;
  hideNoise: boolean; expandedPaths: string[]; selectedFile: string | null;
  // Counts up when the changes view kept or reverted a hunk, so the status and tree are read again at once.
  changeRevision: number;
  onHideNoiseChange: (hide: boolean) => void; onExpandedChange: (paths: string[]) => void; onSelectFile: (path: string) => void; onOpenChange: (path: string, mode: GitOpenMode) => void;
  onFilesRemoved: (paths: string[]) => void; onPathRenamed: (oldPath: string, newPath: string) => void;
}) {
  const [revision, setRevision] = useState(0);
  const [listOpen, setListOpen] = useState(false), [moreOpen, setMoreOpen] = useState(false), more = useRef<HTMLDivElement>(null), tools = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<Tab>('agent'), [gitOpened, setGitOpened] = useState(false), [gitRevision, setGitRevision] = useState(0);
  const noteScroll = useScrollPlaces(tab), agentShown = useRef(agentPanel);
  // Behind another tab the first one keeps its folds, and what it last showed: main's news draws nothing there.
  if (tab === 'agent') agentShown.current = agentPanel;
  const [reveal, setReveal] = useState<Reveal | null>(null);
  const [tabStop, setTabStop] = useState<string | null>(null), [filled, setFilled] = useState(false);
  const git = useGitStatus(project.id, true, revision);
  const decorations = useMemo(() => gitDecorations(git.status), [git.status]);
  const remote = project.kind === 'ssh';
  const location = remote ? `${project.ssh?.host}:${project.path}` : project.path;
  // The title's folder button: a local project opens in the system file manager, an SSH one in the remote files dialog.
  const [remoteOpen, setRemoteOpen] = useState(false), [folderError, setFolderError] = useState('');
  const folderLabel = remote ? t('浏览并下载远程文件') : t('在文件管理器中打开项目目录');
  const openFolder = async () => {
    setFolderError('');
    if (remote) { setRemoteOpen(true); return; }
    try { const response = await window.agentrix.revealProject(project.id); if (!response.ok) setFolderError(response.error); }
    catch (err) { setFolderError(String(err instanceof Error ? err.message : err)); }
  };
  const expanded = new Set(expandedPaths);
  // The folders open as last asked: requests in one tick (two links shown at once, a paste beside a reveal) each add to the one
  // before, not to the props of the last render.
  const opened = useRef(expandedPaths); opened.current = expandedPaths;
  const expand = (paths: string[]) => { opened.current = [...new Set([...opened.current, ...paths])]; onExpandedChange(opened.current); };
  // Read again while the window is in front, more slowly while the Git status and the open folders' listings stay the same; a change in either, or the
  // owner's own, brings the pace back.
  const poll = useRef<ReturnType<typeof foregroundPoll> | null>(null), seen = useMemo(() => JSON.stringify(git.status), [git.status]);
  const active = () => poll.current?.restart();
  useEffect(() => {
    const running = foregroundPoll(() => setRevision(value => value + 1));
    poll.current = running;
    return () => { running.dispose(); poll.current = null; };
  }, [project.id]);
  useEffect(() => { active(); }, [seen]);
  // The owner's own change, or the refresh button, is read at once: a poll waits its turn where reading the Git status is slow.
  const reread = () => { active(); setRevision(value => value + 1); git.refresh(); };
  const files = useExplorerFileActions(project, directory => {
    reread();
    if (directory !== undefined) expand([directory]);
  }, onSelectFile, onFilesRemoved, (from, to) => {
    onPathRenamed(from, to);
    // An open folder stays open under its new name, and so do the folders open in it.
    opened.current = opened.current.map(path => path === from || path.startsWith(`${from}/`) ? to + path.slice(from.length) : path);
    onExpandedChange(opened.current);
  }, path => showPath(path, true));
  useFarRows(files.tree);
  useEffect(() => { if (changeRevision) { reread(); setGitRevision(value => value + 1); } }, [changeRevision]);
  // Back to the menu's button, for the keyboard only: after a pointer's click the focus there would keep the actions shown.
  const closeMore = () => { setMoreOpen(false); more.current?.querySelector<HTMLButtonElement>('[aria-haspopup]')?.focus(); };
  useEffect(() => {
    if (!moreOpen) return;
    more.current?.querySelector<HTMLButtonElement>('[role="menu"] button')?.focus();
    const dismiss = (event: Event) => { if (!more.current?.contains(event.target as Node)) setMoreOpen(false); };
    // Tab goes on from the menu's button.
    const keys = (event: globalThis.KeyboardEvent) => { if (event.key === 'Escape' || event.key === 'Tab') closeMore(); };
    document.addEventListener('pointerdown', dismiss); document.addEventListener('keydown', keys);
    return () => { document.removeEventListener('pointerdown', dismiss); document.removeEventListener('keydown', keys); };
  }, [moreOpen]);
  // A path shown from elsewhere (a link in a reply) or by a link's own row: the Files tab, its folders opened and read again; the row is lit
  // for a moment once found, and a path not found clears after a while. A folder a link names is opened too; no file is opened and nothing is selected.
  const showPath = (path: string, open: boolean) => {
    const parts = path.split('/').filter(Boolean);
    expand(['', ...parts.slice(0, open ? parts.length : -1).map((_, index) => parts.slice(0, index + 1).join('/'))]);
    setTab('files');
    // A listing read from this revision on judges the request; the read it starts may come later still.
    setRevision(value => value + 1); setReveal({ path: parts.join('/'), found: false, revision: revision + 1 });
  };
  useTreeReveal(project.id, showPath);
  useEffect(() => {
    if (!reveal) return;
    const timer = setTimeout(() => setReveal(null), reveal.found ? 2600 : 10_000);
    return () => clearTimeout(timer);
  }, [reveal]);
  const toggle = (folder: string) => { const next = new Set(expanded); if (next.has(folder)) next.delete(folder); else next.add(folder); onExpandedChange([...next]); };

  // The rows keep these for as long as the project is open; each calls the newest of its kind.
  const latest = useRef({ toggle, onSelectFile, files }); latest.current = { toggle, onSelectFile, files };
  const rowActions = useMemo(() => ({
    onToggle: (path: string) => latest.current.toggle(path), onSelect: (path: string) => latest.current.onSelectFile(path),
    onOpenLink: (path: string) => void latest.current.files.openLink(path),
    choose: (entry: FileEntry, event: MouseEvent) => latest.current.files.choose(entry, event),
    contextMenu: (entry: FileEntry, event: MouseEvent) => latest.current.files.contextMenu(entry, event),
    onRevealed: () => setReveal(value => value && { ...value, found: true }),
  }), []);

  // Back on Git the history is read again behind the one already shown.
  const openTab = (next: Tab) => {
    window.agentrix.fileTreeFocus(project.id, false); setTab(next);
    if (next !== 'git' || tab === 'git') return;
    if (gitOpened) setGitRevision(value => value + 1); else setGitOpened(true);
  };
  const filesOpen = tab === 'files', gitOpen = tab === 'git', work = positionPanes(project) ? t('任务') : null;
  // A letter's line in the conversation leads back to its task from any tab: the first one is shown, and its column lights the task.
  const tasks = work ? (project.work?.tasks ?? []).flatMap(({ no }) => no ?? []).join() : '';
  useEffect(() => tasks ? offerTasks(project.id, tasks.split(',').map(Number), no => { openTab('agent'); askForTask(project.id, no); }) : undefined, [project.id, tasks]);
  const changes = git.status?.total || 0;
  const openChange = (path: string, mode: GitOpenMode) => mode === 'file' ? onSelectFile(path) : onOpenChange(path, mode);
  // The button that asked goes with its tab: the focus goes on at the tab shown.
  const gitTab = useRef<HTMLButtonElement>(null);
  const ways = useRef({ change: nowhere as (path: string) => void, git: nowhere });
  ways.current = { change: path => openChange(path, changeMode(git.status, path)), git: () => { openTab('git'); gitTab.current?.focus(); } };
  useEffect(() => offerWays(project.id, { change: path => ways.current.change(path), git: () => ways.current.git() }), [project.id]);
  // The title is the sidebar's first line: there is no way back from here (the title bar's 总览 is) and no collapsed state.
  return <aside className="focus-sidebar" aria-label={t('项目侧边栏')} onScrollCapture={noteScroll}>
    <div className="explorer-content">
      <header className="explorer-title" title={`${project.name}\n${location}`}>
        <ProjectSwitcher id={project.id} name={project.name} projects={projects} open={listOpen} setOpen={setListOpen} onOpenProject={onOpenProject} />
        <button className="icon-button explorer-folder" aria-label={folderLabel} title={folderLabel} onClick={openFolder}><FolderOpen size={16} /></button>
      </header>
      {folderError && <div className="tree-error" role="alert">{folderError}</div>}
      <WaitingProjects id={project.id} projects={projects} onMore={() => setListOpen(true)} onOpenProject={onOpenProject} />
      {talk && <button type="button" className="column-row column-talk" aria-current={talk.shown || undefined} onClick={talk.open}>
        <ChatCircleText size={16} /><span>{t('对话')}</span><small>{t('研究员')}</small></button>}
      <div className="explorer-bar">
        <div className="explorer-tabs" role="group" aria-label={t('侧边栏内容')}>
          <button aria-label={work ?? 'Agent'} title={work ? t('工程经理和它的任务') : t('调用的模型')} aria-pressed={tab === 'agent'} onClick={() => openTab('agent')}>
            <span>{work ? <ListChecks size={16} /> : <UsersThree size={16} />}{work ?? 'Agent'}</span>{agentRunning > 0 && <span className="explorer-tab-count"
            title={work ? t('{count} 个任务需要你', { count: agentRunning }) : t('{count} 个运行中', { count: agentRunning })}>{agentRunning > 999 ? '999+' : agentRunning}</span>}</button>
          <button aria-label={t('资源管理器')} aria-pressed={filesOpen} onClick={() => openTab('files')}><span><Folder size={16} />{t('文件')}</span></button>
          <button ref={gitTab} aria-label={t('Git 历史')} title={t('Git 历史与未提交更改')} aria-pressed={gitOpen} onClick={() => openTab('git')}>
            <span><GitBranch size={16} />Git</span>{!!changes && <span className="explorer-tab-count">{changes > 999 ? '999+' : changes}</span>}</button>
        </div>
        {filesOpen && <div ref={tools} className="explorer-tools" onPointerDown={() => window.agentrix.fileTreeFocus(project.id, false)}>
          <button className="icon-button" aria-label={t('新建文件')} title={t('新建文件')} onClick={() => files.openCreate('file')}><FilePlus size={16} /></button>
          <button className="icon-button" aria-label={t('刷新项目目录')} title={t('刷新项目目录')} onClick={reread}><ArrowClockwise size={16} /></button>
          <div className="explorer-more" ref={more}>
            <button className="icon-button" aria-label={t('更多文件操作')} title={t('更多文件操作')} aria-haspopup="menu" aria-expanded={moreOpen} onClick={() => setMoreOpen(open => !open)}><DotsThree size={20} weight="bold" /></button>
            {moreOpen && <div className="dropdown explorer-more-menu" role="menu" aria-label={t('更多文件操作')} onKeyDown={moveInMenu}
              onClick={event => { if (event.detail) setMoreOpen(false); else closeMore(); }}>
              <button role="menuitem" onClick={() => files.openCreate('directory')}><FolderPlus size={16} />{t('新建文件夹')}</button>
              <button role="menuitem" onClick={files.pasteHere}><Clipboard size={16} />{t('粘贴文件')}</button>
              <button role="menuitem" onClick={() => onExpandedChange([''])}><ArrowsInLineVertical size={16} />{t('折叠所有文件夹')}</button>
              <button role="menuitemcheckbox" aria-checked={hideNoise} onClick={() => onHideNoiseChange(!hideNoise)}>{hideNoise ? <EyeSlash size={16} /> : <Eye size={16} />}{t('隐藏缓存和临时文件')}</button>
            </div>}
          </div>
        </div>}
      </div>
      <div ref={files.tree} className="file-tree" hidden={!filesOpen} role="tree" tabIndex={filled ? -1 : 0} onKeyDown={enterTree}
        aria-multiselectable="true" aria-label={t('{name} 的文件目录', { name: project.name })}
        onKeyDownCapture={files.onKeyDown} onClick={files.onBackgroundClick} onContextMenu={files.onBackgroundContextMenu}
        onPointerMove={event => keepTools(tools.current, event)}
        onFocusCapture={() => window.agentrix.fileTreeFocus(project.id, true)} onBlurCapture={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) window.agentrix.fileTreeFocus(project.id, false); }}>
        <TreeNode projectId={project.id} entry={{ name: project.name, path: '', kind: 'directory' }} depth={-1}
          expanded={expanded} revision={revision} enabled={filesOpen} selectedFile={selectedFile} hideNoise={hideNoise}
          selected={files.selected} decorations={decorations} tabStop={tabStop} setTabStop={setTabStop} setFilled={setFilled} reveal={reveal} onListingChanged={active} {...rowActions} />
      </div>
      <Activity mode={tab === 'agent' ? 'visible' : 'hidden'}><div className="explorer-agent">{agentShown.current}</div></Activity>
      {gitOpened && <GitPanel projectId={project.id} hidden={!gitOpen} status={git.status} error={git.error} loading={git.loading} revision={gitRevision}
        onRefresh={() => { git.refresh(); setGitRevision(value => value + 1); }}
        onOpen={openChange} />}
      {filesOpen && files.status}
      {foot && <div className="explorer-foot">{foot}</div>}
    </div>
    {files.overlays}
    {remoteOpen && <RemoteFilesDialog key={project.id} project={project} onClose={() => setRemoteOpen(false)}
      onChanged={reread} />}
  </aside>;
}
