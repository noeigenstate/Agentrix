import { Renderer, type MarkedExtension, type Token, type Tokens } from 'marked';

// The reply's own marks: words in one of four tones, and a closed ```mermaid fence marked to be drawn. Used by the
// quick parser and the Markdown worker alike, so a long reply reads as a short one does.

// ==key== a conclusion or number, !!risk!! a problem or failure, ++done++ done or passed, ??open?? waiting on you.
export const MARK_TONES = { '==': 'key', '!!': 'risk', '++': 'done', '??': 'open' } as const;
type Delimiter = keyof typeof MARK_TONES;
// A pair hugs its words (no space inside either end), stays on one line, and is no longer than a phrase. A word character
// right outside it ("i++", "a==b==c", "C++和C++", "Wow!!") or the same symbol again ("+++") makes it plain text.
const LIMIT = 400;
const pairs = Object.fromEntries(Object.keys(MARK_TONES).map(delimiter => {
  const mark = delimiter.replace(/./g, '\\$&'), one = mark.slice(0, 2);
  const pair = new RegExp(`^${mark}(?![\\s${one}])([^\\n]{0,${LIMIT}}?[^\\s${one}])${mark}(?![\\w${one}])`);
  return [delimiter, { pair, before: new RegExp(`[\\w${one}]$`) }];
})) as Record<Delimiter, { pair: RegExp; before: RegExp }>;
const opener = /==|!!|\+\+|\?\?/, STRETCH = 256;

type MarkToken = Tokens.Generic & { tone: string; tokens: Token[] };
// A fence written ```mermaid static is drawn still, without the moving layer (diagram-stage.ts).
export const DIAGRAM_SOURCE = 'reading-diagram-source', DIAGRAM_STILL = 'reading-diagram-still';

// Only a fence whose closing line has arrived is a diagram: an answer still streaming shows its source as code.
function closedFence(raw: string) {
  const fence = /^ {0,3}(`{3,}|~{3,})/.exec(raw)?.[1];
  return !!fence && new RegExp(`\\n {0,3}\\${fence[0]}{${fence.length},}[ \\t]*\\n*$`).test(raw.trimEnd() + '\n');
}

// A quote whose first line is only [!NOTE], [!TIP], [!IMPORTANT], [!WARNING] or [!CAUTION] is a callout: the marker gives
// way to a title the window fills in its language (a <br> or a newline ends that line, or the paragraph ends). Read from
// marked's own output, where the agent's HTML is already escaped text.
const ALERT = /<blockquote>\n<p>\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:<br>|\n|<\/p>\n)/gi;
const alertOpen = (kind: string) => `<blockquote class="reading-alert is-${kind}">\n<p class="reading-alert-title"></p>\n`;

export const markdownMarks: MarkedExtension = {
  hooks: {
    postprocess(html) {
      return html.replace(ALERT, (line, kind: string) => alertOpen(kind.toLowerCase()) + (line.endsWith('</p>\n') ? '' : '<p>'));
    },
  },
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
    },
    tokenizer(source, tokens) {
      const delimiter = source.slice(0, 2) as Delimiter, rule = pairs[delimiter];
      const match = rule?.pair.exec(source);
      // A code span cut in half by the pair keeps its code: an odd count of backticks inside means the pair is no mark.
      if (!match || rule.before.test(tokens.at(-1)?.raw ?? '') || (match[1].split('`').length - 1) % 2) return;
      return { type: 'readingMark', raw: match[0], tone: MARK_TONES[delimiter], tokens: this.lexer.inlineTokens(match[1]) };
    },
    renderer(token) {
      const { tone, tokens } = token as MarkToken;
      return `<mark class="reading-mark is-${tone}">${this.parser.parseInline(tokens)}</mark>`;
    },
  }],
  renderer: {
    code(token) {
      const diagram = /^mermaid(\s+static)?$/i.exec(token.lang ?? '');
      if (!diagram || !closedFence(token.raw)) return false;
      return Renderer.prototype.code.call(this, token).replace('<pre>', `<pre class="${DIAGRAM_SOURCE}${diagram[1] ? ` ${DIAGRAM_STILL}` : ''}">`);
    },
  },
};
