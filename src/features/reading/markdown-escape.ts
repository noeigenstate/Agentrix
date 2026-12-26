import { Lexer, Marked, Renderer, Tokenizer, type MarkedExtension, type MarkedOptions, type Token, type Tokens } from 'marked';
import { markdownEmphasis } from '../../shared/markdown-emphasis.ts';
import { findPathCandidates } from '../terminal/terminal-links.ts';
import { markdownMath, mayContainMath } from './markdown-math.ts';
import { markdownMarks, piecesIn } from './markdown-marks.ts';
import { replyFiles } from './reply-files.ts';

// The reading view's own Markdown parser. What looks like HTML in an agent's answer is text: "<title>", "git clone
// <url>", "Promise<void>". Passed through, the page would take <title> or <style> as an element that swallows the rest
// of the answer, and drop unknown tags with the words in them. A parser of its own, so a document's HTML in the file
// preview (a README's <img> or <details>) still renders there. Used by the reading view and by the Markdown worker.
const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// In a table's cell a <br> is a line break, which a row has no other way to write.
const BREAK = /^<br\s*\/?>$/i;
let inCell = false;
// A reply loads no picture: one its file cards show is left to them, and any other is a link by its words (those alone inside a link).
function pictureLink(token: Tokens.Image, inLink: boolean): Tokens.Image | Tokens.Link | Tokens.Text {
  if (replyFiles(token.raw).length) return token;
  const { raw, href, title } = token, text = token.text || (/^data:/i.test(href) ? '' : href), words: Tokens.Text = { type: 'text', raw, text };
  return inLink ? words : { type: 'link', raw, href, title, text, tokens: [words] };
}
// A link to a file whose path has a space in it, which Markdown reads as a link only in <>: agents write it without (C:/my docs/a (1).md).
const SPACED = /^(!?\[(?:\\.|[^[\]\\\n])*\]\()(?!\s*(?:https?:|<))((?:[^()<>\n]|\([^()<>\n]*\))+\.[a-z][a-z\d]{0,15}(?::\d+(?::\d+)?|#L\d+(?:C\d+)?)?)\)/i;
const readingOptions: MarkedExtension = { async: false, gfm: true, breaks: true, renderer: {
  html: token => inCell && BREAK.test(token.text) ? '<br>' : escape(token.text),
  tablecell(token) {
    inCell = true;
    try { return Renderer.prototype.tablecell.call(this, token); } finally { inCell = false; }
  },
}, tokenizer: {
  // Markdown would consume \\ in a UNC root and \_ in a Windows directory. Keep detected paths literal in both
  // the quick parser and the worker, while ordinary Markdown escapes still use marked's tokenizer. "\[" alone names no path.
  escape(source) {
    if (!source.startsWith('\\')) return false;
    const link = findPathCandidates(source)[0];
    return link?.start === 0 && link.target !== '\\[' ? { type: 'escape', raw: source.slice(0, link.end), text: escape(link.target) } : false;
  },
  link(source) {
    // Read before: marked leaves the state behind it as outside a link.
    const { inLink } = this.lexer.state, [written, opens, path] = SPACED.exec(source) ?? [], spaced = path?.trim().includes(' ');
    const token = Tokenizer.prototype.link.call(this, spaced ? `${opens}<${path.trim()}>)` : source), laid = token?.raw ?? '';
    if (token && spaced) token.raw = written!;
    if (token?.type === 'image') return pictureLink(token, inLink) as Tokens.Link;
    if (!token) return token;
    // Link destinations are unescaped inside marked, bypassing escape() above (e.g. \.test-output).
    const href = this.rules.inline.link.exec(laid)?.[2].trim().replace(this.rules.other.hrefBrackets, '$1');
    if (href && /^(?:[a-z]:[\\/]|\\\\)/i.test(href)) token.href = href;
    return token;
  },
} };

const plainMarked = new Marked(markdownEmphasis, readingOptions, markdownMarks);
const mathMarked = new Marked(markdownEmphasis, readingOptions, markdownMath, markdownMarks);

export const readingMarked = {
  parse(text: string, options?: MarkedOptions, math = true) {
    // Keep long replies without any math delimiters on the existing parser.
    const parser = math && mayContainMath(text) ? mathMarked : plainMarked;
    return parser.parse(text, options);
  },
};

// What a line of a reply holds that a cut would break, read by the rules the reply is laid out with (piecesIn).
export const wholePieces = (line: string) => piecesIn(line, new Lexer(mathMarked.defaults));

// A title keeps its opening sentence or line in full; the card's CSS handles the visible ellipsis.
export function markdownTitle(text: string) {
  const plain = (tokens: Token[]): string => tokens.map(token => {
    if ('tokens' in token && token.tokens) return plain(token.tokens);
    if (token.type === 'list') return plain(token.items);
    return 'text' in token ? token.text : '';
  }).join('');
  return plain(plainMarked.lexer(text.trim().split(/[\r\n]/, 1)[0]))
    .split(/(?<=[。！？!?])|(?<=\.)(?=\s|$)/u, 1)[0].replace(/\s+/g, ' ').trim();
}
