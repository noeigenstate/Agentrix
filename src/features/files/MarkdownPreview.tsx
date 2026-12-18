import { useMemo, useRef } from 'react';
import { Marked } from 'marked';
import createDOMPurify from 'dompurify';
import './markdown.css';
import { t } from '../../shared/i18n';
import { markdownEmphasis } from '../../shared/markdown-emphasis';

const purifier = createDOMPurify(window);
const previewMarked = new Marked(markdownEmphasis, { async: false, gfm: true });

// Markdown writes 100%.png as it is: a lone "%" is escaped before parsing, and a correct escape (%25, %20) is kept as is.
const escapePercent = (value: string) => value.replace(/%(?![0-9a-f]{2})/gi, '%25');
const headingSlug = (text: string) => text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s+/g, '-');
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
  const slugs = new Map<string, number>();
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
      button.dataset.mdAlt = image.alt; button.textContent = image.alt ? t('加载远程图片：{alt}', { alt: image.alt }) : t('加载远程图片');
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

export function MarkdownPreview({ content, baseUrl, onOpenLink }: { content: string; baseUrl: string; onOpenLink: (target: string) => void }) {
  const root = useRef<HTMLElement>(null);
  const rendered = useMemo(() => { try { return { html: renderMarkdown(content, baseUrl), error: false }; } catch { return { html: '', error: true }; } }, [content, baseUrl]);
  if (rendered.error) return <div className="file-preview-message" role="status">{t('Markdown 未能渲染，请切回编辑检查内容。')}</div>;
  return <article ref={root} className="markdown-body" aria-label={t('Markdown 预览')} tabIndex={0} onClick={event => {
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
      const fragment = link.dataset.mdFragment, anchors = [...root.current.querySelectorAll<HTMLElement>('[data-md-anchor]')];
      (anchors.find(node => node.dataset.mdAnchor === fragment) || anchors.find(node => node.dataset.mdAnchor === headingSlug(fragment)))?.scrollIntoView({ block: 'start' });
    }
    else if (link.dataset.mdTarget) onOpenLink(link.dataset.mdTarget);
  }} dangerouslySetInnerHTML={{ __html: rendered.html }} />;
}
