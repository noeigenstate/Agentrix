import { findPathCandidates } from '../terminal/terminal-links.ts';
import { isMac, isWindows } from '../../shared/platform';
import { t } from '../../shared/i18n';
import { showPopup } from '../files/file-popup.ts';
import { isGeneratedPicture, isPicture } from './reply-links.ts';
import { mathFallbackClass, mathSelector } from './markdown-math-sanitize.ts';

// A file name with its line (and column) — README.md:10, package.json:5:2 — reads like a URL scheme; it is a file, never an
// executable protocol. Markdown.tsx uses it; TerminalPane.tsx and electron/terminal-links.cjs write the same rule alike.
export const FILE_POSITION = /^(?!(?:javascript|vbscript|data|blob|about|file):)[\w.-]+:\d+(?::\d+)?$/i;

const unlinkedText ='a, button, [data-reading-path], ' + mathSelector + ', code.' + mathFallbackClass;

// A picture's path previews it here with the modifier; any other path is shown in the system's file manager.
const previews = (path: string) => isPicture(path) || isGeneratedPicture(path);
export const pathTooltip = (path = '') => previews(path) ? t(isMac ? '⌘+点击 预览图片' : 'Ctrl+点击 预览图片')
  : t(isMac ? '⌘+点击 在访达中显示' : isWindows ? 'Ctrl+点击 在文件资源管理器中显示' : 'Ctrl+点击 在文件管理器中显示');

// The file's name a path ends with, for a path shown short; a bare name stays as it is. Read from the end: a pattern for
// the closing slashes starts again at each slash of a long run of them.
function shortName(shown: string) {
  let end = shown.length;
  while (end && '/\\'.includes(shown[end - 1])) end--;
  const path = shown.slice(0, end), slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return slash < 0 ? null : path.slice(slash + 1);
}

// Marked per call: each path in the words becomes an element of its own, so a reply of nothing but paths would hold the
// window's thread; the rest stay plain words, as do those past so many text nodes that may hold a path (a reply of tens of
// thousands of "*,/*"). A run of slashes and dots names nothing and is no path here.
const MARKED = 2000, READ = 20_000, NAMELESS = /^[\s\\/.]+$/;
export const pathsToMark = (text: string, literal: boolean, most = MARKED) =>
  findPathCandidates(text, literal).filter(link => !NAMELESS.test(link.target)).slice(0, most);

// short: a path in the words shows its file's name (reading-path-short), the path as written on hover; the modifier click still takes the full path.
// A code block keeps its words: they are shown and copied as written, and a diagram is drawn from them.
export function markReadingPaths(root: HTMLElement, short = false) {
  let left = MARKED;
  for (const link of root.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    let href = link.getAttribute('href')!;
    // marked URL-encodes link destinations. Keep the original href for plain click; only reveal uses its path text.
    if (!/^file:\/\//i.test(href)) { try { href = decodeURIComponent(href); } catch { /* keep literal percent signs */ } }
    if (/^(?:https?:\/\/|www\.|#)/i.test(href) || /^[a-z][\w+.-]*:/i.test(href) && !/^(?:file:\/\/|[a-z]:[\\/])/i.test(href) && !FILE_POSITION.test(href)) continue;
    if (!left--) return;
    link.dataset.readingPath = href;
    link.title = `${href}\n${pathTooltip(href)}`;
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT), nodes: Text[] = [];
  while (nodes.length < READ && walker.nextNode()) {
    const node = walker.currentNode as Text;
    // Words without a dot, a slash or code ticks hold no path, unless they are a code span's own.
    if (NAMELESS.test(node.data) || !/[./\\`]/.test(node.data) && node.parentElement?.tagName !== 'CODE') continue;
    if (!node.parentElement?.closest(unlinkedText)) nodes.push(node);
  }
  for (const node of nodes) {
    if (!left) return;
    const text = node.data, inBlock = !!node.parentElement?.closest('pre'), links = pathsToMark(text, node.parentElement?.tagName === 'CODE' && !inBlock, left);
    if (!links.length) continue;
    left -= links.length;
    const fragment = document.createDocumentFragment();
    let offset = 0;
    for (const link of links) {
      fragment.append(text.slice(offset, link.start));
      const span = document.createElement('span');
      const shown = text.slice(link.start, link.end), name = short && !inBlock ? shortName(shown) : null;
      span.dataset.readingPath = link.target; span.textContent = name ?? shown;
      span.title = name ? `${shown}\n${pathTooltip(link.target)}` : pathTooltip(link.target);
      if (name) span.className = 'reading-path-short';
      fragment.append(span); offset = link.end;
    }
    fragment.append(text.slice(offset)); node.replaceWith(fragment);
  }
}

// A relative path in the words is told by its look alone (Node.js, package.json, 读/写), and only the project knows whether there is such a file: it is asked as
// the pointer comes to the words, which are no path while it holds none (data-missing-path) and are asked about each time, as the file may be made later. One
// with a root may be revealed outside the project, which this question refuses, so it stays as it is.
const ROOTED = /^(?:[\\/~]|\.\.(?:[\\/]|$)|[a-z]:[\\/]|file:)/i;
export async function checkPath(target: Element, projectId: string) {
  const words = target.closest<HTMLElement>(':is(span[data-reading-path], span[data-missing-path]):not(.is-file)');
  const path = words?.dataset.readingPath ?? words?.dataset.missingPath;
  if (!words || !path || ROOTED.test(path)) return;
  const found = await window.agentrix.linkPath(projectId, path.replace(/\\/g, '/')).catch(() => null), marked = words.dataset.readingPath === path;
  if (!found || found.ok === marked || !marked && words.dataset.missingPath !== path) return;
  const tip = pathTooltip(path);
  if (found.ok) { words.dataset.readingPath = path; delete words.dataset.missingPath; words.title = words.title ? `${words.title}\n${tip}` : tip; }
  else { words.dataset.missingPath = path; delete words.dataset.readingPath; words.title = words.title.slice(0, -tip.length).trimEnd(); }
}

type PathClick = Pick<MouseEvent, 'button' | 'ctrlKey' | 'metaKey' | 'target' | 'preventDefault' | 'stopPropagation'>;
// Capture only modifier clicks, before a card or Markdown link performs its ordinary preview action. A picture opens in
// the picture popup, read where the project is (an SSH project's over its connection).
export function revealPathClick(event: PathClick, projectId: string, onError: (message: string) => void) {
  if (event.button !== 0 || !(isMac ? event.metaKey : event.ctrlKey)) return;
  const path = (event.target as Element | null)?.closest<HTMLElement>('[data-reading-path]')?.dataset.readingPath;
  if (!path) return;
  event.preventDefault(); event.stopPropagation();
  if (previews(path)) return showPopup({ kind: 'image', projectId, path });
  void window.agentrix.revealPath(projectId, path).then(result => { if (!result.ok) onError(t(result.error)); })
    .catch(() => onError(t('无法在文件管理器中显示此路径。')));
}
