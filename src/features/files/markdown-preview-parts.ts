import { Lexer, Marked, Parser, type Renderer, type TextRenderer, type Token } from 'marked';
import { markdownEmphasis } from '../../shared/markdown-emphasis.ts';

// A long Markdown preview is put on the page a part at a time: the first with the preview itself, the rest in short turns the window draws between.
// Markdown characters in a part (more than a screen of them), the milliseconds one turn puts parts for, and the pause after it for drawing and scrolling.
const PART = 6000, TURN = 8, PAUSE = 16;
// The pause while the page is being scrolled, unless what is there below runs out.
const SCROLLING = 100;
// Once something waits for the whole document, the milliseconds each drawn frame puts parts for: all of them in one go would hold the window still.
const HURRY = 50;
// Put after a part's HTML: it stays outside every element only when the part left none open.
const END = 'data-md-part-end';

// Reads the words of a paragraph, heading or cell only as its part is written, in document order as marked itself does.
class PartParser extends Parser {
  lexer: Lexer;
  unread: Map<Token[], string>;
  constructor(lexer: Lexer) {
    super(lexer.options);
    this.lexer = lexer;
    this.unread = new Map(lexer.inlineQueue.map(({ src, tokens }) => [tokens, src]));
  }
  override parseInline(tokens: Token[], renderer?: Renderer | TextRenderer) {
    const source = this.unread.get(tokens);
    if (source !== undefined) { this.unread.delete(tokens); this.lexer.inlineTokens(source, tokens); }
    return super.parseInline(tokens, renderer);
  }
}

export type MarkdownParts = { readonly done: boolean; next(size: number): string };

// The document's HTML in pieces that joined are what marked makes of it whole. The blocks are found first, so a link defined at the end is known at the
// start. marked keeps one lexer per instance, so each document has its own.
export function markdownParts(content: string): MarkdownParts {
  const marked = new Marked(markdownEmphasis, { async: false, gfm: true }), lexer = new Lexer(marked.defaults);
  const blocks = lexer.blockTokens(content.replace(/\r\n|\r/g, '\n'), lexer.tokens), parser = new PartParser(lexer);
  let at = 0;
  return {
    get done() { return at >= blocks.length; },
    next(size) {
      const from = at;
      for (let taken = 0; at < blocks.length && taken < size; at++) taken += blocks[at].raw.length;
      return parser.parse(blocks.slice(from, at));
    },
  };
}

// The next part, inert in a template. An element written as HTML and left open (a <div> closed further down) keeps what follows in its own part.
function nextPart(parts: MarkdownParts) {
  const template = document.createElement('template');
  let html = '';
  do {
    html += parts.next(Math.max(PART, html.length));
    template.innerHTML = `${html}<i ${END}></i>`;
    const end = template.content.lastChild;
    if (end instanceof Element && end.hasAttribute(END)) { end.remove(); return template; }
  } while (!parts.done);
  template.innerHTML = html;
  return template;
}

// What an article shows of each part: its HTML, and the comment that ends its nodes.
export type ShownPart = { html: string; end: Comment };
const filling = new WeakMap<Element, () => void>(), waiting = new WeakMap<Element, (() => void)[]>();
// For what needs the whole document: hurries the parts still to come and runs `then` once they are there. False, with nothing run, when they already are.
export function finishParts(article: Element, then: () => void) {
  const hurry = filling.get(article);
  if (!hurry) return false;
  waiting.set(article, [...waiting.get(article) ?? [], then]);
  hurry();
  return true;
}

const lasting = (ms: number, start = performance.now()) => () => performance.now() - start >= ms;

// Fills the article, the first part at once. `shown` is kept by the caller across contents: a part that reads as before is left alone and another takes the
// place of the one it replaces, so the page keeps its scroll position. `clean` makes the HTML that is shown from a part's markup.
export function fillParts(article: Element, shown: ShownPart[], content: string, clean: (part: HTMLTemplateElement) => string, onError: () => void) {
  let index = 0, place = article.scrollTop, timer: ReturnType<typeof setTimeout> | undefined, frame = 0;
  const pause = () => { clearTimeout(timer); cancelAnimationFrame(frame); };
  const stop = () => { pause(); filling.delete(article); };
  const removeAfter = (from: ChildNode | null, last?: ChildNode) => {
    for (let node = from; node;) { const next = node === last ? null : node.nextSibling; node.remove(); node = next; }
  };
  const put = (parts: MarkdownParts) => {
    const html = clean(nextPart(parts)), was = shown[index];
    if (was?.html !== html) {
      const template = document.createElement('template'), end = document.createComment('');
      template.innerHTML = html; template.content.append(end);
      article.insertBefore(template.content, index ? shown[index - 1].end.nextSibling : article.firstChild);
      if (was) removeAfter(end.nextSibling, was.end);
      shown[index] = { html, end };
    }
    index++;
  };
  const later = (parts: MarkdownParts) => {
    if (waiting.has(article)) frame = requestAnimationFrame(() => fill(parts, lasting(HURRY)));
    else timer = setTimeout(turn, PAUSE, parts);
  };
  const fail = () => { stop(); waiting.delete(article); onError(); };
  const fill = (parts: MarkdownParts, until: () => boolean) => {
    try {
      do put(parts); while (!parts.done && !until());
      if (!parts.done) { later(parts); return; }
      shown.length = index; removeAfter(shown[index - 1].end.nextSibling); stop();
    } catch { fail(); return; }
    const asked = waiting.get(article);
    waiting.delete(article); asked?.forEach(then => then());
  };
  const turn = (parts: MarkdownParts) => {
    const until = lasting(TURN), { scrollTop, scrollHeight, clientHeight } = article;
    if (scrollTop !== place && scrollHeight - scrollTop > 4 * clientHeight) { place = scrollTop; timer = setTimeout(turn, SCROLLING, parts); return; }
    fill(parts, until);
  };
  // Content put there another way (a short document that grew long) is replaced in one go, or the page would lose its place.
  const whole = !shown.length && article.hasChildNodes();
  try {
    const parts = markdownParts(content);
    filling.set(article, () => { pause(); later(parts); });
    fill(parts, () => !whole);
  } catch { fail(); }
  return stop;
}
