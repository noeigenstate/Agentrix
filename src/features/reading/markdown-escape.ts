import { Lexer, Marked, Renderer, Tokenizer, type MarkedExtension, type MarkedOptions, type Token, type Tokens } from 'marked';
import { markdownEmphasis } from '../../shared/markdown-emphasis.ts';
import { findPathCandidates } from '../terminal/terminal-links.ts';
import { markdownMath, mayContainMath } from './markdown-math.ts';
import { markdownMarks, piecesIn } from './markdown-marks.ts';
import { namedFiles } from './reply-files.ts';

// The reading view's own Markdown parser. What looks like HTML in an agent's answer is text: "<title>", "git clone
// <url>", "Promise<void>". Passed through, the page would take <title> or <style> as an element that swallows the rest
// of the answer, and drop unknown tags with the words in them. A parser of its own, so a document's HTML in the file
// preview (a README's <img> or <details>) still renders there. Used by the reading view and by the Markdown worker.
const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// In a table's cell a <br> is a line break, which a row has no other way to write.
const BREAK = /^<br\s*\/?>$/i;
let inCell = false;
const attribute = (text: string) => escape(text).replace(/"/g, '&quot;');
const address = (file: string) => { try { return encodeURI(file).replace(/%25/g, '%'); } catch { return file; } };
// A reply loads no picture: one its file cards show is left to them, and any other is a link by its words (those alone inside a link). Which files have a
// card only the whole reply tells, so a picture a card can show is an <img> that names its file: linkPictures makes it a link, or the sanitizer takes it out.
type Picture = Tokens.Image & { file?: string; name?: string; inLink?: boolean };
function pictureLink(token: Tokens.Image, inLink: boolean): Picture | Tokens.Link | Tokens.Text {
  const [[name, file] = []] = namedFiles(token.raw.includes('](') ? token.raw : `<${token.href}>`);
  if (file) return { ...token, file, name, inLink };
  const { raw, href, title } = token, text = token.text || (/^data:/i.test(href) ? '' : href), words: Tokens.Text = { type: 'text', raw, text };
  return inLink ? words : { type: 'link', raw, href, title, text, tokens: [words] };
}
const PICTURE = /<img src="([^"]*)" alt="([^"]*)" data-file="([^"]*)"( data-linked)?>/g;
// Lines that hold pictures alone would stay as empty ones once those are taken out: each run of them stands in a <template>, with the line break after it.
// The sanitizer drops a template with all in it; linkPictures takes out of it the lines it has a link for. A paragraph or an item left empty so takes no room (reading.css).
const RUN = /<template>(.*?)(<br>)?<\/template>/gs;
const inside = (token: Token) => 'tokens' in token && token.tokens || [];
const hasPicture = (token: Token): boolean => token.type === 'image' && !!(token as Picture).file || inside(token).some(hasPicture);
const saysNothing = (token: Token): boolean => token.type === 'text' ? !token.raw.trim() : token.type === 'image' ? hasPicture(token) : inside(token).length > 0 && inside(token).every(saysNothing);
const picturesAlone = (line: Token[]) => line.some(hasPicture) && line.every(saysNothing);
// The words of a paragraph or an item, its runs of picture lines set apart; false where it has no such line.
function pictureLines(tokens: Token[], lay: (tokens: Token[]) => string): string | false {
  const lines: Token[][] = [[]];
  for (const token of tokens) if (token.type === 'br') lines.push([]); else lines.at(-1)!.push(token);
  const alone = lines.map(picturesAlone);
  return alone.includes(true) && lines.map((line, index) => {
    const html = lay(line) + (index < lines.length - 1 ? '<br>' : '');
    return !alone[index] ? html : `${alone[index - 1] ? '' : '<template>'}${html}${alone[index + 1] ? '' : '</template>'}`;
  }).join('');
}
/** The HTML of a reply with those of its pictures that have no card (past: pastCards of the whole reply) as links by their words. */
export function linkPictures(html: string, past: ReadonlySet<string>) {
  const names = new Set([...past].map(attribute));
  return html.replace(RUN, (run, lines: string, end = '') => {
    const linked = lines.split('<br>').filter(line => [...line.matchAll(PICTURE)].some(([, , , name]) => names.has(name)));
    return linked.length ? linked.join('<br>') + end : run;
  }).replace(PICTURE, (picture, href, words, name, linked) => !names.has(name) ? picture : linked ? words : `<a href="${href}">${words}</a>`);
}
// A link to a file whose path has a space in it, which Markdown reads as a link only in <>: agents write it without (C:/my docs/a (1).md).
const SPACED = /^(!?\[(?:\\.|[^[\]\\\n])*\]\()(?!\s*(?:https?:|<))((?:[^()<>\n]|\([^()<>\n]*\))+\.[a-z][a-z\d]{0,15}(?::\d+(?::\d+)?|#L\d+(?:C\d+)?)?)\)/i;
const readingOptions: MarkedExtension = { async: false, gfm: true, breaks: true, renderer: {
  html: token => inCell && BREAK.test(token.text) ? '<br>' : escape(token.text),
  image({ text, file, name, inLink }: Picture) {
    if (!file) return false;
    return `<img src="${attribute(address(file))}" alt="${attribute(text || file)}" data-file="${attribute(name!)}"${inLink ? ' data-linked' : ''}>`;
  },
  paragraph({ tokens }) {
    const lines = tokens.length > 1 && pictureLines(tokens, line => this.parser.parseInline(line));
    return lines === false ? false : `<p>${lines}</p>\n`;
  },
  // The words of an item without paragraphs; any other text has no tokens.
  text(token) { return 'tokens' in token && token.tokens ? pictureLines(token.tokens, line => this.parser.parseInline(line)) : false; },
  // An item of pictures alone, in paragraphs or not, is one run of lines, so it is empty without them.
  listitem({ task, tokens }) {
    const blocks = tokens.filter(({ type }) => type !== 'space'), lines = blocks.flatMap((block, index) => index ? [{ type: 'br', raw: '\n' } as Token, ...inside(block)] : inside(block));
    if (task || !blocks.every(({ type }) => type === 'text' || type === 'paragraph') || !picturesAlone(lines.filter(({ type }) => type !== 'br'))) return false;
    return `<li class="is-pictures"><template>${this.parser.parseInline(lines)}</template></li>\n`;
  },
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
  reflink(source, links) {
    const { inLink } = this.lexer.state, token = Tokenizer.prototype.reflink.call(this, source, links);
    return token?.type === 'image' ? pictureLink(token, inLink) as Tokens.Link : token;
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
