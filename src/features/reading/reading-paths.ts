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

// The file's name a path ends with, for a path shown short; a bare name stays as it is.
const shortName = (shown: string) => /[\\/]/.test(shown.replace(/[\\/]+$/, '')) ? shown.replace(/[\\/]+$/, '').split(/[\\/]/).pop()! : null;

// short: a path in the words shows its file's name (reading-path-short), the path as written on hover; the modifier click still takes the full path.
export function markReadingPaths(root: HTMLElement, short = false) {
  for (const link of root.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    let href = link.getAttribute('href')!;
    // marked URL-encodes link destinations. Keep the original href for plain click; only reveal uses its path text.
    if (!/^file:\/\//i.test(href)) { try { href = decodeURIComponent(href); } catch { /* keep literal percent signs */ } }
    if (/^(?:https?:\/\/|www\.|#)/i.test(href) || /^[a-z][\w+.-]*:/i.test(href) && !/^(?:file:\/\/|[a-z]:[\\/])/i.test(href) && !FILE_POSITION.test(href)) continue;
    link.dataset.readingPath = href;
    link.title = `${href}\n${pathTooltip(href)}`;
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT), nodes: Text[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (!node.parentElement?.closest(unlinkedText)) nodes.push(node);
  }
  for (const node of nodes) {
    const text = node.data, links = findPathCandidates(text, node.parentElement?.tagName === 'CODE' && !node.parentElement.closest('pre'));
    if (!links.length) continue;
    const fragment = document.createDocumentFragment();
    let offset = 0;
    for (const link of links) {
      fragment.append(text.slice(offset, link.start));
      const span = document.createElement('span');
      const shown = text.slice(link.start, link.end), name = short ? shortName(shown) : null;
      span.dataset.readingPath = link.target; span.textContent = name ?? shown;
      span.title = name ? `${shown}\n${pathTooltip(link.target)}` : pathTooltip(link.target);
      if (name) span.className = 'reading-path-short';
      fragment.append(span); offset = link.end;
    }
    fragment.append(text.slice(offset)); node.replaceWith(fragment);
  }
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
