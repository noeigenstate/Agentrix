import { commandShortcut, isWindows } from '../../shared/platform';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import {
  ArrowClockwise, CaretLeft, CaretRight, Check, Copy, FileText, FilmStrip, Globe, Image as ImageIcon, MagnifyingGlassMinus, MagnifyingGlassPlus,
  PencilSimple, SpinnerGap, ChatsCircle, X,
} from '@phosphor-icons/react';
import type { FilePageRequest, FilePreview as Preview, GitDiff, Result } from '../../shared/types';
import { CodeEditor, findConflicts, resolveConflict, type Conflict, type FindWords } from './CodeEditor';
import { runEditorKey } from './editor-commands';
import { fileChange } from './file-change.ts';
import { checkInFront, followFile, releasePreview } from './file-follow.ts';
import { rowOf, textLines } from './find-lines.ts';
import { editorBreaks, exactRevision, nextOrigin, writtenText, type Origin } from './line-endings.ts';
import { fileBridge, settleConflict, type Choice, type Question, type Version } from './save-conflict.ts';
import { t } from '../../shared/i18n';
import { readyView } from '../../shared/ready-view';
import { useSlow } from '../../shared/useSlow';
const MarkdownPreview = readyView(() => import('./MarkdownPreview'), module => module.MarkdownPreview, { waiting: '正在渲染 Markdown…' });
const SaveConflict = readyView(() => import('./SaveConflict'), module => module.SaveConflict, { place: 'overlay', close: ({ onAnswer }) => onAnswer('cancel') });
const RestoreVersions = readyView(() => import('./RestoreVersions'), module => module.RestoreVersions, { place: 'inline' });

// Only the rows around those in view are drawn, and the browser's selection cannot reach past them. So what is selected is kept as two places in the
// whole text: the drawn rows are marked with their part of it, and a copy takes it from the text. An end of the browser's selection that has not moved
// since it was last looked at keeps its place. One beside the rows, or at the very edge of those drawn (always out of sight), is the text's own start or end.
// Answers the look at the selection, which has to be made before the drawn rows change.
type Ends = { anchor: number; focus: number };
function useTextSelection(rows: RefObject<HTMLElement | null>, content: string, start: number, end: number) {
  const picked = useRef<Ends | null>(null), drawnFrom = useRef(start), looked = useRef<[Node | null, number, Node | null, number]>([null, 0, null, 0]);
  const note = ({ anchorNode, anchorOffset, focusNode, focusOffset }: Selection) => { looked.current = [anchorNode, anchorOffset, focusNode, focusOffset]; };
  const look = () => {
    const box = rows.current, text = box?.firstChild as Text | null | undefined, selection = text && getSelection();
    if (!box || !text || !selection) return;
    const { anchorNode, focusNode } = selection, [wasAnchor, anchorAt, wasFocus, focusAt] = looked.current, was = picked.current;
    const placeOf = (node: Node, offset: number, own: keyof Ends) => {
      const isAnchor = node === wasAnchor && offset === anchorAt, isFocus = node === wasFocus && offset === focusAt;
      if (was && (isAnchor || isFocus)) return was[isAnchor && isFocus ? own : isAnchor ? 'anchor' : 'focus'];
      const range = document.createRange(); range.selectNodeContents(text);
      const at = node === text ? offset : range.comparePoint(node, offset) < 0 ? 0 : text.length;
      return at === 0 ? 0 : at === text.length ? content.length : drawnFrom.current + at;
    };
    picked.current = null;
    if (anchorNode && focusNode) {
      const ends = { anchor: placeOf(anchorNode, selection.anchorOffset, 'anchor'), focus: placeOf(focusNode, selection.focusOffset, 'focus') };
      // With both ends beside the rows it is theirs only when it goes over them and the keys go to their view: a "select all" of the whole page.
      const inRows = box.contains(anchorNode) || box.contains(focusNode);
      if (inRows || ends.anchor !== ends.focus && hasKeys(box)) picked.current = ends;
    }
    note(selection);
  };
  const mark = () => {
    const text = rows.current?.firstChild as Text | null | undefined, selection = text && picked.current && getSelection();
    if (!text || !selection) return;
    const [anchor, focus] = [picked.current!.anchor, picked.current!.focus].map(place => Math.max(0, Math.min(text.length, place - drawnFrom.current)));
    selection.setBaseAndExtent(text, anchor, text, focus); note(selection);
  };
  useLayoutEffect(() => { drawnFrom.current = start; mark(); }, [content, start, end]);
  useEffect(() => {
    if (!rows.current) return;
    const copy = (event: ClipboardEvent) => {
      look();
      const ends = picked.current;
      if (!ends || ends.anchor === ends.focus || event.defaultPrevented) return;
      event.preventDefault();
      event.clipboardData?.setData('text/plain', content.slice(Math.min(ends.anchor, ends.focus), Math.max(ends.anchor, ends.focus)));
    };
    // Ctrl+A reaches the page as this event on its body, sent by the main process, and not as a key.
    const selectAll = (event: Event) => {
      if (event.target !== document.body || !rows.current || !hasKeys(rows.current)) return;
      event.preventDefault(); picked.current = { anchor: 0, focus: content.length }; mark();
    };
    document.addEventListener('selectionchange', look); document.addEventListener('copy', copy); document.addEventListener('selectstart', selectAll);
    return () => { document.removeEventListener('selectionchange', look); document.removeEventListener('copy', copy); document.removeEventListener('selectstart', selectAll); };
  }, [content]);
  return look;
}
// Whether the keys go to the view the rows are in.
const hasKeys = (rows: Element) => !!rows.closest('.file-popup, .file-preview, .file-code-scroll')?.contains(document.activeElement);

export function TextContent({ content }: { content: string }) {
  const viewport = useRef<HTMLDivElement>(null), code = useRef<HTMLElement>(null);
  const [scroll, setScroll] = useState({ top: 0, height: 700 }), frame = useRef(0);
  const lines = useMemo(() => content.split('\n'), [content]);
  const starts = useMemo(() => textLines(content).starts, [content]);
  const width = useMemo(() => lines.reduce((max, line) => Math.max(max, Math.min(line.length, 2000)), 0), [lines]);
  useEffect(() => {
    const node = viewport.current;
    if (!node) return;
    const resize = new ResizeObserver(() => redraw.current({ height: node.clientHeight }));
    resize.observe(node);
    return () => { resize.disconnect(); cancelAnimationFrame(frame.current); };
  }, []);
  // One redraw a frame however many scroll events arrive in it; the rows shown move by a transform, which lays nothing out again.
  const onScroll = () => {
    frame.current ||= requestAnimationFrame(() => { frame.current = 0; redraw.current({ top: viewport.current?.scrollTop ?? 0 }); });
  };
  const first = Math.max(0, Math.floor((scroll.top - 16) / 22) - 8);
  const last = Math.min(lines.length, first + Math.ceil(scroll.height / 22) + 20);
  const visible = lines.slice(first, last);
  const look = useTextSelection(code, content, starts[first] ?? 0, last);
  // At once after the look: a selection moved between the two would be lost with the rows it is in.
  const redraw = useRef((_change: Partial<typeof scroll>) => {});
  redraw.current = change => { look(); flushSync(() => setScroll(value => ({ ...value, ...change }))); };
  return <div className="file-code-scroll" ref={viewport} onScroll={onScroll}>
    <div className="file-code-page" style={{ height: lines.length * 22 + 44, minWidth: width * 7.3 + 90 }}>
      <div className="file-code" style={{ transform: `translateY(${first * 22}px)` }}>
        <div className="line-numbers" aria-hidden="true">{visible.map((_, index) => <span key={first + index}>{first + index + 1}</span>)}</div>
        <pre tabIndex={0} aria-label={t('文件文本内容')}><code ref={code}>{visible.join('\n') || ' '}</code></pre></div>
    </div>
  </div>;
}

// The page a typed number means, from 0: the nearest there is. An empty box, or one that holds no finite number, means the page shown.
export const typedPage = (typed: string, shown: number, count: number) => {
  const page = Math.trunc(Number(typed));
  return typed.trim() && Number.isFinite(page) ? Math.max(0, Math.min(count - 1, page - 1)) : shown;
};

function fileSize(bytes: number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const unit = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log2(Math.max(1, bytes)) / 10)));
  return `${(bytes / 1024 ** unit).toFixed(unit ? 1 : 0)} ${units[unit]}`;
}

// The one stretch that differs between two texts: from start to end characters before the end of each.
function editedPart(from: string, to: string) {
  let end = 0, start = 0;
  while (end < Math.min(from.length, to.length) && from[from.length - 1 - end] === to[to.length - 1 - end]) end++;
  while (start < Math.min(from.length, to.length) - end && from[start] === to[start]) start++;
  return { start, end };
}

// Text typed while a save ran, replayed onto the page the save answered with. A host that answers with its fixed page
// instead of the written range (an SSH worker of an older version) moves text across the page end: an edit in text the
// page still holds follows onto it; null when the edit lies in text moved to the next page, which the old draft would overwrite.
const MOVED = '这一段保存后在文件中的位置变了，为避免覆盖，请先复制未保存的修改，再刷新文件。';
const CHANGED = '文件已被其他程序修改，请选择保留哪一份。';
const MISSING = '文件已被删除或改名，这里保留的是之前的内容。';
function rebaseDraft(sent: string, draft: string, saved: string) {
  if (saved === sent) return draft;
  const { start, end } = editedPart(sent, draft);
  let same = 0;
  while (same < Math.min(sent.length, saved.length) && sent[same] === saved[same]) same++;
  const cut = sent.length - end;
  return cut <= same ? saved.slice(0, start) + draft.slice(start, draft.length - end) + saved.slice(cut) : null;
}

// The same line and column of another text, or the nearest there is.
function samePlace(from: string, caret: number, to: string) {
  const was = textLines(from), now = textLines(to), row = rowOf(was, caret);
  if (row >= now.starts.length) return to.length;
  return Math.min(now.starts[row] + caret - was.starts[row], (now.starts[row + 1] ?? to.length + 1) - 1);
}

// Where a caret in one text goes in another: outside the stretch that differs it stays at its text; inside it, the nearest there is, never within one character.
// byLine: another program made the change, often in several places at once with the caret's own line between them, so inside it the caret keeps its line.
function caretIn(from: string, caret: number, to: string, byLine: boolean) {
  const { start, end } = editedPart(from, to);
  if (caret <= start) return caret;
  if (caret >= from.length - end) return caret + to.length - from.length;
  const at = byLine ? samePlace(from, caret, to) : Math.min(caret, to.length - end);
  return to.codePointAt(at - 1)! > 0xffff ? at - 1 : at;
}

// The text of a file as the editor holds it, or null for one that has none.
const READ_ONLY = '这个文件是只读的，不能修改。要修改，请先在系统里取消只读。';
const isReadOnly = (preview: Preview | null) => !!(preview as { readOnly?: boolean } | null)?.readOnly;
const editorText = (preview: Preview | null) => preview && 'content' in preview ? editorBreaks(preview.content) : null;
// preview is what the file holds, and null while no text may be typed; draft is what the owner wants in it. Whether something is unsaved is
// always worked out from the two: a flag, or a comparison made at the last render, is out of date for a key pressed since.
// Every text put into a box that takes input is drawn at once (flushSync), so a key always falls on the draft. The one exception is held: while an input
// method composes, its box is left alone and draft stays without the unchosen letters; base is the text it began on, and ended resolves when it is over.
// origin: what the draft's line breaks are taken from (line-endings.ts).
// turn counts the saves: one whose turn is over ends by itself, and its answer changes nothing here.
// givenUp: the text was given up for a rename or delete of this file still under way; until that is over nothing here changes, as it may come back.
type Session = {
  live: boolean; preview: Preview | null; draft: string; origin: Origin; held: { base: string; ended: Promise<void>; end: () => void } | null;
  task: Promise<boolean> | null; turn: number; flush: boolean; moved: boolean; closing: boolean; givenUp: boolean; resources: Set<string>;
  // disk: how the file on disk stands to what is held of it, as last looked at (file-follow.ts). refused: the last write was not taken.
  // asking: the look for a file changed under unsaved text and the question about it, until it is carried out; deciding: from the question on, when
  // nothing else is written. answer closes the question.
  disk: 'same' | 'changed' | 'missing'; refused: boolean; asking: Promise<'none' | 'done' | 'cancel'> | null; deciding: boolean; answer: ((choice: Choice) => void) | null;
};
const unsaved = ({ preview, draft }: Session) => { const saved = editorText(preview); return saved !== null && draft !== saved; };

// Whether the open file may be left. A yes locks nothing: main may ask a question of its own after it (the running terminals), and once that is cancelled
// the owner types on. What is typed after a yes counts as unsaved, which keeps the window open.
export type EditorGuard = () => Promise<boolean>;

export function FilePreview({ projectId, filePath, autoSave, onClose, onError, registerGuard, onOpenLink }: {
  // autoSave: edits are written after a short pause in typing, and before leaving the file.
  projectId: string; filePath: string; autoSave: boolean; onClose: () => void; onError: (message: string) => void;
  registerGuard: (guard: EditorGuard | null) => void;
  onOpenLink: (target: string) => void;
}) {
  const [loaded, setLoaded] = useState<{ key: string; result: Result<Preview> } | null>(null);
  const key = `${projectId}:${filePath}`;
  const [request, setRequest] = useState<{ key: string; page: FilePageRequest }>({ key, page: 0 });
  const [loading, setLoading] = useState(true), slow = useSlow(loading);
  // Counts the pages gone to. The one before stays, read-only, until the next is in; that opens at its top instead of where the one before was left.
  const [sheet, setSheet] = useState(0), turning = useRef(false);
  const [mode, setMode] = useState<'preview' | 'source'>(/\.html?$/i.test(filePath) ? 'preview' : 'source');
  const modeRef = useRef(mode); modeRef.current = mode;
  const [zoom, setZoom] = useState<number | 'fit'>('fit');
  const [dimensions, setDimensions] = useState({ width: 0, height: 0 });
  const [imageError, setImageError] = useState(false);
  const [videoError, setVideoError] = useState(false);
  const [pageInput, setPageInput] = useState('1');
  const [editing, setEditing] = useState(false), [draft, setDraft] = useState(''), [saving, setSaving] = useState(false);
  const [writing, setWriting] = useState(false);
  const [saveMessage, setSaveMessage] = useState('');
  const [onDisk, setOnDisk] = useState<'same' | 'changed' | 'missing'>('same');
  const [question, setQuestion] = useState<Question | null>(null), [kept, setKept] = useState<Version[]>([]);
  // The words a search goes on with in the part of the file it leads to.
  const words = useRef<FindWords | null>(null);
  const guard = useRef<EditorGuard>(async () => true);
  const editor = useRef<HTMLTextAreaElement>(null);
  // A save owns its file/page and revision until it finishes, independently of React rendering.
  const session = useMemo<Session>(() => ({
    live: true, preview: null, draft: '', origin: '', held: null, task: null, turn: 0, flush: false, moved: false, closing: false, givenUp: false, resources: new Set(),
    disk: 'same', refused: false, asking: null, deciding: false, answer: null,
  }), [key, request]);
  const sessionRef = useRef(session); sessionRef.current = session;
  // A new text put into the open editor sends the caret to its end, so its place is noted before and set again once the text is in.
  const place = useRef<{ next: string; byLine: boolean; text: string; start: number; end: number; direction: HTMLTextAreaElement['selectionDirection']; top: number; left: number } | null>(null);
  const replaceDraft = (next: string, byLine = false) => {
    const node = editor.current;
    place.current = node && { next, byLine, text: node.value, start: node.selectionStart, end: node.selectionEnd, direction: node.selectionDirection, top: node.scrollTop, left: node.scrollLeft };
    session.draft = next; setDraft(next);
  };
  useLayoutEffect(() => {
    const node = editor.current, was = place.current;
    if (was?.next !== draft) return;
    place.current = null;
    if (!node) return;
    node.setSelectionRange(caretIn(was.text, was.start, node.value, was.byLine), caretIn(was.text, was.end, node.value, was.byLine), was.direction);
    node.scrollTop = was.top; node.scrollLeft = was.left;
  });
  // A box disabled by a save loses the focus; the owner types on in it afterwards.
  const typing = useRef(false);
  useLayoutEffect(() => {
    const node = editor.current;
    if (saving) typing.current = !!node && document.activeElement === node;
    else if (typing.current) { typing.current = false; if (document.activeElement === document.body) node?.focus({ preventScroll: true }); }
  }, [saving]);
  const autoSaveRef = useRef(autoSave); autoSaveRef.current = autoSave;
  const currentSession = () => session.live && sessionRef.current === session;
  const preview = loaded?.key === key && loaded.result.ok ? loaded.result.value : null;
  const error = loaded?.key === key && !loaded.result.ok ? loaded.result.error : null;
  const previewId = preview && 'previewId' in preview ? preview.previewId : null;
  const previewUrl = preview && 'url' in preview ? preview.url : null;
  const text = preview?.kind === 'text' || preview?.kind === 'html' || preview?.kind === 'markdown' ? preview.content : null;
  const textPage = preview?.kind === 'text' || preview?.kind === 'html' || preview?.kind === 'markdown' ? preview.page : null;
  const hasPrevious = textPage && textPage.byteStart > textPage.bom;
  const hasNext = textPage && preview && textPage.byteEnd < preview.size;
  const paged = hasPrevious || hasNext;
  const markdown = preview?.kind === 'markdown';
  const showingText = preview?.kind === 'text' || markdown || (preview?.kind === 'html' && (mode === 'source' || editing));
  const savedText = useMemo(() => editorText(preview), [preview]);
  const dirty = savedText !== null && draft !== savedText;
  // Git: lines changed in the working tree but not staged, as the Git sidebar lists them (read again after
  // each save), and conflicts left in the text.
  const [diff, setDiff] = useState<GitDiff | null>(null);
  const conflicts = useMemo(() => editing ? findConflicts(draft) : [], [editing, draft]), conflictCount = conflicts.length;
  const unsureLines = conflicts.filter(conflict => conflict.unsure).map(conflict => conflict.start + 1).join(', ');

  // No text is taken while the file is read again or the window goes.
  const readOnly = isReadOnly(preview);
  const locked = () => loading || readOnly || session.closing || session.givenUp || !session.preview;
  // At once, before React draws anything. A word being composed is not cut off: its box stays open, and the word counts as unsaved.
  const lock = () => { if (sessionRef.current.held) return; sessionRef.current.closing = true; if (editor.current) editor.current.readOnly = true; };
  const unlock = () => { if (!session.closing) return; session.closing = false; if (editor.current) editor.current.readOnly = loading || readOnly; };
  // Every change the owner makes to the text. One that arrives while it is locked is refused: React puts the text shown back.
  const edit = (value: string) => {
    if (locked()) return;
    place.current = null; setSaveMessage(''); setDraft(value);
    if (!session.held) session.draft = value;
  };
  const beginComposing = () => {
    if (session.held || locked()) return;
    let end = () => {};
    const ended = new Promise<void>(resolve => { end = resolve; });
    session.held = { base: session.draft, ended, end };
  };
  // The chosen word joins the draft. "Don't save" may have changed that meanwhile: a word that has no place in it leaves the text as the owner sees it, unwritten.
  const endComposing = (value: string) => {
    const held = session.held;
    if (!held) return;
    const next = rebaseDraft(held.base, value, session.draft);
    session.held = null;
    if (next !== null && next !== value) replaceDraft(next); else { session.draft = value; setDraft(value); }
    if (next === null) { session.moved = true; setSaveMessage(t(MOVED)); }
    // "Don't save" reported the file clean, and the box may have looked unsaved all along.
    if (unsaved(session)) window.agentrix.editorDirty(true, projectId, filePath);
    held.end();
  };

  const hold = (read: Preview | null) => { session.preview = read; if (read && 'content' in read) session.origin = nextOrigin(session.origin, read.content); };
  // quiet: an automatic save. The editor stays enabled and keeps its focus, and whatever was typed
  // while the file was being written stays in the editor and follows it in the next serial write.
  const write = (quiet: boolean): Promise<boolean> => {
    if (!currentSession() || session.deciding) return Promise.resolve(false);
    if (session.held) return session.held.ended.then(() => write(quiet));
    if (session.moved) { setSaveMessage(t(MOVED)); return Promise.resolve(false); }
    if (!quiet && (session.task || unsaved(session))) { session.flush = true; setSaving(true); }
    if (session.task) return session.task;
    if (!unsaved(session)) return Promise.resolve(true);
    setSaveMessage(''); setWriting(true); session.refused = false;
    let running = true;
    const turn = ++session.turn, owned = () => currentSession() && session.turn === turn;
    const task = (async () => {
      try {
        while (owned() && session.preview && 'content' in session.preview) {
          const base = session.preview, sent = session.draft, { content, exact } = writtenText(session.origin, sent);
          const result = await window.agentrix.saveFile(projectId, filePath, base.page.index, exact ? exactRevision(base.revision) : base.revision, content);
          // The answer waits for the word being chosen: it may change the box, and the next write takes the whole draft.
          while (owned() && session.held) await session.held.ended;
          if (!owned()) { releasePreview(result); return false; }
          if (!result.ok) { session.refused = true; setSaveMessage(result.error); return false; }
          const saved = editorText(result.value), next = saved === null ? null : rebaseDraft(sent, session.draft, saved);
          if (next === null) {
            // Until the file is read again, no save writes this draft over the moved text. An answer without text means another program replaced
            // the file right after this write: the draft stays, and the revision it goes with is out of date, so it is not written over either.
            releasePreview(result);
            session.moved = saved !== null; session.refused = saved === null; setSaveMessage(t(saved === null ? CHANGED : MOVED)); return false;
          }
          hold(result.value);
          if ('previewId' in result.value) session.resources.add(result.value.previewId);
          if (next === session.draft) setLoaded({ key, result });
          else flushSync(() => { setLoaded({ key, result }); replaceDraft(next); });
          if (!unsaved(session)) {
            window.agentrix.editorDirty(false);
            setSaveMessage(session.flush ? t('已保存') : t('已自动保存')); return true;
          }
          // The next write uses the returned revision, even if a debounce fired during this write.
          // Disabling auto save leaves newer edits dirty unless an explicit save requested a flush.
          if (!session.flush && !autoSaveRef.current) return true;
        }
        return false;
      } catch (error) {
        if (owned()) setSaveMessage(String((error as Error).message || error));
        return false;
      } finally {
        // In the same step as the last look at the draft: a save asked for after it starts its own write instead of joining this one.
        running = false;
        if (session.turn === turn) { session.task = null; session.flush = false; }
        if (owned()) { setSaving(false); setWriting(false); }
      }
    })();
    if (running) session.task = task;
    return task;
  };
  const tell = (state: typeof session.disk) => { session.disk = state; setOnDisk(state); };
  // The file was changed or deleted elsewhere under unsaved text: the owner is asked, and their answer carried out (save-conflict.ts).
  const settle = () => session.asking ??= settleConflict(projectId, filePath, {
    base: () => currentSession() ? session.preview : null, draft: () => session.draft, origin: () => session.origin, tell, failed: setSaveMessage,
    ask: asked => new Promise<Choice>(resolve => {
      session.deciding = true;
      session.answer = choice => { session.answer = null; setQuestion(null); if (choice !== 'cancel') setSaving(true); resolve(choice); };
      setQuestion(asked);
    }),
    show: (result, choice) => {
      flushSync(() => { take(result.ok ? result : { ok: false, error: t(result.error) }, true); setSaving(false); });
      if (choice === 'mine') setSaveMessage(t('已保存'));
      window.agentrix.editorDirty(false);
    },
  }).catch(error => { if (currentSession()) setSaveMessage(String((error as Error).message || error)); return 'cancel' as const; })
    .finally(() => { session.asking = null; if (session.deciding && currentSession()) setSaving(false); session.deciding = false; });
  // A save the owner asked for that finds another version on disk asks which one stays. An automatic one never does more than say so.
  const save = async (quiet = false): Promise<boolean> => {
    if (await write(quiet)) return true;
    return !quiet && currentSession() && (session.refused || session.deciding) && await settle() === 'done';
  };
  const saveRef = useRef(save); saveRef.current = save;
  // Auto save: one second after the last keystroke, and at once when the window loses focus. A save
  // that fails (the file changed on disk) shows its message and waits for the next edit.
  useEffect(() => {
    if (!autoSave || !dirty) return;
    const timer = setTimeout(() => void saveRef.current(true), 1000);
    return () => clearTimeout(timer);
  }, [autoSave, dirty, draft]);
  useEffect(() => {
    if (!autoSave || !dirty) return;
    const blur = () => void saveRef.current(true);
    window.addEventListener('blur', blur);
    return () => window.removeEventListener('blur', blur);
  }, [autoSave, dirty]);
  // Every wait below lets the owner type on, so leaving is allowed only by a look at the text with no wait after it.
  guard.current = async () => {
    const change = fileChange(projectId, filePath, isWindows);
    while (currentSession()) {
      if (session.held) { await session.held.ended; continue; }
      if (session.deciding) { if (await session.asking !== 'done') return false; continue; }
      if (session.task) { if (!await session.task && session.disk === 'same') return false; continue; }
      if (!unsaved(session)) return true;
      // With auto save, leaving the file saves it; the question is asked only when that fails.
      if (autoSaveRef.current && await saveRef.current(true)) continue;
      if (!currentSession()) return false;
      // Text for a file that is no longer the one it was typed in: that question takes the place of the one about saving.
      const settled = await settle();
      if (settled === 'cancel' || !currentSession()) return false;
      if (settled === 'done' || session.held || session.task || !unsaved(session)) continue;
      const asked = session.draft, result = await window.agentrix.confirmEditorClose(filePath);
      if (!currentSession() || !result.ok || result.value === 'cancel') return false;
      if (result.value === 'save') { if (!await saveRef.current()) return false; }
      else if (session.draft === asked) {
        // An answer that comes after main stopped waiting for it gives nothing up.
        if (change?.failed) return false;
        // Leaves at once and writes nothing more, even while a write the question's own window blur started still runs.
        const kept = editorText(session.preview) ?? '';
        session.turn++; session.task = null; session.flush = false;
        const put = (next: string) => { if (session.held) session.draft = next; else replaceDraft(next); };
        flushSync(() => { setSaving(false); setWriting(false); setSaveMessage(''); put(kept); });
        if (change && !change.ended) {
          session.givenUp = true;
          change.settled = failed => { session.givenUp = false; if (failed && currentSession()) put(rebaseDraft(kept, session.draft, asked) ?? asked); };
        }
        window.agentrix.editorDirty(false); return true;
      }
    }
    return false;
  };
  useEffect(() => {
    registerGuard(() => guard.current());
    const beforeUnload = (event: BeforeUnloadEvent) => { if (unsaved(sessionRef.current) || sessionRef.current.task) { event.preventDefault(); event.returnValue = ''; } else lock(); };
    window.addEventListener('beforeunload', beforeUnload);
    return () => { registerGuard(null); window.agentrix.editorDirty(false); window.removeEventListener('beforeunload', beforeUnload); };
  }, [registerGuard]);
  // loaded: a finished save reported the file clean, which newer text is not.
  useEffect(() => { window.agentrix.editorDirty(dirty || saving || writing, projectId, filePath); }, [dirty, saving, writing, loaded, projectId, filePath]);
  const navigate = async (action: () => void) => {
    // The guard's answer arrives a step later: text typed since goes through it too.
    do { if (!await guard.current() || !currentSession()) return; } while (session.held || session.task || unsaved(session));
    setSaveMessage(''); action();
  };
  // The copy's answer is shown on its button for a moment.
  const [copied, setCopied] = useState(false);
  useEffect(() => { if (!copied) return; const timer = setTimeout(() => setCopied(false), 1500); return () => clearTimeout(timer); }, [copied]);
  const copyLabel = copied ? t('已复制') : paged ? t('复制当前页内容') : t('复制文件内容');
  const reload = () => setRequest(value => ({ ...value }));
  const goTo = (target: 'previous' | 'next' | 'last' | 'refresh' | number | { byteStart: number }, search: FindWords | null = null) => void navigate(() => {
    // The guard may have saved a different range while navigation was pending.
    const current = session.preview;
    if (!current || !('page' in current)) return reload();
    const { byteStart, byteEnd, count } = current.page;
    // From here on this text takes no input, before React has drawn that.
    session.preview = null; if (editor.current) editor.current.readOnly = true;
    setLoading(true); turning.current = target !== 'refresh'; words.current = search;
    if (typeof target === 'object') return setRequest({ key, page: target });
    if (target === 'previous') return setRequest({ key, page: { byteEnd: byteStart } });
    if (target === 'next') return setRequest({ key, page: { byteStart: byteEnd } });
    if (target === 'refresh') return setRequest({ key, page: { byteStart } });
    // 末页 is the page that ends at the file's end; a typed number is that page by count, whose edges the reader aligns itself.
    setRequest({ key, page: target === 'last' ? { byteEnd: current.size } : Math.min(count, target) - 1 });
  });
  const refresh = () => goTo('refresh');
  useEffect(() => { words.current = null; }, [sheet]);
  // The words are looked for in the parts of the file not shown; the one that holds them is opened. Answers what to say when that leads nowhere.
  const findElsewhere = async (search: FindWords) => {
    if (!await guard.current() || !currentSession()) return null;
    const shown = session.preview;
    if (!shown || !('page' in shown)) return null;
    const { byteStart, byteEnd } = shown.page, result = await fileBridge().findInFile(projectId, filePath, { ...search, byteStart, byteEnd });
    if (!currentSession()) return null;
    if (!result.ok) return t(result.error);
    if (result.value.tooLarge) return t('文件超过 64 MB，只查了这一段');
    if (result.value.byteStart === null) return t('其他段里没有');
    goTo({ byteStart: result.value.byteStart }, search);
    return null;
  };
  // Puts back exactly this version, which stays kept; so does what it replaces.
  const restore = (version: string) => void navigate(() => void (async () => {
    setSaving(true);
    const result = await fileBridge().restoreFile(projectId, filePath, session.preview && session.disk !== 'missing' ? session.preview.revision : null, version);
    if (!currentSession()) return;
    setSaving(false);
    if (!result.ok) return setSaveMessage(result.error);
    if (result.value.changed) onError(result.value.unsure ? t('恢复时连接中断过，不能确定有没有恢复。现在显示的是最新内容，各个版本都还在。')
      : t('文件刚才又变了，所以没有恢复。现在显示的是最新内容，要恢复请再点一次。'));
    reload();
  })().catch(error => { if (currentSession()) { setSaving(false); setSaveMessage(String((error as Error).message || error)); } }));
  useEffect(() => { setKept([]); }, [key]);
  // Which versions differ from the file is asked again after each read and save.
  useEffect(() => {
    let active = true;
    void (async () => fileBridge().keptFile(projectId, filePath))().then(result => { if (active && result.ok) setKept(result.value); }).catch(() => {});
    return () => { active = false; };
  }, [key, loaded]);
  const beginEditing = () => { if (text === null) return; setEditing(true); setMode('source'); setSaveMessage(''); requestAnimationFrame(() => editor.current?.focus()); };

  useEffect(() => { setImageError(false); setVideoError(false); }, [previewUrl]);
  useEffect(() => { setDiff(null); }, [key]);
  useEffect(() => {
    let active = true;
    // Paged large files number each page from 1, which Git's line numbers would not match.
    if (!editing || !textPage || paged) { setDiff(null); return; }
    // An untracked file is compared with nothing, so all of it is new; a file with unresolved conflicts shows
    // its conflict regions instead.
    const read = async () => {
      const status = await window.agentrix.gitStatus(projectId);
      if (!active || !status.ok || !status.value.repository) return null;
      const file = status.value.files.find(item => item.path === filePath);
      if (file?.conflict) return null;
      const result = await window.agentrix.gitDiff(projectId, filePath, { untracked: file?.untracked === true });
      return result.ok && result.value.repository && !result.value.binary ? result.value : null;
    };
    // The marks shown stay until the new ones are in: gone meanwhile, they blinked at every automatic save.
    void read().catch(() => null).then(found => { if (active) setDiff(found); });
    return () => { active = false; };
  }, [projectId, filePath, editing, paged, loaded]);
  useEffect(() => { if (textPage) setPageInput(String(textPage.index + 1)); }, [textPage?.index]);
  useEffect(() => {
    session.live = true;
    return () => {
      session.live = false; session.held?.end(); session.answer?.('cancel');
      for (const id of session.resources) void window.agentrix.closePreview(id).catch(() => {});
      session.resources.clear();
    };
  }, [session]);
  useEffect(() => {
    for (const id of session.resources) if (id !== previewId) { session.resources.delete(id); void window.agentrix.closePreview(id).catch(() => {}); }
  }, [session, previewId]);
  // A read of the file takes the place of what is held of it. followed: the file changed while it was open.
  const take = (result: Result<Preview>, followed = false) => {
    hold(result.ok ? result.value : null); session.moved = false;
    if (result.ok && 'previewId' in result.value) session.resources.add(result.value.previewId);
    setLoaded({ key, result }); setSaveMessage(''); tell('same');
    if (result.ok && 'content' in result.value) {
      replaceDraft(editorText(result.value) ?? '', followed);
      if (turning.current) { place.current = null; setSheet(value => value + 1); }
      const editable = result.value.kind !== 'html' || modeRef.current === 'source';
      setEditing(editable);
      if (editable && result.value.kind !== 'markdown') setMode('source');
    } else setEditing(false);
    turning.current = false;
  };
  useEffect(() => {
    let active = true;
    setLoading(true); tell('same'); setSaving(false); setWriting(false); if (text === null) setEditing(false);
    window.agentrix.readFile(projectId, filePath, request.key === key ? request.page : 0).then(result => {
      if (active) take(result); else releasePreview(result);
    }).catch(err => { if (active) { setEditing(false); setLoaded({ key, result: { ok: false, error: String(err.message || err) } }); } })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [projectId, filePath, key, request]);
  // The file changed by a role or another program is shown as it is now, without a refresh.
  const blank = useRef<{ revision?: string }>({});
  const follow = () => followFile(projectId, filePath, {
    held: () => currentSession() && !session.task && !session.held && !session.givenUp ? session.preview : null,
    unsaved: () => unsaved(session), take: result => flushSync(() => take(result, true)), tell, blank: blank.current,
  });
  const followRef = useRef(follow); followRef.current = follow;
  useEffect(() => checkInFront(() => followRef.current()), [key]);
  const openVideo = async () => { const result = await window.agentrix.openVideo(projectId, filePath); if (!result.ok) onError(result.error); };
  const changeZoom = (step: number) => setZoom(value => Math.max(.1, Math.min(4, (value === 'fit' ? 1 : value) + step)));
  const Icon = preview?.kind === 'image' ? ImageIcon : preview?.kind === 'video' ? FilmStrip : preview?.kind === 'html' ? Globe : FileText;

  // A conflict is resolved only when the user picks a side; it is an ordinary edit (Ctrl+Z undoes it) saved with Ctrl+S.
  const resolve = (conflict: Conflict, choice: 'current' | 'incoming' | 'both') => {
    const node = editor.current; unlock(); if (!node || locked()) return;
    const { from, to, replacement } = resolveConflict(node.value, conflict, choice);
    node.focus(); node.setSelectionRange(from, to);
    if (!document.execCommand(replacement ? 'insertText' : 'delete', false, replacement)) edit(node.value.slice(0, from) + replacement + node.value.slice(to));
  };
  const editorField = <CodeEditor key={sheet} editor={editor} text={draft} diff={diff} conflicts={conflicts.filter(conflict => !conflict.unsure)} locked={loading || readOnly} onResolve={resolve}
    part={paged ? { find: findElsewhere, words: words.current } : null}>
    <textarea ref={editor} className="file-text-editor" aria-label={t('文件编辑器')} value={draft} spellCheck={false} wrap="off" disabled={saving} readOnly={loading || readOnly} aria-busy={loading}
    onChange={event => edit(event.target.value)} onCompositionStart={beginComposing} onCompositionEnd={event => endComposing(event.currentTarget.value)}
    onPointerDown={unlock} onFocus={() => { unlock(); window.agentrix.terminalFocus(projectId, false); window.agentrix.fileTreeFocus(projectId, false); }}
    onKeyDown={event => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); event.stopPropagation(); void save(); }
      else if (!locked()) runEditorKey(event.nativeEvent, event.currentTarget, filePath);
    }} /></CodeEditor>;
  const markdownBody = markdown && previewUrl ? <MarkdownPreview key={sheet} content={editing ? draft : text || ''} baseUrl={previewUrl} onOpenLink={onOpenLink} /> : null;
  let body;
  if (editing && text !== null) body = markdown ? <div className="markdown-editor-surface"><div className="markdown-source-pane" hidden={mode === 'preview'}>{editorField}</div>{mode === 'preview' && markdownBody}</div> : editorField;
  else if (loading && !preview) body = <div className="file-preview-message">{slow && <><SpinnerGap size={20} className="loading-spinner" />{t('正在读取文件…')}</>}</div>;
  else if (error) body = <div className="file-preview-message" role="status"><FileText size={28} /><p>{error}</p>
      <button className="button secondary small" onClick={reload}>{t('重试')}</button></div>;
  else if (preview?.kind === 'image') body = imageError
    ? <div className="file-preview-message" role="status"><ImageIcon size={28} /><p>{t('图片无法显示，请确认文件完整后刷新。')}</p>
      <button className="button secondary small" onClick={reload}>{t('重新加载图片')}</button></div>
    : <div className="image-viewport"><div className={`image-canvas ${zoom === 'fit' ? 'image-fit' : 'image-zoomed'}`}>
      <img key={preview.url} className="preview-image" src={preview.url} alt={preview.name} draggable={false}
        style={zoom !== 'fit' && dimensions.width ? { width: dimensions.width * zoom, height: dimensions.height * zoom } : undefined}
        onLoad={event => setDimensions({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
        onError={() => setImageError(true)} />
    </div></div>;
  else if (preview?.kind === 'html' && mode === 'preview') body = <iframe key={preview.url} className="html-preview-frame"
    title={t('HTML 页面预览')} src={preview.url} sandbox="allow-scripts" referrerPolicy="no-referrer" />;
  else if (markdown && mode === 'preview') body = markdownBody;
  else if (preview?.kind === 'video') body = videoError
    ? <div className="file-preview-message" role="status"><FilmStrip size={28} /><p>{t('当前视频编码无法在应用中播放，或文件尚未生成完整。')}</p>
      <button className="button secondary small" onClick={openVideo}>{t('用系统播放器打开')}</button><button className="text-button" onClick={reload}>{t('重新加载视频')}</button></div>
    : <div className="video-viewport"><video key={preview.url} className="preview-video" src={preview.url} controls preload="metadata" playsInline aria-label={t('视频预览')} onError={() => setVideoError(true)} /></div>;
  else if (text !== null) body = <TextContent key={`${key}:${preview?.revision}`} content={text} />;
  else body = <div className="file-preview-message"><FileText size={28} /><p>{preview?.kind === 'unsupported' ? t(preview.reason) : t('无法预览此文件。')}</p></div>;

  const notice = saveMessage || (onDisk === 'changed' && dirty ? t(CHANGED) : ''), told = notice === t('已保存') || notice === t('已自动保存');
  // Nothing saves itself while the file on disk is another one or the last save failed: then the text is called unsaved with auto save on, too.
  const stuck = dirty && (onDisk !== 'same' || !!notice && !told);
  const status = markdown && mode === 'preview' ? t(dirty ? '预览 · 未保存' : 'Markdown 预览')
    : editing ? loading ? t('正在读取文件…') : readOnly ? t('只读文件') : saving ? t('编辑模式 · 保存中…') : autoSave && !stuck ? t('编辑模式 · 自动保存')
      : dirty ? t('编辑模式 · 未保存，{key} 保存', { key: commandShortcut('S') }) : t('编辑模式')
      : t(preview?.kind === 'image' ? '图片预览' : preview?.kind === 'video' ? '视频预览' : preview?.kind === 'html' ? '网页预览' : '文本预览');
  const standing = status + (editing && conflictCount ? t(' · {count} 处冲突', { count: conflictCount }) : '');
  // The question, asked again from the line that tells of the change.
  const choose = dirty && onDisk !== 'same' && <button className="text-button" disabled={saving} onClick={() => void save()}>{t('选择保留哪一份')}</button>;
  return <section className="file-preview" aria-label={t('文件预览')} onKeyDown={event => { if (editing && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); event.stopPropagation(); void save(); } }}>
    <div className="file-tabs">
      <button className="terminal-tab" onClick={onClose}><ChatsCircle size={16} />{t('返回对话')}</button>
      <div className="selected-file-tab"><Icon size={16} /><span>{filePath.split('/').at(-1)}</span>
        {dirty && <i className="file-tab-dirty" role="img" aria-label={t('未保存')} title={t('未保存')} />}
        <button className="icon-button" title={t('关闭文件预览')} aria-label={t('关闭文件预览')} onClick={onClose}><X size={16} /></button>
      </div>
      <span className={`preview-readonly ${editing && (dirty || conflictCount) ? 'is-dirty' : ''}`} role="status" title={standing}>{standing}</span>
    </div>
    <div className="file-preview-toolbar"><span title={filePath}>{filePath.split('/').join('  /  ')}</span><div>
      {preview?.kind === 'image' && <div className="image-controls">
        <button className="preview-option" aria-pressed={zoom === 'fit'} onClick={() => setZoom('fit')}>{t('适应窗口')}</button>
        <button className="preview-option" aria-pressed={zoom === 1} onClick={() => setZoom(1)}>{t('原始尺寸')}</button>
        <button className="icon-button" title={t('缩小图片')} aria-label={t('缩小图片')} onClick={() => changeZoom(-.25)}><MagnifyingGlassMinus size={16} /></button>
        <span className="zoom-label">{zoom === 'fit' ? t('自动') : `${Math.round(zoom * 100)}%`}</span>
        <button className="icon-button" title={t('放大图片')} aria-label={t('放大图片')} onClick={() => changeZoom(.25)}><MagnifyingGlassPlus size={16} /></button>
      </div>}
      {preview?.kind === 'html' && <div className="preview-mode">
        <button className="preview-option" aria-pressed={mode === 'preview' && !editing} onClick={() => void navigate(() => { setEditing(false); setMode('preview'); })}>{t('页面')}</button>
        <button className="preview-option" aria-pressed={mode === 'source' || editing} disabled={loading} onClick={beginEditing}>{t('源码')}</button>
      </div>}
      {markdown && <div className="preview-mode">
        <button className="preview-option" aria-pressed={mode === 'source'} disabled={loading} onClick={beginEditing}>{t('编辑')}</button>
        <button className="preview-option" aria-pressed={mode === 'preview'} onClick={() => setMode('preview')}>{t('预览')}</button>
      </div>}
      {kept.length > 0 && <RestoreVersions versions={kept} disabled={saving || loading} onRestore={restore} />}
      {text !== null && !editing && !markdown && preview?.kind !== 'html' && <button className="preview-option editor-action" disabled={loading} onClick={beginEditing}>
        <PencilSimple size={16} />{paged ? t('编辑当前段') : t('编辑')}</button>}
      <button className="icon-button" disabled={saving} title={t('刷新文件')} aria-label={t('刷新文件')} onClick={refresh}>
        <ArrowClockwise size={16} className={loading ? 'loading-spinner' : undefined} /></button>
      {text !== null && <button className="icon-button" title={copyLabel} aria-label={copyLabel}
        onClick={async () => { const result = await window.agentrix.copy(editing ? draft : text); if (result.ok) setCopied(true); else onError(result.error); }}>
        {copied ? <Check size={16} /> : <Copy size={16} />}</button>}
    </div></div>
    {body}
    {onDisk === 'missing' ? <div className="editor-message editor-error" role="status">{t(MISSING)}{choose}</div>
      : notice && (told
      ? <div className="editor-message" role="status">{notice}</div>
      : <div className="editor-message editor-error" role="status">{notice}{choose || <button className="text-button" disabled={saving} onClick={refresh}>{t('刷新文件')}</button>}</div>)}
    {unsureLines && <div className="editor-message" role="status">
      {t('第 {lines} 行的冲突里，有内容和冲突标记长得一样，分不清两边从哪里分开，所以没有一键按钮，请手动修改。', { lines: unsureLines })}</div>}
    {readOnly && editing && <div className="editor-message" role="status">{t(READ_ONLY)}</div>}
    {question && <SaveConflict name={filePath.split('/').at(-1)!} question={question} onAnswer={choice => session.answer?.(choice)}
      onCopy={async () => (await window.agentrix.copy(session.draft)).ok} />}
    {showingText && textPage && paged && <form className="text-pagination" noValidate onSubmit={event => {
      event.preventDefault();
      const page = typedPage(pageInput, textPage.index, textPage.count) + 1;
      setPageInput(String(page));
      if (pageInput) goTo(page);
    }}>
      <span title={t('分段读取 · 编辑仅影响当前段')}>{t('分段读取 · 编辑仅影响当前段')}</span>
      <button type="button" className="preview-option" disabled={!hasPrevious || loading || saving} onClick={() => goTo(1)}>{t('首页')}</button>
      <button type="button" className="icon-button" aria-label={t('上一页')} disabled={!hasPrevious || loading || saving} onClick={() => goTo('previous')}><CaretLeft size={16} /></button>
      <label>{t('第')} <input aria-label={t('文件页码')} type="number" min={1} max={textPage.count} value={pageInput} onChange={event => setPageInput(event.target.value)} />
        {' '}{t('/ {count} 页', { count: textPage.count })}</label><button type="submit" className="preview-option" disabled={loading}>{t('跳转')}</button>
      <button type="button" className="icon-button" aria-label={t('下一页')} disabled={!hasNext || loading || saving} onClick={() => goTo('next')}><CaretRight size={16} /></button>
      <button type="button" className="preview-option" disabled={!hasNext || loading || saving} onClick={() => goTo('last')}>{t('末页')}</button>
    </form>}
    <div className="file-preview-footer"><span>{preview ? fileSize(preview.size) : ''}{preview?.kind === 'image' && dimensions.width > 0 ? ` · ${dimensions.width} × ${dimensions.height}` : ''}
      {showingText && textPage ? ` · ${textPage.encoding.toUpperCase()}` : ''}{markdown ? ' · Markdown' : ''}</span>{markdown && mode === 'preview' && dirty
      ? <span className="is-dirty">{t('正在预览未保存的修改')}</span> : <span>{t('查看与编辑文件时，对话里的任务继续运行')}</span>}</div>
  </section>;
}
