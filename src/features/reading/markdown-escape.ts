import { Lexer, Marked, Tokenizer, type MarkedExtension, type MarkedOptions, type Token } from 'marked';
import { markdownEmphasis } from '../../shared/markdown-emphasis.ts';
import { findPathCandidates } from '../terminal/terminal-links.ts';
import { markdownMath, mayContainMath } from './markdown-math.ts';
import { markdownMarks, piecesIn } from './markdown-marks.ts';

// The reading view's own Markdown parser. What looks like HTML in an agent's answer is text: "<title>", "git clone
// <url>", "Promise<void>". Passed through, the page would take <title> or <style> as an element that swallows the rest
// of the answer, and drop unknown tags with the words in them. A parser of its own, so a document's HTML in the file
// preview (a README's <img> or <details>) still renders there. Used by the reading view and by the Markdown worker.
const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const readingOptions: MarkedExtension = { async: false, gfm: true, breaks: true, renderer: { html: token => escape(token.text) }, tokenizer: {
  // Markdown would consume \\ in a UNC root and \_ in a Windows directory. Keep detected paths literal in both
  // the quick parser and the worker, while ordinary Markdown escapes still use marked's tokenizer. "\[" alone names no path.
  escape(source) {
    if (!source.startsWith('\\')) return false;
    const link = findPathCandidates(source)[0];
    return link?.start === 0 && link.target !== '\\[' ? { type: 'escape', raw: source.slice(0, link.end), text: escape(link.target) } : false;
  },
  link(source) {
    const token = Tokenizer.prototype.link.call(this, source);
    if (token?.type !== 'link') return token;
    // Link destinations are unescaped inside marked, bypassing escape() above (e.g. \.test-output).
    const href = this.rules.inline.link.exec(token.raw)?.[2].trim().replace(this.rules.other.hrefBrackets, '$1');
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
