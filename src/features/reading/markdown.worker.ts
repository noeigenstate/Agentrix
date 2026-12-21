import { readingMarked } from './markdown-escape.ts';

type Documents = { language: RegExp; limit: number };
// Markdown to HTML off the window's thread: a long or pathological answer (thousands of nested emphasis marks) can
// take seconds to parse, and here it can be stopped. The HTML is sanitized by the window, which has the DOM for it.
// documents: the Markdown blocks the answer shows as documents (markdown-parse.ts), each parsed here as the window would
// parse it, keyed by its source as the window reads it from its code block.
self.onmessage = (event: MessageEvent<{ id: number; text: string; softBreaks: boolean; documents?: Documents }>) => {
  const { id, text, softBreaks, documents: rule } = event.data;
  let html: string | null = null, documents: Map<string, string> | undefined;
  try {
    html = readingMarked.parse(text, { breaks: !softBreaks }) as string;
    if (rule) documents = documentsIn(html, rule);
  } catch { }
  self.postMessage(documents?.size ? { id, html, documents } : { id, html });
};

// A code block as marked writes it: its text escaped, so no "<" inside.
const CODE = /<pre><code class="([^"]*)">([^<]*)<\/code><\/pre>/g;
const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
function documentsIn(html: string, { language, limit }: Documents) {
  const found = new Map<string, string>();
  for (const [, kind, code] of html.matchAll(CODE)) {
    const source = code.replace(/&(?:amp|lt|gt|quot|#39);/g, entity => ENTITIES[entity]), name = /language-([\w+-]+)/.exec(kind)?.[1];
    if (!name || !language.test(name) || !source.trim() || source.length > limit || found.has(source)) continue;
    found.set(source, readingMarked.parse(source, undefined, false) as string);
  }
  return found;
}
