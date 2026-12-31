import { cloneElement, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement, type RefObject, type TextareaHTMLAttributes } from 'react';
import { flushSync } from 'react-dom';
import { ArrowDown, ArrowUp, X } from '@phosphor-icons/react';
import type { GitDiff } from '../../shared/types';
import { followEscape, stayInEditor } from './editor-commands.ts';
import { findMatches, matchFrom, stepMatch, type Match } from './editor-find';
import { rowOf, textLines, widthsTo, type TextLines } from './find-lines.ts';
import { lineMarks, type Conflict } from '../git/editor-git';
export { findConflicts, resolveConflict, type Conflict } from '../git/editor-git';
import { t } from '../../shared/i18n';

// The editor is a plain textarea that never wraps, so every text line is one row of fixed height. The gutter
// (line numbers and Git change bars), the conflict layer and the marks of a search (Ctrl+F, measured in the textarea's
// own font) are drawn beside and behind it, each at its place in the text, for the rows around those in view. A scroll moves
// these layers by a transform, without React, and draws other rows only once it is SPARE rows from where it drew last.
const SPARE = 12;
// layer: the ref of an element that follows the scroll, down only (rows) or sideways too (text). crowded: more marks around the view than are drawn.
type Layer = (node: HTMLElement | null) => (() => void) | undefined;
type EditorView = { top: number; height: number; line: number; padding: number; paddingLeft: number; caret: number; layer: { rows: Layer; text: Layer }; crowded: { current: boolean } };

function useEditorView(editor: RefObject<HTMLTextAreaElement | null>, lines: TextLines): EditorView {
  const [view, setView] = useState({ top: 0, height: 0, line: 24, padding: 0, paddingLeft: 0 });
  const [caret, setCaret] = useState(0), shown = useRef(lines);
  const layers = useRef(new Map<HTMLElement, boolean>()), at = useRef({ top: 0, left: 0 }), drawn = useRef(view), crowded = useRef(false);
  shown.current = lines; drawn.current = view;
  const move = (layer: HTMLElement, sideways: boolean) => { layer.style.transform = `translate(${sideways ? -at.current.left : 0}px, ${-at.current.top}px)`; };
  const layer = useMemo(() => {
    const follow = (sideways: boolean): Layer => node => {
      if (!node) return;
      layers.current.set(node, sideways); move(node, sideways);
      return () => { layers.current.delete(node); };
    };
    return { rows: follow(false), text: follow(true) };
  }, []);
  useEffect(() => {
    const node = editor.current; if (!node) return;
    const follow = () => { at.current = { top: node.scrollTop, left: node.scrollLeft }; layers.current.forEach((sideways, layer) => move(layer, sideways)); };
    const measure = () => {
      const style = getComputedStyle(node), height = node.clientHeight; follow();
      setView({ top: at.current.top, height, line: parseFloat(style.lineHeight) || 24, padding: parseFloat(style.paddingTop) || 0, paddingLeft: parseFloat(style.paddingLeft) || 0 });
    };
    // One move a frame however many scroll events arrive in it; rows not drawn yet are drawn in that same frame.
    let frame = 0;
    const scroll = () => { frame ||= requestAnimationFrame(() => {
      frame = 0; follow();
      const { top } = at.current, moved = Math.abs(top - drawn.current.top);
      if (moved > (crowded.current ? 0 : SPARE * drawn.current.line)) flushSync(() => setView(value => ({ ...value, top })));
    }); };
    const select = () => { if (document.activeElement === node) setCaret(rowOf(shown.current, node.selectionStart)); };
    measure(); select();
    const resize = new ResizeObserver(measure); resize.observe(node);
    node.addEventListener('scroll', scroll); node.addEventListener('focus', select); document.addEventListener('selectionchange', select);
    return () => {
      cancelAnimationFrame(frame); resize.disconnect(); node.removeEventListener('scroll', scroll); node.removeEventListener('focus', select);
      document.removeEventListener('selectionchange', select);
    };
  }, [editor]);
  return { ...view, caret, layer, crowded };
}

// Two rows above the first one in view.
const topRow = (view: EditorView) => Math.max(0, Math.floor((view.top - view.padding) / view.line) - 2);
// As many rows wherever the text is scrolled, at its ends too: a line number coming or going would have the window's :has() rules read again.
const drawnRows = (view: EditorView, count: number) => {
  const size = Math.ceil(view.height / view.line) + 4 + 2 * SPARE, first = Math.max(0, Math.min(topRow(view) - SPARE, count - size));
  return { first, last: Math.min(count, first + size) };
};

function EditorGutter({ view, count, diff }: { view: EditorView; count: number; diff: GitDiff | null }) {
  const marks = useMemo(() => lineMarks(diff, count), [diff, count]);
  const { first, last } = drawnRows(view, count);
  return <div className="editor-gutter" aria-hidden="true" style={{ width: `calc(${Math.max(2, String(count).length)}ch + 30px)` }}>
    <div ref={view.layer.rows} style={{ top: view.padding + first * view.line }}>
      {Array.from({ length: Math.max(0, last - first) }, (_, index) => {
        const line = first + index;
        return <span key={index} className={`${line === view.caret ? 'is-current' : ''} ${marks.get(line) || ''}`} style={{ height: view.line }}>{line + 1}</span>;
      })}
    </div>
  </div>;
}

// The editor shell: gutter, conflict layer and the textarea (children) mount together, so the view
// hook attaches to the textarea as soon as it exists.
// conflicts: findConflicts(text), read once by the file view for its status line too. locked: the text cannot be changed now.
// part: the text is one part of a longer file. find looks for the words in the others and opens the one that holds them, or answers what to say;
// words: the search that led to this part.
export type FindWords = { query: string; matchCase: boolean };
type FilePart = { find: (words: FindWords) => Promise<string | null>; words: FindWords | null };
export function CodeEditor({ editor, text, diff, conflicts, locked, part = null, onResolve, children }: {
  editor: RefObject<HTMLTextAreaElement | null>; text: string; diff: GitDiff | null; conflicts: Conflict[]; locked: boolean; part?: FilePart | null;
  onResolve: (conflict: Conflict, choice: 'current' | 'incoming' | 'both') => void; children: ReactElement<TextareaHTMLAttributes<HTMLTextAreaElement>>;
}) {
  const lines = useMemo(() => textLines(text), [text]);
  const view = useEditorView(editor, lines);
  const find = useEditorFind(editor, lines, part);
  return <>{find.bar}<div className="file-editor">
    <EditorGutter view={view} count={lines.starts.length} diff={diff} />
    <div className="editor-surface">{find.matches.length > 0 && <FindLayer view={view} lines={lines} matches={find.matches} current={find.index} editor={editor} />}
      {conflicts.length > 0 && <ConflictLayer view={view} conflicts={conflicts} locked={locked} onResolve={onResolve} />}
      {children && cloneElement(children, { 'aria-description': t('按 Esc 后再按 Tab 离开编辑框') })}</div>
  </div></>;
}

// Whether Ctrl+F pressed there is for the file: in its own view, in the side bar it was opened from, or nowhere at all. A terminal, a message box, a
// dialog and every other place that takes text keep it for themselves, and an editor out of sight takes none.
function opensFind(target: EventTarget | null, editor: HTMLElement) {
  const place = target as HTMLElement | null, ours = editor.closest('.file-preview');
  if (!place?.closest || !ours || editor.closest('[hidden]') || document.querySelector('dialog[open]')) return false;
  if (place === document.body) return true;
  return !place.closest('input, textarea, [contenteditable="true"]') && !!(ours.contains(place) || place.closest('.explorer-content'));
}

// Ctrl+F: a bar in a row of its own above the editor finds the words in the file (Enter the next, Shift+Enter the one before,
// F3 too from the text); the match shown is selected in the text and scrolled into view, and Escape gives the text the focus back.
// Opening and closing it leave the text scrolled where it is.
function useEditorFind(editor: RefObject<HTMLTextAreaElement | null>, lines: TextLines, part: FilePart | null) {
  const { text } = lines, led = useRef(part?.words);
  const [open, setOpen] = useState(!!led.current), [query, setQuery] = useState(led.current?.query ?? '');
  const [matchCase, setMatchCase] = useState(!!led.current?.matchCase), [index, setIndex] = useState(-1);
  const input = useRef<HTMLInputElement>(null), from = useRef(0), heightBefore = useRef(0);
  const matches = useMemo(() => open ? findMatches(text, query, matchCase) : [], [open, text, query, matchCase]);
  // Only a search and a step to another match select it. An edit finds the matches anew and leaves the caret where the owner types: selected, a match
  // was overwritten by the next key. The one at or after the caret is then the next to show (`unseen`), unless it is the one selected already.
  const searched = useRef(''), unseen = useRef(false);
  const select = (match: Match | undefined) => {
    const node = editor.current;
    if (!node || !match) return;
    node.setSelectionRange(match.start, match.end);
    const style = getComputedStyle(node), line = parseFloat(style.lineHeight) || 24, y = (parseFloat(style.paddingTop) || 0) + rowOf(lines, match.start) * line;
    if (y < node.scrollTop || y + line > node.scrollTop + node.clientHeight) node.scrollTop = y - node.clientHeight / 2;
    const x = (parseFloat(style.paddingLeft) || 0) + widthsTo(node, lines, [match.start])[0];
    if (x < node.scrollLeft + 24 || x > node.scrollLeft + node.clientWidth - 80) node.scrollLeft = Math.max(0, x - node.clientWidth / 3);
  };
  // The bar's row comes off the editor's bottom: a caret line that was in view there is brought back by just what was cut off.
  useLayoutEffect(() => {
    const node = editor.current; if (!node || !open) return;
    const style = getComputedStyle(node), line = parseFloat(style.lineHeight) || 24;
    const cut = (parseFloat(style.paddingTop) || 0) + (rowOf(lines, node.selectionStart) + 1) * line - node.scrollTop - node.clientHeight;
    if (cut > 0 && cut <= heightBefore.current - node.clientHeight) node.scrollTop += cut;
  }, [open]);
  useEffect(() => {
    const search = open ? `${matchCase}:${query}` : '', edited = search === searched.current, reopened = open && !searched.current && !led.current;
    if (led.current) { led.current = null; input.current?.focus(); }
    searched.current = search;
    if (edited) from.current = editor.current?.selectionStart ?? 0;
    const next = matchFrom(matches, from.current);
    setIndex(next);
    // Opened with the words of the last search, the bar shows no match until asked; the words selected in the text are shown already.
    const node = editor.current, match = matches[next];
    unseen.current = (edited || reopened) && (match?.start !== node?.selectionStart || match?.end !== node?.selectionEnd);
    if (!edited && !reopened) select(match);
  }, [matches]);
  const step = (direction: 1 | -1) => {
    const next = unseen.current && direction > 0 ? index : stepMatch(index, matches.length, direction);
    if (next < 0) return;
    unseen.current = false; from.current = matches[next].start; setIndex(next); select(matches[next]);
  };
  // What the search of the other parts said, for the words it was asked about.
  const [told, setTold] = useState<{ query: string; matchCase: boolean; says: string } | null>(null);
  const findOn = () => {
    if (!part || !query) return;
    const tell = (says: string) => setTold({ query, matchCase, says });
    tell(t('正在查找…'));
    part.find({ query, matchCase }).then(says => tell(says ?? ''), error => tell(String(error?.message || error)));
  };
  const show = () => {
    const node = editor.current;
    if (node) {
      heightBefore.current = node.clientHeight;
      const selected = node.value.slice(node.selectionStart, node.selectionEnd);
      const words = selected && !selected.includes('\n') && selected.length <= 200 ? selected : query;
      setQuery(words); from.current = node.selectionStart;
      // Asked again for the same words, the bar goes on from here: no new search tells it where the caret is.
      if (open && words === query) {
        const next = matchFrom(matches, node.selectionStart), match = matches[next];
        setIndex(next); unseen.current = match?.start !== node.selectionStart || match.end !== node.selectionEnd;
      }
    }
    setOpen(true);
  };
  const close = () => { setOpen(false); editor.current?.focus({ preventScroll: true }); };
  useEffect(() => {
    const node = editor.current; if (!node) return;
    const key = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        // Drawn and given the focus within this key: a frame later, the next key was typed into the text.
        flushSync(show); input.current?.focus(); input.current?.select();
      } else if (open && event.key === 'F3') { event.preventDefault(); step(event.shiftKey ? -1 : 1); }
      else if (open && event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); setOpen(false); }
      // Last, when it is known whether this Escape closed the bar.
      followEscape(event, node);
    };
    const stay = () => stayInEditor(node);
    // Pressed elsewhere it reaches the page last, after a place that has taken it.
    const elsewhere = (event: KeyboardEvent) => { if (event.key.toLowerCase() === 'f' && !event.defaultPrevented && opensFind(event.target, node)) key(event); };
    node.addEventListener('keydown', key); document.addEventListener('keydown', elsewhere);
    node.addEventListener('blur', stay); document.addEventListener('pointerdown', stay, true);
    return () => {
      node.removeEventListener('keydown', key); document.removeEventListener('keydown', elsewhere);
      node.removeEventListener('blur', stay); document.removeEventListener('pointerdown', stay, true);
    };
  }, [editor, open, index, matches]);
  const keys = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent?.isComposing) return;
    if (event.key === 'Enter' || event.key === 'F3') { event.preventDefault(); if (matches.length) step(event.shiftKey ? -1 : 1); else findOn(); }
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
    else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') { event.preventDefault(); input.current?.select(); }
  };
  const count = matches.length ? `${index + 1}/${matches.length}${matches.length >= 10000 ? '+' : ''}` : query ? part ? t('这一段里没有') : t('无结果') : '';
  const says = told?.query === query && told.matchCase === matchCase ? told.says : '';
  const bar = open ? <div className="editor-find" role="search" aria-label={t('查找')}>
    <input ref={input} value={query} placeholder={t('查找')} aria-label={t('查找')} spellCheck={false} onChange={event => { from.current = editor.current?.selectionStart ?? 0; setQuery(event.target.value); }} onKeyDown={keys} />
    <span className="editor-find-count" aria-live="polite">{part && matches.length ? t('这一段 {count}', { count }) : count}</span>
    {part && says && <span className="editor-find-count" role="status">{says}</span>}
    {part && query && <button type="button" className="preview-option" title={t('在这个文件的其他段里查找')} onClick={findOn}>{t('查找其他段')}</button>}
    <button type="button" className="icon-button editor-find-case" aria-pressed={matchCase} title={t('区分大小写')} aria-label={t('区分大小写')} onClick={() => setMatchCase(value => !value)}>Aa</button>
    <button type="button" className="icon-button" disabled={!matches.length} title={t('上一个（Shift+Enter）')} aria-label={t('上一个')} onClick={() => step(-1)}><ArrowUp size={16} /></button>
    <button type="button" className="icon-button" disabled={!matches.length} title={t('下一个（Enter）')} aria-label={t('下一个')} onClick={() => step(1)}><ArrowDown size={16} /></button>
    <button type="button" className="icon-button" title={t('关闭查找（Esc）')} aria-label={t('关闭查找')} onClick={close}><X size={16} /></button>
  </div> : null;
  return { matches, index, bar };
}

// The first match at or after a position.
function matchAt(matches: readonly Match[], position: number) {
  let low = 0, high = matches.length;
  while (low < high) { const middle = (low + high) >> 1; if (matches[middle].start < position) low = middle + 1; else high = middle; }
  return low;
}

// The matches of the drawn rows marked behind the text, the one shown brighter: from the first row in view on at most this many, and as many above it.
// Where there are more, every scroll draws them again.
const MARKS = 400;
function FindLayer({ view, lines, matches, current, editor }: { view: EditorView; lines: TextLines; matches: readonly Match[]; current: number; editor: RefObject<HTMLTextAreaElement | null> }) {
  const { text, starts } = lines, node = editor.current;
  if (!node) return null;
  const { first, last } = drawnRows(view, starts.length);
  const from = matchAt(matches, starts[first] ?? 0), seen = matchAt(matches, starts[topRow(view)] ?? text.length), to = matchAt(matches, starts[last] ?? text.length + 1);
  view.crowded.current = to - seen > MARKS || seen - from > MARKS;
  const low = Math.max(from, seen - MARKS), shown = matches.slice(low, Math.min(to, seen + MARKS)), rows = shown.map(match => rowOf(lines, match.start));
  const widths = widthsTo(node, lines, shown.flatMap(match => [match.start, match.end]));
  const bands = shown.map((match, at) => {
    const left = widths[2 * at], right = widths[2 * at + 1];
    return <i key={match.start} className={low + at === current ? 'is-current' : ''}
      style={{ left: view.paddingLeft + left, top: view.padding + rows[at] * view.line, width: Math.max(2, right - left), height: view.line }} />;
  });
  return <div ref={view.layer.text} className="find-bands" aria-hidden="true">{bands}</div>;
}

function ConflictLayer({ view, conflicts, locked, onResolve }: {
  view: EditorView; conflicts: Conflict[]; locked: boolean; onResolve: (conflict: Conflict, choice: 'current' | 'incoming' | 'both') => void;
}) {
  const top = (line: number) => view.padding + line * view.line, { first, last } = drawnRows(view, Infinity);
  const shown = conflicts.filter(conflict => conflict.end >= first && conflict.start < last);
  // 16ths of a pixel stay whole in the layout's 64ths at 125, 150 and 175% scale: a top and a height cut apart could end a pixel short of the next band.
  const edge = (line: number) => Math.round(top(line) * 16) / 16;
  const band = (from: number, to: number, className: string) => <i className={className} style={{ top: edge(from), height: Math.max(0, edge(to) - edge(from)) }} />;
  return <>
    <div ref={view.layer.rows} className="conflict-bands" aria-hidden="true">{shown.map(conflict => <span key={conflict.start}>
      {band(conflict.start, conflict.start + 1, 'conflict-marker current')}
      {band(conflict.start + 1, conflict.base ?? conflict.middle, 'conflict-current')}
      {conflict.base !== null && band(conflict.base, conflict.middle, 'conflict-base')}
      {band(conflict.middle, conflict.middle + 1, 'conflict-marker')}
      {band(conflict.middle + 1, conflict.end, 'conflict-incoming')}
      {band(conflict.end, conflict.end + 1, 'conflict-marker incoming')}
    </span>)}</div>
    <div ref={view.layer.rows} className="conflict-actions">{shown.map(conflict => <div key={conflict.start}
      role="group" aria-label={t('合并冲突（第 {line} 行）', { line: conflict.start + 1 })} style={{ top: top(conflict.start), height: view.line }}>
      <button type="button" disabled={locked} onMouseDown={event => event.preventDefault()} onClick={() => onResolve(conflict, 'current')}>{t('保留当前更改')}</button>
      <button type="button" disabled={locked} onMouseDown={event => event.preventDefault()} onClick={() => onResolve(conflict, 'incoming')}>{t('保留传入的更改')}</button>
      <button type="button" disabled={locked} onMouseDown={event => event.preventDefault()} onClick={() => onResolve(conflict, 'both')}>{t('保留双方')}</button>
    </div>)}</div>
  </>;
}
