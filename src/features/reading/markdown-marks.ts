import { Renderer, Tokenizer, type Lexer, type MarkedExtension, type Token, type Tokens } from 'marked';

// The reply's own marks: words in one of four tones, and a closed ```mermaid or ```3d fence marked to be drawn. Used by the
// quick parser and the Markdown worker alike, so a long reply reads as a short one does.

// ==key== a conclusion or number, !!risk!! a problem or failure, ++done++ done or passed, ??open?? waiting on you.
export const MARK_TONES = { '==': 'key', '!!': 'risk', '++': 'done', '??': 'open' } as const;
type Delimiter = keyof typeof MARK_TONES;
// A pair hugs its words (no space inside either end), stays on one line, and is no longer than a phrase. A word character
// right outside it ("i++", "a==b==c", "C++和C++", "Wow!!") or the same symbol again ("+++") makes it plain text.
const LIMIT = 400;
const pairs = Object.fromEntries(Object.keys(MARK_TONES).map(delimiter => {
  const mark = delimiter.replace(/./g, '\\$&'), one = mark.slice(0, 2);
  return [delimiter, { opens: new RegExp(`^${mark}(?![\\s${one}])`), before: new RegExp(`[\\w${one}]$`),
    closes: new RegExp(`(?<![\\s${one}])${mark}(?![\\w${one}])`, 'g'), closesAt: new RegExp(`(?<![\\s${one}])${mark}(?![\\w${one}])`, 'y'),
    stop: new RegExp(`${mark}|[\\n\\\\\`<[$]|(?:https?|ftp)://|www\\.`, 'gi') }];
})) as Record<Delimiter, Record<'opens' | 'before' | 'closes' | 'closesAt' | 'stop', RegExp>>;
const opener = /==|!!|\+\+|\?\?/, STRETCH = 256;
// Where a text with no opener and no safe end in its first stretch goes on to: an opener, a character it may end after, or a
// symbol marked ends it at anyway, which bounds the search by the text itself.
const onward = /(==|!!|\+\+|\?\?)|([\x80-\ud7ff\udc00-\uffff]|[ \t](?=\S))|[\\<![`*~_]/;

// A bare address, without the punctuation after it.
const ADDRESS = /^(?:(?:https?|ftp):\/\/|www\.)[!-;=?-_a-~]*[\w/#&%$@=+|-]/i;
// A link's address or a tag with attributes still arriving: the text ends inside it.
const ARRIVING = /^(?:\[[^\]\n]*\]\([^)\n]*|<[a-z][^<>"'\n]*=\s*["'][^>\n]*)$/i;

// What marked takes whole where the text begins: a bare address, a formula, an escape, a tag, a link, code or an address in <>;
// otherwise its first character. A link's words are not laid out here: only its end is read.
function takenWhole(source: string, lexer: Lexer) {
  const address = ADDRESS.exec(source)?.[0];
  if (address) return address;
  for (const read of lexer.options.extensions?.inline ?? []) {
    const token = read.call({ lexer }, source, []);
    if (token && token.closed !== false) return token.raw;
  }
  const marked = Object.assign(new Tokenizer(lexer.options), {
    rules: lexer.options.tokenizer!.rules, lexer: { state: {}, inlineTokens: () => [] } as unknown as Lexer,
  });
  const token = marked.escape(source) ?? marked.tag(source) ?? marked.link(source) ?? marked.reflink(source, lexer.tokens.links)
    ?? marked.codespan(source) ?? marked.autolink(source);
  return token?.raw ?? (source[0] === '`' ? undefined : source[0]);
}
// Nothing while a link, a tag or code is still open, or where it runs over a line's end.
function wholeAt(source: string, lexer: Lexer) {
  const whole = ARRIVING.test(source) ? undefined : takenWhole(source, lexer);
  return whole?.includes('\n') ? undefined : whole;
}

// What was read ahead in one inline text, by the characters left in it from there: what stands whole at each stop, and where each
// symbol next closes. Every pair that opens looks over the same LIMIT characters after it; read again for each, a text dense in
// symbols cost their number squared.
type Ahead = { whole: Map<number, string | undefined>; closes: Map<Delimiter, number> };
const readAhead = new WeakMap<Token[], Ahead>();
function aheadIn(text: Token[]) {
  const ahead = readAhead.get(text) ?? { whole: new Map(), closes: new Map() };
  readAhead.set(text, ahead);
  return ahead;
}

// Where the pair opening the rest of a text closes, or -1 where it opens none. before: what stands before it; text: the tokens marked
// gathers of that text, the same list at each of its pieces. A symbol inside what marked takes whole closes nothing. One that ends a
// bare address ("?v=YQ==") or follows a backslash ("C:\work\==") closes the pair only when no later one does.
function pairEnd(source: string, before: string, lexer: Lexer, text: Token[]) {
  const delimiter = source.slice(0, 2) as Delimiter, rule = pairs[delimiter];
  if (!rule?.opens.test(source) || rule.before.test(before.slice(-1))) return -1;
  const { closes, closesAt, stop } = rule, ahead = aheadIn(text);
  let next = ahead.closes.get(delimiter);
  if (next === undefined || next > source.length - 2) {
    closes.lastIndex = 2;
    const found = closes.exec(source);
    ahead.closes.set(delimiter, next = found ? source.length - found.index : 0);
  }
  if (!next || source.length - next > LIMIT + 2) return -1;
  const closesHere = (at: number) => { closesAt.lastIndex = at; return closesAt.test(source); };
  let spare = -1;
  stop.lastIndex = 2;
  for (let found = stop.exec(source); found && found[0] !== '\n' && found.index <= LIMIT + 2; found = stop.exec(source)) {
    const at = found.index, left = source.length - at;
    if (found[0] === delimiter) {
      if (closesHere(at)) return at;
      if (spare > 0) break;
      continue;
    }
    if (!ahead.whole.has(left)) ahead.whole.set(left, wholeAt(source.slice(at), lexer));
    const whole = ahead.whole.get(left);
    if (!whole) return -1;
    stop.lastIndex = at + whole.length;
    const address = whole.length > 1 && /\w/.test(whole[0]), last = address ? stop.lastIndex - 2 : at + 1;
    if (spare < 0 && last <= LIMIT + 2 && (address || whole[0] === '\\') && closesHere(last)) spare = last;
  }
  return spare;
}

// What a line holds that a cut would break on both sides, in order: a pair of marks (mark), or what marked takes whole. An escape is no such piece.
const PIECE = /==|!!|\+\+|\?\?|!?\[|[\\`<$]|(?:https?|ftp):\/\/|www\./gi;
export function piecesIn(line: string, lexer: Lexer) {
  const pieces: Array<{ at: number; text: string; mark: boolean }> = [], tokens: Token[] = [];
  PIECE.lastIndex = 0;
  for (let found = PIECE.exec(line); found; found = PIECE.exec(line)) {
    const at = found.index, rest = line.slice(at), end = pairEnd(rest, line.slice(0, at), lexer, tokens), mark = end > 0;
    const text = mark ? rest.slice(0, end + 2) : wholeAt(rest, lexer) ?? rest[0];
    if (text.length > 2) pieces.push({ at, text, mark });
    PIECE.lastIndex = at + text.length;
  }
  return pieces;
}

type MarkToken = Tokens.Generic & { tone: string; tokens: Token[] };
// A fence written ```mermaid static is drawn still, without the moving layer (diagram-stage.ts).
// One written ```3d is a flowchart whose groups are drawn as layers in depth (diagram-layers.ts).
export const DIAGRAM_SOURCE = 'reading-diagram-source', DIAGRAM_STILL = 'reading-diagram-still', DIAGRAM_LAYERED = 'reading-diagram-layered';

// Only a fence whose closing line has arrived is a diagram: an answer still streaming shows its source as code.
function closedFence(raw: string) {
  const fence = /^ {0,3}(`{3,}|~{3,})/.exec(raw)?.[1];
  return !!fence && new RegExp(`\\n {0,3}\\${fence[0]}{${fence.length},}[ \\t]*\\n*$`).test(raw.trimEnd() + '\n');
}

// A quote whose first line is only [!NOTE], [!TIP], [!IMPORTANT], [!WARNING] or [!CAUTION] is a callout: the marker gives
// way to a title the window fills in its language (a <br> or a newline ends that line, or the paragraph ends). The marker is
// read from what the agent wrote, so an escaped one ([\!WARNING]) stays text.
const ALERT = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i, ALERT_LINE = /^<blockquote>\n<p>\[!\w+\](<br>|\n|<\/p>\n)/;

export const markdownMarks: MarkedExtension = {
  extensions: [{
    name: 'readingMark', level: 'inline',
    start(source) {
      const found = source.slice(0, STRETCH + 2).search(opener);
      if (found >= 0) return found;
      // Marked asks again after each piece of text, so a whole-reply search made a long reply quadratic. With no pair in
      // this stretch, the text ends after its last character no address, link or line break can run through (one beyond
      // ASCII, or a space before a word), and the next stretch is searched on its own.
      for (let at = Math.min(source.length - 1, STRETCH); at > 0; at--) {
        const code = source.charCodeAt(at - 1);
        if ((code > 127 && (code < 0xd800 || code > 0xdbff)) || ((code === 32 || code === 9) && /\S/.test(source[at]))) return at;
      }
      const next = onward.exec(source);
      if (next?.[1]) return next.index;
      if (next?.[2]) return next.index + 1;
    },
    tokenizer(source, tokens) {
      const end = pairEnd(source, tokens.at(-1)?.raw ?? '', this.lexer, tokens);
      if (end < 0) return;
      return { type: 'readingMark', raw: source.slice(0, end + 2), tone: MARK_TONES[source.slice(0, 2) as Delimiter],
        tokens: this.lexer.inlineTokens(source.slice(2, end)) };
    },
    renderer(token) {
      const { tone, tokens } = token as MarkToken;
      return `<mark class="reading-mark is-${tone}">${this.parser.parseInline(tokens)}</mark>`;
    },
  }],
  renderer: {
    blockquote(token) {
      const html = Renderer.prototype.blockquote.call(this, token), kind = ALERT.exec(token.text)?.[1].toLowerCase();
      if (!kind) return html;
      return html.replace(ALERT_LINE, (_line: string, end: string) =>
        `<blockquote class="reading-alert is-${kind}">\n<p class="reading-alert-title"></p>\n${end === '</p>\n' ? '' : '<p>'}`);
    },
    code(token) {
      const diagram = /^(?:mermaid(\s+static)?|(3d))$/i.exec(token.lang ?? '');
      if (!diagram || !closedFence(token.raw)) return false;
      return Renderer.prototype.code.call(this, token).replace('<pre>', `<pre class="${DIAGRAM_SOURCE}${diagram[1] ? ` ${DIAGRAM_STILL}` : diagram[2] ? ` ${DIAGRAM_LAYERED}` : ''}">`);
    },
  },
};
