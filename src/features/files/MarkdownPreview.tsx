import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { Marked } from 'marked';
import createDOMPurify from 'dompurify';
import './markdown.css';
import { t } from '../../shared/i18n';
import { markdownEmphasis } from '../../shared/markdown-emphasis';
import { fillParts, finishParts, type ShownPart } from './markdown-preview-parts.ts';

const purifier = createDOMPurify(window);
const previewMarked = new Marked(markdownEmphasis, { async: false, gfm: true });
// Longer than this, a document would hold the window for several frames, so it is put on the page a part at a time.
const LONG = 32_000;

// Markdown writes 100%.png as it is: a lone "%" is escaped before parsing, and a correct escape (%25, %20) is kept as is.
const escapePercent = (value: string) => value.replace(/%(?![0-9a-f]{2})/gi, '%25');
// As GitHub names a heading: a sign that goes leaves both spaces beside it ("Install & Run" is install--run).
const headingSlug = (text: string) => text.trim().toLowerCase().replace(/\s+/g, '-').replace(/[^\p{L}\p{N}_-]/gu, '');
const remoteLabel = (alt?: string) => alt ? t('加载远程图片：{alt}', { alt }) : t('加载远程图片');
const remoteImage = (source: string) => /^https?:/i.test(source.trim().replace(/[\t\r\n]/g, ''));

export function deferMarkdownImages(fragment: ParentNode) {
  for (const image of fragment.querySelectorAll<HTMLImageElement>('img')) {
    image.removeAttribute('data-md-image');
    image.removeAttribute('srcset');
    const source = image.getAttribute('src') ?? '';
    if (!remoteImage(source)) continue;
    image.removeAttribute('src');
    image.dataset.mdImage = source;
  }
}

function renderMarkdown(content: string, baseUrl: string) {
  // A template keeps images inert while their remote sources are removed, before sanitizing detached markup.
  const template = document.createElement('template');
  template.innerHTML = previewMarked.parse(content, { async: false });
  return cleanMarkup(template, baseUrl, new Map());
}

// The HTML shown of parsed markup. `slugs` counts the headings named so far, across the parts of one document.
function cleanMarkup(template: HTMLTemplateElement, baseUrl: string, slugs: Map<string, number>) {
  deferMarkdownImages(template.content);
  const fragment = purifier.sanitize(template.content, {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'ul', 'ol', 'li', 'pre', 'code', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'a', 'img', 'hr', 'br', 'em', 'strong', 's', 'del', 'input', 'sup', 'sub', 'kbd'],
    ALLOWED_ATTR: ['href', 'src', 'alt', 'title', 'class', 'colspan', 'rowspan', 'align', 'start', 'type', 'checked', 'disabled', 'data-md-image'],
    ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false, FORBID_ATTR: ['style', 'id', 'name'],
  });
  const root = document.createElement('div'); root.append(fragment);
  const base = new URL(baseUrl);
  const localUrl = (value: string) => {
    const result = new URL(escapePercent(value), base);
    return result.protocol === 'project-preview:' && result.hostname === base.hostname && !result.username && !result.password ? result : null;
  };
  for (const node of root.querySelectorAll('[class]')) {
    const language = node.tagName === 'CODE' ? node.className.match(/\blanguage-([\w+-]+)\b/)?.[1] : null;
    node.removeAttribute('class');
    if (language) node.className = `language-${language}`;
  }
  for (const heading of root.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')) {
    const slug = headingSlug(heading.textContent || '');
    const count = slugs.get(slug) || 0; slugs.set(slug, count + 1);
    heading.dataset.mdAnchor = count ? `${slug}-${count}` : slug;
  }
  for (const checkbox of root.querySelectorAll('input')) { checkbox.type = 'checkbox'; checkbox.disabled = true; }
  for (const link of root.querySelectorAll('a')) {
    const href = link.getAttribute('href') || '';
    try {
      if (href.startsWith('#')) link.dataset.mdFragment = decodeURIComponent(escapePercent(href.slice(1)));
      else if (/^https?:\/\//i.test(href)) { link.dataset.mdTarget = href; link.rel = 'noreferrer noopener'; }
      else {
        const url = localUrl(href);
        if (!url || !href) { link.removeAttribute('href'); continue; }
        link.dataset.mdTarget = decodeURIComponent(url.pathname.slice(1));
        link.href = url.href;
      }
    } catch { link.removeAttribute('href'); }
  }
  for (const image of root.querySelectorAll('img')) {
    const deferred = image.dataset.mdImage;
    if (deferred && remoteImage(deferred)) {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'text-button'; button.dataset.mdImage = deferred;
      button.dataset.mdAlt = image.alt; button.textContent = remoteLabel(image.alt);
      image.replaceWith(button);
      continue;
    }
    const source = image.getAttribute('src') || '';
    try {
      const url = localUrl(source);
      if (/^data:image\/(?:png|jpeg|gif|webp|avif);/i.test(source)) image.src = source;
      else if (url && source) image.src = url.href;
      else image.removeAttribute('src');
    } catch { image.removeAttribute('src'); }
    image.loading = 'lazy'; image.referrerPolicy = 'no-referrer';
  }
  return root.innerHTML;
}

const failed = () => <div className="file-preview-message" role="status">{t('Markdown 未能渲染，请切回编辑检查内容。')}</div>;

// Fills the preview's article with a long document (markdown-preview-parts.ts).
function LongMarkdown({ article, content, baseUrl }: { article: RefObject<HTMLElement | null>; content: string; baseUrl: string }) {
  const shown = useRef<ShownPart[]>([]), [error, setError] = useState(false);
  useLayoutEffect(() => {
    const node = article.current!, slugs = new Map<string, number>();
    setError(false); node.hidden = false;
    const stop = fillParts(node, shown.current, content, part => cleanMarkup(part, baseUrl, slugs), () => { setError(true); node.hidden = true; });
    return () => { stop(); node.hidden = false; };
  }, [content, baseUrl]);
  return error ? failed() : null;
}

// What the browser does for a key that needs the whole document.
function wholeDocumentKey({ key, ctrlKey, metaKey, shiftKey, altKey, currentTarget: page }: KeyboardEvent<HTMLElement>) {
  const command = ctrlKey || metaKey;
  if (altKey) return null;
  if (key === 'End' && !shiftKey) return () => page.scrollTo({ top: page.scrollHeight });
  if (key === 'End' && command) return () => getSelection()?.modify('extend', 'forward', 'documentboundary');
  return command && !shiftKey && key.toLowerCase() === 'a' ? () => { document.execCommand('selectAll'); } : null;
}

export function MarkdownPreview({ content, baseUrl, onOpenLink }: { content: string; baseUrl: string; onOpenLink: (target: string) => void }) {
  const root = useRef<HTMLElement>(null), long = content.length > LONG;
  // React writes the markup again whenever it is given a new object, so a long document, which fills the article itself, keeps the one before it.
  const kept = useRef({ __html: '' });
  const markup = useMemo(() => {
    try { return long ? kept.current : kept.current = { __html: renderMarkdown(content, baseUrl) }; } catch { return null; }
  }, [content, baseUrl]);
  // Another language gives the article another ref, which names the waiting pictures again in place: new markup would drop the pictures already loaded.
  const ref = useMemo(() => (node: HTMLElement | null) => {
    root.current = node;
    for (const button of node?.querySelectorAll<HTMLButtonElement>('button[data-md-image]') ?? []) button.textContent = remoteLabel(button.dataset.mdAlt);
  }, [remoteLabel()]);
  if (!markup) return failed();
  const article = <article ref={ref} className="markdown-body" aria-label={t('Markdown 预览')} tabIndex={0} onClick={event => {
    const target = event.target as Element;
    const button = target.closest<HTMLButtonElement>('button[data-md-image]');
    if (button && root.current?.contains(button) && remoteImage(button.dataset.mdImage ?? '')) {
      const image = document.createElement('img');
      image.alt = button.dataset.mdAlt ?? ''; image.referrerPolicy = 'no-referrer'; image.src = button.dataset.mdImage!;
      button.replaceWith(image);
      return;
    }
    const link = target.closest<HTMLAnchorElement>('a');
    if (!link || !root.current?.contains(link)) return;
    event.preventDefault();
    // A fragment written as its heading's text (#100%) finds the heading by the same slug the heading got.
    if (link.dataset.mdFragment !== undefined) {
      const page = root.current, fragment = link.dataset.mdFragment;
      const jump = () => {
        const anchors = [...page.querySelectorAll<HTMLElement>('[data-md-anchor]')];
        (anchors.find(node => node.dataset.mdAnchor === fragment) || anchors.find(node => node.dataset.mdAnchor === headingSlug(fragment)))?.scrollIntoView({ block: 'start' });
      };
      if (!finishParts(page, jump)) jump();
    }
    else if (link.dataset.mdTarget) onOpenLink(link.dataset.mdTarget);
  }} onKeyDown={event => {
    // The end of the document and all of it are the whole document's: while its last parts are on their way, the key does its work once they are there.
    const act = wholeDocumentKey(event);
    if (act && finishParts(event.currentTarget, act)) event.preventDefault();
  }} dangerouslySetInnerHTML={markup} />;
  // Beside the article, not around it: a document that grows long keeps its element, and with it the place it was scrolled to.
  return long ? <>{article}<LongMarkdown article={root} content={content} baseUrl={baseUrl} /></> : article;
}
